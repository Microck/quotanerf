import { Effect, Schema } from "effect";

export const PROVIDERS = ["codex", "claude", "antigravity"] as const;
export const Provider = Schema.Literals(PROVIDERS);
export type Provider = typeof Provider.Type;

export const PLAN_TIERS = [
  "plus_20",
  "pro_100",
  "pro_200",
  "pro_500",
  "claude_pro_20",
  "claude_max_100",
  "claude_max_200",
  "claude_team_standard",
  "claude_team_premium",
  "google_ai_pro_20",
  "google_ai_ultra_100",
  "google_ai_ultra_200",
] as const;
export const PlanTier = Schema.Literals(PLAN_TIERS);
export type PlanTier = typeof PlanTier.Type;

export interface PlanTierMeta {
  readonly tier: PlanTier;
  readonly provider: Provider;
  readonly label: string;
  readonly monthlyUsd: number | null;
  // Rare tiers stay out of the dashboard's tier lists until a report for them exists,
  // so the default per-provider rows stay short.
  readonly hiddenUntilData?: boolean;
}

export const PLAN_TIER_CATALOG: ReadonlyArray<PlanTierMeta> = [
  { tier: "plus_20", provider: "codex", label: "Codex Plus ($20)", monthlyUsd: 20 },
  { tier: "pro_100", provider: "codex", label: "Codex Pro ($100)", monthlyUsd: 100 },
  { tier: "pro_200", provider: "codex", label: "Codex Pro ($200)", monthlyUsd: 200 },
  { tier: "pro_500", provider: "codex", label: "Codex Pro ($500)", monthlyUsd: 500, hiddenUntilData: true },
  { tier: "claude_pro_20", provider: "claude", label: "Claude Pro ($20)", monthlyUsd: 20 },
  { tier: "claude_max_100", provider: "claude", label: "Claude Max ($100)", monthlyUsd: 100 },
  { tier: "claude_max_200", provider: "claude", label: "Claude Ultra ($200)", monthlyUsd: 200 },
  // Team seats have their own limits: Standard is 1.25x and Premium 6.25x an individual Pro plan.
  // `claude auth status` reports both as "team", so these tiers come only from an explicit override.
  { tier: "claude_team_standard", provider: "claude", label: "Claude Team Standard ($30)", monthlyUsd: 30, hiddenUntilData: true },
  { tier: "claude_team_premium", provider: "claude", label: "Claude Team Premium ($150)", monthlyUsd: 150, hiddenUntilData: true },
  { tier: "google_ai_pro_20", provider: "antigravity", label: "Google AI Pro ($20)", monthlyUsd: 20 },
  { tier: "google_ai_ultra_100", provider: "antigravity", label: "Google AI Ultra ($100)", monthlyUsd: 100 },
  { tier: "google_ai_ultra_200", provider: "antigravity", label: "Google AI Ultra ($200)", monthlyUsd: 200 },
];

export const WINDOW_TYPES = ["5h", "7d"] as const;
export const WindowType = Schema.Literals(WINDOW_TYPES);
export type WindowType = typeof WindowType.Type;

export const REASONING_EFFORTS = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "unknown",
] as const;
export const ReasoningEffort = Schema.Literals(REASONING_EFFORTS);
export type ReasoningEffort = typeof ReasoningEffort.Type;

export const BURST_STATUSES = [
  "accepted",
  "web_bleed_diagnostic",
  "overlap_excluded",
  "outlier_excluded",
  "monotonicity_rejected",
] as const;
export const BurstStatus = Schema.Literals(BURST_STATUSES);
export type BurstStatus = typeof BurstStatus.Type;

export const ALERT_SEVERITIES = [
  "normal",
  "watching",
  "community_quorum",
] as const;
export const AlertSeverity = Schema.Literals(ALERT_SEVERITIES);
export type AlertSeverity = typeof AlertSeverity.Type;

export const CACHE_STATES = ["cold", "warm"] as const;
export const CacheState = Schema.Literals(CACHE_STATES);
export type CacheState = typeof CacheState.Type;

const ModelId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]{1,63}$/),
);

const CliVersion = Schema.String.check(
  Schema.isPattern(/^(?:unknown|[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]{1,32})?)$/),
);

const IsoUtcTimestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/),
);

const MachineId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9-]{16,64}$/),
);

