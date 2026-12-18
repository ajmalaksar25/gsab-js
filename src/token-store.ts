import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function readToken(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

export function writeToken(path: string, creds: Record<string, unknown>): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(creds, null, 2), { encoding: "utf-8", mode: 0o600 });
    renameSync(tmp, path);
    if (process.platform !== "win32") chmodSync(path, 0o600);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

function grantedScopes(cached: Record<string, unknown>): string[] {
  const raw = cached.scope ?? cached.scopes;
  if (Array.isArray(raw)) return raw.map(String);
  return typeof raw === "string" ? raw.split(/\s+/) : [];
}

export function tokenScopesSatisfied(cached: Record<string, unknown>, scopes: string[]): boolean {
  const granted = grantedScopes(cached);
  const legacyTokenWithoutScopeMetadata = granted.length === 0;
  if (legacyTokenWithoutScopeMetadata) return true;
  return scopes.every((s) => granted.includes(s));
}
