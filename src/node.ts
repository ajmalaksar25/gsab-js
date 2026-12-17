/** Node authentication — loopback OAuth via the optional `@google-cloud/local-auth` /
 *  `google-auth-library` pair (parity with the Python `gsab auth login`). Node-only;
 *  exported as the `gsab-js/node` subpath so browser and Edge bundles never pull in Node
 *  builtins. Server/Edge auth (`refreshTokenAuth`, `serviceAccountAuth`) is zero-dependency
 *  and is re-exported here for convenience.
 *
 *  On your machine (opens a browser once, then reuses the cached token):
 *
 *      import { connect } from "gsab-js";
 *      import { loopbackAuth } from "gsab-js/node";
 *      const db = connect({ url, auth: await loopbackAuth() }).sheet(schema);
 *      await db.insert({ id: 1, name: "Ada" });
 *
 *  On a server (Vercel / serverless / CI — no browser, no filesystem cache): print your
 *  credentials once with `deployEnv()`, set `GSAB_CREDENTIALS` as an env var, and use
 *  `refreshTokenAuth()`:
 *
 *      node --input-type=module -e "console.log(await (await import('gsab-js/node')).deployEnv())"
 *      // → { GSAB_CREDENTIALS }
 *
 *      const db = connect({ spreadsheetId, auth: refreshTokenAuth() }).sheet(schema); */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { packCredentials, refreshTokenAuth } from "./auth";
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
  /** OAuth Desktop client-secrets JSON. Defaults to the one the gsab Python CLI installed. */
  clientSecretPath?: string;
  /** Where to cache the refresh token. Defaults to the gsab config dir. */
  tokenPath?: string;
  /** OAuth scopes. Defaults to the friction-free `drive.file` (only sheets gsab creates). */
  scopes?: string[];
}

/** The gsab config dir the Python CLI uses (platformdirs user-data dir), so the JS client
 *  reuses the same bundled OAuth client instead of needing its own. */
export function gsabConfigDir(): string {
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "gsab", "gsab");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "gsab");
  }
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "gsab");
}

function readInstalledClient(path: string): { client_id: string; client_secret: string } {
  let raw: { installed?: Record<string, string>; web?: Record<string, string> };
  try {
    // Strip a UTF-8 BOM (a recurring gsab onboarding bug) before parsing.
    raw = JSON.parse(readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new AuthError(
      `${path} is not valid JSON (${(e as Error).message}). Reinstall the gsab Python CLI and run ` +
        "`gsab auth login`, or pass a valid { clientSecretPath }.",
    );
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

/** Sign in with Google via the loopback flow and return reusable `Credentials`.
 *
 *  Reuses the bundled OAuth client the Python CLI installed (so no Cloud project is needed)
 *  and caches the refresh token, so only the first call opens a browser. The Google auth
 *  libraries are optional dependencies and are imported lazily only when this function is
 *  called — browser and Edge users can install gsab-js with zero optional dependencies. */
export async function loopbackAuth(opts: LoopbackOptions = {}): Promise<Credentials> {
  const clientSecretPath = opts.clientSecretPath ?? join(gsabConfigDir(), "client_secret.json");
  const tokenPath = opts.tokenPath ?? join(gsabConfigDir(), "token-js.json");
  const scopes = opts.scopes ?? [DRIVE_FILE];

  if (!existsSync(clientSecretPath)) {
    throw new AuthError(
      `No OAuth client secrets found at ${clientSecretPath}. Install the gsab Python CLI ` +
        "(pip install gsab) and run `gsab auth login` once, or pass { clientSecretPath }.",
    );
  }
  const { client_id, client_secret } = readInstalledClient(clientSecretPath);
  const { authenticate, OAuth2Client } = await loadLoopbackDeps();

  let client: import("google-auth-library").OAuth2Client;
  const cached = readToken(tokenPath);
  if (cached?.refresh_token && tokenScopesSatisfied(cached, scopes)) {
    client = new OAuth2Client({ clientId: client_id, clientSecret: client_secret });
    client.setCredentials(cached);
  } else {
    // A cached token with narrower scopes than requested can't satisfy this auth — re-consent.
    // local-auth bundles its own google-auth-library copy, so cast through unknown.
    client = (await authenticate({ scopes, keyfilePath: clientSecretPath })) as unknown as import(
      "google-auth-library"
    ).OAuth2Client;
    if (client.credentials?.refresh_token) {
      writeToken(tokenPath, client.credentials as Record<string, unknown>);
    }
  }
  // Persist rotated tokens (Google may hand back a new refresh token). A filesystem failure
  // must not crash the process from inside the event emitter — the session token still works.
  client.on("tokens", (t) => {
    try {
      writeToken(tokenPath, { ...(readToken(tokenPath) ?? {}), ...t } as Record<string, unknown>);
    } catch {
      // Non-fatal: the in-memory credentials remain valid for this process.
    }
  });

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
        // A revoked/expired refresh token surfaces as a raw google-auth error — map it to
        // AuthError, matching the 401 REST path and the "errors are first-class" contract.
        throw new AuthError(
          `Google sign-in expired or was revoked (${(e as Error).message}). Run the loopback ` +
            `login again to re-consent (delete ${tokenPath} or call loopbackAuth()).`,
        );
      }
    },
  };
}

/** Sign in locally (via {@link loopbackAuth}, cached after the first run) and return what a
 *  deployed server needs for {@link refreshTokenAuth}, keyed by env-var name. By default one
 *  value: `{ GSAB_CREDENTIALS }` — a packed base64url JSON credential to set on the host.
 *  Pass `{ split: true }` for the three-variable form. Treat the output as secrets. */
export async function deployEnv(
  opts: LoopbackOptions & { split?: boolean } = {},
): Promise<Record<string, string>> {
  await loopbackAuth(opts); // guarantees a cached refresh token (may open a browser once)
  const clientSecretPath = opts.clientSecretPath ?? join(gsabConfigDir(), "client_secret.json");
  const tokenPath = opts.tokenPath ?? join(gsabConfigDir(), "token-js.json");
  const { client_id, client_secret } = readInstalledClient(clientSecretPath);
  const refresh = readToken(tokenPath)?.refresh_token;
  if (typeof refresh !== "string" || !refresh) {
    throw new AuthError(
      `Signed in, but no refresh token was cached at ${tokenPath}. Delete that file and run ` +
        "`npx gsab-js env` again to force a fresh consent.",
    );
  }
  if (opts.split) {
    return {
      GSAB_CLIENT_ID: client_id,
      GSAB_CLIENT_SECRET: client_secret,
      GSAB_REFRESH_TOKEN: refresh,
    };
  }
  return {
    GSAB_CREDENTIALS: packCredentials({ client_id, client_secret, refresh_token: refresh }),
  };
}

/** Load an AccessPolicy JSON profile (the same snake_case file Python gsab writes). */
export function loadAccessPolicy(path: string): AccessPolicy {
  return AccessPolicy.fromJSON(readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
}

/** Save an AccessPolicy as a JSON profile shared across gsab-js, Python gsab, MCP and TUI.
 *  The in-memory onActivity hook is deliberately not serialized. */
export function saveAccessPolicy(policy: AccessPolicy, path: string): void {
  writeFileSync(path, JSON.stringify(policy.toJSON(), null, 2), "utf-8");
}
