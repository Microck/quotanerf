import { Effect, Option, Schema } from "effect";
import {
  buildPeakOffPeakHeatmap,
  buildVerbosityTrends,
  COMMUNITY_QUORUM_CONTRIBUTORS,
  countsAsVote,
  ON_TIME_RECEIPT_HOURS,
  pairedChanges,
  reporterWeights,
  TENURE_FULL_WEIGHT_DAYS,
  TENURE_LOOKBACK_DAYS,
  DashboardEstimates,
  detectNerfShift,
  estimateBurstImpliedUsd,
  estimateWindowValue,
  filterMadOutliers,
  formatUtcIso,
  HeatmapResponse,
  MAX_BURST_SPAN_MS,
  median,
  ModelCostDay,
  minReportDelta,
  NERF_SHIFT_THRESHOLD_PCT,
  PLAN_TIER_CATALOG,
  REFERENCE_WORKLOADS,
  TimeseriesResponse,
  weightedMedian,
  WINDOW_TYPES,
  type MethodologyResponse,
  type NerfAlert,
  type PlanTier,
  type Provider,
  type ProviderTierSummary,
  type SnapshotMetadata,
  type StoredBurst,
  type TimeRange,
  type TimeseriesPoint,
  type WindowType,
} from "@quotanerf/shared";
import {
  AlertWebhook,
  BurstStore,
  CacheStore,
  SnapshotStore,
  type CacheStoreInterface,
  type HourlyAggregateRow,
  type StorageError,
} from "./storage.ts";
import { loadCatalog } from "./catalog.ts";
import { costCloseDay, costSeries } from "./model-costs.ts";
import { countAccountsOnce, loadAccountOwners } from "./account-tags.ts";

const CostCodec = Schema.fromJsonString(Schema.Array(ModelCostDay));

function costKey(version: string, provider: Provider, window: WindowType, now: string) {
  return `cost:v2:${version}:${provider}:${window}:${costCloseDay(now)}`;
}

function cachedCosts(cache: CacheStoreInterface, key: string) {
  return readCachedJson(cache, key, CostCodec).pipe(Effect.orElseSucceed(() => null));
}

// Cron-only daily cost fit over the contributor-normalized slices already loaded
// by hourly aggregation. Cold GETs read this cache or return [].
const fitDailyCosts = Effect.fn("Aggregator.fitDailyCosts")(function* (
  cache: CacheStoreInterface, key: string, catalog: Effect.Success<ReturnType<typeof loadCatalog>>,
  provider: Provider, window: WindowType, now: string, grouped: ReturnType<typeof groupBySlice>,
) {
  const rows = [...grouped.values()].filter(s => s[0]?.provider === provider && s[0].window_type === window);
  const result = costSeries(rows, now, catalog.rate, eligibleReports);
  yield* cache.put(key, JSON.stringify(result), 90000).pipe(Effect.ignore);
  return result;
});

const resolveDailyCosts = Effect.fn("Aggregator.resolveDailyCosts")(function* (
  cache: CacheStoreInterface,
  costs: Map<string, readonly ModelCostDay[] | null>,
  catalog: Effect.Success<ReturnType<typeof loadCatalog>>,
  provider: Provider,
  window: WindowType,
  now: string,
  grouped: ReturnType<typeof groupBySlice>,
  shouldFit: boolean,
) {
  const group = provider + "|" + window;
  if (costs.has(group)) return costs.get(group) ?? null;
  const costCacheKey = costKey(catalog.version, provider, window, now);
  const daily = yield* cachedCosts(cache, costCacheKey);
  const resolved = daily ?? (shouldFit
    ? yield* fitDailyCosts(cache, costCacheKey, catalog, provider, window, now, grouped)
    : null);
  costs.set(group, resolved);
  return resolved;
});

function costRange(points: readonly ModelCostDay[], plan: PlanTier, range: TimeRange, now: string) {
  const since = shiftIsoHours(costCloseDay(now) + "T00:00:00Z", -24 * rangeDays(range)).slice(0, 10);
  return points.filter(p => p.plan_tier === plan && p.day >= since);
}

function summaryKey(version: string) {
  return `dashboard:v8:summary:${version}`;
}

function cacheKeyTimeseries(
  version: string,
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  range: TimeRange,
): string {
  return `dashboard:v9:ts:${version}:${provider}:${planTier}:${windowType}:${range}`;
}

function cacheKeyHeatmap(
  version: string,
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
): string {
  return `dashboard:v8:heatmap:${version}:${provider}:${planTier}:${windowType}`;
}

function shiftIsoHours(baseIso: string, deltaHours: number): string {
  const ms = Date.parse(baseIso) + deltaHours * 60 * 60 * 1000;
  return formatUtcIso(new Date(ms));
}

function rangeDays(range: TimeRange): number {
  if (range === "7d") return 7;
  if (range === "30d") return 30;
  return 90;
}

function nullableEstimateFields(est: ReturnType<typeof estimateWindowValue>) {
  if (est === null) {
    return {
      q20: null,
      q25: null,
      q30: null,
      q50: null,
      ciLow: null,
      ciHigh: null,
      iqrLow: null,
      iqrHigh: null,
      contributors: 0,
      betaQ25: null,
    };
  }
  return {
    q20: est.q20Usd,
    q25: est.q25Usd,
    q30: est.q30Usd,
    q50: est.q50Usd,
    ciLow: est.ci95LowUsd,
    ciHigh: est.ci95HighUsd,
    iqrLow: est.iqrP25Usd,
    iqrHigh: est.iqrP75Usd,
    contributors: est.uniqueContributors,
    betaQ25: est.betaQ25,
  };
}

