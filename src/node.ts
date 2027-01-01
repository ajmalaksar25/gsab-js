import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { packCredentials } from "./auth";
import type { Credentials } from "./connection";
import { AuthError } from "./errors";
import { readToken, tokenScopesSatisfied, writeToken } from "./token-store";
import { AccessPolicy } from "./policy";

export { gisAuth, refreshTokenAuth, serviceAccountAuth } from "./auth";
export { AccessPolicy } from "./policy";
export type { AccessPolicyOptions, AccessPolicyJSON } from "./policy";
export type {
  GisAuthOptions,
  GisTokenClient,
  GisTokenResponse,
  RefreshTokenOptions,
  ServiceAccountAuthOptions,
  ServiceAccountKey,
} from "./auth";

const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";
/** DIY: read/write ALL of the user's sheets (broader, sensitive scope). */
export const FULL_SCOPES: string[] = [
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/drive.file",
];

export interface LoopbackOptions {
  /** JSON file of a Google OAuth client of type Desktop app. Defaults to `client_secret.json` in the
   *  gsab config folder, else the `bundled_client.json` that `gsab auth login` (Python) saves there. */
  clientSecretPath?: string;
  /** Where to cache the refresh token. Defaults to the gsab config dir. */
  tokenPath?: string;
  /** OAuth scopes. Defaults to the friction-free `drive.file` (only sheets gsab creates). */
  scopes?: string[];
}

/** The folder that holds the cached sign-in token, and is searched first for an OAuth client. */
export function gsabConfigDir(): string {
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "gsab", "gsab");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "gsab");
  }
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "gsab");
}

/** Where the Python CLI keeps its files: `user_config_dir("gsab")` of its platformdirs package. */
function pythonConfigDir(): string {
  if (process.platform === "win32") return gsabConfigDir();
  if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, "gsab");
  return process.platform === "darwin" ? gsabConfigDir() : join(homedir(), ".config", "gsab");
}

const CLIENT_HELP =
  "Upgrade the gsab Python CLI (pip install --upgrade gsab) and run `gsab auth login` once, or pass " +
  "{ clientSecretPath } with a Google OAuth client of type Desktop app.";

function findClientSecrets(explicitPath?: string): string {
  const dirs = [...new Set([gsabConfigDir(), pythonConfigDir()])];
  const candidates = explicitPath
    ? [explicitPath]
    : ["client_secret.json", "bundled_client.json"].flatMap((file) => dirs.map((dir) => join(dir, file)));
  const found = candidates.find((path) => existsSync(path));
  if (found) return found;
  throw new AuthError(`No OAuth client secrets found ${explicitPath ? `at ${explicitPath}` : `in ${dirs.join(" or ")}`}. ${CLIENT_HELP}`);
}

function readFileWithoutBom(path: string): string {
  return readFileSync(path, "utf-8").replace(/^\uFEFF/, "");
}

type InstalledClient = { client_id: string; client_secret: string };

function readInstalledClient(path: string): InstalledClient {
  let raw: { installed?: Record<string, string>; web?: Record<string, string> };
  try {
    raw = JSON.parse(readFileWithoutBom(path));
  } catch (e) {
    throw new AuthError(`${path} is not valid JSON (${(e as Error).message}). ${CLIENT_HELP}`);
  }
  const c = raw.installed || raw.web;
  if (!c?.client_id || !c?.client_secret) {
    throw new AuthError(`${path} is not a valid OAuth Desktop client (missing installed/web keys).`);
  }
  return { client_id: c.client_id, client_secret: c.client_secret };
}

async function loadLoopbackDeps(): Promise<{
  authenticate: typeof import("@google-cloud/local-auth").authenticate;
  OAuth2Client: typeof import("google-auth-library").OAuth2Client;
}> {
  try {
    const [localAuth, googleAuth] = await Promise.all([
      import("@google-cloud/local-auth"),
      import("google-auth-library"),
    ]);
    return { authenticate: localAuth.authenticate, OAuth2Client: googleAuth.OAuth2Client };
  } catch (e) {
    throw new AuthError(
      "loopbackAuth() needs the optional dependencies `@google-cloud/local-auth` and " +
        "`google-auth-library`. Install them (or install gsab-js without --omit=optional). " +
        "Server and Edge runtimes don't need them — use zero-dependency refreshTokenAuth() " +
        "or serviceAccountAuth() instead.",
      { cause: e },
    );
  }
}

