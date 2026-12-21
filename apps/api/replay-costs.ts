// Offline only. Emit aggregate decisions, never bursts or contributor IDs.
import { readFileSync } from "node:fs";
import { Schema } from "effect";
import {
  blendTokenPrices,
  detectNerfShift,
  reporterWeights,
  resolveTokenPrices,
  StoredBurst,
} from "@quotanerf/shared";
import { accountOwners, countAccountsOnce } from "./src/services/account-tags.ts";
import { eligibleReports, votingReports } from "./src/services/aggregator.ts";
import { COST_CLOSE_GRACE_HOURS, costCloseDay, costSeries, group } from "./src/services/model-costs.ts";
import { end, history } from "./test/cost-fixture.ts";

function compare(input: readonly StoredBurst[], now: string) {
  const cutoff = Date.parse(now);
  const since = (hours: number) => cutoff - hours * 3600000;
  const visible = input.filter(
    (b) =>
      Date.parse(b.received_at) <= cutoff &&
      Date.parse(b.bucket_utc) >= since(720) &&
      Date.parse(b.bucket_utc) < cutoff,
  );
  const owners = accountOwners(
    visible
      .filter((b): b is StoredBurst & { readonly account_tag: string } => b.account_tag !== undefined)
      .map((b) => ({ account_tag: b.account_tag, contributor_hash: b.contributor_hash, first_seen: b.received_at })),
  );
  const known = countAccountsOnce(visible, owners);
  const groups = group(known, (b) => b.provider + "|" + b.window_type);
  for (const rows of groups.values()) {
    const slices = group(rows, (b) => b.plan_tier);
    const series = costSeries([...slices.values()], now, resolveTokenPrices, eligibleReports);
    for (const [planTier, slice] of slices) {
      const { provider, window_type: windowType } = slice[0]!;
      const weights = reporterWeights(slice, now);
      const priced = eligibleReports(slice, now).flatMap((b) => {
        const rates = b.models?.length
          ? blendTokenPrices(b.models, (m) => resolveTokenPrices(provider, m))
          : resolveTokenPrices(provider, b.model);
        return rates ? [{ ...b, rates }] : [];
      });
      const votes = votingReports(priced, weights, provider);
      const old = detectNerfShift({
        provider,
        planTier,
        windowType,
        weights,
        nowIso: now,
        baselineBursts: votes.filter(
          (b) => Date.parse(b.bucket_utc) >= since(168) && Date.parse(b.bucket_utc) < since(6),
        ),
        recentBursts: votes.filter((b) => Date.parse(b.bucket_utc) >= since(6)),
      });
      const latestDay = new Date(Date.parse(costCloseDay(now) + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);
      const latest = series.find((p) => p.plan_tier === planTier && p.day === latestDay);
      console.log(
        JSON.stringify({
          now,
          provider,
          windowType,
          planTier,
          legacy: old?.severity ?? null,
          shadow: latest?.shadow_alerts ?? null,
          background: latest?.changes?.background_share ?? null,
        }),
      );
    }
  }
}

const file = process.argv[2];
if (!file) {
  for (const n of [0, 6, 20]) {
    console.log("Synthetic shifted contributors", n, "of 20");
    compare(history(n), end);
  }
} else {
  const rows = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(StoredBurst)))(
    readFileSync(file, "utf8"),
  );
  if (rows._tag === "None") throw new Error("Expected an array of sanitized StoredBurst records");
  const dates = [...new Set(rows.value.map((b) => b.bucket_utc.slice(0, 10)))].sort();
  for (const day of dates) {
    compare(rows.value, new Date(Date.parse(day) + (24 + COST_CLOSE_GRACE_HOURS) * 3600000).toISOString());
  }
}
