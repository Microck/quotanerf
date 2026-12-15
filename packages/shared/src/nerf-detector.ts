import {
  estimateBurstImpliedUsd,
  estimateWindowValue,
  groupImpliedUsdByContributor,
  median,
  percentDelta,
  type QuotaObservation,
} from "./estimator.ts";
import { filterMadOutliers } from "./filters.ts";
import {
  floorToUtcDayIso,
  type AlertSeverity,
  type HeatmapCell,
  type HeatmapResponse,
  type NerfAlert,
  type PlanTier,
  type Provider,
  type StoredBurst,
  type VerbosityPoint,
  type WindowType,
} from "./schemas.ts";

export const NERF_SHIFT_THRESHOLD_PCT = -15;
export const COMMUNITY_QUORUM_CONTRIBUTORS = 25;
export const CANARY_MIN_RUNS_FOR_CONFIRMATION = 2;

export interface NerfDetectionInput {
  readonly provider: Provider;
  readonly planTier: PlanTier;
  readonly windowType: WindowType;
  readonly baselineBursts: ReadonlyArray<StoredBurst>;
  readonly recentBursts: ReadonlyArray<StoredBurst>;
  readonly nowIso: string;
}

interface ContributorShiftStats {
  readonly shifted: number;
  readonly total: number;
  readonly matchedDeltaPct: number | null;
}

function analyzeContributorShifts(
  baselineObs: ReadonlyArray<QuotaObservation>,
  recentObs: ReadonlyArray<QuotaObservation>,
  baselineRefUsd: number,
  provider: Provider,
): ContributorShiftStats {
  const baseMap = groupImpliedUsdByContributor(baselineObs, provider);
  const recentMap = groupImpliedUsdByContributor(recentObs, provider);

  let shifted = 0;
  const pairedDeltas: Array<number> = [];
  for (const [contrib, vals] of recentMap.entries()) {
    const recentMed = median(vals);
    const personal = baseMap.get(contrib);
    const personalMed = personal !== undefined && personal.length > 0 ? median(personal) : null;
    if (personalMed !== null && personalMed > 0) {
      pairedDeltas.push(((recentMed - personalMed) / personalMed) * 100);
    }
    const refUsd = personalMed ?? baselineRefUsd;
    if (refUsd > 0 && ((recentMed - refUsd) / refUsd) * 100 <= NERF_SHIFT_THRESHOLD_PCT) {
      shifted += 1;
    }
  }

  return {
    shifted,
    total: recentMap.size,
    matchedDeltaPct: pairedDeltas.length > 0 ? Number(median(pairedDeltas).toFixed(2)) : null,
  };
}

function evaluateSeverity(params: {
  readonly canaryChangePct: number | null;
  readonly recentCanaryCount: number;
  readonly communityChangePct: number;
  readonly shiftedContributors: number;
  readonly nonOverlappingCi: boolean;
}): AlertSeverity {
  if (
    params.canaryChangePct !== null &&
    params.canaryChangePct <= NERF_SHIFT_THRESHOLD_PCT &&
    params.recentCanaryCount >= CANARY_MIN_RUNS_FOR_CONFIRMATION
  ) {
    return "canary_confirmed";
  }
  if (
    params.communityChangePct <= NERF_SHIFT_THRESHOLD_PCT &&
    params.shiftedContributors >= COMMUNITY_QUORUM_CONTRIBUTORS &&
    params.nonOverlappingCi
  ) {
    return "community_quorum";
  }
  if (
    (params.canaryChangePct !== null && params.canaryChangePct <= NERF_SHIFT_THRESHOLD_PCT) ||
    (params.communityChangePct <= NERF_SHIFT_THRESHOLD_PCT && params.shiftedContributors >= 5)
  ) {
    return "watching";
  }
  return "normal";
}

/**
 * Compare a rolling 7-day baseline against the last 6 hours to detect silent quota nerfs.
 * Only triggers a public alert when either an unforgeable Canary confirms the drop
 * across >=2 runs, or >=25 independent contributors shift with non-overlapping 95% CIs.
 */