/**
 * Plausible implied-USD range for a slice, from the whole slice's accepted bursts.
 *
 * - maxUsd (median + 5 * scaled MAD) drops delayed-quota spikes in low-volume hours,
 *   where per-hour MAD is a no-op (< 4 bursts) and one spike would stretch the Y-axis.
 * - minUsd (10% of median) drops partial web bleed: quota burned in web chat or on
 *   another machine during a tiny CLI turn (e.g. $0.02 of tokens for 20% of quota)
 *   implies a limit of cents. `web_bleed_diagnostic` only catches zero-token bursts.
 *   A real cut leaves 50% (or even 20%) of the median, never < 10%, so nerfs survive.
 *
 * Below 4 valid bursts there is no stable median, so nothing is filtered.
 */
function sliceBoundsUsd(
  bursts: ReadonlyArray<StoredBurst>,
  provider: Provider,
  weights?: ReadonlyMap<string, number>,
) {
  const valid = bursts
    .filter((b) => b.status === "accepted")
    .map((b) => ({ contributor_hash: b.contributor_hash, usd: estimateBurstImpliedUsd(b, provider) }))
    .filter((v) => v.usd > 0);
  if (valid.length < 4) return { minUsd: 0, maxUsd: Number.POSITIVE_INFINITY };
  let med: number;
  let rawMad: number;
  if (weights !== undefined) {
    const counts = new Map<string, number>();
    for (const v of valid) counts.set(v.contributor_hash, (counts.get(v.contributor_hash) ?? 0) + 1);
    const weighted = valid.map((v) => ({
      value: v.usd,
      weight: (weights.get(v.contributor_hash) ?? 0) / counts.get(v.contributor_hash)!,
    }));
    med = weightedMedian(weighted);
    rawMad = weightedMedian(weighted.map((w) => ({ value: Math.abs(w.value - med), weight: w.weight })));
  } else {
    const values = valid.map((v) => v.usd);
    med = median(values);
    rawMad = median(values.map((v) => Math.abs(v - med)));
  }
  const scaledMad = Math.max(1.4826 * rawMad, med * 0.05);
  return { minUsd: med * 0.1, maxUsd: med + 5 * scaledMad };
}

/**
 * Drop accepted bursts outside the slice bounds. Run once per slice, before hourly
 * points, the headline summary and nerf detection, so all three see the same data.
 * Non-accepted rows (web-bleed diagnostics) pass through for their counters.
 */
export function withinSliceBounds<T extends StoredBurst>(
  bursts: readonly T[],
  provider: Provider,
  weights?: ReadonlyMap<string, number>,
): T[] {
  const { minUsd, maxUsd } = sliceBoundsUsd(bursts, provider, weights);
  return bursts.filter((b) => {
    if (b.status !== "accepted") return true;
    const usd = estimateBurstImpliedUsd(b, provider);
    return usd >= minUsd && usd <= maxUsd;
  });
}

// A chart point widens backwards from its hour until it covers this many installations...
const POINT_MIN_CONTRIBUTORS = 5;
// ...but never past this many hours, so a real cut still reaches the line within a day.
const POINT_MAX_WINDOW_HOURS = 24;

/**
 * One chart row per hour that has reports. Each row is estimated over the trailing window
 * (bucket - w, bucket], where w is the smallest whole number of hours (1..24) holding
 * POINT_MIN_CONTRIBUTORS installations. Busy hours stay hourly; quiet hours pool up to a
 * day instead of plotting one person's run as the community value. unique_contributors and
 * burst_count describe the window actually used. Timestamps stay on the hourly grid, so
 * TimeseriesPoint and the stored hourly_aggregates rows keep their shape.
 *
 * `bursts` must already be bounds-filtered (see withinSliceBounds); order does not matter.
 * Only buckets at or after `emitSinceUtc` produce rows; earlier bursts still feed windows.
 * Buckets found in `stored` reuse that row instead of re-running the estimator.
 */
function buildWindowedRows(
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  bursts: ReadonlyArray<StoredBurst>,
  nowIso: string,
  emitSinceUtc = "",
  stored: ReadonlyMap<string, HourlyAggregateRow> = new Map(),
): Array<HourlyAggregateRow> {
  const byBucket = groupByBucket(bursts);
  const buckets = [...byBucket.keys()].sort();
  const rows: Array<HourlyAggregateRow> = [];
  for (let i = 0; i < buckets.length; i++) {
    const bucketUtc = buckets[i]!;
    if (bucketUtc < emitSinceUtc) continue;
    const known = stored.get(bucketUtc);
    if (known !== undefined) {
      rows.push(known);
      continue;
    }
    const windowStart = shiftIsoHours(bucketUtc, -POINT_MAX_WINDOW_HOURS);
    const contributors = new Set<string>();
    const windowBursts: Array<StoredBurst> = [];
    // Walk back one hourly bucket at a time; stop at quorum or the 24h cap.
    for (let j = i; j >= 0 && buckets[j]! > windowStart; j--) {
      for (const b of byBucket.get(buckets[j]!)!) {
        windowBursts.push(b);
        if (b.status === "accepted") contributors.add(b.contributor_hash);
      }
      if (contributors.size >= POINT_MIN_CONTRIBUTORS) break;
    }
    rows.push(computeHourlyRow(provider, planTier, windowType, bucketUtc, windowBursts, nowIso));
  }
  return rows;
}

