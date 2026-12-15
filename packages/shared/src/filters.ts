import { estimateBurstImpliedUsd, median, type QuotaObservation } from "./estimator.ts";
import { totalTokensOf } from "./pricing.ts";
import { floorToUtcHourIso, type BurstStatus, type Provider, type TelemetryPayload } from "./schemas.ts";

export interface ExistingBurstInterval {
  readonly machine_id: string;
  readonly window_resets_at_bucket: string;
  readonly start_ts: string;
  readonly end_ts: string;
  readonly delta_pct: number;
  readonly status: BurstStatus;
}

export interface BurstClassification {
  readonly status: BurstStatus;
  readonly reason?: string;
}

const MAX_5H_BURST_MS = 6 * 60 * 60 * 1000;
const MAX_7D_BURST_MS = 48 * 60 * 60 * 1000;
const MAX_WINDOW_CUMULATIVE_PCT = 105;

/**
 * Exact half-open interval overlap check across machines for the same contributor.
 * Rejects concurrent multi-machine quota bleed while preserving sequential bursts
 * even inside the same UTC hour.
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
 * Apply Layer-3 server-side physics, monotonicity, zero-token bleed diagnostic,
 * and multi-machine exact interval-overlap checks before storing a burst.
 */
export function classifyIncomingBurst(
  incoming: TelemetryPayload,
  existingForContributor: ReadonlyArray<ExistingBurstInterval>,
  options?: { readonly isCanary?: boolean },
): BurstClassification {
  const startMs = Date.parse(incoming.start_ts);
  const endMs = Date.parse(incoming.end_ts);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) {
    return { status: "monotonicity_rejected", reason: "end_ts precedes start_ts" };
  }

  const maxSpan = incoming.window_type === "5h" ? MAX_5H_BURST_MS : MAX_7D_BURST_MS;
  if (endMs - startMs > maxSpan) {
    return { status: "monotonicity_rejected", reason: "burst interval exceeds window span" };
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

  const minDelta = options?.isCanary === true ? 0.1 : incoming.window_type === "5h" ? 2.0 : 1.0;
  if (incoming.delta_pct < minDelta) {
    return {
      status: "outlier_excluded",
      reason: `delta_pct below minimum resolution threshold (${minDelta}%)`,
    };
  }

  return checkExistingIntervals(incoming, startMs, endMs, existingForContributor);
}

function checkExistingIntervals(
  incoming: TelemetryPayload,
  startMs: number,
  endMs: number,
  existingForContributor: ReadonlyArray<ExistingBurstInterval>,
): BurstClassification {
  let sameWindowPct = incoming.delta_pct;
  for (const prev of existingForContributor) {
    if (prev.machine_id !== incoming.machine_id) {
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
  if (sameWindowPct > MAX_WINDOW_CUMULATIVE_PCT) {
    return {
      status: "monotonicity_rejected",
      reason: "cumulative delta_pct exceeds 100% window capacity",
    };
  }
  return { status: "accepted" };
}

export interface MadFilterResult<T extends QuotaObservation> {
  readonly accepted: ReadonlyArray<T>;
  readonly outliers: ReadonlyArray<T>;
  readonly medianImpliedUsd: number;
  readonly mad: number;
}

/**
 * Filter observations whose implied window value lies more than 3 * MAD from
 * the group median (with consistency factor 1.4826 for normal equivalence).
 */
export function filterMadOutliers<T extends QuotaObservation>(
  observations: ReadonlyArray<T>,
  provider: Provider,
  thresholdMultiplier = 3,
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
  const validValues = scored.map((s) => s.usd).filter((v) => v > 0);
  const med = median(validValues);
  const absDevs = validValues.map((v) => Math.abs(v - med));
  const rawMad = median(absDevs);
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