/**
 * Short-lived account tag: SHA-256 hex over provider, the account's weekly reset hour and a
 * user identifier. Identical on every machine using the same account in the same week, so the
 * server can link their reports without learning who the account belongs to.
 */
export const ACCOUNT_TAG_PATTERN = /^[a-f0-9]{64}$/;
const AccountTag = Schema.String.check(Schema.isPattern(ACCOUNT_TAG_PATTERN));

const NonNegTokenCount = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 500_000_000 }),
);

const DeltaPct = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 100 }),
);

const TurnCount = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 10_000 }),
);

/**
 * Strict numbers-and-enums-only outbound telemetry allowlist.
 * Prompts, file paths, repo names, usernames, and hostnames are structurally unrepresentable.
 */
export const TelemetryPayload = Schema.Struct({
  schema_version: Schema.Literal(1),
  provider: Provider,
  plan_tier: PlanTier,
  model: ModelId,
  reasoning_effort: ReasoningEffort,
  cli_version: CliVersion,
  window_type: WindowType,
  window_resets_at_bucket: IsoUtcTimestamp,
  bucket_utc: IsoUtcTimestamp,
  start_ts: IsoUtcTimestamp,
  end_ts: IsoUtcTimestamp,
  machine_id: MachineId,
  delta_pct: DeltaPct,
  delta_input_tokens: NonNegTokenCount,
  delta_cached_tokens: NonNegTokenCount,
  delta_cache_write_tokens: Schema.optionalKey(NonNegTokenCount),
  delta_output_tokens: NonNegTokenCount,
  delta_reasoning_tokens: NonNegTokenCount,
  turns: TurnCount,
  account_tag: Schema.optionalKey(AccountTag),
});
export interface TelemetryPayload extends Schema.Schema.Type<typeof TelemetryPayload> {}

const MinuteUtc = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/),
);

const UsedPct = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 100 }),
);

/**
 * One absolute quota reading as the provider reported it. `plan_tier` is the tier
 * the collector resolved for this reading (configured override, else detected),
 * or null when it could not tell.
 */
export const QuotaReading = Schema.Struct({
  ts: IsoUtcTimestamp,
  window_type: WindowType,
  used_pct: UsedPct,
  resets_at: IsoUtcTimestamp,
  plan_tier: Schema.NullOr(PlanTier),
});
export interface QuotaReading extends Schema.Schema.Type<typeof QuotaReading> {}

/**
 * Token counts for one active UTC minute, one model, one reasoning effort and one
 * provider CLI version. Reasoning stays separate even where it is priced as output.
 */
export const TokenMinuteBin = Schema.Struct({
  minute_utc: MinuteUtc,
  model: ModelId,
  reasoning_effort: ReasoningEffort,
  // Bound the last variable-length field so a full 500-bin report fits the byte budget.
  cli_version: CliVersion.check(Schema.isMaxLength(128)),
  input_tokens: NonNegTokenCount,
  cached_tokens: NonNegTokenCount,
  cache_write_tokens: NonNegTokenCount,
  output_tokens: NonNegTokenCount,
  reasoning_tokens: NonNegTokenCount,
  turns: TurnCount,
});
export interface TokenMinuteBin extends Schema.Schema.Type<typeof TokenMinuteBin> {}

export const MAX_REPORT_READINGS = 100;
export const MAX_REPORT_BINS = 500;

/**
 * Schema v2: the ingredients of bursts instead of bursts. The server builds bursts
 * from the stream of readings and bins of each installation and provider.
 * `restart` tells the server that the collector's view has a gap before this report
 * (first v2 report, proxy switch), so no burst may start before its first reading.
 */
export const TelemetryPayloadV2 = Schema.Struct({
  schema_version: Schema.Literal(2),
  provider: Provider,
  machine_id: MachineId,
  account_tag: Schema.optionalKey(AccountTag),
  restart: Schema.optionalKey(Schema.Literal(true)),
  readings: Schema.Array(QuotaReading).check(Schema.isMaxLength(MAX_REPORT_READINGS)),
  bins: Schema.Array(TokenMinuteBin).check(Schema.isMaxLength(MAX_REPORT_BINS)),
});
export interface TelemetryPayloadV2 extends Schema.Schema.Type<typeof TelemetryPayloadV2> {}

export const TelemetryReport = Schema.Union([TelemetryPayload, TelemetryPayloadV2]);
export type TelemetryReport = TelemetryPayload | TelemetryPayloadV2;

export function isReportV2(report: TelemetryReport): report is TelemetryPayloadV2 {
  return report.schema_version === 2;
}