function computeHourlyRow(
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  bucketUtc: string,
  bucketBursts: ReadonlyArray<StoredBurst>,
  nowIso: string,
): HourlyAggregateRow {
  const communityClean = filterMadOutliers(
    bucketBursts.filter((b) => b.status === "accepted"),
    provider,
  ).accepted;

  const est = nullableEstimateFields(
    estimateWindowValue(communityClean, provider, {
      bootstrapSamples: 25,
      seed: Date.parse(bucketUtc) >>> 0,
    }),
  );

  const turnBursts = communityClean.filter((b) => b.turns > 0);
  const outPerTurn = turnBursts.map((b) => b.delta_output_tokens / b.turns);
  const reasonPerTurn = turnBursts.map((b) => b.delta_reasoning_tokens / b.turns);

  return {
    provider,
    plan_tier: planTier,
    window_type: windowType,
    bucket_utc: bucketUtc,
    community_q20_usd: est.q20,
    community_q25_usd: est.q25,
    community_q30_usd: est.q30,
    community_q50_usd: est.q50,
    ci95_low_usd: est.ciLow,
    ci95_high_usd: est.ciHigh,
    iqr_p25_usd: est.iqrLow,
    iqr_p75_usd: est.iqrHigh,
    unique_contributors: est.contributors,
    burst_count: communityClean.length,
    median_output_per_turn: outPerTurn.length > 0 ? Math.round(median(outPerTurn)) : null,
    median_reasoning_per_turn: reasonPerTurn.length > 0 ? Math.round(median(reasonPerTurn)) : null,
    beta_q25_json: est.betaQ25 !== null ? JSON.stringify(est.betaQ25) : null,
    updated_at: nowIso,
  };
}

// Exclude coordinated copies from estimates without erasing raw audit records.
// The hourly cap already bounds an installation to one accepted report per slice.
// Vote weight is not applied here: new installations and late uploads still reach the charts.
export function eligibleReports<T extends StoredBurst>(rows: readonly T[], nowIso: string): T[] {
  // Exclude future buckets before they can influence duplicate and volume filters.
  const now = Date.parse(nowIso);
  rows = rows.filter(row => Date.parse(row.bucket_utc) <= now);
  const copies = new Map<string, Set<string>>();
  const sessions = new Map<string, Set<string>>();
  const firstSeen = new Map<string, number>();
  const volume = new Map<string, number>();
  for (const r of rows) {
    if (r.status !== "accepted") continue;
    const id = r.contributor_hash;
    const received = Date.parse(r.received_at);
    firstSeen.set(id, Math.min(firstSeen.get(id) ?? received, received));
    if (received >= now - 3600_000) volume.set(id,(volume.get(id) ?? 0)+1);
    const fingerprint = [r.provider,r.model,r.plan_tier,r.window_type,r.start_ts,r.end_ts,
      r.delta_input_tokens,r.delta_output_tokens,r.delta_cached_tokens,r.delta_pct].join("|");
    const owners = copies.get(fingerprint) ?? new Set<string>();
    owners.add(id);
    copies.set(fingerprint,owners);
    const timing = [r.provider,r.model,r.window_type,r.start_ts,r.end_ts].join("|");
    const synchronized = sessions.get(timing) ?? new Set<string>();
    synchronized.add(id);
    sessions.set(timing,synchronized);
  }
  const excluded = new Set<string>();
  for (const ids of copies.values()) if (ids.size >= 2) for (const id of ids) excluded.add(id);
  const hits = new Map<string,number>();
  for (const ids of sessions.values()) {
    if (ids.size < 5) continue;
    for (const id of ids) hits.set(id,(hits.get(id) ?? 0)+1);
  }
  const registrations = new Map<number,number>();
  for (const time of firstSeen.values()) {
    const minute = Math.floor(time/60000);
    registrations.set(minute,(registrations.get(minute) ?? 0)+1);
  }
  return rows.filter(r => {
    const id = r.contributor_hash;
    const start = firstSeen.get(id);
    const spanMs = Date.parse(r.end_ts) - Date.parse(r.start_ts);
    if (Number.isNaN(spanMs) || spanMs > MAX_BURST_SPAN_MS) return false;
    if (r.delta_pct < minReportDelta(r.provider, r.window_type)) return false;
    if (excluded.has(id) || start === undefined || (hits.get(id) ?? 0) >= 3) return false;
    if ((registrations.get(Math.floor(start/60000)) ?? 0) >= 25 && now-start < 7*86400_000) return false;
    return (volume.get(id) ?? 0) <= 24 || Date.parse(r.received_at) < now-3600_000;
  });
}

/**
 * The reports paired comparisons (headline % and alerts) may use: on-time reports from
 * installations with tenure weight, bounds-filtered among themselves. Computing the bounds
 * without the other reports means installations without weight cannot move the filters
 * that decide which votes survive. `rows` must be eligible and priced, not yet bounded.
 */
export function votingReports<T extends StoredBurst>(rows: readonly T[], weights: ReadonlyMap<string, number>, provider: Provider): T[] {
  return withinSliceBounds(rows.filter((b) => countsAsVote(b, weights)), provider, weights);
}

// "Now" is the last 6 hours only when at least this much tenure weight reported in them;
// otherwise it widens to the last 24 hours so low-tenure or few installations cannot swing the headline.
const NOW_MIN_CONTRIBUTORS = 10;
// Require at least this much matched tenure weight before showing a headline % swing.
const HEADLINE_MIN_MATCHED = 5;

