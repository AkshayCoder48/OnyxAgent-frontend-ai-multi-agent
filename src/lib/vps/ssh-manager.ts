/**
 * SSH MANAGER — server-side SSH reach for the VPS Runner (Multi-Runner PRD
 * §3/§4/§12).
 *
 * BYOK trust model (identical to the E2B lane): the client submits the
 * SSH config per API call; the server uses it, caches an authenticated
 * connection per (host,port,user,authMethod) hash, and NEVER persists or
 * logs it. Passwords/keys are never echoed back.
 *
 * Host identity validation (PRD §12): the fingerprint of the VPS's host
 * key is computed on every connect and compared against the PINNED
 * fingerprint (captured on first connect). A mismatch is a hard reject —
 * "host identity mismatch" — never a silent override. Verification is
 * never disabled as a workaround.
 *
 * Server-only module — import exclusively from API routes with
 * `runtime = "nodejs"`.
 */

import net from "net";
import crypto from "crypto";
import { Client, type ConnectConfig } from "ssh2";

export type { Client } from "ssh2";

import type { VpsSshConfig } from "@/lib/runner/types";

export const SSH_CONNECT_TIMEOUT_MS = 20_000;
export const SSH_EXEC_TIMEOUT_MS = 60_000;

export class SshAuthError extends Error {
  code = "ssh_auth_rejected";
}
export class SshHostKeyError extends Error {
  code = "host_identity_mismatch";
}
export class SshUnreachableError extends Error {
  code = "unreachable";
}
export class SshExecError extends Error {
  constructor(
    message: string,
    public code: number,
    public stderr: string,
  ) {
    super(message);
  }
}

export function sshFingerprint(key: Buffer): string {
  const hash = crypto.createHash("sha256").update(key).digest("base64");
  return "SHA256:" + hash.replace(/=+$/, "");
}

export function connectionIdFor(config: VpsSshConfig): string {
  return crypto
    .createHash("sha256")
    .update(
      `${config.host}|${config.port}|${config.username}|${config.authMethod}`,
    )
    .digest("hex")
    .slice(0, 16);
}

/** Normalize ssh2's low-level errors into actionable, secret-free ones. */
function mapSshError(err: Error): Error {
  const msg = String(err?.message || err);
  const level = (err as { level?: string }).level;
  if (/All configured authentication methods failed|authentication/i.test(msg)) {
    return new SshAuthError(
      "SSH authentication rejected — check the username and your private key/password.",
    );
  }
  if (/Host key verification|fingerprint mismatch/i.test(msg)) {
    return new SshHostKeyError(
      "Host identity mismatch — the VPS's host key changed. This can mean a re-imaged server or an impersonation attempt.",
    );
  }
  if (level === "client-timeout" || /timed? ?out/i.test(msg)) {
    return new SshUnreachableError(
      "Connection timed out — check the VPS host, port 22 reachability, and any firewall.",
    );
  }
  if (/ENOTFOUND|DNS|getaddrinfo/i.test(msg)) {
    return new SshUnreachableError("Host not found — check the VPS address.");
  }
  if (/ECONNREFUSED/i.test(msg)) {
    return new SshUnreachableError(
      "Connection refused — the SSH port is closed or a firewall rejected it.",
  );
  }
  if (/EHOSTUNREACH|ENETUNREACH/i.test(msg)) {
    return new SshUnreachableError("The VPS is unreachable from this server.");
  }
  return new SshUnreachableError(`SSH connection failed: ${msg.slice(0, 200)}`);
}

/** Connect + authenticate. Verifies the host-key fingerprint against the
 *  pinned value when one is known (TOFU on first connect — the
 *  fingerprint is returned so the caller can persist the pin). */
