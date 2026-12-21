import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  buildPeakOffPeakHeatmap,
  buildVerbosityTrends,
  classifyIncomingBurst,
  computeMatchedContributorDelta,
  decodeStrictTelemetryJson,
  detectNerfShift,
  reporterWeights,
  pairedChanges,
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
          received_at: "2026-12-10T14:26:00Z",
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

    const alert = detectNerfShift({
      provider: "codex",
      planTier: "pro_200",
      windowType: "5h",
      baselineBursts: baseline,
      recentBursts: recent,
      nowIso: "2026-12-15T15:00:00Z",
    });
    expect(alert).not.toBeNull();
    expect(alert?.severity).toBe("community_quorum");
    expect(alert?.shifted_contributors).toBeGreaterThanOrEqual(25);
  });

  it("counts accepted reporters immediately with one comparable vote per installation", () => {
    const now = "2026-12-15T15:00:00Z";
    const receipt = (days: number) => makeStoredBurst({
      id: String(days), contributor_hash: "one", received_at: new Date(Date.parse(now) - days * 86400000).toISOString(),
    });
    const weights = (days: number[]) => reporterWeights(days.map(receipt), now);
    expect(weights([0]).get("one")).toBe(1);
    const trusted = weights([0, 1]);
    expect(trusted.get("one")).toBe(1);
    const current = {...receipt(0), delta_pct: receipt(1).delta_pct * 2};
    const paired = pairedChanges([receipt(1)], [
      current, current, {...current, model:"other"}, {...current, contributor_hash:"new"},
    ], trusted);
    expect(paired).toMatchObject({total:1, shifted:1, influence:1, matchedDeltaPct:-50});
    expect(paired.recentRows).toHaveLength(2);
    expect(pairedChanges([], [current], trusted).shifted).toBe(0);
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