/**
 * Headline numbers for one slice. `bursts7d` must be bounds-filtered, and `votes7d` must
 * come from votingReports over the same reports.
 *
 * The headline % is the weighted median of per-installation paired changes (the same
 * statistic nerf detection uses), and "Now $" is the matched 7d baseline scaled by that
 * change, so the two always agree. Only `votes7d` feeds the paired changes; `bursts7d`
 * (every eligible report, late or new) feeds the counters and the "Now $" fallback.
 * Without matched installations there is no baseline or %, and "Now $" falls back to a
 * plain estimate over the recent window (or the whole 7 days).
 */
export function buildProviderTierSummary(
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  weights: ReadonlyMap<string, number>,
  bursts7d: ReadonlyArray<StoredBurst>,
  votes7d: ReadonlyArray<StoredBurst>,
  alert: NerfAlert | null,
  nowIso: string,
  webBleedDiagnostics7d?: number,
): ProviderTierSummary {
  const accepted7d = bursts7d.filter((b) => b.status === "accepted");
  const diagnostics7dCount = webBleedDiagnostics7d ?? bursts7d.filter((b) => b.status === "web_bleed_diagnostic").length;
  const comm7d = filterMadOutliers(accepted7d, provider).accepted;
  const voting7d = votes7d.filter((b) => countsAsVote(b, weights));

  const since6h = shiftIsoHours(nowIso, -6);
  const voters6h = new Set(voting7d.filter((b) => b.bucket_utc >= since6h).map((b) => b.contributor_hash));
  let weight6h = 0;
  for (const id of voters6h) weight6h += weights.get(id) ?? 0;
  const nowHours = Number(weight6h.toFixed(2)) >= NOW_MIN_CONTRIBUTORS ? 6 : 24;
  const cutoff = shiftIsoHours(nowIso, -nowHours);
  const recentComm = filterMadOutliers(accepted7d.filter((b) => b.bucket_utc >= cutoff), provider).accepted;
  const recentVotes = filterMadOutliers(voting7d.filter((b) => b.bucket_utc >= cutoff), provider, 3, weights).accepted;

  // "Yesterday" is the same-length window exactly one day earlier.
  const start = shiftIsoHours(nowIso, -24 - nowHours);
  const end = shiftIsoHours(nowIso, -24);
  const yesterday = filterMadOutliers(voting7d.filter(b =>
    b.bucket_utc >= start && b.bucket_utc < end
  ), provider, 3, weights).accepted;
  const baseline = filterMadOutliers(voting7d.filter(b => b.bucket_utc < cutoff), provider, 3, weights).accepted;
  const matched = pairedChanges(baseline, recentVotes, weights);
  const daily = pairedChanges(yesterday, recentVotes, weights);
  const hasMatched = matched.totalWeight >= HEADLINE_MIN_MATCHED;
  const hasDaily = daily.totalWeight >= HEADLINE_MIN_MATCHED;
  const baseRaw = hasMatched
    ? estimateWindowValue(matched.baselineRows, provider, { bootstrapSamples: 80, seed: 101 })
    : null;
  const ratio = !hasMatched || matched.matchedDeltaPct === null || baseRaw === null ? null : 1 + matched.matchedDeltaPct / 100;
  // With a ratio, only betaQ25 is read from the current fit, so its bootstrap CI is skipped.
  const curOptions = { bootstrapSamples: ratio === null ? 80 : 0, seed: 103 };
  const curRaw =
    hasMatched
      ? estimateWindowValue(matched.recentRows, provider, curOptions)
      : estimateWindowValue(recentComm.length > 0 ? recentComm : comm7d, provider, curOptions);

  const base = nullableEstimateFields(baseRaw);
  const scaled = (v: number | null) => (v === null || ratio === null ? null : Number((v * ratio).toFixed(2)));
  const fitted = nullableEstimateFields(curRaw);
  // The CI and IQR scale with the baseline too: they bracket the shown value, but they do
  // not include uncertainty in the paired change itself.
  const cur = ratio === null ? fitted : {
    ...fitted,
    q25: scaled(base.q25),
    q50: scaled(base.q50),
    ciLow: scaled(base.ciLow),
    ciHigh: scaled(base.ciHigh),
    iqrLow: scaled(base.iqrLow),
    iqrHigh: scaled(base.iqrHigh),
  };
  return {
    provider,
    plan_tier: planTier,
    window_type: windowType,
    delta_vs_yesterday_pct: hasDaily ? daily.matchedDeltaPct : null,
    latest_community_q25_usd: cur.q25,
    latest_community_q50_usd: cur.q50,
    ci95_low_usd: cur.ciLow,
    ci95_high_usd: cur.ciHigh,
    iqr_p25_usd: cur.iqrLow,
    iqr_p75_usd: cur.iqrHigh,
    baseline_7d_usd: hasMatched ? base.q25 : null,
    delta_vs_7d_pct: hasMatched ? matched.matchedDeltaPct : null,
    matched_delta_pct: hasMatched ? matched.matchedDeltaPct : null,
    established_vote_share_pct: hasMatched ? matched.establishedSharePct : null,
    unique_contributors_7d: new Set(comm7d.map((b) => b.contributor_hash)).size,
    accepted_bursts_7d: accepted7d.length,
    web_bleed_diagnostics_7d: diagnostics7dCount,
    alert_severity: alert?.severity ?? "normal",
    beta_q25: cur.betaQ25,
    beta_baseline_7d: base.betaQ25,
    updated_at: nowIso,
  };
}

