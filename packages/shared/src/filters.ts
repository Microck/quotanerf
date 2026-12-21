import { estimateBurstImpliedUsd, median, type QuotaObservation } from "./estimator.ts";
import { totalTokensOf } from "./pricing.ts";
import { floorToUtcHourIso, type BurstStatus, type Provider, type TelemetryPayload } from "./schemas.ts";

export interface ExistingBurstInterval {
  readonly machine_id?: string;
  readonly window_resets_at_bucket: string;
  readonly start_ts: string;
  readonly end_ts: string;
  readonly delta_pct: number;
  readonly status: BurstStatus;
}

/** Any burst with v1 fields, whether a v1 client or the server built it. */
export type BurstInput = Omit<TelemetryPayload, "schema_version">;

export interface BurstClassification {
  readonly status: BurstStatus;
  readonly reason?: string;
}

export const MIN_REPORT_DELTA = { "5h": 2, "7d": 1 } as const;

// Codex and Claude report whole-integer quota percentages, where a 1% weekly
// tick can come from a single tiny prompt crossing an integer boundary.
// Antigravity reports high-precision floating-point remaining fractions, so 1%
// weekly deltas are exact.
export function minReportDelta(provider: Provider, windowType: "5h" | "7d"): number {
  if (windowType === "5h") return MIN_REPORT_DELTA["5h"];
  return provider === "antigravity" ? MIN_REPORT_DELTA["7d"] : 2;
}
export const MAX_BURST_SPAN_MS = 3 * 60 * 60 * 1000;
// Allow a full surprise mid-week provider reset on 7d windows without rejecting valid post-reset bursts.
const MAX_WINDOW_CUMULATIVE_PCT = { "5h": 105, "7d": 210 } as const;

/**
 * Exact half-open interval overlap check. Sequential bursts, even inside the same
 * UTC hour, never overlap.
 */
export function intervalsOverlap(
  aStartIso: string,
  aEndIso: string,
  bStartIso: string,
  bEndIso: string,
): boolean {
  const aStart = Date.parse(aStartIso);
  const aEnd = Date.parse(aEndIso);
  const bStart = Date.parse(bStartIso);
  const bEnd = Date.parse(bEndIso);
  if (
    Number.isNaN(aStart) ||
    Number.isNaN(aEnd) ||
    Number.isNaN(bStart) ||
    Number.isNaN(bEnd)
  ) {
    return false;
  }
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Apply Layer-3 server-side physics, monotonicity, zero-token bleed diagnostic and
 * per-window capacity checks before storing a burst. Overlaps between installations
 * that share an account are handled separately (see overlappingAccountBursts).
 */
export function classifyIncomingBurst(
  incoming: BurstInput,
  existingForContributor: ReadonlyArray<ExistingBurstInterval>,
): BurstClassification {
  const startMs = Date.parse(incoming.start_ts);
  const endMs = Date.parse(incoming.end_ts);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) {
    return { status: "monotonicity_rejected", reason: "end_ts precedes start_ts" };
  }

  if (endMs - startMs > MAX_BURST_SPAN_MS) {
    return { status: "monotonicity_rejected", reason: "burst interval exceeds max contiguous span" };
  }

  const canonicalBucket = floorToUtcHourIso(new Date(endMs));
  if (incoming.bucket_utc !== canonicalBucket) {
    return {
      status: "monotonicity_rejected",
      reason: `bucket_utc must equal canonical UTC hour ${canonicalBucket}`,
    };
  }

  const totalTokens = totalTokensOf(incoming);
  if (incoming.delta_pct > 0 && totalTokens === 0) {
    // Retain zero-token positive-delta bursts as diagnostics rather than silently
    // dropping delayed charges or external web-chat usage.
    return {
      status: "web_bleed_diagnostic",
      reason: "positive quota delta with zero local tokens",
    };
  }

  if (incoming.delta_pct <= 0) {
    return { status: "monotonicity_rejected", reason: "non-positive delta_pct" };
  }

  const minDelta = minReportDelta(incoming.provider, incoming.window_type);
  if (incoming.delta_pct < minDelta) {
    return {
      status: "outlier_excluded",
      reason: `delta_pct below minimum resolution threshold (${minDelta}%)`,
    };
  }

  return checkExistingIntervals(incoming, startMs, endMs, existingForContributor);
}

function checkExistingIntervals(
  incoming: BurstInput,
  startMs: number,
  endMs: number,
  existingForContributor: ReadonlyArray<ExistingBurstInterval>,
): BurstClassification {
  let sameWindowPct = incoming.delta_pct;
  for (const prev of existingForContributor) {
    if (
      prev.machine_id !== undefined &&
      prev.machine_id !== incoming.machine_id &&
      prev.status !== "monotonicity_rejected"
    ) {
      const prevStart = Date.parse(prev.start_ts);
      const prevEnd = Date.parse(prev.end_ts);
      if (!Number.isNaN(prevStart) && !Number.isNaN(prevEnd) && startMs < prevEnd && prevStart < endMs) {
        return {
          status: "overlap_excluded",
          reason: "overlaps another machine interval for same contributor",
        };
      }
    }
    if (
      prev.status === "accepted" &&
      prev.window_resets_at_bucket === incoming.window_resets_at_bucket
    ) {
      sameWindowPct += prev.delta_pct;
    }
  }
  const maxCumulative = MAX_WINDOW_CUMULATIVE_PCT[incoming.window_type];
  if (sameWindowPct > maxCumulative) {
    return {
      status: "monotonicity_rejected",
      reason: `cumulative delta_pct exceeds ${maxCumulative}% window capacity`,
    };
  }
  return { status: "accepted" };
}

