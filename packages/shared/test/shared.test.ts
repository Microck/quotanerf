import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  blendTokenPrices,
  buildBurstsFromStream,
  computeTokenUsd,
  decodeStrictBatchJson,
  decodeStrictReportJson,
  estimateBurstImpliedUsd,
  MAX_REPORT_BINS,
  MAX_REPORT_READINGS,
  reportV2Problem,
  resolveTokenPrices,
  toStreamBin,
  toStreamReading,
  type QuotaReading,
  type StreamChains,
  type TelemetryPayloadV2,
  type TokenMinuteBin,
  buildPeakOffPeakHeatmap,
  buildVerbosityTrends,
  classifyIncomingBurst,
  computeMatchedContributorDelta,
  decodeStrictTelemetryJson,
  detectNerfShift,
  reporterWeights,
  pairedChanges,
  receivedOnTime,
  tenureWeight,
  TENURE_FULL_WEIGHT_DAYS,
  estimateWindowValue,
  evaluateImpliedWindowUsd,
  filterMadOutliers,
  fitWeightedQuantileRegression,
  intervalsOverlap,
  isPlanTierForProvider,
  overlappingAccountBursts,
  serializeCanonicalTelemetryPayload,
  type QuotaObservation,
  type StoredBurst,
  type TelemetryPayload,
} from "../src/index.ts";

function makePayload(overrides?: Partial<TelemetryPayload>): TelemetryPayload {
  return {
    schema_version: 1,
    provider: "codex",
    plan_tier: "pro_200",
    model: "gpt-5.3-codex",
    reasoning_effort: "high",
    cli_version: "0.173.0",
    window_type: "5h",
    window_resets_at_bucket: "2026-12-15T19:00:00Z",
    bucket_utc: "2026-12-15T14:00:00Z",
    start_ts: "2026-12-15T14:05:00Z",
    end_ts: "2026-12-15T14:25:00Z",
    machine_id: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
    delta_pct: 6.5,
    delta_input_tokens: 120_000,
    delta_cached_tokens: 980_000,
    delta_output_tokens: 14_200,
    delta_reasoning_tokens: 8_900,
    turns: 12,
    ...overrides,
  };
}

function makeStoredBurst(overrides?: Partial<StoredBurst>): StoredBurst {
  const base = makePayload();
  return {
    id: "burst-1",
    contributor_hash: "contrib-a",
    status: "accepted",
    received_at: "2026-12-15T14:26:00Z",
    ...base,
    delta_cache_write_tokens: 0,
    ...overrides,
  };
}

/** One on-time report per day for `days` days before `nowIso`, to give an installation tenure. */
function dailyOnTimeHistory(contributor: string, nowIso: string, days: number): StoredBurst[] {
  return Array.from({ length: days }, (_, d) => {
    const end = new Date(Date.parse(nowIso) - (d + 1) * 86_400_000).toISOString().replace(".000Z", "Z");
    return makeStoredBurst({
      id: `${contributor}-history-${d}`, contributor_hash: contributor,
      bucket_utc: end.slice(0, 13) + ":00:00Z", end_ts: end, received_at: end,
    });
  });
}

describe("TelemetryPayload strict allowlist", () => {
  it.effect("accepts a valid numbers-and-enums payload", () =>
    Effect.gen(function* () {
      const payload = makePayload();
      const decoded = yield* decodeStrictTelemetryJson(JSON.stringify(payload));
      expect(decoded.provider).toBe("codex");
      expect(decoded.delta_pct).toBe(6.5);
    }),
  );

  it.effect("accepts Claude Team seat tiers for the Claude provider only", () =>
    Effect.gen(function* () {
      for (const plan_tier of ["claude_team_standard", "claude_team_premium"] as const) {
        const decoded = yield* decodeStrictTelemetryJson(JSON.stringify(makePayload({ provider: "claude", plan_tier })));
        expect(decoded.plan_tier).toBe(plan_tier);
        expect(isPlanTierForProvider("claude", plan_tier)).toBe(true);
        expect(isPlanTierForProvider("codex", plan_tier)).toBe(false);
      }
    }),
  );

  it.effect("rejects excess keys such as prompt, cwd, repo, or hostname", () =>
    Effect.gen(function* () {
      const tainted = JSON.stringify({
        ...makePayload(),
        prompt: "fix auth bug",
        cwd: "/Users/dev/secret-repo",
      });
      const exit = yield* decodeStrictTelemetryJson(tainted).pipe(Effect.exit);
      expect(exit._tag).toBe("Failure");
    }),
  );

  it.effect("accepts an optional 64-hex account tag and rejects anything else in it", () =>
    Effect.gen(function* () {
      const tag = "0123456789abcdef".repeat(4);
      const decoded = yield* decodeStrictTelemetryJson(JSON.stringify(makePayload({ account_tag: tag })));
      expect(decoded.account_tag).toBe(tag);
      for (const bad of ["dev@example.com", tag.toUpperCase(), tag.slice(1)]) {
        const exit = yield* decodeStrictTelemetryJson(JSON.stringify({ ...makePayload(), account_tag: bad })).pipe(Effect.exit);
        expect(exit._tag).toBe("Failure");
      }
    }),
  );

  it.effect("rejects free-text paths in model or cli_version fields", () =>
    Effect.gen(function* () {
      const badModel = JSON.stringify({ ...makePayload(), model: "/home/dev/model" });
      const exit = yield* decodeStrictTelemetryJson(badModel).pipe(Effect.exit);
      expect(exit._tag).toBe("Failure");
    }),
  );
});