export function readingKey(reading: QuotaReading): string {
  return `${reading.window_type}|${reading.ts}|${reading.used_pct}|${reading.resets_at}|${reading.plan_tier ?? ""}`;
}

export function binKey(bin: Pick<TokenMinuteBin, "minute_utc" | "model" | "reasoning_effort" | "cli_version">): string {
  return `${bin.minute_utc}|${bin.model}|${bin.reasoning_effort}|${bin.cli_version}`;
}

/**
 * Checks a v2 report beyond its field shapes. Returns a reason when the report
 * contradicts itself, so the server can reject it without storing any part.
 */
export function reportV2Problem(report: TelemetryPayloadV2, receivedAt?: string): string | undefined {
  const latest = receivedAt === undefined ? Infinity : Date.parse(receivedAt) + 10 * 60_000;
  if (report.readings.length === 0 && report.bins.length === 0) return "report has no readings and no bins";
  const readings = new Set<string>();
  for (const reading of report.readings) {
    if (reading.plan_tier !== null && !isPlanTierForProvider(report.provider, reading.plan_tier)) {
      return `plan_tier ${reading.plan_tier} does not belong to ${report.provider}`;
    }
    if (Number.isNaN(Date.parse(reading.ts)) || Number.isNaN(Date.parse(reading.resets_at))) return "invalid reading timestamp";
    if (Date.parse(reading.ts) > latest) return "reading is in the future";
    const key = readingKey(reading);
    if (readings.has(key)) return "duplicate reading";
    readings.add(key);
  }
  const bins = new Set<string>();
  for (const bin of report.bins) {
    if (Number.isNaN(Date.parse(bin.minute_utc))) return "invalid bin minute";
    if (Date.parse(bin.minute_utc) > latest) return "bin is in the future";
    const key = binKey(bin);
    if (bins.has(key)) return "duplicate bin";
    bins.add(key);
  }
  return undefined;
}

export const MAX_INGEST_BATCH_SIZE = 32;

/** `bursts` keeps its v1 name. Each entry is a v1 burst or a v2 report. */
export const TelemetryBatchRequest = Schema.Struct({
  bursts: Schema.Array(TelemetryReport).check(
    Schema.isBetweenLength(1, MAX_INGEST_BATCH_SIZE),
  ),
});
export interface TelemetryBatchRequest extends Schema.Schema.Type<typeof TelemetryBatchRequest> {}

export const TIME_RANGES = ["7d", "30d", "90d"] as const;
export const TimeRange = Schema.Literals(TIME_RANGES);
export type TimeRange = typeof TimeRange.Type;

/** Tokens of one model and reasoning effort inside a burst built from v2 reports. */
export const BurstModelUsage = Schema.Struct({
  model: ModelId,
  reasoning_effort: ReasoningEffort,
  input_tokens: NonNegTokenCount,
  cached_tokens: NonNegTokenCount,
  cache_write_tokens: NonNegTokenCount,
  output_tokens: NonNegTokenCount,
  reasoning_tokens: NonNegTokenCount,
  turns: TurnCount,
});
export interface BurstModelUsage extends Schema.Schema.Type<typeof BurstModelUsage> {}

/**
 * schema_version 1 rows came from a v1 client burst. schema_version 2 rows were
 * built on the server from v2 readings and bins, and carry a per-model breakdown.
 */
export const StoredBurst = Schema.Struct({
  ...TelemetryPayload.fields,
  schema_version: Schema.Literals([1, 2]),
  id: Schema.NonEmptyString,
  contributor_hash: Schema.NonEmptyString,
  status: BurstStatus,
  received_at: IsoUtcTimestamp,
  delta_cache_write_tokens: NonNegTokenCount,
  models: Schema.optionalKey(Schema.Array(BurstModelUsage)),
});
export interface StoredBurst extends Schema.Schema.Type<typeof StoredBurst> {}

export const BetaWeights = Schema.Struct({
  pct_per_1m_input: Schema.Finite,
  pct_per_1m_cached: Schema.Finite,
  pct_per_1m_cache_write: Schema.Finite,
  pct_per_1m_output: Schema.Finite,
  pct_per_1m_reasoning: Schema.Finite,
  tokens_per_1pct_input: Schema.Finite,
  tokens_per_1pct_cached: Schema.Finite,
  tokens_per_1pct_cache_write: Schema.Finite,
  tokens_per_1pct_output: Schema.Finite,
  tokens_per_1pct_reasoning: Schema.Finite,
  cache_discount_ratio: Schema.Finite,
  reasoning_multiplier: Schema.Finite,
});
export interface BetaWeights extends Schema.Schema.Type<typeof BetaWeights> {}