export function detectNerfShift(input: NerfDetectionInput): NerfAlert | null {
  const baseCommunity = filterMadOutliers(
    input.baselineBursts.filter((b) => !b.is_canary && b.status === "accepted"),
    input.provider,
  ).accepted;
  const recentCommunity = filterMadOutliers(
    input.recentBursts.filter((b) => !b.is_canary && b.status === "accepted"),
    input.provider,
  ).accepted;

  const baseCanary = input.baselineBursts.filter((b) => b.is_canary && b.status === "accepted");
  const recentCanary = input.recentBursts.filter((b) => b.is_canary && b.status === "accepted");

  const baseEst = estimateWindowValue(baseCommunity, input.provider, { bootstrapSamples: 80, seed: 41 });
  const recentEst = estimateWindowValue(recentCommunity, input.provider, { bootstrapSamples: 80, seed: 43 });

  const baseCanaryVals = baseCanary.map((b) => estimateBurstImpliedUsd(b, input.provider)).filter((v) => v > 0);
  const recentCanaryVals = recentCanary.map((b) => estimateBurstImpliedUsd(b, input.provider)).filter((v) => v > 0);

  const canaryBaselineUsd = baseCanaryVals.length > 0 ? Number(median(baseCanaryVals).toFixed(2)) : null;
  const canaryCurrentUsd = recentCanaryVals.length > 0 ? Number(median(recentCanaryVals).toFixed(2)) : null;
  const canaryChangePct = percentDelta(canaryCurrentUsd, canaryBaselineUsd);

  const baselineUsd = baseEst?.q25Usd ?? canaryBaselineUsd;
  const currentUsd = recentEst?.q25Usd ?? canaryCurrentUsd;
  const changePct = percentDelta(currentUsd, baselineUsd);
  if (baselineUsd === null || currentUsd === null || changePct === null) {
    return null;
  }

  const shifts = analyzeContributorShifts(baseCommunity, recentCommunity, baselineUsd, input.provider);
  const nonOverlappingCi =
    baseEst !== null && recentEst !== null ? recentEst.ci95HighUsd < baseEst.ci95LowUsd : false;

  const severity = evaluateSeverity({
    canaryChangePct,
    recentCanaryCount: recentCanaryVals.length,
    communityChangePct: changePct,
    shiftedContributors: shifts.shifted,
    nonOverlappingCi,
  });

  if (severity === "normal") return null;

  const primaryDelta = canaryChangePct !== null && severity === "canary_confirmed" ? canaryChangePct : changePct;
  const qualifier =
    severity === "canary_confirmed"
      ? `Confirmed by ${recentCanaryVals.length} canary runs`
      : severity === "community_quorum"
        ? `${shifts.shifted} of ${shifts.total} independent contributors shifted`
        : `Early shift across ${shifts.shifted} contributors`;

  return {
    id: `${input.provider}:${input.planTier}:${input.windowType}:${input.nowIso.slice(0, 13)}`,
    provider: input.provider,
    plan_tier: input.planTier,
    window_type: input.windowType,
    severity,
    detected_at: input.nowIso,
    baseline_7d_usd: baselineUsd,
    current_6h_usd: currentUsd,
    change_pct: changePct,
    canary_baseline_usd: canaryBaselineUsd,
    canary_current_usd: canaryCurrentUsd,
    canary_change_pct: canaryChangePct,
    shifted_contributors: shifts.shifted,
    total_contributors: shifts.total,
    matched_delta_pct: shifts.matchedDeltaPct,
    summary: `${input.provider} (${input.planTier}, ${input.windowType}) implied window value moved ${primaryDelta}% vs 7d baseline. ${qualifier}.`,
  };
}

/**
 * Bucket accepted bursts into a 7 (Sun..Sat) x 24 UTC hour matrix to expose
 * dynamic peak-hour throttling versus off-peak windows.
 */