describe("Direct quota-consumption quantile regression", () => {
  it("recovers true beta_k under 30% upward web-chat bleed contamination via Q25", () => {
    // Ground truth: $20 implied 5h window value => 5% quota per $1 of API tokens.
    // Codex reference prices: input $2.5/1M, cached $0.25/1M, output $15/1M, reasoning $15/1M
    // True beta (% per 1M tokens): [12.5, 1.25, 12.5, 75.0, 75.0]
    const trueBeta = [12.5, 1.25, 12.5, 75.0, 75.0] as const;
    const trueWindowUsd = evaluateImpliedWindowUsd(trueBeta, "codex");
    expect(trueWindowUsd).toBe(20);

    const observations: Array<QuotaObservation> = [];
    for (let i = 0; i < 60; i++) {
      const contributor = `c-${i % 20}`;
      const input = 80_000 + ((i * 37_000) % 240_000);
      const cached = 300_000 + ((i * 190_000) % 1_600_000);
      const output = 8_000 + ((i * 4_300) % 30_000);
      const reasoning = 4_000 + ((i * 3_100) % 22_000);

      const cleanDelta =
        (input / 1e6) * trueBeta[0] +
        (cached / 1e6) * trueBeta[1] +
        (output / 1e6) * trueBeta[3] +
        (reasoning / 1e6) * trueBeta[4];

      // 30% of bursts experience upward unobserved web-chat bleed U_i > 0
      const bleed = i % 10 < 3 ? 4.0 + (i % 4) * 1.5 : 0;
      const tinyNoise = ((i % 5) - 2) * 0.04;
      observations.push({
        contributor_hash: contributor,
        model: "gpt-5.3-codex",
        delta_pct: Math.max(0.5, cleanDelta + bleed + tinyNoise),
        delta_input_tokens: input,
        delta_cached_tokens: cached,
        delta_cache_write_tokens: 0,
        delta_output_tokens: output,
        delta_reasoning_tokens: reasoning,
      });
    }

    const est = estimateWindowValue(observations, "codex", { bootstrapSamples: 60, seed: 7 });
    expect(est).not.toBeNull();
    if (est === null) return;

    // Q25 resists upward U_i bleed and stays close to the true $20 window value
    expect(est.q25Usd).toBeGreaterThan(18.0);
    expect(est.q25Usd).toBeLessThan(21.5);
    // Q50 is pulled lower (higher beta) than Q25 when upward bleed exists
    expect(est.q50Usd).toBeLessThanOrEqual(est.q25Usd + 0.5);
    // Cache discount ratio stays near true 0.10 (1.25 / 12.5)
    expect(est.betaQ25.cache_discount_ratio).toBeGreaterThan(0.05);
    expect(est.betaQ25.cache_discount_ratio).toBeLessThan(0.2);
  });

  it("weights every contributor equally regardless of burst volume", () => {
    const observations: Array<QuotaObservation> = [];
    // One noisy power contributor with 30 bursts at $10/window
    for (let i = 0; i < 30; i++) {
      observations.push({
        contributor_hash: "whale",
        model: "gpt-5.3-codex",
        delta_pct: 10.0,
        delta_input_tokens: 100_000,
        delta_cached_tokens: 1_000_000,
        delta_output_tokens: 20_000,
        delta_reasoning_tokens: 13_333,
      });
    }
    // Ten normal contributors with 1 burst each at $20/window
    for (let i = 0; i < 10; i++) {
      observations.push({
        contributor_hash: `dev-${i}`,
        model: "gpt-5.3-codex",
        delta_pct: 5.0,
        delta_input_tokens: 100_000,
        delta_cached_tokens: 1_000_000,
        delta_output_tokens: 20_000,
        delta_reasoning_tokens: 13_333,
      });
    }

    const fit = fitWeightedQuantileRegression(observations, "codex", 0.5);
    // Equal contributor weights: 10 of 11 contributors are at ~$20, so median must stay near $20, not $10
    expect(fit.impliedWindowUsd).toBeGreaterThan(17.5);
  });

  it("detects weakened cache discount directly in beta_cached / beta_input", () => {
    // Provider silently cuts cache discount from 90% off (0.1x) to 50% off (0.5x)
    const nerfedBeta = [12.5, 6.25, 12.5, 75.0, 75.0] as const;
    const obs: Array<QuotaObservation> = [];
    for (let i = 0; i < 40; i++) {
      const input = 60_000 + ((i * 41_000) % 280_000);
      const cached = 200_000 + ((i * 230_000) % 2_000_000);
      const output = 6_000 + ((i * 5_100) % 28_000);
      const reasoning = 3_000 + ((i * 2_900) % 18_000);
      const deltaPct =
        (input / 1e6) * nerfedBeta[0] +
        (cached / 1e6) * nerfedBeta[1] +
        (output / 1e6) * nerfedBeta[3] +
        (reasoning / 1e6) * nerfedBeta[4];
      obs.push({
        contributor_hash: `c-${i % 15}`,
        model: "gpt-5.3-codex",
        delta_pct: deltaPct,
        delta_input_tokens: input,
        delta_cached_tokens: cached,
        delta_output_tokens: output,
        delta_reasoning_tokens: reasoning,
      });
    }
    const fit = fitWeightedQuantileRegression(obs, "codex", 0.25, { ridgeStrength: 0.005 });
    expect(fit.weights.cache_discount_ratio).toBeGreaterThan(0.35);
    expect(fit.weights.cache_discount_ratio).toBeLessThan(0.65);
  });
});