export const TimeseriesPoint = Schema.Struct({
  bucket_utc: IsoUtcTimestamp,
  community_q20_usd: Schema.NullOr(Schema.Finite),
  community_q25_usd: Schema.NullOr(Schema.Finite),
  community_q30_usd: Schema.NullOr(Schema.Finite),
  community_q50_usd: Schema.NullOr(Schema.Finite),
  ci95_low_usd: Schema.NullOr(Schema.Finite),
  ci95_high_usd: Schema.NullOr(Schema.Finite),
  iqr_p25_usd: Schema.NullOr(Schema.Finite),
  iqr_p75_usd: Schema.NullOr(Schema.Finite),
  unique_contributors: Schema.Int,
  burst_count: Schema.Int,
  median_output_per_turn: Schema.NullOr(Schema.Finite),
  median_reasoning_per_turn: Schema.NullOr(Schema.Finite),
});
export interface TimeseriesPoint extends Schema.Schema.Type<typeof TimeseriesPoint> {}

export const NerfAlert = Schema.Struct({
  id: Schema.NonEmptyString,
  provider: Provider,
  plan_tier: PlanTier,
  window_type: WindowType,
  severity: AlertSeverity,
  detected_at: IsoUtcTimestamp,
  baseline_7d_usd: Schema.Finite,
  current_6h_usd: Schema.Finite,
  change_pct: Schema.Finite,
  shifted_contributors: Schema.Int,
  total_contributors: Schema.Int,
  matched_delta_pct: Schema.NullOr(Schema.Finite),
  summary: Schema.NonEmptyString,
});
export interface NerfAlert extends Schema.Schema.Type<typeof NerfAlert> {}

export const ProviderTierSummary = Schema.Struct({
  provider: Provider,
  plan_tier: PlanTier,
  window_type: WindowType,
  delta_vs_yesterday_pct: Schema.NullOr(Schema.Finite),
  latest_community_q25_usd: Schema.NullOr(Schema.Finite),
  latest_community_q50_usd: Schema.NullOr(Schema.Finite),
  ci95_low_usd: Schema.NullOr(Schema.Finite),
  ci95_high_usd: Schema.NullOr(Schema.Finite),
  iqr_p25_usd: Schema.NullOr(Schema.Finite),
  iqr_p75_usd: Schema.NullOr(Schema.Finite),
  baseline_7d_usd: Schema.NullOr(Schema.Finite),
  delta_vs_7d_pct: Schema.NullOr(Schema.Finite),
  matched_delta_pct: Schema.NullOr(Schema.Finite),
  // Share (0-100) of the headline vote weight held by installations at full tenure weight.
  established_vote_share_pct: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  unique_contributors_7d: Schema.Int,
  accepted_bursts_7d: Schema.Int,
  web_bleed_diagnostics_7d: Schema.Int,
  alert_severity: AlertSeverity,
  beta_q25: Schema.NullOr(BetaWeights),
  beta_baseline_7d: Schema.NullOr(BetaWeights),
  updated_at: IsoUtcTimestamp,
});
export interface ProviderTierSummary extends Schema.Schema.Type<typeof ProviderTierSummary> {}

export const DashboardEstimates = Schema.Struct({
  generated_at: IsoUtcTimestamp,
  pricing_version: Schema.NonEmptyString,
  summaries: Schema.Array(ProviderTierSummary),
  active_alerts: Schema.Array(NerfAlert),
});
export const ProviderActivity = Schema.Struct({
  provider: Provider,
  received: Schema.Int,
  quota_only: Schema.Int,
  accepted: Schema.Int,
  latest: Schema.String,
});
export const DashboardSummaryResponse = Schema.Struct({
  ...DashboardEstimates.fields,
  activity_24h: Schema.Array(ProviderActivity),
});
export interface DashboardSummaryResponse extends Schema.Schema.Type<typeof DashboardSummaryResponse> {}

export const VerbosityPoint = Schema.Struct({
  day_utc: Schema.NonEmptyString,
  model: ModelId,
  reasoning_effort: ReasoningEffort,
  cli_version: CliVersion,
  median_output_per_turn: Schema.Finite,
  median_reasoning_per_turn: Schema.Finite,
  burst_count: Schema.Int,
});
export interface VerbosityPoint extends Schema.Schema.Type<typeof VerbosityPoint> {}