export function buildPeakOffPeakHeatmap(
  bursts: ReadonlyArray<StoredBurst>,
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  nowIso: string,
): HeatmapResponse {
  const accepted = filterMadOutliers(
    bursts.filter((b) => b.status === "accepted"),
    provider,
  ).accepted;

  const slotBursts = Array.from<Array<StoredBurst> | undefined>({ length: 7 * 24 });
  for (const burst of accepted) {
    const dt = new Date(burst.bucket_utc);
    const slot = dt.getUTCDay() * 24 + dt.getUTCHours();
    const list = slotBursts[slot];
    if (list !== undefined) list.push(burst);
    else slotBursts[slot] = [burst];
  }

  const cells: Array<HeatmapCell> = [];
  const allValues: Array<number> = [];
  const peakValues: Array<number> = [];
  const offpeakValues: Array<number> = [];

  for (let day = 0; day < 7; day++) {
    for (let hour = 0; hour < 24; hour++) {
      const list = slotBursts[day * 24 + hour];
      if (list === undefined || list.length === 0) {
        cells.push({
          day_of_week: day,
          utc_hour: hour,
          implied_usd: null,
          burst_count: 0,
          unique_contributors: 0,
        });
        continue;
      }

      const contributors = new Set(list.map((b) => b.contributor_hash)).size;
      const vals = list.map((b) => estimateBurstImpliedUsd(b, provider)).filter((v) => v > 0);
      const cellUsd = vals.length >= 2 ? Number(median(vals).toFixed(2)) : null;
      cells.push({
        day_of_week: day,
        utc_hour: hour,
        implied_usd: cellUsd,
        burst_count: list.length,
        unique_contributors: contributors,
      });
      if (cellUsd !== null) {
        allValues.push(cellUsd);
        const isWeekday = day >= 1 && day <= 5;
        if (isWeekday && hour >= 13 && hour <= 20) peakValues.push(cellUsd);
        else if (!isWeekday || hour <= 8 || hour >= 22) offpeakValues.push(cellUsd);
      }
    }
  }

  const avg = (arr: ReadonlyArray<number>): number | null =>
    arr.length > 0 ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)) : null;

  const medianUsd = allValues.length > 0 ? Number(median(allValues).toFixed(2)) : null;
  const peakAvgUsd = avg(peakValues);
  const offpeakAvgUsd = avg(offpeakValues);

  return {
    provider,
    plan_tier: planTier,
    window_type: windowType,
    generated_at: nowIso,
    median_usd: medianUsd,
    peak_avg_usd: peakAvgUsd,
    offpeak_avg_usd: offpeakAvgUsd,
    peak_throttle_pct: percentDelta(peakAvgUsd, offpeakAvgUsd),
    cells,
  };
}

/**
 * Track verbosity and reasoning-token inflation over time by (model, reasoning_effort, cli_version).
 */
export function buildVerbosityTrends(
  bursts: ReadonlyArray<StoredBurst>,
): ReadonlyArray<VerbosityPoint> {
  const groups = new Map<
    string,
    {
      readonly day_utc: string;
      readonly model: StoredBurst["model"];
      readonly reasoning_effort: StoredBurst["reasoning_effort"];
      readonly cli_version: StoredBurst["cli_version"];
      readonly outputPerTurn: Array<number>;
      readonly reasoningPerTurn: Array<number>;
    }
  >();

  for (const burst of bursts) {
    if (burst.status !== "accepted" || burst.turns <= 0) continue;
    const dayUtc = floorToUtcDayIso(burst.bucket_utc);
    const key = `${dayUtc}|${burst.model}|${burst.reasoning_effort}|${burst.cli_version}`;
    const existing = groups.get(key);
    const outTurn = burst.delta_output_tokens / burst.turns;
    const reasonTurn = burst.delta_reasoning_tokens / burst.turns;
    if (existing !== undefined) {
      existing.outputPerTurn.push(outTurn);
      existing.reasoningPerTurn.push(reasonTurn);
    } else {
      groups.set(key, {
        day_utc: dayUtc,
        model: burst.model,
        reasoning_effort: burst.reasoning_effort,
        cli_version: burst.cli_version,
        outputPerTurn: [outTurn],
        reasoningPerTurn: [reasonTurn],
      });
    }
  }

  return [...groups.values()]
    .map((g) => ({
      day_utc: g.day_utc,
      model: g.model,
      reasoning_effort: g.reasoning_effort,
      cli_version: g.cli_version,
      median_output_per_turn: Math.round(median(g.outputPerTurn)),
      median_reasoning_per_turn: Math.round(median(g.reasoningPerTurn)),
      burst_count: g.outputPerTurn.length,
    }))
    .sort((a, b) => a.day_utc.localeCompare(b.day_utc));
}