function groupByBucket(
  bursts: ReadonlyArray<StoredBurst>,
): Map<string, Array<StoredBurst>> {
  const map = new Map<string, Array<StoredBurst>>();
  for (const b of bursts) {
    const list = map.get(b.bucket_utc);
    if (list !== undefined) list.push(b);
    else map.set(b.bucket_utc, [b]);
  }
  return map;
}

function groupBySlice(
  bursts: ReadonlyArray<StoredBurst>,
): Map<string, Array<StoredBurst>> {
  const map = new Map<string, Array<StoredBurst>>();
  for (const b of bursts) {
    const key = `${b.provider}|${b.plan_tier}|${b.window_type}`;
    const list = map.get(key);
    if (list !== undefined) list.push(b);
    else map.set(key, [b]);
  }
  return map;
}

function toTimeseriesPoint(row: HourlyAggregateRow): TimeseriesPoint {
  return {
    bucket_utc: row.bucket_utc,
    community_q20_usd: row.community_q20_usd,
    community_q25_usd: row.community_q25_usd,
    community_q30_usd: row.community_q30_usd,
    community_q50_usd: row.community_q50_usd,
    ci95_low_usd: row.ci95_low_usd,
    ci95_high_usd: row.ci95_high_usd,
    iqr_p25_usd: row.iqr_p25_usd,
    iqr_p75_usd: row.iqr_p75_usd,
    unique_contributors: row.unique_contributors,
    burst_count: row.burst_count,
    median_output_per_turn: row.median_output_per_turn,
    median_reasoning_per_turn: row.median_reasoning_per_turn,
  };
}

function readCachedJson<T>(
  cache: CacheStoreInterface,
  key: string,
  codec: Schema.Codec<T, string, never, never>,
): Effect.Effect<T | null, StorageError> {
  return cache.get(key).pipe(
    Effect.map((raw) => {
      if (raw === null) return null;
      const decoded = Schema.decodeUnknownOption(codec)(raw);
      return Option.isSome(decoded) ? decoded.value : null;
    }),
  );
}

/**
 * Hourly Cron Trigger job:
 * 1. Fits Q20/Q25/Q30/Q50 quantile regression + contributor bootstrap CIs per hourly point,
 *    each over a trailing window of >= 5 installations (at most 24h).
 * 2. Runs rolling 7d vs 6h Nerf Shift Detection (canary + >=25 contributor quorum).
 * 3. Builds headline summaries (6h "now" window, or 24h when < 10 installations reported).
 * 4. Precomputes dashboard summary, timeseries, and heatmap JSON payloads into KV.
 */
