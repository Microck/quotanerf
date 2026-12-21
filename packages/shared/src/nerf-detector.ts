import {
  estimateBurstImpliedUsd,
  estimateWindowValue,
  median,
  percentDelta,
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

export interface NerfDetectionInput {
  readonly provider: Provider;
  readonly planTier: PlanTier;
  readonly windowType: WindowType;
  readonly weights?: ReadonlyMap<string, number>;
  readonly baselineBursts: ReadonlyArray<StoredBurst>;
  readonly recentBursts: ReadonlyArray<StoredBurst>;
  readonly nowIso: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A burst only counts toward a paired comparison (headline % and alerts) when the server
 * received it at most this long after it ended. Later uploads (first sync, a machine that
 * was offline) stay stored and charted, but they are history the server did not see
 * arrive, so they cannot form a baseline.
 */
export const ON_TIME_RECEIPT_HOURS = 24;
export const MAX_CLOCK_SKEW_MS = 10 * 60_000;
/** Distinct days with on-time reports an installation needs to reach full vote weight. */
export const TENURE_FULL_WEIGHT_DAYS = 7;
/** Tenure only looks at bursts from this many days back; callers must pass at least this much history. */
export const TENURE_LOOKBACK_DAYS = 30;

/** True when the server received the burst within ON_TIME_RECEIPT_HOURS of its end. */
export function receivedOnTime(row: StoredBurst): boolean {
  const lagMs = Date.parse(row.received_at) - Date.parse(row.end_ts);
  return lagMs >= -MAX_CLOCK_SKEW_MS && lagMs <= ON_TIME_RECEIPT_HOURS * 60 * 60 * 1000;
}

/**
 * Vote weight for an installation the server has seen reporting on time on `activeDays`
 * distinct days. The first day earns nothing, so a key registered today has no say; each
 * further day adds 1/(TENURE_FULL_WEIGHT_DAYS - 1) up to a cap of 1. Keys created together
 * gain weight a day at a time instead of all at once after a fixed waiting period.
 */
export function tenureWeight(activeDays: number): number {
  return Math.min(1, Math.max(0, activeDays - 1) / (TENURE_FULL_WEIGHT_DAYS - 1));
}

/**
 * Per-installation vote weights from server-observed reporting history.
 *
 * Only accepted bursts received on time, at or before `nowIso`, from the last
 * TENURE_LOOKBACK_DAYS (by bucket) count. Days are 24h periods counted from the
 * installation's first such receipt, so reporting either side of midnight is still one day.
 * Installations with no on-time history are absent (weight 0). Reused by every consumer
 * of paired changes so the headline, alerts and rebuilds weigh votes identically.
 */
export function reporterWeights(history: readonly StoredBurst[], nowIso: string): Map<string, number> {
  const now = Date.parse(nowIso);
  const since = now - TENURE_LOOKBACK_DAYS * DAY_MS;
  const receipts = new Map<string, number[]>();
  for (const row of history) {
    if (row.status !== "accepted" || !receivedOnTime(row)) continue;
    const received = Date.parse(row.received_at);
    if (received > now || Date.parse(row.bucket_utc) < since) continue;
    const list = receipts.get(row.contributor_hash);
    if (list) list.push(received);
    else receipts.set(row.contributor_hash, [received]);
  }
  const weights = new Map<string, number>();
  for (const [id, times] of receipts) {
    const first = times.reduce((a, b) => Math.min(a, b));
    const days = new Set(times.map((t) => Math.floor((t - first) / DAY_MS))).size;
    weights.set(id, tenureWeight(days));
  }
  return weights;
}

/** A burst that may enter a paired comparison: accepted, on time and from an installation with weight. */
export function countsAsVote(row: StoredBurst, weights: ReadonlyMap<string, number>): boolean {
  return row.status === "accepted" && (weights.get(row.contributor_hash) ?? 0) > 0 && receivedOnTime(row);
}

// Compare like workloads, then collapse all matching models into one vote per installation.
export function pairedChanges(base: readonly StoredBurst[], recent: readonly StoredBurst[], weights: ReadonlyMap<string, number>) {
  const groups = new Map<string, {id: string; before: StoredBurst[]; after: StoredBurst[]}>();
  for (const [rows, side] of [[base, "before"], [recent, "after"]] as const) {
    for (const row of rows) {
      const id = row.contributor_hash;
      if (!countsAsVote(row, weights)) continue;
      const key = JSON.stringify([id, row.provider, row.plan_tier, row.window_type, row.model, row.reasoning_effort]);
      const group = groups.get(key) ?? {id, before: [], after: []};
      group[side].push(row);
      groups.set(key, group);
    }
  }
  const deltas = new Map<string, number[]>();
  const baselineRows: StoredBurst[] = [];
  const recentRows: StoredBurst[] = [];
  const value = (row: StoredBurst) => estimateBurstImpliedUsd(row, row.provider);
  for (const {id, before, after} of groups.values()) {
    if (!before.length || !after.length) continue;
    const previous = median(before.map(value));
    const current = median(after.map(value));
    if (previous <= 0 || current <= 0) continue;
    baselineRows.push(...before);
    recentRows.push(...after);
    const list = deltas.get(id) ?? [];
    list.push((current / previous - 1) * 100);
    deltas.set(id, list);
  }
  const votes = Array.from(deltas, ([id, values]) => ({id, delta: median(values), weight: weights.get(id)!}))
    .sort((a,b) => a.delta - b.delta);
  const shifted = votes.filter(v => v.delta <= NERF_SHIFT_THRESHOLD_PCT);
  const sum = (items: typeof votes) => items.reduce((total, vote) => total + vote.weight, 0);
  const totalWeight = sum(votes);
  let remaining = totalWeight / 2;
  const midpoint = votes.find(v => (remaining -= v.weight) <= 0);
  return {
    baselineRows, recentRows, total: votes.length, shifted: shifted.length,
    totalWeight: Number(totalWeight.toFixed(2)),
    influence: Number(sum(shifted).toFixed(2)),
    matchedDeltaPct: midpoint ? Number(midpoint.delta.toFixed(2)) : null,
    // Share of the total vote weight held by installations at full tenure weight.
    establishedSharePct: totalWeight > 0 ? Math.round(sum(votes.filter(v => v.weight >= 1)) / totalWeight * 100) : null,
  };
}

function evaluateSeverity(params: {
  readonly communityChangePct: number;
  readonly shiftedContributors: number;
  readonly nonOverlappingCi: boolean;
}): AlertSeverity {
  if (
    params.communityChangePct <= NERF_SHIFT_THRESHOLD_PCT &&
    params.shiftedContributors >= COMMUNITY_QUORUM_CONTRIBUTORS &&
    params.nonOverlappingCi
  ) {
    return "community_quorum";
  }
  if (
    params.communityChangePct <= NERF_SHIFT_THRESHOLD_PCT &&
    params.shiftedContributors >= 5
  ) {
    return "watching";
  }
  return "normal";
}

/**
 * Compare a rolling 7-day baseline against the last 6 hours to detect silent quota nerfs.
 * Only triggers a confirmed public alert when >=25 independent contributors shift with non-overlapping 95% CIs.
 * Contributor counts in the thresholds are tenure weights (see reporterWeights), so new
 * installations cannot reach a watch or a quorum on their own.
 */
export function detectNerfShift(input: NerfDetectionInput): NerfAlert | null {
  const weights = input.weights ?? reporterWeights([...input.baselineBursts, ...input.recentBursts], input.nowIso);
  // Only votes reach the outlier filter, so reports without weight cannot push real ones out.
  const baseCommunity = filterMadOutliers(
    input.baselineBursts.filter((b) => countsAsVote(b, weights)),
    input.provider,
    3,
    weights,
  ).accepted;
  const recentCommunity = filterMadOutliers(
    input.recentBursts.filter((b) => countsAsVote(b, weights)),
    input.provider,
    3,
    weights,
  ).accepted;

  const shifts = pairedChanges(baseCommunity, recentCommunity, weights);
  const baseEst = estimateWindowValue(shifts.baselineRows, input.provider, { bootstrapSamples: 80, seed: 41 });
  const recentEst = estimateWindowValue(shifts.recentRows, input.provider, { bootstrapSamples: 80, seed: 43 });

  const baselineUsd = baseEst?.q25Usd ?? null;
  const currentUsd = recentEst?.q25Usd ?? null;
  const changePct = percentDelta(currentUsd, baselineUsd);
  if (baselineUsd === null || currentUsd === null || changePct === null) {
    return null;
  }

  const nonOverlappingCi =
    baseEst !== null && recentEst !== null ? recentEst.ci95HighUsd < baseEst.ci95LowUsd : false;

  const severity = evaluateSeverity({
    communityChangePct: shifts.matchedDeltaPct ?? 0,
    shiftedContributors: shifts.influence,
    nonOverlappingCi,
  });

  if (severity === "normal") return null;

  const primaryDelta = shifts.matchedDeltaPct ?? changePct;
  const qualifier =
    severity === "community_quorum"
      ? `${shifts.shifted} of ${shifts.total} matched installations shifted`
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
    change_pct: primaryDelta,
    shifted_contributors: shifts.shifted,
    total_contributors: shifts.total,
    matched_delta_pct: shifts.matchedDeltaPct,
    summary: `${input.provider} (${input.planTier}, ${input.windowType}) implied window value moved ${primaryDelta}% vs 7d baseline. ${qualifier}; ${shifts.establishedSharePct ?? 0}% of the vote is from established installations.`,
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
      const cellUsd = vals.length >= 1 ? Number(median(vals).toFixed(2)) : null;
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