export function connectSsh(
  config: VpsSshConfig,
  opts: { pinnedFingerprint?: string; timeoutMs?: number } = {},
): Promise<{ client: Client; fingerprint: string }> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    let fingerprint = "";

    const connectConfig: ConnectConfig = {
      host: config.host.trim(),
      port: config.port || 22,
      username: config.username.trim(),
      readyTimeout: opts.timeoutMs ?? SSH_CONNECT_TIMEOUT_MS,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      // Host identity validation (PRD §12): pin-on-first-connect, strict
      // comparison afterwards. Never disabled.
      hostVerifier: (key: Buffer) => {
        fingerprint = sshFingerprint(key);
        if (opts.pinnedFingerprint && opts.pinnedFingerprint !== fingerprint) {
          return false; // rejects the handshake
        }
        return true;
      },
    };
    if (config.authMethod === "private_key") {
      connectConfig.privateKey = config.privateKey ?? "";
      if (config.passphrase) connectConfig.passphrase = config.passphrase;
    } else {
      connectConfig.password = config.password ?? "";
    }

    client.once("ready", () => {
      if (settled) return;
      settled = true;
      resolve({ client, fingerprint });
    });
    client.once("error", (err: Error) => {
      if (settled) return;
      settled = true;
      client.end();
      reject(mapSshError(err));
    });
    client.connect(connectConfig);
  });
}

export interface SshExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Run one command over the connection with a hard timeout. */
export function sshExec(
  client: Client,
  command: string,
  timeoutMs: number = SSH_EXEC_TIMEOUT_MS,
): Promise<SshExecResult> {
  return new Promise((resolve, reject) => {
    client.exec(command, (err, stream) => {
      if (err) return reject(err);
      let stdout = "";
      let stderr = "";
      let code = 0;
      const timer = setTimeout(() => {
        stream.close();
        reject(new Error(`SSH command timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      stream.on("data", (d: Buffer) => {
        if (stdout.length < 1_000_000) stdout += d.toString("utf8");
      });
      stream.stderr.on("data", (d: Buffer) => {
        if (stderr.length < 500_000) stderr += d.toString("utf8");
      });
      stream.on("close", (exitCode: number | null) => {
        clearTimeout(timer);
        code = exitCode ?? 0;
        resolve({ stdout, stderr, code });
      });
    });
  });
}

/** Write a file over SFTP (creates parents; honors the mode). */
export function sshWriteFile(
  client: Client,
  remotePath: string,
  content: string,
  mode = 0o644,
): Promise<void> {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) return reject(err);
      const tmp = remotePath + ".onyxtmp";
      const stream = sftp.createWriteStream(tmp, { mode });
      stream.on("error", (e: Error) => reject(e));
      stream.on("close", () => {
        // Atomic-ish: rename over the target (sftp rename fails when the
        // target exists on some servers — fall back to a direct write).
        sftp.rename(tmp, remotePath, (renameErr) => {
          if (!renameErr) return resolve();
          const direct = sftp.createWriteStream(remotePath, { mode });
          direct.on("error", (e: Error) => reject(e));
          direct.on("close", () => resolve());
          direct.end(content);
        });
      });
      stream.end(content);
    });
  });
}

/** Read a small text file over SFTP. */
export function sshReadFile(client: Client, remotePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) return reject(err);
      const chunks: Buffer[] = [];
      const stream = sftp.createReadStream(remotePath);
      stream.on("data", (d: Buffer) => chunks.push(d));
      stream.on("error", (e: Error) => reject(e));
      stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
  });
}

export interface SshTunnel {
  localPort: number;
  close: () => void;
}

/** Open a LOCAL port that forwards through SSH to 127.0.0.1:<remotePort>
 *  ON THE VPS — the runner daemon is reachable only this way (it binds
 *  127.0.0.1 on the VPS; no new public surface). */
export function openSshTunnel(client: Client, remotePort: number): Promise<SshTunnel> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      client.forwardOut(
        socket.remoteAddress ?? "127.0.0.1",
        socket.remotePort ?? 0,
        "127.0.0.1",
        remotePort,
        (err, upstream) => {
          if (err) {
            socket.end();
            return;
          }
          socket.pipe(upstream);
          upstream.pipe(socket);
          socket.on("error", () => upstream.destroy());
          upstream.on("error", () => socket.destroy());
        },
      );
    });
    server.on("error", (e) => reject(e));
    server.listen(0, "127.0.0.1", () => {
      const localPort = (server.address() as net.AddressInfo).port;
      resolve({
        localPort,
        close: () => server.close(),
      });
    });
  });
}