export const runHourlyAggregation = Effect.fn("Aggregator.runHourlyAggregation")(function* (
  nowIso?: string,
  loaded?: Effect.Success<ReturnType<typeof loadCatalog>>,
  options?: { readonly fitModelCosts?: boolean },
) {
  const store = yield* BurstStore;
  const cache = yield* CacheStore;
  const catalog = loaded ?? (yield* loadCatalog());
  const webhook = yield* AlertWebhook;
  const shouldFitCosts = options?.fitModelCosts !== false;

  const ts = nowIso ?? formatUtcIso();
  const since30d = shiftIsoHours(ts, -30 * 24);
  const since7d = shiftIsoHours(ts, -7 * 24);
  const since48h = shiftIsoHours(ts, -48);
  const since6h = shiftIsoHours(ts, -6);

  // Reuse stored hourly rows older than 48h once v8 has already backfilled this catalog.
  const hasWarmV8 = (yield* readCachedJson(cache, summaryKey(catalog.version), SummaryJsonCodec)) !== null;

  const allBursts = countAccountsOnce(yield* store.queryBursts({ since_bucket_utc: since30d }), yield* loadAccountOwners());
  const burstsBySlice = groupBySlice(allBursts);
  const summaries: Array<ProviderTierSummary> = [];
  const activeAlerts: Array<NerfAlert> = [];
  const cacheWrites: Array<{ readonly key: string; readonly value: string; readonly ttl: number }> = [];
  const costs = new Map<string, readonly ModelCostDay[] | null>();
  let hourlyRowsWritten = 0;
  let slicesProcessed = 0;

  for (const tierMeta of PLAN_TIER_CATALOG) {
    for (const windowType of WINDOW_TYPES) {
      const rawSlice = burstsBySlice.get(`${tierMeta.provider}|${tierMeta.tier}|${windowType}`);
      if (!rawSlice) continue;
      const eligibleRaw = eligibleReports(rawSlice, ts);
      const weights = reporterWeights(eligibleRaw, ts);
      const webBleedDiagnostics7d = rawSlice.filter((b) => b.status === "web_bleed_diagnostic" && b.bucket_utc >= since7d).length;
      const eligible = catalog.priced(eligibleRaw);
      const sliceBursts = withinSliceBounds(eligible, tierMeta.provider);
      if (!sliceBursts.length) continue;
      const votes = votingReports(eligible, weights, tierMeta.provider);
      slicesProcessed += 1;

      const storedOld = new Map<string, HourlyAggregateRow>();
      if (hasWarmV8) {
        const existing = yield* store.queryHourlyAggregates({
          provider: tierMeta.provider,
          planTier: tierMeta.tier,
          windowType,
          sinceBucketUtc: since30d,
          pricingVersion: catalog.version,
        });
        for (const row of existing) {
          if (row.bucket_utc < since48h) storedOld.set(row.bucket_utc, row);
        }
      }

      const rows = buildWindowedRows(tierMeta.provider, tierMeta.tier, windowType, sliceBursts, ts, "", storedOld);
      const rowsToUpsert = hasWarmV8
        ? rows.filter((r) => r.bucket_utc >= since48h || !storedOld.has(r.bucket_utc))
        : rows;
      hourlyRowsWritten += rowsToUpsert.length;

      // Send bounded JSON batches instead of one D1 request per historical hour.
      for (let offset = 0; offset < rowsToUpsert.length; offset += 240) {
        yield* store.upsertHourlyAggregates(rowsToUpsert.slice(offset, offset + 240), catalog.version);
      }

      const bursts7d = sliceBursts.filter((b) => b.bucket_utc >= since7d);
      const votes7d = votes.filter((b) => b.bucket_utc >= since7d);
      const baseline7dOnly = votes7d.filter((b) => b.bucket_utc < since6h);
      const recent6h = votes.filter((b) => b.bucket_utc >= since6h);

      const alert = detectNerfShift({
        provider: tierMeta.provider,
        planTier: tierMeta.tier,
        windowType,
        weights,
        baselineBursts: baseline7dOnly,
        recentBursts: recent6h,
        nowIso: ts,
      });

      if (alert !== null) {
        let dispatchedAt: string | null = null;
        if (alert.severity === "community_quorum") {
          const sent = yield* webhook.notify(alert);
          if (sent) dispatchedAt = ts;
        }
        yield* store.upsertAlert(alert, dispatchedAt);
        activeAlerts.push(alert);
      }

      const summary = buildProviderTierSummary(
        tierMeta.provider,
        tierMeta.tier,
        windowType,
        weights,
        bursts7d,
        votes7d,
        alert,
        ts,
        webBleedDiagnostics7d,
      );
      summaries.push(summary);

      const heatmap = buildPeakOffPeakHeatmap(
        sliceBursts,
        tierMeta.provider,
        tierMeta.tier,
        windowType,
        ts,
      );
      cacheWrites.push({
        key: cacheKeyHeatmap(catalog.version, tierMeta.provider, tierMeta.tier, windowType),
        value: JSON.stringify(heatmap),
        ttl: 7200,
      });

      const dailyCosts = yield* resolveDailyCosts(
        cache, costs, catalog, tierMeta.provider, windowType, ts, burstsBySlice, shouldFitCosts,
      );
      if (dailyCosts !== null) {
        for (const range of ["7d", "30d"] as const) {
          const cutoff = shiftIsoHours(ts, -rangeDays(range) * 24);
          const rangeRows = rows.filter((r) => r.bucket_utc >= cutoff);
          const rangeBursts = sliceBursts.filter((b) => b.bucket_utc >= cutoff);
          const tsResp: TimeseriesResponse = {
            provider: tierMeta.provider,
            plan_tier: tierMeta.tier,
            window_type: windowType,
            range,
            generated_at: ts,
            pricing_version: catalog.version,
            model_costs: costRange(dailyCosts, tierMeta.tier, range, ts),
            points: rangeRows.map(toTimeseriesPoint),
            beta_current: summary.beta_q25,
            beta_baseline_7d: summary.beta_baseline_7d,
            verbosity: [...buildVerbosityTrends(rangeBursts)],
          };
          cacheWrites.push({
            key: cacheKeyTimeseries(catalog.version, tierMeta.provider, tierMeta.tier, windowType, range),
            value: JSON.stringify(tsResp),
            ttl: 7200,
          });
        }
      }
    }
  }

  const summaryPayload: Schema.Schema.Type<typeof DashboardEstimates> = {
    generated_at: ts,
    pricing_version: catalog.version,
    summaries,
    active_alerts: activeAlerts,
  };
  cacheWrites.push({
    key: summaryKey(catalog.version),
    value: JSON.stringify(summaryPayload),
    ttl: 300,
  });

  yield* Effect.all(
    cacheWrites.map((item) => cache.put(item.key, item.value, item.ttl)),
    { concurrency: 6 },
  );

  return {
    slicesProcessed,
    hourlyRowsWritten,
    alertsTriggered: activeAlerts.length,
    summaryPayload,
  };
});

const CSV_HEADER = [
  "bucket_utc",
  "provider",
  "plan_tier",
  "model",
  "reasoning_effort",
  "cli_version",
  "window_type",
  "status",
  "delta_pct",
  "delta_input_tokens",
  "delta_cached_tokens",
  "delta_cache_write_tokens",
  "delta_output_tokens",
  "delta_reasoning_tokens",
  "turns",
].join(",");

/**
 * Nightly Cron Trigger job: exports anonymized daily JSON and CSV snapshots to R2
 * with contributor_hash and machine_id stripped for public auditability.
 */
