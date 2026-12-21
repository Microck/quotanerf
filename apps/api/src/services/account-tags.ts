import { Effect } from "effect";
import { formatUtcIso, type StoredBurst } from "@quotanerf/shared";
import { BurstStore, type AccountTagMember, type AccountTagWindow } from "./storage.ts";

const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;
/** Late uploads can still arrive this long after the window resets. */
export const ACCOUNT_TAG_GRACE_MS = 48 * HOUR_MS;

/**
 * The installation that represents each account: the one the server saw first. A new
 * machine never takes over an account's history, and the choice stays stable as
 * machines come and go.
 */
export function accountOwners(members: ReadonlyArray<AccountTagMember>): Map<string, string> {
  const oldest = new Map<string, AccountTagMember>();
  for (const m of members) {
    const prev = oldest.get(m.account_tag);
    if (
      prev === undefined ||
      m.first_seen < prev.first_seen ||
      (m.first_seen === prev.first_seen && m.contributor_hash < prev.contributor_hash)
    ) {
      oldest.set(m.account_tag, m);
    }
  }
  return new Map([...oldest].map(([tag, m]) => [tag, m.contributor_hash]));
}

/**
 * Count installations that share an account tag as one installation, the account's owner,
 * in estimates, weights and votes. This is the same reassignment the retention job later
 * stores permanently, so results do not change when the tag is deleted.
 */
export function countAccountsOnce<T extends StoredBurst>(rows: ReadonlyArray<T>, owners: ReadonlyMap<string, string>): T[] {
  return rows.map((row) => {
    const owner = row.account_tag === undefined ? undefined : owners.get(row.account_tag);
    return owner === undefined || owner === row.contributor_hash ? row : { ...row, contributor_hash: owner };
  });
}

export const loadAccountOwners = Effect.fn("AccountTags.loadOwners")(function* () {
  const store = yield* BurstStore;
  return accountOwners(yield* store.accountTagMembers());
});

/**
 * When a tag may be deleted: 48 hours after its weekly window resets. Reports store the
 * weekly reset floored to the hour, so the bucket's end is used. Without a weekly report
 * the reset is unknown, but a window is 7 days long and the tag's first report lies inside
 * it, so the reset is at most 7 days after that report.
 */
export function accountTagExpiryMs(window: AccountTagWindow): number {
  const latestPossibleReset = Date.parse(window.first_start_ts) + WEEK_MS;
  const knownReset = window.weekly_reset === null ? Number.NaN : Date.parse(window.weekly_reset) + HOUR_MS;
  const reset = Number.isNaN(knownReset) ? latestPossibleReset : Math.min(knownReset, latestPossibleReset);
  return reset + ACCOUNT_TAG_GRACE_MS;
}

/**
 * Hourly retention: once an account's weekly window has reset and the grace period has
 * passed, store that week's reports under the account's oldest installation and delete
 * the tag. Nothing replaces it.
 */
export const runAccountTagRetention = Effect.fn("AccountTags.retention")(function* (nowIso?: string) {
  const store = yield* BurstStore;
  const retiredAt = nowIso ?? formatUtcIso();
  const now = Date.parse(retiredAt);
  const expired = (yield* store.accountTagWindows()).filter((w) => accountTagExpiryMs(w) <= now);
  if (expired.length === 0) return 0;
  const owners = accountOwners(yield* store.accountTagMembers());
  for (const window of expired) {
    const owner = owners.get(window.account_tag);
    if (owner !== undefined) yield* store.retireAccountTag(window.account_tag, owner, retiredAt);
  }
  return expired.length;
});