describe("Physics, overlap, MAD, and nerf-shift detection", () => {
  it("flags zero-token positive deltas as web_bleed_diagnostic", () => {
    const bleed = classifyIncomingBurst(
      makePayload({
        delta_pct: 5,
        delta_input_tokens: 0,
        delta_cached_tokens: 0,
        delta_output_tokens: 0,
        delta_reasoning_tokens: 0,
        turns: 0,
      }),
      [],
    );
    expect(bleed.status).toBe("web_bleed_diagnostic");

    // Same contributor, different machine, overlapping [14:15, 14:35] vs [14:05, 14:25]
    const overlap = classifyIncomingBurst(
      makePayload({
        machine_id: "bbbbbbbb-e5f6-4789-abcd-ef0123456789",
        start_ts: "2026-12-15T14:15:00Z",
        end_ts: "2026-12-15T14:35:00Z",
      }),
      [
        {
          machine_id: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
          window_resets_at_bucket: "2026-12-15T19:00:00Z",
          start_ts: "2026-12-15T14:05:00Z",
          end_ts: "2026-12-15T14:25:00Z",
          delta_pct: 6.5,
          status: "accepted",
        },
      ],
    );
    expect(overlap.status).toBe("overlap_excluded");

    // Sequential work inside the SAME UTC hour on another machine MUST be accepted.
    const sequential = classifyIncomingBurst(
      makePayload({
        machine_id: "bbbbbbbb-e5f6-4789-abcd-ef0123456789",
        start_ts: "2026-12-15T14:30:00Z",
        end_ts: "2026-12-15T14:50:00Z",
      }),
      [
        {
          machine_id: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
          window_resets_at_bucket: "2026-12-15T19:00:00Z",
          start_ts: "2026-12-15T14:05:00Z",
          end_ts: "2026-12-15T14:25:00Z",
          delta_pct: 6.5,
          status: "accepted",
        },
      ],
    );
    expect(sequential.status).toBe("accepted");
    expect(intervalsOverlap("2026-12-15T13:50:00Z", "2026-12-15T14:05:00Z", "2026-12-15T14:00:00Z", "2026-12-15T14:20:00Z")).toBe(true);
  });

  it("finds overlapping bursts of one account on other installations, symmetrically", () => {
    const laptop = { id: "a", contributor_hash: "laptop", start_ts: "2026-12-15T10:00:00Z", end_ts: "2026-12-15T10:30:00Z", local_tokens: 100_000 };
    const desktop = { id: "b", contributor_hash: "desktop", start_ts: "2026-12-15T10:05:00Z", end_ts: "2026-12-15T10:50:00Z", local_tokens: 120_000 };
    const later = { id: "c", contributor_hash: "desktop", start_ts: "2026-12-15T10:30:00Z", end_ts: "2026-12-15T11:00:00Z", local_tokens: 50_000 };
    const idle = { id: "d", contributor_hash: "desktop", start_ts: "2026-12-15T10:10:00Z", end_ts: "2026-12-15T10:20:00Z", local_tokens: 0 };
    const sameMachine = { id: "e", contributor_hash: "laptop", start_ts: "2026-12-15T10:10:00Z", end_ts: "2026-12-15T10:20:00Z", local_tokens: 9 };

    expect(overlappingAccountBursts(laptop, [desktop, later, idle, sameMachine]).map(b => b.id)).toEqual(["b"]);
    // Whichever report arrives second finds the first one.
    expect(overlappingAccountBursts(desktop, [laptop]).map(b => b.id)).toEqual(["a"]);
    // A machine that only saw quota move (no local tokens) did not use the account.
    expect(overlappingAccountBursts({ ...idle, contributor_hash: "desktop" }, [laptop])).toEqual([]);
  });

  it("filters >3x MAD outliers and confirms a community-quorum silent nerf", () => {
    const baseline: Array<StoredBurst> = [];
    for (let i = 0; i < 30; i++) {
      baseline.push(
        makeStoredBurst({
          id: `base-${i}`,
          start_ts: "2026-12-10T14:05:00Z", end_ts: "2026-12-10T14:25:00Z",
          bucket_utc: "2026-12-10T14:00:00Z", received_at: "2026-12-10T14:26:00Z",
          contributor_hash: `dev-${i}`,
          delta_pct: 5.0,
          delta_input_tokens: 120_000,
          delta_cached_tokens: 980_000,
          delta_output_tokens: 14_000,
          delta_reasoning_tokens: 9_000,
        }),
      );
    }

    // Add one bogus extreme outlier to test MAD filter
    const withOutlier = [
      ...baseline.slice(0, 10),
      makeStoredBurst({ id: "troll", contributor_hash: "troll", delta_pct: 95.0 }),
    ];
    const madRes = filterMadOutliers(withOutlier, "codex");
    expect(madRes.outliers.map((o) => o.id)).toContain("troll");

    // Recent 6h: 35% silent nerf (delta_pct rises from 5% -> 7.7%) across 28 devs
    const recent: Array<StoredBurst> = [];
    for (let i = 0; i < 28; i++) {
      recent.push(
        makeStoredBurst({
          id: `recent-${i}`,
          contributor_hash: `dev-${i}`,
          delta_pct: 7.7,
          delta_input_tokens: 120_000,
          delta_cached_tokens: 980_000,
          delta_output_tokens: 14_000,
          delta_reasoning_tokens: 9_000,
        }),
      );
    }

    const matched = computeMatchedContributorDelta(baseline, recent, "codex");
    expect(matched.matchedCount).toBeGreaterThanOrEqual(28);
    expect(matched.deltaPct).not.toBeNull();
    expect(matched.deltaPct ?? 0).toBeLessThan(-30);

    // Every device has reported on time daily for over a week, so each vote has full weight.
    const nowIso = "2026-12-15T15:00:00Z";
    const tenure = baseline.flatMap((b) => dailyOnTimeHistory(b.contributor_hash, nowIso, 8));
    const alert = detectNerfShift({
      provider: "codex",
      planTier: "pro_200",
      windowType: "5h",
      weights: reporterWeights(tenure, nowIso),
      baselineBursts: baseline,
      recentBursts: recent,
      nowIso,
    });
    expect(alert).not.toBeNull();
    expect(alert?.severity).toBe("community_quorum");
    expect(alert?.shifted_contributors).toBeGreaterThanOrEqual(25);
    expect(alert?.summary).toContain("100% of the vote is from established installations");

    // Without history the same devices are brand new: no weight, so no alert.
    expect(detectNerfShift({
      provider: "codex", planTier: "pro_200", windowType: "5h",
      baselineBursts: baseline, recentBursts: recent, nowIso,
    })).toBeNull();
  });

  it("weights votes by days of on-time reporting, ramping from 0 to a cap without a cliff", () => {
    const now = "2026-12-15T15:00:00Z";
    const hoursAgo = (h: number) => new Date(Date.parse(now) - h * 3600_000).toISOString().replace(".000Z", "Z");
    // A burst that ended `endedHoursAgo` hours before now and reached the server `lagHours` later.
    const report = (id: string, endedHoursAgo: number, lagHours = 0.1) => makeStoredBurst({
      id: `${id}-${endedHoursAgo}-${lagHours}`, contributor_hash: id,
      bucket_utc: hoursAgo(endedHoursAgo).slice(0, 13) + ":00:00Z",
      start_ts: hoursAgo(endedHoursAgo + 0.25), end_ts: hoursAgo(endedHoursAgo),
      received_at: hoursAgo(endedHoursAgo - lagHours),
    });
    const weight = (rows: StoredBurst[]) => reporterWeights(rows, now).get(rows[0]!.contributor_hash) ?? 0;

    // Registered today: one day of history, no say yet, however much it reports.
    expect(weight([report("fresh", 1), report("fresh", 5), report("fresh", 20)])).toBe(0);
    // Two reports 20 minutes apart either side of midnight are still one day.
    expect(weight([report("midnight", 15.4), report("midnight", 15.1)])).toBe(0);

    // Each further day of on-time reports adds the same step until the cap.
    const days = (n: number) => Array.from({ length: n }, (_, d) => report("steady", d * 24 + 2));
    const ramp = Array.from({ length: 12 }, (_, i) => weight(days(i + 1)));
    expect(ramp[0]).toBe(0);
    expect(ramp[1]).toBeCloseTo(1 / (TENURE_FULL_WEIGHT_DAYS - 1));
    expect(ramp[TENURE_FULL_WEIGHT_DAYS - 2]).toBeLessThan(1);
    expect(ramp[TENURE_FULL_WEIGHT_DAYS - 1]).toBe(1);
    expect(ramp.at(-1)).toBe(1);
    for (let i = 1; i < ramp.length; i++) {
      expect(ramp[i]! - ramp[i - 1]!).toBeGreaterThanOrEqual(0);
      expect(ramp[i]! - ramp[i - 1]!).toBeLessThanOrEqual(1 / (TENURE_FULL_WEIGHT_DAYS - 1) + 1e-9);
    }
    expect([0, 1, 4, 7, 30].map(tenureWeight)).toEqual([0, 0, 0.5, 1, 1]);

    // A first sync uploading a week of history at once earns nothing for the backdated days.
    const backfill = Array.from({ length: 7 }, (_, d) => report("backfill", (d + 2) * 24, (d + 2) * 24 - 0.5));
    expect(backfill.every((row) => !receivedOnTime(row))).toBe(true);
    expect(weight([...backfill, report("backfill", 2)])).toBe(0);
    // A generous gap still counts: received 23h after it ended is on time.
    expect(receivedOnTime(report("offline", 30, 23))).toBe(true);
    expect(receivedOnTime(report("offline", 30, 25))).toBe(false);
    expect(receivedOnTime(report("skew", 1, -10 / 60))).toBe(true);
    expect(receivedOnTime(report("skew", 1, -11 / 60))).toBe(false);
    expect(weight([report("future", -48, -49), report("future", 30)])).toBe(0);
    // Receipts after `now` (a rebuild of an earlier hour) and beyond the lookback are ignored.
    expect(weight([report("future", -48), report("future", 1)])).toBe(0);
    expect(weight([report("old", 40 * 24), report("old", 1)])).toBe(0);
  });

  it("pairs one comparable vote per installation, only from on-time reports with weight", () => {
    const now = "2026-12-15T15:00:00Z";
    const trusted = reporterWeights(dailyOnTimeHistory("one", now, 8), now);
    expect(trusted.get("one")).toBe(1);
    const before = makeStoredBurst({ id: "before", contributor_hash: "one", received_at: "2026-12-15T14:26:00Z" });
    const current = { ...before, id: "current", delta_pct: before.delta_pct * 2 };
    const paired = pairedChanges([before], [
      current, current, { ...current, model: "other" }, { ...current, contributor_hash: "new" },
    ], trusted);
    expect(paired).toMatchObject({ total: 1, totalWeight: 1, shifted: 1, influence: 1, matchedDeltaPct: -50, establishedSharePct: 100 });
    expect(paired.recentRows).toHaveLength(2);
    expect(pairedChanges([], [current], trusted).shifted).toBe(0);
    // The same baseline uploaded two days late is stored history, not a baseline.
    const late = { ...before, received_at: "2026-12-17T14:26:00Z" };
    expect(pairedChanges([late], [current], trusted)).toMatchObject({ total: 0, totalWeight: 0, matchedDeltaPct: null, establishedSharePct: null });
  });

  it("does not let fresh keys with a backdated baseline cancel a real -30% shift", () => {
    const nowIso = "2026-12-20T15:00:00Z";
    const at = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString().replace(".000Z", "Z");
    // Same workload for everyone; only delta_pct moves. 5% -> $X, 7.142857% -> 0.7 * $X (-30%).
    const run = (id: string, hour: string, slot: number, deltaPct: number, receivedAt?: string) => {
      const end = at(hour, 10 + slot);
      return makeStoredBurst({
        id: `${id}-${hour}`, contributor_hash: id, bucket_utc: hour,
        start_ts: at(hour, 1 + slot), end_ts: end, received_at: receivedAt ?? at(end, 2),
        delta_pct: deltaPct,
      });
    };
    const dayHour = (day: number, hour: number) => `2026-12-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00Z`;
    const cut = Number((5 / 0.7).toFixed(4));

    // Six real installations: on-time reports every day for a week, then a 30% cut in the last 6h.
    const real = ["real-a", "real-b", "real-c", "real-d", "real-e", "real-f"];
    const realBaseline = real.flatMap((id, i) => [12, 13, 14, 15, 16, 17, 18, 19].map((day) => run(id, dayHour(day, 10), i, 5)));
    const realNow = real.map((id, i) => run(id, dayHour(20, 13), i, cut));

    // Seven keys registered today, everything uploaded in one session at 15:00: a backdated
    // week (late), an on-time "baseline" from this morning, and a 0% "now".
    const fresh = ["fresh-1", "fresh-2", "fresh-3", "fresh-4", "fresh-5", "fresh-6", "fresh-7"];
    const session = "2026-12-20T15:00:00Z";
    const freshBaseline = fresh.flatMap((id, i) => [
      ...[13, 14, 15, 16, 17, 18, 19].map((day) => run(id, dayHour(day, 10), 10 + i, 5, session)),
      run(id, dayHour(20, 3), 10 + i, 5, session),
    ]);
    const freshNow = fresh.map((id, i) => run(id, dayHour(20, 14), 10 + i, 5, session));

    const baselineBursts = [...realBaseline, ...freshBaseline];
    const recentBursts = [...realNow, ...freshNow];
    const weights = reporterWeights([...baselineBursts, ...recentBursts], nowIso);
    for (const id of fresh) expect(weights.get(id) ?? 0).toBe(0);
    for (const id of real) expect(weights.get(id)).toBe(1);

    const alert = detectNerfShift({
      provider: "codex", planTier: "pro_200", windowType: "5h", weights, baselineBursts, recentBursts, nowIso,
    });
    expect(alert?.severity).toBe("watching");
    expect(alert?.matched_delta_pct).toBeCloseTo(-30, 0);
    expect(alert).toMatchObject({ shifted_contributors: 6, total_contributors: 6 });
    expect(alert?.summary).toContain("100% of the vote is from established installations");

    // Control: with the old rule (every key weight 1), this morning's on-time "baseline"
    // pairs with the 0% "now" and the seven fresh votes pull the median to 0%.
    const flat = new Map([...real, ...fresh].map((id) => [id, 1]));
    expect(detectNerfShift({
      provider: "codex", planTier: "pro_200", windowType: "5h", weights: flat, baselineBursts, recentBursts, nowIso,
    })).toBeNull();
  });

  it("builds peak/off-peak heatmap and verbosity trends, and serializes canonical payloads", async () => {
    const bursts: Array<StoredBurst> = [
      // Tuesday 15:00 UTC (peak): lower implied value (higher delta_pct)
      makeStoredBurst({ id: "p1", bucket_utc: "2026-12-15T15:00:00Z", delta_pct: 8.0 }),
      makeStoredBurst({ id: "p2", contributor_hash: "contrib-b", bucket_utc: "2026-12-15T15:00:00Z", delta_pct: 8.2 }),
      // Tuesday 03:00 UTC (off-peak): higher implied value (lower delta_pct)
      makeStoredBurst({ id: "o1", bucket_utc: "2026-12-15T03:00:00Z", delta_pct: 5.0 }),
      makeStoredBurst({ id: "o2", contributor_hash: "contrib-b", bucket_utc: "2026-12-15T03:00:00Z", delta_pct: 5.1 }),
    ];

    const heatmap = buildPeakOffPeakHeatmap(bursts, "codex", "pro_200", "5h", "2026-12-15T16:00:00Z");
    expect(heatmap.cells).toHaveLength(168);
    expect(heatmap.peak_throttle_pct).not.toBeNull();
    expect(heatmap.peak_throttle_pct ?? 0).toBeLessThan(-30);

    const verbosity = buildVerbosityTrends(bursts);
    expect(verbosity).toHaveLength(1);
    expect(verbosity[0]?.median_output_per_turn).toBe(Math.round(14_200 / 12));

    const payloadWithCacheWrite = makePayload({ delta_cache_write_tokens: 18_500 });
    const reorderedPayload: TelemetryPayload = {
      delta_cache_write_tokens: 18_500,
      ...makePayload(),
    };
    expect(serializeCanonicalTelemetryPayload(payloadWithCacheWrite)).toBe(
      serializeCanonicalTelemetryPayload(reorderedPayload),
    );

    // Non-canonical bucket_utc that disagrees with end_ts hour must be rejected.
    const mismatchedBucket = classifyIncomingBurst(
      makePayload({
        bucket_utc: "2026-12-15T13:00:00Z",
        start_ts: "2026-12-15T14:05:00Z",
        end_ts: "2026-12-15T14:25:00Z",
      }),
      [],
    );
    expect(mismatchedBucket.status).toBe("monotonicity_rejected");

    // Mixed-price models delivering the same $/window must estimate the same implied value.
    const astraRates = { inputPer1M: 8, cachedInputPer1M: 0.8, cacheWritePer1M: 8, outputPer1M: 40, reasoningPer1M: 40 };
    const codexObs: Array<QuotaObservation> = Array.from({ length: 10 }, (_, i) => ({
      contributor_hash: `u-${i}`,
      model: "gpt-6.3-astra",
      rates: astraRates,
      delta_pct: 2,
      // $10.00 of API value for 2% => $500/window
      delta_input_tokens: 250_000, // $2.00
      delta_cached_tokens: 5_000_000, // $4.00
      delta_output_tokens: 100_000, // $4.00
      delta_reasoning_tokens: 0,
    }));
    const est = estimateWindowValue(codexObs, "codex", { bootstrapSamples: 20, seed: 7 });
    expect(est).not.toBeNull();
    expect(est!.q25Usd).toBeGreaterThan(450);
    expect(est!.q25Usd).toBeLessThan(550);

    // Surprise mid-week 7d reset without moving resets_at should allow cumulative >105% up to 210%.
    const postReset7d = classifyIncomingBurst(
      makePayload({ window_type: "7d", delta_pct: 40 }),
      [{
        window_resets_at_bucket: "2026-12-15T19:00:00Z",
        start_ts: "2026-12-13T10:00:00Z",
        end_ts: "2026-12-13T11:00:00Z",
        delta_pct: 95,
        status: "accepted",
      }],
    );
    expect(postReset7d.status).toBe("accepted");
  });
});