export const ModelCostDay = Schema.Struct({
  day: Schema.String,
  plan_tier: PlanTier,
  plan_multiplier: Schema.Finite,
  costs: Schema.Array(Schema.Struct({
    model: Schema.String,
    token: Schema.Literals(["input", "cached_input", "cache_write", "output", "reasoning"]),
    pct_per_1m: Schema.Finite,
    low: Schema.Finite,
    high: Schema.Finite,
    implied_window_usd: Schema.NullOr(Schema.Finite),
    contributors: Schema.Number,
    weak: Schema.Boolean,
  })),
  effect_iqr_pct: Schema.Finite,
  changes: Schema.NullOr(Schema.Struct({
    histogram: Schema.Array(Schema.Number),
    shifted_share: Schema.Finite,
    background_share: Schema.NullOr(Schema.Finite),
    median_rise_pct: Schema.NullOr(Schema.Finite),
  })),
  shadow_alerts: Schema.Array(Schema.Struct({
    kind: Schema.Literals(["rise", "partial"]),
    cell: Schema.NullOr(Schema.String),
    rise_pct: Schema.Finite,
  })),
});
export type ModelCostDay = typeof ModelCostDay.Type;

export const TimeseriesResponse = Schema.Struct({
  model_costs: Schema.optionalKey(Schema.Array(ModelCostDay)),
  provider: Provider,
  plan_tier: PlanTier,
  window_type: WindowType,
  range: TimeRange,
  generated_at: IsoUtcTimestamp,
  pricing_version: Schema.NonEmptyString,
  points: Schema.Array(TimeseriesPoint),
  beta_current: Schema.NullOr(BetaWeights),
  beta_baseline_7d: Schema.NullOr(BetaWeights),
  verbosity: Schema.Array(VerbosityPoint),
});
export interface TimeseriesResponse extends Schema.Schema.Type<typeof TimeseriesResponse> {}

export const HeatmapCell = Schema.Struct({
  day_of_week: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })),
  utc_hour: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 23 })),
  implied_usd: Schema.NullOr(Schema.Finite),
  burst_count: Schema.Int,
  unique_contributors: Schema.Int,
});
export interface HeatmapCell extends Schema.Schema.Type<typeof HeatmapCell> {}

export const HeatmapResponse = Schema.Struct({
  provider: Provider,
  plan_tier: PlanTier,
  window_type: WindowType,
  generated_at: IsoUtcTimestamp,
  median_usd: Schema.NullOr(Schema.Finite),
  peak_avg_usd: Schema.NullOr(Schema.Finite),
  offpeak_avg_usd: Schema.NullOr(Schema.Finite),
  peak_throttle_pct: Schema.NullOr(Schema.Finite),
  cells: Schema.Array(HeatmapCell),
});
export interface HeatmapResponse extends Schema.Schema.Type<typeof HeatmapResponse> {}

export const SnapshotMetadata = Schema.Struct({
  date_utc: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  json_key: Schema.NonEmptyString,
  csv_key: Schema.NonEmptyString,
  burst_count: Schema.Int,
  created_at: IsoUtcTimestamp,
});
export interface SnapshotMetadata extends Schema.Schema.Type<typeof SnapshotMetadata> {}


export const IngestBurstOutcome = Schema.Struct({
  index: Schema.Int,
  status: BurstStatus,
  reason: Schema.optionalKey(Schema.String),
});
export interface IngestBurstOutcome extends Schema.Schema.Type<typeof IngestBurstOutcome> {}

export const IngestResponse = Schema.Struct({
  accepted: Schema.Int,
  diagnostics: Schema.Int,
  excluded: Schema.Int,
  outcomes: Schema.Array(IngestBurstOutcome),
});
export interface IngestResponse extends Schema.Schema.Type<typeof IngestResponse> {}

export class TelemetryValidationError extends Schema.TaggedError<TelemetryValidationError>()(
  "TelemetryValidationError",
  {
    message: Schema.String,
  },
) {}

export const MethodologyPricingRow = Schema.Struct({
  provider: Provider,
  model: Schema.String,
  inputPer1M: Schema.Finite,
  cachedInputPer1M: Schema.Finite,
  cacheWritePer1M: Schema.Finite,
  outputPer1M: Schema.Finite,
  reasoningPer1M: Schema.Finite,
});

