import { Effect } from "effect";
import {
  createSeededRng,
  floorToUtcDayIso,
  floorToUtcHourIso,
  formatUtcIso,
  type PlanTier,
  type Provider,
  type ReasoningEffort,
  type StoredBurst,
  type WindowType,
} from "@quotanerf/shared";
import { runHourlyAggregation, runNightlySnapshotExport } from "./services/aggregator.ts";
import { BurstStore } from "./services/storage.ts";

interface SeedSliceProfile {
  readonly provider: Provider;
  readonly planTier: PlanTier;
  readonly windowType: WindowType;
  readonly model: string;
  readonly effort: ReasoningEffort;
  readonly cliVersion: string;
  readonly baseBeta: readonly [number, number, number, number, number];
  readonly tokenScale: number;
  readonly peakThrottleMultiplier: number;
  readonly recentNerfMultiplier: number;
  readonly contributorCount: number;
}

const SEED_PROFILES: ReadonlyArray<SeedSliceProfile> = [
  {
    provider: "codex",
    planTier: "pro_200",
    windowType: "5h",
    model: "gpt-5.3-codex",
    effort: "high",
    cliVersion: "0.173.0",
    baseBeta: [5.95, 0.595, 5.95, 35.7, 35.7],
    tokenScale: 2.2,
    peakThrottleMultiplier: 1.12,
    recentNerfMultiplier: 1.0,
    contributorCount: 36,
  },
  {
    provider: "codex",
    planTier: "plus_20",
    windowType: "5h",
    model: "gpt-5.3-codex",
    effort: "medium",
    cliVersion: "0.173.0",
    baseBeta: [21.7, 2.17, 21.7, 130.4, 130.4],
    tokenScale: 1.0,
    peakThrottleMultiplier: 1.11,
    recentNerfMultiplier: 1.0,
    contributorCount: 44,
  },
  {
    provider: "codex",
    planTier: "pro_200",
    windowType: "7d",
    model: "gpt-5.3-codex",
    effort: "high",
    cliVersion: "0.173.0",
    baseBeta: [0.62, 0.062, 0.62, 3.75, 3.75],
    tokenScale: 6.5,
    peakThrottleMultiplier: 1.03,
    recentNerfMultiplier: 1.0,
    contributorCount: 30,
  },
  {
    provider: "claude",
    planTier: "claude_max_200",
    windowType: "5h",
    model: "claude-sonnet-4-6",
    effort: "high",
    cliVersion: "2.1.312",
    // ~$36 baseline, then -32% silent nerf in last 6h (confirmed by Canary + >=28 contributors)
    baseBeta: [8.33, 0.833, 10.4, 41.67, 41.67],
    tokenScale: 1.8,
    peakThrottleMultiplier: 1.11,
    recentNerfMultiplier: 1.48,
    contributorCount: 42,
  },
  {
    provider: "claude",
    planTier: "claude_pro_20",
    windowType: "5h",
    model: "claude-sonnet-4-6",
    effort: "medium",
    cliVersion: "2.1.312",
    baseBeta: [30.0, 3.0, 37.5, 150.0, 150.0],
    tokenScale: 0.9,
    peakThrottleMultiplier: 1.12,
    recentNerfMultiplier: 1.0,
    contributorCount: 38,
  },
  {
    provider: "claude",
    planTier: "claude_max_200",
    windowType: "7d",
    model: "claude-opus-4-6",
    effort: "high",
    cliVersion: "2.1.312",
    baseBeta: [0.95, 0.095, 1.19, 4.75, 4.75],
    tokenScale: 9.0,
    peakThrottleMultiplier: 1.04,
    recentNerfMultiplier: 1.0,
    contributorCount: 28,
  },
  {
    provider: "antigravity",
    planTier: "google_ai_pro_20",
    windowType: "5h",
    model: "gemini-4-neon",
    effort: "high",
    cliVersion: "1.5.29",
    baseBeta: [11.1, 1.11, 11.1, 66.6, 66.6],
    tokenScale: 1.4,
    peakThrottleMultiplier: 1.09,
    recentNerfMultiplier: 1.0,
    contributorCount: 32,
  },
  {
    provider: "antigravity",
    planTier: "google_ai_ultra_250",
    windowType: "5h",
    model: "gemini-4-carbon",
    effort: "xhigh",
    cliVersion: "1.5.29",
    baseBeta: [4.8, 0.48, 4.8, 22.0, 22.0],
    tokenScale: 5.5,
    peakThrottleMultiplier: 1.07,
    recentNerfMultiplier: 1.0,
    contributorCount: 26,
  },
];



