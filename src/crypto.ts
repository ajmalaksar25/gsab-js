import { AuthError } from "./errors";

export function bytesToBase64Url(bytes: Uint8Array): string {
  const g = globalThis as Record<string, any>;
  if (typeof g.Buffer !== "undefined") return g.Buffer.from(bytes).toString("base64url");
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const g = globalThis as Record<string, any>;
  if (typeof g.Buffer !== "undefined") return new Uint8Array(g.Buffer.from(padded, "base64"));
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function getCrypto(): Promise<Crypto> {
  if (globalThis.crypto?.subtle) return globalThis.crypto;
  // Node 18 exposes Web Crypto via node:crypto rather than globalThis.crypto.
  // Keep the specifier dynamic so Edge bundlers never see a static node: import.
  if (typeof process !== "undefined" && process.versions?.node) {
    const specifier = ["node", "crypto"].join(":");
    const mod = (await import(/* @vite-ignore */ /* webpackIgnore: true */ specifier)) as { webcrypto?: Crypto };
    if (mod.webcrypto?.subtle) return mod.webcrypto;
  }
  throw new AuthError("Web Crypto (crypto.subtle) is unavailable in this runtime.");
}
