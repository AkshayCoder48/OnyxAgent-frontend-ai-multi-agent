import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";

const ALG = "aes-256-gcm";
const PREFIX = "cfenc:v1:";

let ephemeralDevKey: Buffer | null = null;

function getMasterKey(): Buffer {
  const envKey = process.env.CLOUDFLARE_CREDENTIALS_SECRET?.trim();
  if (envKey) {
    return createHash("sha256").update(envKey).digest();
  }
  const fallback =
    process.env.NEXTAUTH_SECRET?.trim() ||
    process.env.AUTH_SECRET?.trim() ||
    process.env.DATABASE_URL?.trim();
  if (fallback) {
    return createHash("sha256").update(`onyx-cf:${fallback}`).digest();
  }
  if (!ephemeralDevKey) {
    ephemeralDevKey = randomBytes(32);
  }
  return ephemeralDevKey;
}

export function encryptSecret(plaintext: string): string {
  const clean = plaintext.trim();
  if (!clean) return "";
  const key = getMasterKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALG, key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

export function decryptSecret(ciphertext: string | null | undefined): string {
  if (!ciphertext) return "";
  const raw = ciphertext.trim();
  if (!raw.startsWith(PREFIX)) {
    throw new Error("Invalid encrypted secret format");
  }
  const rest = raw.slice(PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted secret payload");
  }
  const [ivB64, tagB64, dataB64] = parts as [string, string, string];
  const key = getMasterKey();
  const decipher = createDecipheriv(ALG, key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export function generateWorkerAuthSecret(): string {
  return randomBytes(32).toString("hex");
}

export function signWorkerRequestHeaders(
  workerAuthSecret: string,
  method: string,
  pathname: string,
): Record<string, string> {
  const ts = String(Date.now());
  const sig = createHmac("sha256", workerAuthSecret)
    .update(`${method.toUpperCase()}:${pathname}:${ts}`)
    .digest("hex");
  return {
    authorization: `Bearer ${workerAuthSecret}`,
    "x-onyx-timestamp": ts,
    "x-onyx-signature": sig,
  };
}

export function redactSecrets(input: string, extraSecrets: Array<string | undefined | null> = []): string {
  let out = input;
  for (const s of extraSecrets) {
    if (typeof s === "string" && s.trim().length > 4) {
      out = out.split(s.trim()).join("[REDACTED]");
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  out = out.replace(/\bhf_[A-Za-z0-9]{10,}\b/g, "hf_[REDACTED]");
  return out;
}