function makeSliceBurstsForHour(
  profile: SeedSliceProfile,
  bucketDate: Date,
  hoursAgo: number,
  rng: () => number,
): ReadonlyArray<StoredBurst> {
  const bucketIso = floorToUtcHourIso(bucketDate);
  const resetIso = floorToUtcHourIso(new Date(bucketDate.getTime() + 5 * 60 * 60 * 1000));
  const day = bucketDate.getUTCDay();
  const hour = bucketDate.getUTCHours();
  const isPeak = day >= 1 && day <= 5 && hour >= 13 && hour <= 20;
  const isRecent = hoursAgo <= 5;

  const mult =
    (isPeak ? profile.peakThrottleMultiplier : 1.0) *
    (isRecent ? profile.recentNerfMultiplier : 1.0);

  // Simulate weakened cache discount alongside the recent Claude Max 200 nerf.
  const cachedMult =
    profile.provider === "claude" && profile.recentNerfMultiplier > 1.2 && isRecent
      ? mult * 1.45
      : mult;

  const rows: Array<StoredBurst> = [];
  const sampleDevs = isRecent && profile.recentNerfMultiplier > 1.2 ? 30 : 7;

  for (let d = 0; d < sampleDevs; d++) {
    const devIndex = (d + hoursAgo * 5) % profile.contributorCount;
    const scale = profile.tokenScale;
    const input = Math.round((75_000 + rng() * 110_000) * scale);
    const cached = Math.round((500_000 + rng() * 900_000) * scale);
    const cacheWrite = profile.provider === "claude" ? Math.round((30_000 + rng() * 50_000) * scale) : 0;
    const output = Math.round((10_000 + rng() * 14_000) * scale);
    const reasoning = Math.round((4_500 + rng() * 8_500) * scale);
    const turns = Math.max(4, Math.round((8 + rng() * 8) * Math.min(2.5, scale)));

    const cleanDelta =
      (input / 1e6) * profile.baseBeta[0] * mult +
      (cached / 1e6) * profile.baseBeta[1] * cachedMult +
      (cacheWrite / 1e6) * profile.baseBeta[2] * mult +
      (output / 1e6) * profile.baseBeta[3] * mult +
      (reasoning / 1e6) * profile.baseBeta[4] * mult;

    // 20% of community bursts include upward external web-chat bleed U_i > 0;
    // Q25 lower-quantile regression shrugs this off while Q50 shifts modestly.
    const webBleed = d % 5 === 0 ? 1.2 + rng() * 2.8 : 0;
    const jitter = (rng() - 0.5) * 0.25;
    const deltaPct = Number(Math.min(95, Math.max(1.2, cleanDelta + webBleed + jitter)).toFixed(2));

    const startTs = formatUtcIso(new Date(bucketDate.getTime() + 5 * 60 * 1000));
    const endTs = formatUtcIso(new Date(bucketDate.getTime() + 24 * 60 * 1000));

    rows.push({
      id: `seed_${profile.provider}_${profile.planTier}_${profile.windowType}_${hoursAgo}_${d}`,
      contributor_hash: `contrib_${profile.provider}_${devIndex}`,
      machine_id: `00000000-0000-4000-8000-${String(devIndex + 1000).padStart(12, "0")}`,
      is_canary: false,
      status: "accepted",
      received_at: endTs,
      schema_version: 1,
      provider: profile.provider,
      plan_tier: profile.planTier,
      model: profile.model,
      reasoning_effort: profile.effort,
      cli_version: profile.cliVersion,
      window_type: profile.windowType,
      window_resets_at_bucket: resetIso,
      bucket_utc: bucketIso,
      start_ts: startTs,
      end_ts: endTs,
      delta_pct: deltaPct,
      delta_input_tokens: input,
      delta_cached_tokens: cached,
      delta_cache_write_tokens: cacheWrite,
      delta_output_tokens: output,
      delta_reasoning_tokens: reasoning,
      turns,
    });
  }

  // Every 4 hours (and every 2h in the last 6h), record an unforgeable Canary run (zero U_i bleed).
  if (hoursAgo % 4 === 0 || (isRecent && hoursAgo % 2 === 0)) {
    const scale = profile.tokenScale;
    const cIn = Math.round(120_000 * scale);
    const cCached = Math.round(900_000 * scale);
    const cWrite = profile.provider === "claude" ? Math.round(60_000 * scale) : 0;
    const cOut = Math.round(14_000 * scale);
    const cReason = Math.round(8_000 * scale);
    const canaryDelta =
      (cIn / 1e6) * profile.baseBeta[0] * mult +
      (cCached / 1e6) * profile.baseBeta[1] * cachedMult +
      (cWrite / 1e6) * profile.baseBeta[2] * mult +
      (cOut / 1e6) * profile.baseBeta[3] * mult +
      (cReason / 1e6) * profile.baseBeta[4] * mult;

    const cStart = formatUtcIso(new Date(bucketDate.getTime() + 40 * 60 * 1000));
    const cEnd = formatUtcIso(new Date(bucketDate.getTime() + 44 * 60 * 1000));

    rows.push({
      id: `canary_${profile.provider}_${profile.planTier}_${profile.windowType}_${hoursAgo}`,
      contributor_hash: `canary_node_${profile.provider}`,
      machine_id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      is_canary: true,
      status: "accepted",
      received_at: cEnd,
      schema_version: 1,
      provider: profile.provider,
      plan_tier: profile.planTier,
      model: profile.model,
      reasoning_effort: profile.effort,
      cli_version: profile.cliVersion,
      window_type: profile.windowType,
      window_resets_at_bucket: resetIso,
      bucket_utc: bucketIso,
      start_ts: cStart,
      end_ts: cEnd,
      delta_pct: Number(Math.max(0.5, canaryDelta).toFixed(2)),
      delta_input_tokens: cIn,
      delta_cached_tokens: cCached,
      delta_cache_write_tokens: cWrite,
      delta_output_tokens: cOut,
      delta_reasoning_tokens: cReason,
      turns: 12,
    });
  }

  return rows;
}