export const runNightlySnapshotExport = Effect.fn("Aggregator.runNightlySnapshotExport")(function* (
  dateUtc: string,
  nowIso?: string,
) {
  const store = yield* BurstStore;
  const snapshots = yield* SnapshotStore;
  const catalog = yield* loadCatalog();
  const createdAt = nowIso ?? formatUtcIso();

  const dayBursts = yield* store.queryBursts({
    since_bucket_utc: `${dateUtc}T00:00:00Z`,
    until_bucket_utc: `${dateUtc}T23:59:59Z`,
  });

  const anonymized = dayBursts.map((b) => ({
    bucket_utc: b.bucket_utc,
    provider: b.provider,
    plan_tier: b.plan_tier,
    model: b.model,
    reasoning_effort: b.reasoning_effort,
    cli_version: b.cli_version,
    window_type: b.window_type,
    status: b.status,
    delta_pct: b.delta_pct,
    delta_input_tokens: b.delta_input_tokens,
    delta_cached_tokens: b.delta_cached_tokens,
    delta_cache_write_tokens: b.delta_cache_write_tokens,
    delta_output_tokens: b.delta_output_tokens,
    delta_reasoning_tokens: b.delta_reasoning_tokens,
    turns: b.turns,
  }));

  const jsonKey = `snapshots/${dateUtc}.json`;
  const csvKey = `snapshots/${dateUtc}.csv`;

  const jsonBody = JSON.stringify(
    {
      date_utc: dateUtc,
      generated_at: createdAt,
      pricing_version: catalog.version,
      burst_count: anonymized.length,
      bursts: anonymized,
    },
    null,
    2,
  );

  const csvRows = [
    CSV_HEADER,
    ...anonymized.map((r) =>
      [
        r.bucket_utc,
        r.provider,
        r.plan_tier,
        r.model,
        r.reasoning_effort,
        r.cli_version,
        r.window_type,
        r.status,
        String(r.delta_pct),
        String(r.delta_input_tokens),
        String(r.delta_cached_tokens),
        String(r.delta_cache_write_tokens),
        String(r.delta_output_tokens),
        String(r.delta_reasoning_tokens),
        String(r.turns),
      ].join(","),
    ),
  ];

  yield* Effect.all(
    [
      snapshots.put(jsonKey, jsonBody, "application/json; charset=utf-8"),
      snapshots.put(csvKey, csvRows.join("\n") + "\n", "text/csv; charset=utf-8"),
    ],
    { concurrency: 2 },
  );

  const meta: SnapshotMetadata = {
    date_utc: dateUtc,
    json_key: jsonKey,
    csv_key: csvKey,
    burst_count: anonymized.length,
    created_at: createdAt,
  };
  yield* store.upsertSnapshotMetadata(meta);
  return meta;
});

const SummaryJsonCodec = Schema.fromJsonString(DashboardEstimates);
const TimeseriesJsonCodec = Schema.fromJsonString(TimeseriesResponse);
const HeatmapJsonCodec = Schema.fromJsonString(HeatmapResponse);

export const getDashboardSummary = Effect.fn("Aggregator.getDashboardSummary")(function* () {
  const cache = yield* CacheStore;
  const store = yield* BurstStore;
  const now = new Date().toISOString();
  const loadEstimates = Effect.gen(function* () {
    const catalog = yield* loadCatalog();
    const cached = yield* readCachedJson(cache, summaryKey(catalog.version), SummaryJsonCodec);
    return cached ?? (yield* runHourlyAggregation(undefined, catalog, { fitModelCosts: false })).summaryPayload;
  });
  // Every visit waits for this response, so the independent database reads run side by side.
  // Receipts change between hourly estimates and include reports still awaiting trust.
  const [estimates, activity_24h] = yield* Effect.all([
    loadEstimates,
    store.providerActivity(shiftIsoHours(now, -24), now),
  ], { concurrency: 2 });
  return { ...estimates, activity_24h };
});

export const getTimeseries = Effect.fn("Aggregator.getTimeseries")(function* (params: {
  readonly provider: Provider;
  readonly planTier: PlanTier;
  readonly windowType: WindowType;
  readonly range: TimeRange;
  readonly nowIso?: string;
}) {
  const cache = yield* CacheStore;
  const catalog = yield* loadCatalog();
  const key = cacheKeyTimeseries(catalog.version, params.provider, params.planTier, params.windowType, params.range);
  const cached = yield* readCachedJson(cache, key, TimeseriesJsonCodec);
  if (cached !== null) return cached;

  const store = yield* BurstStore;
  const nowIso = params.nowIso ?? formatUtcIso();
  const since = shiftIsoHours(nowIso, -rangeDays(params.range) * 24);
  const since30d = shiftIsoHours(nowIso, -30 * 24);
  const costCacheKey = costKey(catalog.version, params.provider, params.windowType, nowIso);
  const [rows, storedBursts, owners, daily] = yield* Effect.all(
    [
      store.queryHourlyAggregates({
        provider: params.provider,
        planTier: params.planTier,
        windowType: params.windowType,
        sinceBucketUtc: since,
        pricingVersion: catalog.version,
      }),
      store.queryBursts({
        provider: params.provider,
        plan_tier: params.planTier,
        window_type: params.windowType,
        since_bucket_utc: shiftIsoHours(nowIso, -Math.max(30, rangeDays(params.range)) * 24),
      }),
      loadAccountOwners(),
      cachedCosts(cache, costCacheKey),
    ],
    { concurrency: 4 },
  );
  const rawBursts = countAccountsOnce(storedBursts, owners);

  // Weights and votes come from the same 30 days the hourly job reads, at any display range.
  const raw30d = rawBursts.filter(b => b.bucket_utc >= since30d);
  const eligibleRaw = eligibleReports(rawBursts, nowIso);
  const eligible = catalog.priced(eligibleRaw);
  const allPriced = withinSliceBounds(eligible, params.provider);
  const eligible30dRaw = raw30d.length === rawBursts.length ? eligibleRaw : eligibleReports(raw30d, nowIso);
  const weights = reporterWeights(eligible30dRaw, nowIso);
  const eligible30d = raw30d.length === rawBursts.length ? eligible : catalog.priced(eligible30dRaw);
  const votes = votingReports(eligible30d, weights, params.provider);
  const bursts = allPriced.filter(b => b.bucket_utc >= since);
  // Older hours may predate this catalog and lie outside the hourly rebuild.
  // Windows near `since` reach back up to 24h, so build from allPriced and emit from `since`.
  const currentRows = new Map(rows.map(row => [row.bucket_utc, row]));
  const points = buildWindowedRows(params.provider, params.planTier, params.windowType, allPriced, nowIso, since, currentRows)
    .map(toTimeseriesPoint);
  // Match the hourly job's exact 7d baseline and "now" window regardless of display range (7d/30d/90d).
  const since7d = shiftIsoHours(nowIso, -7 * 24);
  const summary = buildProviderTierSummary(
    params.provider, params.planTier, params.windowType, weights,
    bursts.filter(b => b.bucket_utc >= since7d), votes.filter(b => b.bucket_utc >= since7d), null, nowIso,
  );
  const response: TimeseriesResponse = {
    provider: params.provider,
    plan_tier: params.planTier,
    window_type: params.windowType,
    range: params.range,
    generated_at: nowIso,
    pricing_version: catalog.version,
    points,
    model_costs: daily ? costRange(daily, params.planTier, params.range, nowIso) : [],
    beta_current: summary.beta_q25,
    beta_baseline_7d: summary.beta_baseline_7d,
    verbosity: [...buildVerbosityTrends(bursts)],
  };
  // Avoid pinning empty model_costs for 30m before the hourly cron populates daily costs.
  if (daily !== null) {
    yield* cache.put(key, JSON.stringify(response), 1800);
  }
  return response;
});

