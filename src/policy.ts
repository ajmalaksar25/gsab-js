/** AccessPolicy — client-side guardrails for what a SheetManager may do.
 *
 *  This mirrors the Python gsab policy layer and shares its snake_case JSON profile
 *  format, so one profile can configure the Python library, MCP/TUI surfaces, and
 *  gsab-js. It is a guardrail for safety and visibility, not the security boundary:
 *  Google's OAuth scopes and file permissions remain authoritative. */
import { PolicyError, ValidationError } from "./errors";

export type CanonicalShareRole = "reader" | "commenter" | "writer";
export type ShareRoleInput = CanonicalShareRole | "viewer" | "view" | "comment" | "editor" | "edit" | (string & {});

export interface AccessPolicyOptions {
  /** Block every mutation (create/insert/update/upsert/delete/share/lifecycle ops). */
  readOnly?: boolean;
  /** Spreadsheet ids this policy may operate on; null/undefined means no extra restriction. */
  allowedSheets?: string[] | null;
  /** Whether public sharing is permitted at all. */
  allowShare?: boolean;
  /** Role used when share() is called without one. Aliases are canonicalized. */
  defaultShareRole?: ShareRoleInput;
  /** Highest role share() may grant. Aliases are canonicalized. */
  maxShareRole?: ShareRoleInput;
  /** Require { confirm: true } on destructive operations. */
  confirmDestructive?: boolean;
  /** Activity hook invoked after operations. Hook failures never break an operation. */
  onActivity?: (event: Record<string, unknown>) => void | Promise<void>;
}

export interface AccessPolicyJSON {
  read_only: boolean;
  allowed_sheets: string[] | null;
  allow_share: boolean;
  default_share_role: CanonicalShareRole;
  max_share_role: CanonicalShareRole;
  confirm_destructive: boolean;
}

const ROLE_RANK: Record<CanonicalShareRole, number> = { reader: 0, commenter: 1, writer: 2 };
const ROLE_ALIASES: Record<string, CanonicalShareRole> = {
  viewer: "reader",
  view: "reader",
  comment: "commenter",
  editor: "writer",
  edit: "writer",
};

function normRole(role: string): CanonicalShareRole {
  const lower = role.toLowerCase();
  const normalized = ROLE_ALIASES[lower] ?? lower;
  if (normalized !== "reader" && normalized !== "commenter" && normalized !== "writer") {
    throw new ValidationError(
      "share role must be one of reader, commenter or writer " +
        "('editor'/'viewer' are accepted as aliases).",
    );
  }
  return normalized;
}

function firstDefined<T>(...values: (T | undefined)[]): T | undefined {
  return values.find((v) => v !== undefined);
}

/** Guardrails for one SheetManager. Construct with camelCase JS options; use
 *  `AccessPolicy.fromJSON()` for the snake_case profile shared with Python. */
export class AccessPolicy {
  readOnly: boolean;
  allowedSheets: string[] | null;
  allowShare: boolean;
  defaultShareRole: CanonicalShareRole;
  maxShareRole: CanonicalShareRole;
  confirmDestructive: boolean;
  onActivity?: (event: Record<string, unknown>) => void | Promise<void>;

  constructor(opts: AccessPolicyOptions = {}) {
    this.readOnly = opts.readOnly ?? false;
    this.allowedSheets = opts.allowedSheets ?? null;
    this.allowShare = opts.allowShare ?? true;
    this.defaultShareRole = normRole(opts.defaultShareRole ?? "reader");
    this.maxShareRole = normRole(opts.maxShareRole ?? "writer");
    this.confirmDestructive = opts.confirmDestructive ?? false;
    this.onActivity = opts.onActivity;

    if (ROLE_RANK[this.defaultShareRole] > ROLE_RANK[this.maxShareRole]) {
      throw new ValidationError(
        `defaultShareRole '${this.defaultShareRole}' exceeds maxShareRole '${this.maxShareRole}'.`,
      );
    }
    if (
      this.allowedSheets !== null &&
      (!Array.isArray(this.allowedSheets) || this.allowedSheets.some((id) => typeof id !== "string"))
    ) {
      throw new ValidationError("allowedSheets must be null/undefined or an array of spreadsheet id strings.");
    }
  }

  /** Raise PolicyError when the policy is read-only. */
  ensureWritable(op: string): void {
    if (this.readOnly) {
      throw new PolicyError(`AccessPolicy is read-only — '${op}' is not allowed.`);
    }
  }