/**
 * Populate a local SQLite database with 7 full days of hourly multi-provider community
 * + Canary telemetry and execute the real hourly aggregation + R2 snapshot export jobs.
 */
export const seedLocalDatabase = Effect.fn("Seed.seedLocalDatabase")(function* (
  nowIso: string,
) {
  const store = yield* BurstStore;
  const rng = createSeededRng(20261215);
  const nowMs = Date.parse(nowIso);
  const totalHours = 7 * 24;
  let burstsInserted = 0;

  for (const profile of SEED_PROFILES) {
    // Full 168-hour coverage on 5h slices populates every cell of the 7x24 UTC heatmap;
    // 7d weekly slices sample every 4h.
    for (let hoursAgo = totalHours; hoursAgo >= 0; hoursAgo--) {
      if (profile.windowType === "7d" && hoursAgo > 12 && hoursAgo % 4 !== 0) continue;

      const bucketDate = new Date(nowMs - hoursAgo * 60 * 60 * 1000);
      const batch = makeSliceBurstsForHour(profile, bucketDate, hoursAgo, rng);
      for (const burst of batch) {
        yield* store.insertBurst(burst);
        burstsInserted += 1;
      }
    }
  }

  yield* runHourlyAggregation(nowIso);

  let snapshotsExported = 0;
  for (let d = 1; d <= 5; d++) {
    const dayIso = floorToUtcDayIso(formatUtcIso(new Date(nowMs - d * 24 * 60 * 60 * 1000)));
    yield* runNightlySnapshotExport(dayIso, nowIso);
    snapshotsExported += 1;
  }

  return { burstsInserted, snapshotsExported };
});
