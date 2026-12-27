/**
 * Runtime platform reporting for the Onyx settings screen ("Runtime:
 * Android / Desktop") — the browser has no other way to know what kind of
 * device OAR is running on.
 */
import { platform, release } from "node:os";
import { existsSync, readFileSync } from "node:fs";

export interface RuntimeInfo {
  /** "android" (Termux) | "linux" | "darwin" | "win32" … */
  platform: string;
  /** Human label for the settings card. */
  label: string;
  node: string;
  os?: string;
}

export function runtimePlatform(): RuntimeInfo {
  const isTermux =
    process.env.TERMUX_VERSION !== undefined ||
    process.env.PREFIX?.includes("com.termux") === true ||
    existsSync("/data/data/com.termux");
  let label = "Desktop";
  let plat = platform();
  if (isTermux || plat === "android") {
    label = "Android";
    plat = "android";
  } else if (plat === "linux") {
    label = "Linux";
  } else if (plat === "darwin") {
    label = "macOS";
  } else if (plat === "win32") {
    label = "Windows";
  }
  let os: string | undefined;
  try {
    os = release();
  } catch {
    os = undefined;
  }
  return { platform: plat, label, node: process.version, os };
}

/** All IPv4 addresses the server is reachable on (non-internal). */
export function lanAddresses(): string[] {
  // Lazy-import to keep the esbuild bundle free of Node-only polyfill issues.
  const { networkInterfaces } = require("node:os") as typeof import("node:os");
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === "IPv4" && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

/** Reads the persisted auto-generated token (bootstrap writes it). */
export function readTokenFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim() || null;
  } catch {
    return null;
  }
}