  /** Raise PolicyError when `sheetId` is outside an explicit allowlist. */
  ensureSheetAllowed(sheetId: string): void {
    if (this.allowedSheets !== null && !this.allowedSheets.includes(sheetId)) {
      throw new PolicyError(
        `Sheet ${sheetId} is not in this AccessPolicy's allowedSheets. ` +
          "Add it to allowedSheets to operate on it.",
      );
    }
  }

  /** Raise PolicyError when a destructive operation needs confirmation and didn't get it. */
  ensureDestructiveOk(op: string, confirm?: boolean): void {
    if (this.confirmDestructive && !confirm) {
      throw new PolicyError(
        `'${op}' is destructive and this AccessPolicy requires confirmation — ` +
          "pass { confirm: true } to proceed.",
      );
    }
  }

  /** Apply the sharing default, canonicalize aliases, and cap at maxShareRole. */
  resolveShareRole(role?: string | null): CanonicalShareRole {
    if (!this.allowShare) {
      throw new PolicyError("Sharing is disabled by this AccessPolicy (allowShare=false).");
    }
    const chosen = normRole(role || this.defaultShareRole);
    const cap = normRole(this.maxShareRole);
    if (ROLE_RANK[chosen] > ROLE_RANK[cap]) {
      throw new PolicyError(`share role '${chosen}' exceeds this AccessPolicy's maxShareRole '${cap}'.`);
    }
    return chosen;
  }

  /** Fire the activity hook for visibility. Hook sync exceptions and async rejections are swallowed. */
  emit(event: Record<string, unknown>): void {
    if (!this.onActivity) return;
    try {
      const result = this.onActivity(event);
      if (result && typeof (result as Promise<void>).catch === "function") {
        void (result as Promise<void>).catch(() => {});
      }
    } catch {
      // Visibility must never break the operation it observes.
    }
  }

  /** Exact snake_case JSON profile format used by Python gsab. The activity hook is not serialized. */
  toJSON(): AccessPolicyJSON {
    return {
      read_only: this.readOnly,
      allowed_sheets: this.allowedSheets,
      allow_share: this.allowShare,
      default_share_role: this.defaultShareRole,
      max_share_role: this.maxShareRole,
      confirm_destructive: this.confirmDestructive,
    };
  }

  /** Parse a JSON profile (object or text) in Python's snake_case format. Unknown keys are
   *  ignored; camelCase twins are accepted as a convenience, with snake_case taking precedence. */
  static fromJSON(raw: string | Record<string, unknown>): AccessPolicy {
    let data: Record<string, unknown>;
    if (typeof raw === "string") {
      try {
        data = JSON.parse(raw) as Record<string, unknown>;
      } catch (e) {
        throw new ValidationError(`AccessPolicy JSON is not valid JSON (${(e as Error).message}).`, { cause: e });
      }
    } else {
      data = raw;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new ValidationError("AccessPolicy JSON must be an object.");
    }
    const opts: AccessPolicyOptions = {};
    const readOnly = firstDefined(data.read_only, data.readOnly);
    if (readOnly !== undefined) opts.readOnly = Boolean(readOnly);
    const allowed = firstDefined(data.allowed_sheets, data.allowedSheets);
    if (allowed !== undefined) opts.allowedSheets = allowed as string[] | null;
    const allowShare = firstDefined(data.allow_share, data.allowShare);
    if (allowShare !== undefined) opts.allowShare = Boolean(allowShare);
    const defaultRole = firstDefined(data.default_share_role, data.defaultShareRole);
    if (defaultRole !== undefined) opts.defaultShareRole = String(defaultRole);
    const maxRole = firstDefined(data.max_share_role, data.maxShareRole);
    if (maxRole !== undefined) opts.maxShareRole = String(maxRole);
    const confirm = firstDefined(data.confirm_destructive, data.confirmDestructive);
    if (confirm !== undefined) opts.confirmDestructive = Boolean(confirm);
    return new AccessPolicy(opts);
  }
}

/** Normalize an AccessPolicy instance or camelCase options object. */
export function normalizeAccessPolicy(policy?: AccessPolicy | AccessPolicyOptions | null): AccessPolicy | undefined {
  if (policy == null) return undefined;
  return policy instanceof AccessPolicy ? policy : new AccessPolicy(policy);
}
