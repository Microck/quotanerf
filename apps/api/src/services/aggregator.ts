import { Effect, Option, Schema } from "effect";
import {
  buildPeakOffPeakHeatmap,
  buildVerbosityTrends,
  CANARY_MIN_RUNS_FOR_CONFIRMATION,
  COMMUNITY_QUORUM_CONTRIBUTORS,
  computeMatchedContributorDelta,
  DashboardSummaryResponse,
  detectNerfShift,
  estimateBurstImpliedUsd,
  estimateWindowValue,
  filterMadOutliers,
  fitWeightedQuantileRegression,
  formatUtcIso,
  HeatmapResponse,
  median,
  MODEL_PRICING,
  NERF_SHIFT_THRESHOLD_PCT,
  percentDelta,
  PLAN_TIER_CATALOG,
  PRICING_VERSION,
  REFERENCE_WORKLOADS,
  TimeseriesResponse,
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

export const CACHE_KEY_SUMMARY = "dashboard:summary:v1";

export function cacheKeyTimeseries(
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  range: TimeRange,
): string {
  return `dashboard:ts:v1:${provider}:${planTier}:${windowType}:${range}`;
}

export function cacheKeyHeatmap(
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
): string {
  return `dashboard:heatmap:v1:${provider}:${planTier}:${windowType}`;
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

function medianCanaryUsd(bursts: ReadonlyArray<StoredBurst>, provider: Provider): number | null {
  const vals = bursts.map((b) => estimateBurstImpliedUsd(b, provider)).filter((v) => v > 0);
  return vals.length > 0 ? Number(median(vals).toFixed(2)) : null;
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

function computeHourlyRow(
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  bucketUtc: string,
  bucketBursts: ReadonlyArray<StoredBurst>,
  nowIso: string,
): HourlyAggregateRow {
  const canaryBursts = bucketBursts.filter((b) => b.is_canary && b.status === "accepted");
  const communityClean = filterMadOutliers(
    bucketBursts.filter((b) => !b.is_canary && b.status === "accepted"),
    provider,
  ).accepted;

  const est = nullableEstimateFields(
    estimateWindowValue(communityClean, provider, {
      bootstrapSamples: 25,
      seed: Date.parse(bucketUtc) >>> 0,
    }),
  );

  const turnBursts = [...canaryBursts, ...communityClean].filter((b) => b.turns > 0);
  const outPerTurn = turnBursts.map((b) => b.delta_output_tokens / b.turns);
  const reasonPerTurn = turnBursts.map((b) => b.delta_reasoning_tokens / b.turns);

  return {
    provider,
    plan_tier: planTier,
    window_type: windowType,
    bucket_utc: bucketUtc,
    canary_usd: medianCanaryUsd(canaryBursts, provider),
    canary_runs: canaryBursts.length,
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

function buildProviderTierSummary(
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  bursts7d: ReadonlyArray<StoredBurst>,
  recent6h: ReadonlyArray<StoredBurst>,
  alert: NerfAlert | null,
  nowIso: string,
): ProviderTierSummary {
  const accepted7d = bursts7d.filter((b) => b.status === "accepted");
  const diagnostics7d = bursts7d.filter((b) => b.status === "web_bleed_diagnostic");
  const canary7d = accepted7d.filter((b) => b.is_canary);
  const comm7d = filterMadOutliers(accepted7d.filter((b) => !b.is_canary), provider).accepted;

  const recentCanary = recent6h.filter((b) => b.is_canary && b.status === "accepted");
  const recentComm = filterMadOutliers(
    recent6h.filter((b) => !b.is_canary && b.status === "accepted"),
    provider,
  ).accepted;

  const baseRaw = estimateWindowValue(comm7d, provider, { bootstrapSamples: 80, seed: 101 });
  const curRaw =
    recentComm.length >= 2
      ? estimateWindowValue(recentComm, provider, { bootstrapSamples: 80, seed: 103 })
      : baseRaw;

  const base = nullableEstimateFields(baseRaw);
  const cur = nullableEstimateFields(curRaw);
  const latestCanaryUsd = medianCanaryUsd(
    recentCanary.length > 0 ? recentCanary : canary7d.slice(-4),
    provider,
  );
  const baseline7dUsd = base.q25 ?? latestCanaryUsd;
  const matched = computeMatchedContributorDelta(comm7d, recentComm, provider);

  return {
    provider,
    plan_tier: planTier,
    window_type: windowType,
    latest_canary_usd: latestCanaryUsd,
    latest_community_q25_usd: cur.q25,
    latest_community_q50_usd: cur.q50,
    ci95_low_usd: cur.ciLow,
    ci95_high_usd: cur.ciHigh,
    iqr_p25_usd: cur.iqrLow,
    iqr_p75_usd: cur.iqrHigh,
    baseline_7d_usd: baseline7dUsd,
    delta_vs_7d_pct: percentDelta(cur.q25, baseline7dUsd),
    matched_delta_pct: matched.deltaPct,
    unique_contributors_7d: new Set(comm7d.map((b) => b.contributor_hash)).size,
    canary_runs_7d: canary7d.length,
    accepted_bursts_7d: accepted7d.length,
    web_bleed_diagnostics_7d: diagnostics7d.length,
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
    canary_usd: row.canary_usd,
    canary_runs: row.canary_runs,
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
 * 1. Fits Q20/Q25/Q30/Q50 quantile regression + contributor bootstrap CIs per hourly slice.
 * 2. Runs rolling 7d vs 6h Nerf Shift Detection (canary + >=25 contributor quorum).
 * 3. Precomputes dashboard summary, timeseries, and heatmap JSON payloads into KV.
 */
export const runHourlyAggregation = Effect.fn("Aggregator.runHourlyAggregation")(function* (
  nowIso?: string,
) {
  const store = yield* BurstStore;
  const cache = yield* CacheStore;
  const webhook = yield* AlertWebhook;

  const ts = nowIso ?? formatUtcIso();
  const since30d = shiftIsoHours(ts, -30 * 24);
  const since7d = shiftIsoHours(ts, -7 * 24);
  const since6h = shiftIsoHours(ts, -6);

  const allBursts = yield* store.queryBursts({ since_bucket_utc: since30d });
  const burstsBySlice = groupBySlice(allBursts);
  const summaries: Array<ProviderTierSummary> = [];
  const activeAlerts: Array<NerfAlert> = [];
  const cacheWrites: Array<{ readonly key: string; readonly value: string; readonly ttl: number }> = [];
  let hourlyRowsWritten = 0;
  let slicesProcessed = 0;

  for (const tierMeta of PLAN_TIER_CATALOG) {
    for (const windowType of WINDOW_TYPES) {
      const sliceBursts = burstsBySlice.get(`${tierMeta.provider}|${tierMeta.tier}|${windowType}`);
      if (sliceBursts === undefined || sliceBursts.length === 0) continue;
      slicesProcessed += 1;

      const byBucket = groupByBucket(sliceBursts);
      const sortedBuckets = [...byBucket.keys()].sort();
      const rows: Array<HourlyAggregateRow> = [];

      for (const bucketUtc of sortedBuckets) {
        const bucketBursts = byBucket.get(bucketUtc) ?? [];
        const row = computeHourlyRow(
          tierMeta.provider,
          tierMeta.tier,
          windowType,
          bucketUtc,
          bucketBursts,
          ts,
        );
        yield* store.upsertHourlyAggregate(row);
        rows.push(row);
        hourlyRowsWritten += 1;
      }

      const bursts7d = sliceBursts.filter((b) => b.bucket_utc >= since7d);
      const baseline7dOnly = bursts7d.filter((b) => b.bucket_utc < since6h);
      const recent6h = sliceBursts.filter((b) => b.bucket_utc >= since6h);

      const alert = detectNerfShift({
        provider: tierMeta.provider,
        planTier: tierMeta.tier,
        windowType,
        baselineBursts: baseline7dOnly.length >= 2 ? baseline7dOnly : bursts7d,
        recentBursts: recent6h,
        nowIso: ts,
      });

      if (alert !== null) {
        let dispatchedAt: string | null = null;
        if (alert.severity === "canary_confirmed" || alert.severity === "community_quorum") {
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
        bursts7d,
        recent6h,
        alert,
        ts,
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
        key: cacheKeyHeatmap(tierMeta.provider, tierMeta.tier, windowType),
        value: JSON.stringify(heatmap),
        ttl: 7200,
      });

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
          pricing_version: PRICING_VERSION,
          points: rangeRows.map(toTimeseriesPoint),
          beta_current: summary.beta_q25,
          beta_baseline_7d: summary.beta_baseline_7d,
          verbosity: [...buildVerbosityTrends(rangeBursts)],
        };
        cacheWrites.push({
          key: cacheKeyTimeseries(tierMeta.provider, tierMeta.tier, windowType, range),
          value: JSON.stringify(tsResp),
          ttl: 7200,
        });
      }
    }
  }

  const summaryPayload: DashboardSummaryResponse = {
    generated_at: ts,
    pricing_version: PRICING_VERSION,
    summaries,
    active_alerts: activeAlerts,
  };
  cacheWrites.push({
    key: CACHE_KEY_SUMMARY,
    value: JSON.stringify(summaryPayload),
    ttl: 7200,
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
  "is_canary",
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
    is_canary: b.is_canary,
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
      pricing_version: PRICING_VERSION,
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
        r.is_canary ? "1" : "0",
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
    canary_count: anonymized.filter((r) => r.is_canary).length,
    created_at: createdAt,
  };
  yield* store.upsertSnapshotMetadata(meta);
  return meta;
});

const SummaryJsonCodec = Schema.fromJsonString(DashboardSummaryResponse);
const TimeseriesJsonCodec = Schema.fromJsonString(TimeseriesResponse);
const HeatmapJsonCodec = Schema.fromJsonString(HeatmapResponse);

export const getDashboardSummary = Effect.fn("Aggregator.getDashboardSummary")(function* () {
  const cache = yield* CacheStore;
  const cached = yield* readCachedJson(cache, CACHE_KEY_SUMMARY, SummaryJsonCodec);
  if (cached !== null) return cached;
  const fresh = yield* runHourlyAggregation();
  return fresh.summaryPayload;
});

export const getTimeseries = Effect.fn("Aggregator.getTimeseries")(function* (params: {
  readonly provider: Provider;
  readonly planTier: PlanTier;
  readonly windowType: WindowType;
  readonly range: TimeRange;
  readonly nowIso?: string;
}) {
  const cache = yield* CacheStore;
  const key = cacheKeyTimeseries(params.provider, params.planTier, params.windowType, params.range);
  const cached = yield* readCachedJson(cache, key, TimeseriesJsonCodec);
  if (cached !== null) return cached;

  const store = yield* BurstStore;
  const nowIso = params.nowIso ?? formatUtcIso();
  const since = shiftIsoHours(nowIso, -rangeDays(params.range) * 24);
  const [rows, bursts] = yield* Effect.all(
    [
      store.queryHourlyAggregates({
        provider: params.provider,
        planTier: params.planTier,
        windowType: params.windowType,
        sinceBucketUtc: since,
      }),
      store.queryBursts({
        provider: params.provider,
        plan_tier: params.planTier,
        window_type: params.windowType,
        since_bucket_utc: since,
      }),
    ],
    { concurrency: 2 },
  );

  // Match the hourly job's exact 7d baseline and 6h current window regardless of display range (7d/30d/90d).
  const since7d = shiftIsoHours(nowIso, -7 * 24);
  const since6h = shiftIsoHours(nowIso, -6);
  const comm7d = filterMadOutliers(
    bursts.filter((b) => b.bucket_utc >= since7d && !b.is_canary && b.status === "accepted"),
    params.provider,
  ).accepted;
  const comm6h = filterMadOutliers(
    bursts.filter((b) => b.bucket_utc >= since6h && !b.is_canary && b.status === "accepted"),
    params.provider,
  ).accepted;

  const baseFit =
    comm7d.length > 0 ? fitWeightedQuantileRegression(comm7d, params.provider, 0.25) : null;
  const baseBeta = baseFit !== null && baseFit.impliedWindowUsd > 0 ? baseFit.weights : null;
  const curFit =
    comm6h.length >= 2 ? fitWeightedQuantileRegression(comm6h, params.provider, 0.25) : null;
  const curBeta = curFit !== null && curFit.impliedWindowUsd > 0 ? curFit.weights : baseBeta;

  const response: TimeseriesResponse = {
    provider: params.provider,
    plan_tier: params.planTier,
    window_type: params.windowType,
    range: params.range,
    generated_at: nowIso,
    pricing_version: PRICING_VERSION,
    points: rows.map(toTimeseriesPoint),
    beta_current: curBeta,
    beta_baseline_7d: baseBeta,
    verbosity: [...buildVerbosityTrends(bursts)],
  };
  yield* cache.put(key, JSON.stringify(response), 1800);
  return response;
});

export const getHeatmap = Effect.fn("Aggregator.getHeatmap")(function* (params: {
  readonly provider: Provider;
  readonly planTier: PlanTier;
  readonly windowType: WindowType;
}) {
  const cache = yield* CacheStore;
  const key = cacheKeyHeatmap(params.provider, params.planTier, params.windowType);
  const cached = yield* readCachedJson(cache, key, HeatmapJsonCodec);
  if (cached !== null) return cached;

  const store = yield* BurstStore;
  const nowIso = formatUtcIso();
  const bursts = yield* store.queryBursts({
    provider: params.provider,
    plan_tier: params.planTier,
    window_type: params.windowType,
    since_bucket_utc: shiftIsoHours(nowIso, -30 * 24),
  });
  const computed = buildPeakOffPeakHeatmap(
    bursts,
    params.provider,
    params.planTier,
    params.windowType,
    nowIso,
  );
  yield* cache.put(key, JSON.stringify(computed), 1800);
  return computed;
});

function inferModelProvider(model: string): Provider {
  if (model.startsWith("claude-")) return "claude";
  if (model.startsWith("gemini-")) return "antigravity";
  return "codex";
}

export function buildMethodologyDocument(): MethodologyResponse {
  return {
    pricing_version: PRICING_VERSION,
    pricing_table: [...MODEL_PRICING.entries()].map(([model, rates]) => ({
      provider: inferModelProvider(model),
      model,
      inputPer1M: rates.inputPer1M,
      cachedInputPer1M: rates.cachedInputPer1M,
      cacheWritePer1M: rates.cacheWritePer1M,
      outputPer1M: rates.outputPer1M,
      reasoningPer1M: rates.reasoningPer1M,
    })),
    reference_workloads: REFERENCE_WORKLOADS,
    estimator: {
      model: "delta_q_i = sum_k beta_k * T_ik + U_i - E_i + eps_i",
      quantiles: [0.2, 0.25, 0.3, 0.5],
      ci_method: "contributor-level block bootstrap 95% CI + IQR (P25-P75)",
      weighting: "equal weight per unique contributor (1 / (n_c * C))",
      outlier_filter: "3x MAD consistency-scaled per slice",
      overlap_filter: "exact [start_ts, end_ts] cross-machine interval overlap",
    },
    quorum: {
      community_min_contributors: COMMUNITY_QUORUM_CONTRIBUTORS,
      canary_min_runs: CANARY_MIN_RUNS_FOR_CONFIRMATION,
      shift_threshold_pct: NERF_SHIFT_THRESHOLD_PCT,
    },
  };
}
