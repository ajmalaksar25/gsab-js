/** Node token-file persistence. Internal to the `gsab-js/node` entrypoint — not exported from
 *  the package root. */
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
  // Reassert on POSIX — mkdir's mode only applies to directories it creates.
  // (On Windows, Node ignores POSIX mode — the token rests under the LOCALAPPDATA directory ACL.)
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  // Atomic write: a concurrent reader never sees a truncated token file.
  const tmp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(creds, null, 2), { encoding: "utf-8", mode: 0o600 });
    renameSync(tmp, path);
    if (process.platform !== "win32") chmodSync(path, 0o600);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // The temp file may never have been created.
    }
    throw e;
  }
}

/** True when a cached token's granted scopes cover every requested scope. Legacy token
 *  files carry no scope metadata — treat them as acceptable rather than forcing a browser. */
export function tokenScopesSatisfied(cached: Record<string, unknown>, scopes: string[]): boolean {
  const raw = cached.scope ?? cached.scopes;
  const grantedList = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? raw.split(/\s+/) : [];
  if (!grantedList.length) return true;
  const granted = new Set(grantedList);
  return scopes.every((s) => granted.has(s));
}
