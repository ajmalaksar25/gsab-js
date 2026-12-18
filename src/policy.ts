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

/** Guardrails for one SheetManager. */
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
    } catch {}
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

  /** Parse Python's snake_case JSON profile; unknown keys are ignored. */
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
    const field = <T>(snake: string, camel: string, convert: (v: unknown) => T): T | undefined => {
      const value = data[snake] !== undefined ? data[snake] : data[camel];
      return value === undefined ? undefined : convert(value);
    };
    return new AccessPolicy({
      readOnly: field("read_only", "readOnly", Boolean),
      allowedSheets: field("allowed_sheets", "allowedSheets", (v) => v as string[] | null),
      allowShare: field("allow_share", "allowShare", Boolean),
      defaultShareRole: field("default_share_role", "defaultShareRole", String),
      maxShareRole: field("max_share_role", "maxShareRole", String),
      confirmDestructive: field("confirm_destructive", "confirmDestructive", Boolean),
    });
  }
}

export function normalizeAccessPolicy(policy?: AccessPolicy | AccessPolicyOptions | null): AccessPolicy | undefined {
  if (policy == null) return undefined;
  return policy instanceof AccessPolicy ? policy : new AccessPolicy(policy);
}