export const MethodologyWorkload = Schema.Struct({
  provider: Provider,
  referenceModel: Schema.String,
  inputTokens: Schema.Int,
  cachedTokens: Schema.Int,
  cacheWriteTokens: Schema.Int,
  outputTokens: Schema.Int,
  reasoningTokens: Schema.Int,
  frozenUsd: Schema.Finite,
});

export const MethodologyResponse = Schema.Struct({
  model_costs: Schema.optionalKey(Schema.String),
  pricing_version: Schema.String,
  pricing_table: Schema.Array(MethodologyPricingRow),
  last_verified_prices: Schema.optionalKey(Schema.Array(MethodologyPricingRow)),
  reference_workloads: Schema.Record(Provider, MethodologyWorkload),
  estimator: Schema.Struct({
    model: Schema.String,
    quantiles: Schema.Array(Schema.Finite),
    ci_method: Schema.String,
    weighting: Schema.String,
    outlier_filter: Schema.String,
    overlap_filter: Schema.String,
  }),
  quorum: Schema.Struct({
    community_min_contributors: Schema.Int,
    shift_threshold_pct: Schema.Finite,
  }),
});
export interface MethodologyResponse extends Schema.Schema.Type<typeof MethodologyResponse> {}

const StrictTelemetryJson = Schema.fromJsonString(TelemetryPayload);
const StrictReportJson = Schema.fromJsonString(TelemetryReport);
const StrictBatchJson = Schema.fromJsonString(TelemetryBatchRequest);

function decodeStrictJson<T>(
  schema: Schema.Codec<T, string, never, never>,
  jsonText: string,
): Effect.Effect<T, TelemetryValidationError> {
  return Schema.decodeUnknownEffect(schema, {
    onExcessProperty: "error",
  })(jsonText).pipe(
    Effect.mapError((err) => new TelemetryValidationError({ message: err.message })),
  );
}

/**
 * Decode a JSON string into a TelemetryPayload while rejecting any excess fields.
 * Excess-key rejection guarantees unapproved fields cannot slip past the allowlist.
 */
export function decodeStrictTelemetryJson(
  jsonText: string,
): Effect.Effect<TelemetryPayload, TelemetryValidationError> {
  return decodeStrictJson(StrictTelemetryJson, jsonText);
}

/** Decode a v1 burst or a v2 report, rejecting excess fields at every level. */
export function decodeStrictReportJson(
  jsonText: string,
): Effect.Effect<TelemetryReport, TelemetryValidationError> {
  return decodeStrictJson(StrictReportJson, jsonText);
}

export function decodeStrictBatchJson(
  jsonText: string,
): Effect.Effect<TelemetryBatchRequest, TelemetryValidationError> {
  return Effect.gen(function* () {
    const batch = yield* decodeStrictJson(StrictBatchJson, jsonText);
    let readings = 0;
    let bins = 0;
    for (const report of batch.bursts) {
      if (!isReportV2(report)) continue;
      readings += report.readings.length;
      bins += report.bins.length;
    }
    if (readings > MAX_REPORT_READINGS || bins > MAX_REPORT_BINS) {
      return yield* Effect.fail(new TelemetryValidationError({ message: "Too many readings or bins in one batch" }));
    }
    return batch;
  });
}

export function getPlanTiersForProvider(provider: Provider): ReadonlyArray<PlanTierMeta> {
  return PLAN_TIER_CATALOG.filter((entry) => entry.provider === provider);
}

export function isPlanTierForProvider(provider: Provider, tier: PlanTier): boolean {
  return PLAN_TIER_CATALOG.some((entry) => entry.provider === provider && entry.tier === tier);
}

export function defaultPlanTierForProvider(provider: Provider): PlanTier {
  switch (provider) {
    case "codex":
      return "plus_20";
    case "claude":
      return "claude_pro_20";
    case "antigravity":
      return "google_ai_pro_20";
  }
}

export function formatUtcIso(date: Date = new Date()): string {
  return date.toISOString().replace(".000Z", "Z");
}

export function floorToUtcHourIso(date: Date): string {
  const copy = new Date(date.getTime());
  copy.setUTCMinutes(0, 0, 0);
  return formatUtcIso(copy);
}

export function floorToUtcDayIso(isoUtc: string): string {
  return isoUtc.slice(0, 10);
}