function makeReportV2(overrides?: Partial<TelemetryPayloadV2>): TelemetryPayloadV2 {
  return {
    schema_version: 2,
    provider: "claude",
    machine_id: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
    readings: [
      { ts: "2026-12-15T14:00:30Z", window_type: "5h", used_pct: 10, resets_at: "2026-12-15T18:00:00Z", plan_tier: "claude_max_100" },
      { ts: "2026-12-15T14:20:30Z", window_type: "5h", used_pct: 14, resets_at: "2026-12-15T18:00:00Z", plan_tier: "claude_max_100" },
    ],
    bins: [makeBin({ minute_utc: "2026-12-15T14:05:00Z" })],
    ...overrides,
  };
}

function makeBin(overrides?: Partial<TokenMinuteBin>): TokenMinuteBin {
  return {
    minute_utc: "2026-12-15T14:05:00Z",
    model: "claude-sonnet-4-6",
    reasoning_effort: "unknown",
    cli_version: "2.1.312",
    input_tokens: 1_000,
    cached_tokens: 20_000,
    cache_write_tokens: 3_000,
    output_tokens: 500,
    reasoning_tokens: 0,
    turns: 2,
    ...overrides,
  };
}

const reading = (ts: string, used: number, extra?: Partial<QuotaReading>): QuotaReading => ({
  ts, window_type: "5h", used_pct: used, resets_at: "2026-12-15T18:00:00Z", plan_tier: "claude_max_100", ...extra,
});