export const getHeatmap = Effect.fn("Aggregator.getHeatmap")(function* (params: {
  readonly provider: Provider;
  readonly planTier: PlanTier;
  readonly windowType: WindowType;
}) {
  const cache = yield* CacheStore;
  const catalog = yield* loadCatalog();
  const key = cacheKeyHeatmap(catalog.version, params.provider, params.planTier, params.windowType);
  const cached = yield* readCachedJson(cache, key, HeatmapJsonCodec);
  if (cached !== null) return cached;

  const store = yield* BurstStore;
  const nowIso = formatUtcIso();
  const bursts = countAccountsOnce(yield* store.queryBursts({
    provider: params.provider,
    plan_tier: params.planTier,
    window_type: params.windowType,
    since_bucket_utc: shiftIsoHours(nowIso, -30 * 24),
  }), yield* loadAccountOwners());
  const computed = buildPeakOffPeakHeatmap(
    catalog.priced(eligibleReports(bursts, nowIso)),
    params.provider,
    params.planTier,
    params.windowType,
    nowIso,
  );
  yield* cache.put(key, JSON.stringify(computed), 1800);
  return computed;
});

export const buildMethodologyDocument = Effect.fn("Pricing.methodology")(function* () {
  const catalog = yield* loadCatalog();
  return {
    pricing_version: catalog.version,
    pricing_table: [...catalog.frozen.values()],
    last_verified_prices: [...catalog.latest.values()],
    reference_workloads: REFERENCE_WORKLOADS,
    model_costs: "Shadow only. Up to 29 complete UTC days of window percentage points per million tokens, " +
      "computed by the hourly cron job after a 1h post-midnight close grace (cold reads return cached costs or []). " +
      "Joint Q25 fit of frozen API spend shares including mixed models, with price shrinkage, shared model rates, " +
      "plan scale and shrunk installation effects. Equal contributor weight. Five contributors per cell, " +
      "weak support gets wide bounds. Robust median-based residual and rounding sensitivity bands are not confidence intervals. " +
      "Latest day vs prior week uses only full-tenure on-time reports. A rise requires 20% and separated bands. " +
      "Partial requires a minority above 20% whose Wilson lower bound beats historical daily P90 by 5 points. " +
      "Effect IQR in percentage points. Change histogram edges in percent are -20, 0, 20, 50.",
    estimator: {
      model: "delta_q_i = sum_k beta_k * T_ik + U_i - E_i + eps_i",
      quantiles: [0.2, 0.25, 0.3, 0.5],
      ci_method: "contributor-level block bootstrap 95% CI + IQR (P25-P75)",
      weighting:
        `One matched change per installation. Votes are weighted by server-observed tenure: 0 on the first day ` +
        `an installation reports on time, then +1/${TENURE_FULL_WEIGHT_DAYS - 1} per further day with an on-time ` +
        `report in the last ${TENURE_LOOKBACK_DAYS} days, capped at 1. Only reports received within ` +
        `${ON_TIME_RECEIPT_HOURS}h of their end count toward a paired comparison; later uploads are charted only.`,
      outlier_filter: "3x MAD consistency-scaled per slice",
      overlap_filter: "tagged v2 machines share one quota timeline. Busy overlapping v1 or mixed-version intervals are excluded on both sides.",
    },
    quorum: {
      community_min_contributors: COMMUNITY_QUORUM_CONTRIBUTORS,
      shift_threshold_pct: NERF_SHIFT_THRESHOLD_PCT,
    },
  } satisfies MethodologyResponse;
});
