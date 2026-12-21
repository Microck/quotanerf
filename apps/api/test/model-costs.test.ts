import { describe, expect, it } from "vitest";
import { resolveTokenPrices, type StoredBurst } from "@quotanerf/shared";
import { accountOwners, countAccountsOnce } from "../src/services/account-tags.ts";
import { eligibleReports } from "../src/services/aggregator.ts";
import { costSeries } from "../src/services/model-costs.ts";

import { burst, history, end } from "./cost-fixture.ts";
const run = (...slices: StoredBurst[][]) => costSeries(slices, end, resolveTokenPrices, eligibleReports).at(-1)!;

describe("daily model costs", () => {
  it("learns non-list prices from mixed v2 equations across plans", () => {
    const rows = Array.from({ length: 60 }, (_, id) => {
      const x = id % 2 === 0 ? 0.98 : 0.02;
      const model = (name: string, n: number) => ({
        model: name,
        input_tokens: Math.round(n * 1e6),
        cached_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        turns: 1,
        reasoning_effort: "high" as const,
      });
      return {
        ...burst(1, id, 10 * x + 6 * (1 - x)),
        schema_version: 2 as const,
        model: "mixed",
        models: [model("gpt-5.3-codex", x), model("gpt-5.4-mini", 1 - x)],
      };
    });
    const other = rows.map((r) => ({ ...r, plan_tier: "pro_100" as const, delta_pct: r.delta_pct / 2 }));
    const series = costSeries([rows, other], end, resolveTokenPrices, eligibleReports);
    expect(series[0]!.costs[0]!.pct_per_1m).toBeCloseTo(10, 0);
    expect(series[0]!.costs[1]!.pct_per_1m).toBeCloseTo(6, 0);
    const codexRate = resolveTokenPrices("codex", "gpt-5.3-codex")!.inputPer1M;
    const miniRate = resolveTokenPrices("codex", "gpt-5.4-mini")!.inputPer1M;
    expect(series[0]!.costs[0]!.implied_window_usd).toBeCloseTo((100 * codexRate) / series[0]!.costs[0]!.pct_per_1m, 4);
    expect(series[0]!.costs[1]!.implied_window_usd).toBeCloseTo((100 * miniRate) / series[0]!.costs[1]!.pct_per_1m, 4);
    expect(series[1]!.costs[0]!.implied_window_usd! / series[0]!.costs[0]!.implied_window_usd!).toBeCloseTo(2, 1);
    expect(series[1]!.plan_multiplier / series[0]!.plan_multiplier).toBeCloseTo(0.5);
    expect(series[0]!.changes).toBeNull();
    expect(JSON.stringify(series)).not.toContain("private-");
  });
  it("separates input, cache, output and reasoning, with one-sided external usage", () => {
    const counts = [
      "delta_input_tokens",
      "delta_cached_tokens",
      "delta_cache_write_tokens",
      "delta_output_tokens",
      "delta_reasoning_tokens",
    ];
    const expected = [10, 4, 12, 30, 40];
    const rows = counts.flatMap((field, i) =>
      Array.from({ length: 20 }, (_, id) => ({
        ...burst(1, i * 20 + id, expected[i]! + (id % 4 === 0 ? 10 : 0)),
        delta_input_tokens: 0,
        [field]: 1000000,
      })),
    );
    const costs = run(rows).costs;
    expect(costs).toHaveLength(5);
    for (const [i, c] of costs.entries()) {
      expect(c.weak).toBe(false);
      expect(c.pct_per_1m).toBeCloseTo(expected[i]!, 0);
    }
  });
  it("suppresses tiny cohorts and widens collinear and sparse intervals", () => {
    expect(run(history(0).slice(0, 4))).toBeUndefined();
    const weak = run(history(0).slice(0, 6)).costs[0]!;
    expect(weak.low).toBe(0);
    expect(weak.high).toBeGreaterThan(20);
    const fixed = history(20).map((r) => ({ ...r, delta_cached_tokens: 1000000 }));
    expect(run(fixed).costs.every((c) => c.weak)).toBe(true);
    expect(run(fixed).shadow_alerts.some((a) => a.kind === "rise")).toBe(false);
  });
  it("distinguishes minority and broad rises from noise and recurring background", () => {
    const partial = run(history(6));
    expect(partial.changes?.histogram).toEqual([0, 0, 14, 6, 0]);
    expect(partial.shadow_alerts.map((a) => a.kind)).toEqual(["partial"]);
    expect(run(history(20)).shadow_alerts.map((a) => a.kind)).toEqual(["rise"]);
    expect(run(history(6, 6)).shadow_alerts).toEqual([]);
    expect(run(history(0).map((r, i) => ({ ...r, delta_pct: 10 + Math.sin(i) * 0.4 }))).shadow_alerts).toEqual([]);
  });
  it("fresh keys and delayed uploads can neither hide nor manufacture a signal", () => {
    for (const n of [0, 6]) {
      const rows = history(n);
      const extras = Array.from({ length: 60 }, (_, i) => burst(1, i + 30, n ? 5 : 30));
      const late = extras.map((r) => ({
        ...burst(5, Number(r.contributor_hash.slice(8))),
        received_at: r.received_at,
      }));
      const result = run([...rows, ...extras, ...late]);
      expect(result.costs[0]!.contributors).toBe(80);
      expect(result.shadow_alerts).toEqual(run(rows).shadow_alerts);
      expect(result.changes).toEqual(run(rows).changes);
    }
  });
  it("keeps uncertainty bands tight and rise detection intact despite an extreme residual outlier", () => {
    const clean = history(20);
    const cleanLast = run(clean);
    const poisoned = clean.map((r) =>
      r.id === "1-0" ? { ...r, delta_pct: 5000 } : r,
    );
    const poisonedLast = run(poisoned);
    const cleanCell = cleanLast.costs[0]!;
    const poisonedCell = poisonedLast.costs[0]!;
    expect(poisonedCell.high - poisonedCell.low).toBeCloseTo(cleanCell.high - cleanCell.low, 1);
    expect(poisonedLast.shadow_alerts.map((a) => a.kind)).toEqual(["rise"]);
  });
  it("applies a consistent 1h post-midnight close grace to latest day and historical cutoffs", () => {
    // Move all bursts close to 23:55 UTC with receipts arriving at 00:20 UTC the next day.
    const lateReceipt = (r: StoredBurst): StoredBurst => {
      const id = Number(r.contributor_hash.slice(8));
      const dayStart = Date.parse(r.bucket_utc.slice(0, 10) + "T00:00:00Z");
      return {
        ...r,
        bucket_utc: new Date(dayStart + 23 * 3600000).toISOString(),
        start_ts: new Date(dayStart + 23 * 3600000 + 50 * 60000 + id * 1000).toISOString(),
        end_ts: new Date(dayStart + 23 * 3600000 + 55 * 60000 + id * 1000).toISOString(),
        received_at: new Date(dayStart + 24 * 3600000 + 20 * 60000 + id * 1000).toISOString(),
      };
    };
    const rows = history(6).map(lateReceipt);
    // Before 01:00 UTC, 2026-11-30 has not closed yet; latest closed day is 2026-11-29.
    const beforeGrace = costSeries([rows], "2026-12-01T00:30:00Z", resolveTokenPrices, eligibleReports);
    expect(beforeGrace.at(-1)?.day).toBe("2026-11-29");
    // At 01:00 UTC, 2026-11-30 closes with its 00:20 UTC receipts AND historical cutoffs include
    // their own 00:20 UTC receipts so background_share is populated and partial alert fires.
    const afterGrace = costSeries([rows], "2026-12-01T01:00:00Z", resolveTokenPrices, eligibleReports);
    const latest = afterGrace.at(-1)!;
    expect(latest.day).toBe("2026-11-30");
    expect(latest.changes?.background_share).not.toBeNull();
    expect(latest.shadow_alerts.map((a) => a.kind)).toEqual(["partial"]);
  });
  it("interpolates P90 background share instead of taking the max on 5-10 day histories", () => {
    // 6 historical background days: 5 quiet days (0% shifted) and 1 noisy day (40% shifted).
    // With Math.floor(len * 0.9), P90 collapsed to the single max (0.40) and suppressed a real partial rollout.
    const rows = history(8).map((r) => {
      const day = r.bucket_utc.slice(0, 10);
      const id = Number(r.contributor_hash.slice(8));
      // Spike 8 of 20 contributors on one historical day (2026-11-26) so history has 1 noisy day out of 6.
      if (day === "2026-11-26" && id < 8) return { ...r, delta_pct: r.delta_pct * 1.4 };
      return r;
    });
    const latest = run(rows);
    expect(latest.changes?.background_share).not.toBeNull();
    expect(latest.changes!.background_share!).toBeLessThan(0.4);
  });
  it("counts multi-machine installations sharing an account_tag as one contributor", () => {
    const sharedTag = "a".repeat(64);
    const tagged = history(0)
      .filter((r) => Number(r.contributor_hash.slice(8)) < 6)
      .map((r) => ({ ...r, account_tag: sharedTag }));
    const owners = accountOwners(
      tagged.map((r) => ({ account_tag: sharedTag, contributor_hash: r.contributor_hash, first_seen: r.received_at })),
    );
    expect(run(tagged)).toBeDefined();
    expect(run(countAccountsOnce(tagged, owners))).toBeUndefined();
  });
});