function buildFrom(readings: ReadonlyArray<QuotaReading>, bins: ReadonlyArray<TokenMinuteBin>, chains?: StreamChains) {
  return buildBurstsFromStream({
    provider: "claude",
    machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
    readings: readings.map(toStreamReading),
    bins: bins.map(toStreamBin),
    chains,
  });
}

describe("Schema v2 reports", () => {
  it.effect("accepts a v2 report next to v1 bursts and keeps both strict", () =>
    Effect.gen(function* () {
      const report = makeReportV2();
      expect(yield* decodeStrictReportJson(JSON.stringify(report))).toEqual(report);
      expect((yield* decodeStrictReportJson(JSON.stringify(makePayload()))).schema_version).toBe(1);
      const batch = yield* decodeStrictBatchJson(JSON.stringify({ bursts: [makePayload(), report, { ...report, restart: true }] }));
      expect(batch.bursts.map(b => b.schema_version)).toEqual([1, 2, 2]);

      const full = { ...report, readings: Array(MAX_REPORT_READINGS).fill(report.readings[0]) };
      const oversized = yield* Effect.exit(decodeStrictBatchJson(JSON.stringify({ bursts: [full, report] })));
      expect(oversized._tag).toBe("Failure");
      const bins = Array(MAX_REPORT_BINS).fill(makeBin());
      const excessBins = yield* Effect.exit(decodeStrictBatchJson(JSON.stringify({ bursts: [{ ...report, bins }, report] })));
      expect(excessBins._tag).toBe("Failure");

      const rejected = [
        { ...report, hostname: "laptop" },
        { ...report, restart: false },
        { ...report, readings: [{ ...report.readings[0], prompt: "fix auth" }] },
        { ...report, bins: [{ ...makeBin(), cwd: "/home/dev/repo" }] },
        { ...report, bins: [makeBin({ minute_utc: "2026-12-15T14:05:30Z" })] },
        { ...report, bins: [makeBin({ model: "/home/dev/model" })] },
        { ...report, bins: [makeBin({ output_tokens: -1 })] },
        { ...report, readings: [reading("2026-12-15T14:00:30Z", 100.5)] },
        { ...report, readings: [reading("2026-12-15 14:00:30", 10)] },
        { ...report, readings: Array.from({ length: MAX_REPORT_READINGS + 1 }, (_, i) => reading(new Date(Date.UTC(2026, 11, 15, 14, 0, i)).toISOString(), 10)) },
        { ...report, schema_version: 3 },
        // v1 fields cannot ride along on a v2 report.
        { ...report, delta_pct: 5 },
      ];
      for (const bad of rejected) {
        const exit = yield* decodeStrictReportJson(JSON.stringify(bad)).pipe(Effect.exit);
        expect(exit._tag).toBe("Failure");
      }
    }),
  );

  it("rejects reports that contradict themselves", () => {
    expect(reportV2Problem(makeReportV2())).toBeUndefined();
    const now = "2026-12-15T13:00:00Z";
    expect(reportV2Problem(makeReportV2(), now)).toContain("future");
    expect(reportV2Problem(makeReportV2({ readings: [] }), now)).toContain("future");
    expect(reportV2Problem(makeReportV2({ readings: [], bins: [] }))).toContain("no readings");
    expect(reportV2Problem(makeReportV2({ readings: [reading("2026-12-15T14:00:30Z", 10, { plan_tier: "pro_200" })] })))
      .toContain("does not belong");
    const twice = reading("2026-12-15T14:00:30Z", 10);
    expect(reportV2Problem(makeReportV2({ readings: [twice, twice] }))).toBe("duplicate reading");
    expect(reportV2Problem(makeReportV2({ bins: [makeBin(), makeBin({ output_tokens: 9 })] }))).toBe("duplicate bin");
    // Different efforts of one model in one minute are separate bins.
    expect(reportV2Problem(makeReportV2({ bins: [makeBin(), makeBin({ reasoning_effort: "high" })] }))).toBeUndefined();
  });
});