type OAuth2Client = import("google-auth-library").OAuth2Client;

async function signInLoopback(
  opts: LoopbackOptions,
): Promise<{ client: OAuth2Client; installed: InstalledClient; tokenPath: string }> {
  const tokenPath = opts.tokenPath ?? join(gsabConfigDir(), "token-js.json");
  const scopes = opts.scopes ?? [DRIVE_FILE];

  const clientSecretPath = findClientSecrets(opts.clientSecretPath);
  const installed = readInstalledClient(clientSecretPath);
  const { authenticate, OAuth2Client } = await loadLoopbackDeps();

  let client: OAuth2Client;
  const cached = readToken(tokenPath);
  if (cached?.refresh_token && tokenScopesSatisfied(cached, scopes)) {
    client = new OAuth2Client({ clientId: installed.client_id, clientSecret: installed.client_secret });
    client.setCredentials(cached);
  } else {
    // local-auth bundles its own google-auth-library copy, so cast through unknown.
    try {
      client = (await authenticate({ scopes, keyfilePath: clientSecretPath })) as unknown as OAuth2Client;
    } catch (e) {
      const { message } = e as Error;
      throw new AuthError(
        message === "access_denied"
          ? "Google sign-in was cancelled in the browser. Nothing was saved."
          : `Google sign-in failed: ${message}`,
        { cause: e },
      );
    }
    if (client.credentials?.refresh_token) {
      writeToken(tokenPath, client.credentials as Record<string, unknown>);
    }
  }
  client.on("tokens", (t) => {
    try {
      writeToken(tokenPath, { ...(readToken(tokenPath) ?? {}), ...t } as Record<string, unknown>);
    } catch {}
  });
  return { client, installed, tokenPath };
}

/** Sign in with Google loopback OAuth, cache the refresh token, and lazily load the optional auth deps. */
export async function loopbackAuth(opts: LoopbackOptions = {}): Promise<Credentials> {
  const { client, tokenPath } = await signInLoopback(opts);
  return {
    invalidate(): void {
      // google-auth-library refreshes once access_token is absent or expiring.
      client.credentials.access_token = null;
      client.credentials.expiry_date = 0;
    },
    async getToken(): Promise<string | null> {
      try {
        const { token } = await client.getAccessToken();
        return token ?? null;
      } catch (e) {
        throw new AuthError(
          `Google sign-in expired or was revoked (${(e as Error).message}). Run the loopback ` +
            `login again to re-consent (delete ${tokenPath} or call loopbackAuth()).`,
        );
      }
    },
  };
}

/** Return deploy credentials as one packed GSAB_CREDENTIALS value or, with split, the env trio. */
export async function deployEnv(
  opts: LoopbackOptions & { split?: boolean } = {},
): Promise<Record<string, string>> {
  const { installed, tokenPath } = await signInLoopback(opts);
  const refresh = readToken(tokenPath)?.refresh_token;
  if (typeof refresh !== "string" || !refresh) {
    throw new AuthError(
      `Signed in, but no refresh token was cached at ${tokenPath}. Delete that file and run ` +
        "`npx gsab-js env` again to force a fresh consent.",
    );
  }
  if (opts.split) {
    return {
      GSAB_CLIENT_ID: installed.client_id,
      GSAB_CLIENT_SECRET: installed.client_secret,
      GSAB_REFRESH_TOKEN: refresh,
    };
  }
  return { GSAB_CREDENTIALS: packCredentials({ ...installed, refresh_token: refresh }) };
}

/** Load an AccessPolicy JSON profile (the same snake_case file Python gsab writes). */
export function loadAccessPolicy(path: string): AccessPolicy {
  return AccessPolicy.fromJSON(readFileWithoutBom(path));
}

/** Save an AccessPolicy JSON profile; the in-memory activity hook is not serialized. */
export function saveAccessPolicy(policy: AccessPolicy, path: string): void {
  writeFileSync(path, JSON.stringify(policy.toJSON(), null, 2), "utf-8");
}
