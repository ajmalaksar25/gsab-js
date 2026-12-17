/** Zero-dependency authentication for Edge runtimes, browsers, servers, and Node.
 *
 *  Everything in this module uses only Web standards (`fetch`, `crypto.subtle`, `atob`) —
 *  no Node builtins and no npm auth dependencies — so it runs on Cloudflare Workers,
 *  Vercel Edge, Deno Deploy, Bun, and Node ≥18. */
import type { Credentials } from "./connection";
import { AuthError } from "./errors";

const TOKEN_URI = "https://oauth2.googleapis.com/token";
const JWT_GRANT = "urn:ietf:params:oauth:grant-type-jwt-bearer";
const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const EXPIRY_MARGIN_MS = 60_000;

function env(name: string): string | undefined {
  // process is absent on Edge runtimes; never reference it without this guard.
  return typeof process !== "undefined" ? process.env?.[name] : undefined;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  const g = globalThis as Record<string, any>;
  if (typeof g.Buffer !== "undefined") return g.Buffer.from(bytes).toString("base64url");
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const g = globalThis as Record<string, any>;
  if (typeof g.Buffer !== "undefined") return new Uint8Array(g.Buffer.from(padded, "base64"));
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function utf8ToBase64Url(value: string): string {
  return bytesToBase64Url(new TextEncoder().encode(value));
}

function base64UrlToUtf8(value: string): string {
  return new TextDecoder().decode(base64UrlToBytes(value));
}

export function packCredentials(c: PackedCredentials): string {
  return utf8ToBase64Url(JSON.stringify(c));
}

type PackedCredentials = { client_id: string; client_secret: string; refresh_token: string };

function unpackCredentials(blob: string): PackedCredentials {
  try {
    const c = JSON.parse(base64UrlToUtf8(blob.trim()));
    if (c.client_id && c.client_secret && c.refresh_token) return c;
  } catch {
    /* fall through to the error below */
  }
  throw new AuthError(
    "GSAB_CREDENTIALS is set but isn't a valid gsab credential value (it may be truncated or " +
      "hand-edited). Re-run `npx gsab-js env` on your own machine and paste the fresh value.",
  );
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number | string;
  error?: string;
  error_description?: string;
}

async function postTokenRequest(params: Record<string, string>, what: string): Promise<{
  token: string;
  expiresAt: number;
}> {
  let resp: Response;
  try {
    resp = await fetch(TOKEN_URI, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
  } catch (e) {
    throw new AuthError(`Network error while refreshing Google credentials (${(e as Error).message}).`, {
      cause: e,
    });
  }
  let body: TokenResponse = {};
  try {
    body = (await resp.json()) as TokenResponse;
  } catch {
    // A non-JSON error page is still reported usefully below.
  }
  if (!resp.ok || !body.access_token) {
    const detail = body.error_description || body.error || resp.statusText || "no access token returned";
    throw new AuthError(
      `Google ${what} failed (${detail}). Check the credentials, scopes, and whether the grant was revoked.`,
    );
  }
  const expiresIn = Number(body.expires_in ?? 3600);
  return {
    token: body.access_token,
    expiresAt: Date.now() + (Number.isFinite(expiresIn) ? expiresIn : 3600) * 1000,
  };
}

/** Shared expiry-aware token cache with single-flight refresh coalescing. `invalidate()`
 *  also invalidates a refresh currently in flight (so its result is not cached). */
class TokenCache {
  private token: string | null = null;
  private expiresAt = 0;
  private inflight?: Promise<string>;
  private generation = 0;
  private margin: number;
  private refreshOnce: () => Promise<{ token: string; expiresAt: number }>;

  constructor(refreshOnce: () => Promise<{ token: string; expiresAt: number }>, marginMs = EXPIRY_MARGIN_MS) {
    this.refreshOnce = refreshOnce;
    this.margin = marginMs;
  }

  valid(): boolean {
    return this.token !== null && Date.now() < this.expiresAt - this.margin;
  }

  async get(): Promise<string> {
    if (this.valid()) return this.token!;
    return (this.inflight ??= this.refresh().finally(() => (this.inflight = undefined)));
  }

  private async refresh(): Promise<string> {
    const generation = this.generation;
    const next = await this.refreshOnce();
    if (generation === this.generation) {
      this.token = next.token;
      this.expiresAt = next.expiresAt;
    }
    return next.token;
  }

  invalidate(): void {
    this.generation += 1;
    this.token = null;
    this.expiresAt = 0;
  }
}

export interface RefreshTokenOptions {
  /** Default: process.env.GSAB_CLIENT_ID (when a process exists). */
  clientId?: string;
  /** Default: process.env.GSAB_CLIENT_SECRET (when a process exists). */
  clientSecret?: string;
  /** Default: process.env.GSAB_REFRESH_TOKEN (when a process exists). */
  refreshToken?: string;
  /** A single packed credential from `npx gsab-js env`. Default: process.env.GSAB_CREDENTIALS. */
  credentials?: string;
}

/** Credentials from a long-lived OAuth refresh token — for servers and Edge runtimes where
 *  a browser sign-in isn't possible. Reads the single GSAB_CREDENTIALS env var (printed by
 *  `npx gsab-js env`), or the GSAB_CLIENT_ID / GSAB_CLIENT_SECRET / GSAB_REFRESH_TOKEN trio,
 *  unless values are passed explicitly. Pure Web `fetch` — no Node builtins or dependencies.
 *  Synchronous — safe at module scope. */
export function refreshTokenAuth(opts: RefreshTokenOptions = {}): Credentials {
  let clientId = opts.clientId ?? env("GSAB_CLIENT_ID");
  let clientSecret = opts.clientSecret ?? env("GSAB_CLIENT_SECRET");
  let refreshToken = opts.refreshToken ?? env("GSAB_REFRESH_TOKEN");
  const packed = opts.credentials ?? env("GSAB_CREDENTIALS");
  // Never MIX the packed credential with split vars (a stale GSAB_CLIENT_ID paired with the
  // packed secret fails in confusing ways). Explicit split options win; otherwise a complete
  // packed credential is used whole, or the split trio is used whole.
  const anyExplicitSplit =
    opts.clientId !== undefined || opts.clientSecret !== undefined || opts.refreshToken !== undefined;
  if (packed && !anyExplicitSplit) {
    const c = unpackCredentials(packed);
    clientId = c.client_id;
    clientSecret = c.client_secret;
    refreshToken = c.refresh_token;
  }
  if (!clientId || !clientSecret || !refreshToken) {
    const missing = [
      !clientId && "GSAB_CLIENT_ID",
      !clientSecret && "GSAB_CLIENT_SECRET",
      !refreshToken && "GSAB_REFRESH_TOKEN",
    ].filter(Boolean);
    throw new AuthError(
      missing.length < 3
        ? `Almost configured — ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} ` +
          "missing (the other credential vars are set). Re-run `npx gsab-js env --split` and " +
          "set the full set, or use the single GSAB_CREDENTIALS value instead."
        : "No deploy credentials found. Run `npx gsab-js env` on your own machine and set the " +
          "printed GSAB_CREDENTIALS env var on your host (Vercel/CI). Local scripts don't " +
          "need this — loopbackAuth() signs in by itself.",
    );
  }

  const cache = new TokenCache(() =>
    postTokenRequest(
      {
        client_id: clientId!,
        client_secret: clientSecret!,
        refresh_token: refreshToken!,
        grant_type: "refresh_token",
      },
      "token refresh",
    ),
  );
  return {
    getToken: () => cache.get(),
    invalidate: () => cache.invalidate(),
  };
}

export interface ServiceAccountKey {
  client_email: string;
  /** PEM-encoded PKCS#8 private key (`-----BEGIN PRIVATE KEY-----`). */
  private_key: string;
  token_uri?: string;
  [key: string]: unknown;
}

export interface ServiceAccountAuthOptions {
  /** A service-account key object or JSON string. Defaults to GSAB_SERVICE_ACCOUNT_JSON. */
  key?: ServiceAccountKey | string;
  /** Alias for `key`. */
  serviceAccount?: ServiceAccountKey | string;
  /** OAuth scopes. Defaults to the Sheets scope. */
  scopes?: string[] | string;
}

function parseServiceAccountKey(input: ServiceAccountKey | string | undefined): ServiceAccountKey {
  if (!input) {
    throw new AuthError(
      "No service-account key found. Pass { key } to serviceAccountAuth() or set GSAB_SERVICE_ACCOUNT_JSON.",
    );
  }
  let key: ServiceAccountKey;
  try {
    key = typeof input === "string" ? JSON.parse(input) : input;
  } catch (e) {
    throw new AuthError(`The service-account JSON is invalid (${(e as Error).message}).`);
  }
  if (!key?.client_email || !key?.private_key) {
    throw new AuthError("The service-account key must contain client_email and private_key.");
  }
  // Some secret stores preserve the PEM's escaped \n sequences literally.
  return { ...key, private_key: key.private_key.replace(/\\n/g, "\n") };
}

function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN (?:RSA )?PRIVATE KEY-----/g, "")
    .replace(/-----END (?:RSA )?PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  if (!body) throw new AuthError("The service-account private_key is not a PEM private key.");
  return base64UrlToBytes(body.replace(/\+/g, "-").replace(/\//g, "_"));
}

async function getSubtle(): Promise<SubtleCrypto> {
  if (globalThis.crypto?.subtle) return globalThis.crypto.subtle;
  // Node 18 exposes Web Crypto via node:crypto rather than globalThis.crypto.
  // Keep the specifier dynamic so Edge bundlers never see a static node: import.
  if (typeof process !== "undefined" && process.versions?.node) {
    const specifier = ["node", "crypto"].join(":");
    const mod = (await import(/* @vite-ignore */ specifier)) as { webcrypto?: { subtle?: SubtleCrypto } };
    if (mod.webcrypto?.subtle) return mod.webcrypto.subtle;
  }
  throw new AuthError("Web Crypto (crypto.subtle) is unavailable in this runtime.");
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const subtle = await getSubtle();
  try {
    return await subtle.importKey(
      "pkcs8",
      pemToDer(pem) as BufferSource,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch (e) {
    throw new AuthError(
      `The service-account private_key could not be imported as a PKCS#8 RSA key (${(e as Error).message}).`,
      { cause: e },
    );
  }
}

/** Service-account credentials signed with Web Crypto RS256 JWTs and exchanged over Web
 *  `fetch` — zero Node builtins and zero npm dependencies, suitable for Edge runtimes.
 *  Access tokens are cached until 60 seconds before expiry and concurrent refreshes share
 *  one token request. */
export function serviceAccountAuth(opts: ServiceAccountAuthOptions = {}): Credentials {
  const keyInput = opts.key ?? opts.serviceAccount ?? env("GSAB_SERVICE_ACCOUNT_JSON");
  const key = parseServiceAccountKey(keyInput);
  const scopes = Array.isArray(opts.scopes) ? opts.scopes.join(" ") : opts.scopes || SHEETS_SCOPE;
  const tokenUri = key.token_uri || TOKEN_URI;
  let keyPromise: Promise<CryptoKey> | undefined;

  const cache = new TokenCache(async () => {
    keyPromise ??= importPrivateKey(key.private_key).catch((e) => {
      keyPromise = undefined; // a transient import failure must not poison later refreshes
      throw e;
    });
    const signingKey = await keyPromise;
    const now = Math.floor(Date.now() / 1000);
    const header = utf8ToBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = utf8ToBase64Url(
      JSON.stringify({
        iss: key.client_email,
        scope: scopes,
        aud: tokenUri,
        iat: now,
        exp: now + 3600,
      }),
    );
    const unsigned = `${header}.${claims}`;
    const subtle = await getSubtle();
    const signature = await subtle.sign(
      "RSASSA-PKCS1-v1_5",
      signingKey,
      new TextEncoder().encode(unsigned),
    );
    const assertion = `${unsigned}.${bytesToBase64Url(new Uint8Array(signature))}`;
    let resp: Response;
    try {
      resp = await fetch(tokenUri, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: JWT_GRANT, assertion }),
      });
    } catch (e) {
      throw new AuthError(`Network error while exchanging the service-account JWT (${(e as Error).message}).`, {
        cause: e,
      });
    }
    let body: TokenResponse = {};
    try {
      body = (await resp.json()) as TokenResponse;
    } catch {
      // Handled by the generic failure below.
    }
    if (!resp.ok || !body.access_token) {
      const detail = body.error_description || body.error || resp.statusText || "no access token returned";
      throw new AuthError(
        `Google service-account token exchange failed (${detail}). Check the key, service-account access, and scopes.`,
      );
    }
    const expiresIn = Number(body.expires_in ?? 3600);
    return {
      token: body.access_token,
      expiresAt: Date.now() + (Number.isFinite(expiresIn) ? expiresIn : 3600) * 1000,
    };
  });

  return {
    getToken: () => cache.get(),
    invalidate: () => cache.invalidate(),
  };
}

export interface GisTokenResponse {
  access_token?: string;
  expires_in?: number | string;
  error?: string;
  error_description?: string;
  [key: string]: unknown;
}

export interface GisErrorResponse {
  type?: string;
  message?: string;
}

/** The small surface of a Google Identity Services token client gsab needs. */
export interface GisTokenClient {
  callback?: (response: GisTokenResponse) => void;
  error_callback?: (error: GisErrorResponse) => void;
  requestAccessToken(overrides?: Record<string, unknown>): void;
}

export interface GisAuthOptions {
  /** An initialized GIS token client, or pass `clientId` + `scope` and gsab initializes one. */
  client?: GisTokenClient;
  clientId?: string;
  scope?: string | string[];
  /** A `google` object (useful in tests); defaults to globalThis.google. */
  google?: any;
  /** GIS prompt override used when requesting a token. */
  prompt?: string;
}

/** Browser Google Identity Services auth. Wraps a token client (or creates one from
 *  `clientId` + `scope` using global `google.accounts.oauth2.initTokenClient`), caches the
 *  access token until 60 seconds before expiry, and coalesces concurrent token requests.
 *  The first token request must normally happen in a user gesture, as required by GIS. */
export function gisAuth(opts: GisAuthOptions): Credentials {
  let activeErrorHandler: ((err: GisErrorResponse) => void) | undefined;
  let client = opts.client;
  if (!client) {
    const google = opts.google ?? (globalThis as any).google;
    const scope = Array.isArray(opts.scope) ? opts.scope.join(" ") : opts.scope;
    if (!opts.clientId || !scope || !google?.accounts?.oauth2?.initTokenClient) {
      throw new AuthError(
        "gisAuth needs an initialized token client, or clientId + scope with the Google Identity Services script loaded.",
      );
    }
    client = google.accounts.oauth2.initTokenClient({
      client_id: opts.clientId,
      scope,
      callback: () => {},
      error_callback: (err: GisErrorResponse) => activeErrorHandler?.(err),
    }) as GisTokenClient;
  }

  let token: string | null = null;
  let expiresAt = 0;
  let inflight: Promise<string> | undefined;
  let generation = 0;

  const requestToken = (): Promise<string> => {
    const gen = generation;
    inflight ??= new Promise<string>((resolve, reject) => {
      const failPopup = (err: GisErrorResponse) => {
        const detail = err?.message || err?.type || "sign-in popup closed";
        reject(new AuthError(`Google sign-in aborted (${detail}).`));
      };
      activeErrorHandler = failPopup;
      client!.error_callback = failPopup;
      client!.callback = (response) => {
        if (response.error || !response.access_token) {
          reject(
            new AuthError(
              `Google sign-in failed (${response.error_description || response.error || "no access token returned"}).`,
            ),
          );
          return;
        }
        const expiresIn = Number(response.expires_in ?? 3600);
        if (gen === generation) {
          token = response.access_token;
          expiresAt = Date.now() + (Number.isFinite(expiresIn) ? expiresIn : 3600) * 1000;
        }
        resolve(response.access_token);
      };
      try {
        client!.requestAccessToken({ prompt: token ? "" : (opts.prompt ?? "") });
      } catch (e) {
        reject(new AuthError(`Google sign-in could not start (${(e as Error).message}).`, { cause: e }));
      }
    }).finally(() => {
      activeErrorHandler = undefined;
      inflight = undefined;
    });
    return inflight;
  };

  return {
    getToken(): Promise<string> {
      if (token && Date.now() < expiresAt - EXPIRY_MARGIN_MS) return Promise.resolve(token);
      return requestToken();
    },
    invalidate(): void {
      generation += 1;
      token = null;
      expiresAt = 0;
    },
  };
}