/** A stored burst that carries the same account tag as an incoming one. */
export interface AccountBurstInterval {
  readonly id: string;
  readonly contributor_hash: string;
  readonly start_ts: string;
  readonly end_ts: string;
  readonly local_tokens: number;
}

/**
 * Quota is account-wide but tokens are counted per machine, so when two installations
 * of one account are busy at the same time, each report pairs the combined quota change
 * with only its own tokens. Return the other installations' bursts that overlap the
 * incoming one while both sides had local tokens; the caller excludes all of them.
 * A zero-token report only shows that quota moved (often because of the other
 * machine), so it never marks the other machine's report as partial.
 */
export function overlappingAccountBursts(
  incoming: Omit<AccountBurstInterval, "id">,
  sameAccount: ReadonlyArray<AccountBurstInterval>,
): ReadonlyArray<AccountBurstInterval> {
  if (incoming.local_tokens <= 0) return [];
  return sameAccount.filter((other) =>
    other.contributor_hash !== incoming.contributor_hash &&
    other.local_tokens > 0 &&
    intervalsOverlap(incoming.start_ts, incoming.end_ts, other.start_ts, other.end_ts),
  );
}

export interface MadFilterResult<T extends QuotaObservation> {
  readonly accepted: ReadonlyArray<T>;
  readonly outliers: ReadonlyArray<T>;
  readonly medianImpliedUsd: number;
  readonly mad: number;
}

export function weightedMedian(
  items: ReadonlyArray<{ readonly value: number; readonly weight: number }>,
): number {
  const valid = items.filter((item) => item.weight > 0).sort((a, b) => a.value - b.value);
  if (valid.length === 0) return 0;
  const total = valid.reduce((sum, item) => sum + item.weight, 0);
  let remaining = total / 2;
  for (const item of valid) {
    remaining -= item.weight;
    if (remaining <= 0) return item.value;
  }
  return valid[valid.length - 1]!.value;
}

/**
 * Filter observations whose implied window value lies more than 3 * MAD from
 * the group median (with consistency factor 1.4826 for normal equivalence).
 * When `weights` is supplied, both the median and MAD weight each installation's
 * observations by its tenure weight (split evenly across its observations in the
 * sample) so low-tenure Sybils cannot displace established installations.
 */
export function filterMadOutliers<T extends QuotaObservation>(
  observations: ReadonlyArray<T>,
  provider: Provider,
  thresholdMultiplier = 3,
  weights?: ReadonlyMap<string, number>,
): MadFilterResult<T> {
  if (observations.length < 4) {
    const values = observations
      .map((o) => estimateBurstImpliedUsd(o, provider))
      .filter((v) => v > 0);
    return {
      accepted: observations,
      outliers: [],
      medianImpliedUsd: median(values),
      mad: 0,
    };
  }

  const scored = observations.map((obs) => ({
    obs,
    usd: estimateBurstImpliedUsd(obs, provider),
  }));
  const valid = scored.filter((s) => s.usd > 0);
  let med: number;
  let rawMad: number;
  if (weights !== undefined) {
    const counts = new Map<string, number>();
    for (const s of valid) {
      const id = s.obs.contributor_hash;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const weighted = valid.map((s) => ({
      value: s.usd,
      weight: (weights.get(s.obs.contributor_hash) ?? 0) / counts.get(s.obs.contributor_hash)!,
    }));
    med = weightedMedian(weighted);
    rawMad = weightedMedian(weighted.map((w) => ({ value: Math.abs(w.value - med), weight: w.weight })));
  } else {
    const validValues = valid.map((s) => s.usd);
    med = median(validValues);
    rawMad = median(validValues.map((v) => Math.abs(v - med)));
  }
  // Floor MAD at 5% of median so tightly clustered synthetic/canary runs do not
  // erroneously reject tiny legitimate variance.
  const scaledMad = Math.max(1.4826 * rawMad, med * 0.05);

  const accepted: Array<T> = [];
  const outliers: Array<T> = [];
  for (const item of scored) {
    if (item.usd <= 0 || Math.abs(item.usd - med) > thresholdMultiplier * scaledMad) {
      outliers.push(item.obs);
    } else {
      accepted.push(item.obs);
    }
  }

  return {
    accepted,
    outliers,
    medianImpliedUsd: Number(med.toFixed(2)),
    mad: Number(scaledMad.toFixed(2)),
  };
}
