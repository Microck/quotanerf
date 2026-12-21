import { createHash } from "node:crypto";
import type { Provider } from "@quotanerf/shared";

// Keep in sync with accountTag in runner/account_tag.go; test/account-tag.json checks both.
const DOMAIN = "quotanerf/account-tag/v1";

/**
 * The account tag links machines that use the same account during one weekly window.
 * It is SHA-256 over a fixed domain string, the provider, the weekly (7d) reset time
 * floored to the UTC hour, and the user identifier, separated by NUL bytes. The reset
 * makes it rotate every week, and a report never spans a reset, so overlapping reports
 * of one account always share a tag. Every report of the account, 5h ones included,
 * uses the weekly reset, so there is one tag per account and week.
 *
 * Only the tag leaves this function. Callers must not store or upload the identifier.
 * Returns undefined when any input is missing, so no tag is better than a wrong one.
 */
export function accountTag(
  provider: Provider,
  weeklyResetIso: string | undefined,
  identifier: ReadonlyArray<string | null | undefined>,
): string | undefined {
  const resetMs = Date.parse(weeklyResetIso ?? "");
  if (!Number.isFinite(resetMs) || resetMs <= 0 || identifier.length === 0) return undefined;
  const parts: Array<string> = [];
  for (const raw of identifier) {
    const part = raw?.trim();
    if (!part || part.includes("\0")) return undefined;
    parts.push(part);
  }
  const hour = new Date(Math.floor(resetMs / 3_600_000) * 3_600_000).toISOString().replace(".000Z", "Z");
  return createHash("sha256").update([DOMAIN, provider, hour, ...parts].join("\0")).digest("hex");
}

/** Emails are compared case-insensitively. Opaque IDs are used as printed. */
export function normalizeEmail(raw: string | null | undefined): string | undefined {
  const email = raw?.trim().toLowerCase();
  return email && email.includes("@") ? email : undefined;
}

/**
 * Claude identity from `claude auth status --json`. Individual plans use the organization
 * ID alone. A Team (or any other shared) organization has one ID for every member, so the
 * member's email is added to keep colleagues apart.
 */
export function claudeAccountIdentifier(
  subscription: string | null | undefined,
  orgId: string | null | undefined,
  email: string | null | undefined,
): ReadonlyArray<string | undefined> {
  const individual = ["pro", "max", "ultra"].includes(subscription?.trim().toLowerCase() ?? "");
  return individual ? [orgId ?? undefined] : [orgId ?? undefined, normalizeEmail(email)];
}