describe("Server-side burst builder", () => {
  it("keeps the anchor across an empty intraminute interval", () => {
    const start = reading("2026-12-15T14:00:01Z", 10);
    const next = reading("2026-12-15T14:00:55Z", 13);
    const end = reading("2026-12-15T14:05:15Z", 15);
    const result = buildFrom([start, next, end], [makeBin()]);
    expect(result.bursts.map(b => b.payload.delta_pct)).toEqual([5]);
  });

  it("applies the minimum delta, span, reset, plan, decay and saturation rules", () => {
    const bins = [makeBin({ minute_utc: "2026-12-15T14:05:00Z" }), makeBin({ minute_utc: "2026-12-15T14:25:00Z" })];
    // +1 waits, +4 from the kept anchor reports.
    const kept = buildFrom([reading("2026-12-15T14:00:30Z", 10), reading("2026-12-15T14:10:30Z", 11), reading("2026-12-15T14:30:30Z", 14)], bins);
    expect(kept.bursts.map(b => [b.payload.start_ts, b.payload.end_ts, b.payload.delta_pct, b.payload.turns]))
      .toEqual([["2026-12-15T14:00:30Z", "2026-12-15T14:30:30Z", 4, 4]]);
    expect(kept.bursts[0]?.payload).toMatchObject({
      schema_version: 2, plan_tier: "claude_max_100", model: "claude-sonnet-4-6", cli_version: "2.1.312",
      bucket_utc: "2026-12-15T14:00:00Z", window_resets_at_bucket: "2026-12-15T18:00:00Z",
      delta_input_tokens: 2_000, delta_cache_write_tokens: 6_000,
    });

    const breaks: Array<[string, ReadonlyArray<QuotaReading>]> = [
      ["span over 3h", [reading("2026-12-15T10:00:00Z", 10), reading("2026-12-15T13:00:01Z", 20)]],
      ["reset changed", [reading("2026-12-15T14:00:30Z", 10), reading("2026-12-15T14:30:30Z", 20, { resets_at: "2026-12-15T19:00:00Z" })]],
      ["plan changed", [reading("2026-12-15T14:00:30Z", 10), reading("2026-12-15T14:30:30Z", 20, { plan_tier: "claude_max_200" })]],
      ["plan unknown", [reading("2026-12-15T14:00:30Z", 10, { plan_tier: null }), reading("2026-12-15T14:30:30Z", 20, { plan_tier: null })]],
      ["rolling decay", [reading("2026-12-15T14:00:30Z", 30), reading("2026-12-15T14:30:30Z", 20)]],
      ["saturated", [reading("2026-12-15T14:00:30Z", 90), reading("2026-12-15T14:30:30Z", 100)]],
    ];
    for (const [label, readings] of breaks) {
      const result = buildFrom(readings, bins);
      expect(result.bursts, label).toEqual([]);
      // The later reading becomes the next anchor.
      expect(result.chains["5h"]?.anchor.ts, label).toBe(readings[1]?.ts);
    }

    // Future reset timestamps rounded by <=1s stay in the same interval across all providers; >1s still breaks.
    const jittered = buildBurstsFromStream({
      provider: "antigravity",
      machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      readings: [
        toStreamReading({ ts: "2026-12-15T14:00:30Z", window_type: "5h", used_pct: 10, resets_at: "2026-12-15T18:00:00Z", plan_tier: "google_ai_pro_20" }),
        toStreamReading({ ts: "2026-12-15T14:20:30Z", window_type: "5h", used_pct: 15, resets_at: "2026-12-15T18:00:01Z", plan_tier: "google_ai_pro_20" }),
        toStreamReading({ ts: "2026-12-15T14:40:30Z", window_type: "5h", used_pct: 20, resets_at: "2026-12-15T18:00:03Z", plan_tier: "google_ai_pro_20" }),
      ],
      bins: bins.map(toStreamBin),
    });
    expect(jittered.bursts.map(b => [b.payload.start_ts, b.payload.end_ts, b.payload.delta_pct]))
      .toEqual([["2026-12-15T14:00:30Z", "2026-12-15T14:20:30Z", 5]]);
  });

  it("attributes each bin to exactly one burst by minute and continues the chain across uploads", () => {
    const readings = [
      reading("2026-12-15T14:00:30Z", 10),
      reading("2026-12-15T14:10:30Z", 13),
      reading("2026-12-15T14:20:30Z", 16),
      reading("2026-12-15T14:30:30Z", 19),
    ];
    const bins = ["14:00", "14:05", "14:10", "14:15", "14:20", "14:30"].map((m, i) =>
      makeBin({ minute_utc: `2026-12-15T${m}:00Z`, input_tokens: 10 ** i }));
    const whole = buildFrom(readings, bins);
    // The anchor's own minute belongs to the burst that ended there; the closing minute to this one.
    expect(whole.bursts.map(b => b.payload.delta_input_tokens)).toEqual([10 + 100, 1_000 + 10_000, 100_000]);

    const first = buildFrom(readings.slice(0, 2), bins.slice(0, 3));
    const second = buildFrom(readings.slice(2), bins, first.chains);
    expect([...first.bursts, ...second.bursts]).toEqual(whole.bursts);
    // Readings at or before the processed point are not replayed.
    expect(buildFrom(readings, bins, whole.chains).bursts).toEqual([]);
  });

  it("keeps a per-model breakdown and labels multi-model bursts like v1", () => {
    const result = buildFrom([reading("2026-12-15T14:00:30Z", 10), reading("2026-12-15T14:30:30Z", 14)], [
      makeBin({ minute_utc: "2026-12-15T14:05:00Z", output_tokens: 9_000 }),
      makeBin({ minute_utc: "2026-12-15T14:06:00Z", model: "claude-haiku-4-5", input_tokens: 400, cached_tokens: 0, cache_write_tokens: 0, output_tokens: 100, turns: 1 }),
      makeBin({ minute_utc: "2026-12-15T14:07:00Z", reasoning_effort: "high", output_tokens: 1_000 }),
    ]);
    const burst = result.bursts[0]!;
    expect(burst.payload.model).toBe("mixed");
    expect(burst.payload.reasoning_effort).toBe("unknown");
    expect(burst.models.map(m => [m.model, m.reasoning_effort, m.output_tokens, m.turns])).toEqual([
      ["claude-haiku-4-5", "unknown", 100, 1],
      ["claude-sonnet-4-6", "high", 1_000, 2],
      ["claude-sonnet-4-6", "unknown", 9_000, 2],
    ]);
    expect(burst.payload.delta_output_tokens).toBe(10_100);
  });

  it("prices a multi-model burst per model", () => {
    const sonnet = resolveTokenPrices("claude", "claude-sonnet-4-6")!;
    const haiku = resolveTokenPrices("claude", "claude-haiku-4-5")!;
    const usage = (model: string, input: number, cached: number, write: number, output: number) => ({
      model, input_tokens: input, cached_tokens: cached, cache_write_tokens: write, output_tokens: output, reasoning_tokens: 0,
    });
    const models = [usage("claude-sonnet-4-6", 80_000, 900_000, 60_000, 18_000), usage("claude-haiku-4-5", 50_000, 0, 0, 4_000)];
    const blended = blendTokenPrices(models, model => resolveTokenPrices("claude", model))!;
    const totals = {
      delta_input_tokens: 130_000, delta_cached_tokens: 900_000, delta_cache_write_tokens: 60_000,
      delta_output_tokens: 22_000, delta_reasoning_tokens: 0,
    };
    const perModel = models.reduce((sum, m, i) => sum + computeTokenUsd({
      delta_input_tokens: m.input_tokens, delta_cached_tokens: m.cached_tokens, delta_cache_write_tokens: m.cache_write_tokens,
      delta_output_tokens: m.output_tokens, delta_reasoning_tokens: 0,
    }, i === 0 ? sonnet : haiku), 0);
    expect(computeTokenUsd(totals, blended)).toBeCloseTo(perModel, 10);
    // Pricing everything as Sonnet would overstate the Haiku share.
    expect(computeTokenUsd(totals, sonnet)).toBeGreaterThan(perModel);
    expect(estimateBurstImpliedUsd({ ...totals, contributor_hash: "a", model: "mixed", delta_pct: 2, rates: blended }, "claude"))
      .toBeCloseTo((perModel / 2) * 100, 1);
    // A model without a known rate makes the whole burst unpriceable.
    expect(blendTokenPrices([...models, usage("claude-unknown-9", 1, 0, 0, 0)], model => resolveTokenPrices("claude", model))).toBeUndefined();
    expect(blendTokenPrices([...models, usage("claude-unknown-9", 0, 0, 0, 0)], model => resolveTokenPrices("claude", model))).toEqual(blended);
  });
});
