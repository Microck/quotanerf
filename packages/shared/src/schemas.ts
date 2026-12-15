import { Effect, Schema } from "effect";

export const PROVIDERS = ["codex", "claude", "antigravity"] as const;
export const Provider = Schema.Literals(PROVIDERS);
export type Provider = typeof Provider.Type;

export const PLAN_TIERS = [
  "plus_20",
  "pro_200",
  "team",
  "claude_pro_20",
  "claude_max_100",
  "claude_max_200",
  "claude_ultra",
  "google_ai_pro_20",
  "google_ai_ultra_250",
] as const;
export const PlanTier = Schema.Literals(PLAN_TIERS);
export type PlanTier = typeof PlanTier.Type;

export interface PlanTierMeta {
  readonly tier: PlanTier;
  readonly provider: Provider;
  readonly label: string;
  readonly monthlyUsd: number;
}

export const PLAN_TIER_CATALOG: ReadonlyArray<PlanTierMeta> = [
  { tier: "plus_20", provider: "codex", label: "Codex Plus ($20)", monthlyUsd: 20 },
  { tier: "pro_200", provider: "codex", label: "Codex Pro ($200)", monthlyUsd: 200 },
  { tier: "team", provider: "codex", label: "Codex Team", monthlyUsd: 30 },
  { tier: "claude_pro_20", provider: "claude", label: "Claude Pro ($20)", monthlyUsd: 20 },
  { tier: "claude_max_100", provider: "claude", label: "Claude Max 5x ($100)", monthlyUsd: 100 },
  { tier: "claude_max_200", provider: "claude", label: "Claude Max 20x ($200)", monthlyUsd: 200 },
  { tier: "claude_ultra", provider: "claude", label: "Claude Ultra", monthlyUsd: 200 },
  { tier: "google_ai_pro_20", provider: "antigravity", label: "Google AI Pro ($20)", monthlyUsd: 20 },
  { tier: "google_ai_ultra_250", provider: "antigravity", label: "Google AI Ultra ($250)", monthlyUsd: 250 },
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
  "canary_confirmed",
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
});
export interface TelemetryPayload extends Schema.Schema.Type<typeof TelemetryPayload> {}

export const MAX_INGEST_BATCH_SIZE = 32;

export const TelemetryBatchRequest = Schema.Struct({
  bursts: Schema.Array(TelemetryPayload).check(
    Schema.isBetweenLength(1, MAX_INGEST_BATCH_SIZE),
  ),
});
export interface TelemetryBatchRequest extends Schema.Schema.Type<typeof TelemetryBatchRequest> {}

export const CanarySubmission = Schema.Struct({
  payload: TelemetryPayload,
  prompt_id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{2,63}$/)),
  cache_state: CacheState,
  signed_at: IsoUtcTimestamp,
  nonce: Schema.String.check(Schema.isPattern(/^[a-f0-9-]{16,64}$/)),
  signature: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
export interface CanarySubmission extends Schema.Schema.Type<typeof CanarySubmission> {}

export const TIME_RANGES = ["7d", "30d", "90d"] as const;
export const TimeRange = Schema.Literals(TIME_RANGES);
export type TimeRange = typeof TimeRange.Type;

export const StoredBurst = Schema.Struct({
  ...TelemetryPayload.fields,
  id: Schema.NonEmptyString,
  contributor_hash: Schema.NonEmptyString,
  is_canary: Schema.Boolean,
  status: BurstStatus,
  received_at: IsoUtcTimestamp,
  delta_cache_write_tokens: NonNegTokenCount,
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
  canary_usd: Schema.NullOr(Schema.Finite),
  canary_runs: Schema.Int,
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
  canary_baseline_usd: Schema.NullOr(Schema.Finite),
  canary_current_usd: Schema.NullOr(Schema.Finite),
  canary_change_pct: Schema.NullOr(Schema.Finite),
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
  latest_canary_usd: Schema.NullOr(Schema.Finite),
  latest_community_q25_usd: Schema.NullOr(Schema.Finite),
  latest_community_q50_usd: Schema.NullOr(Schema.Finite),
  ci95_low_usd: Schema.NullOr(Schema.Finite),
  ci95_high_usd: Schema.NullOr(Schema.Finite),
  iqr_p25_usd: Schema.NullOr(Schema.Finite),
  iqr_p75_usd: Schema.NullOr(Schema.Finite),
  baseline_7d_usd: Schema.NullOr(Schema.Finite),
  delta_vs_7d_pct: Schema.NullOr(Schema.Finite),
  matched_delta_pct: Schema.NullOr(Schema.Finite),
  unique_contributors_7d: Schema.Int,
  canary_runs_7d: Schema.Int,
  accepted_bursts_7d: Schema.Int,
  web_bleed_diagnostics_7d: Schema.Int,
  alert_severity: AlertSeverity,
  beta_q25: Schema.NullOr(BetaWeights),
  beta_baseline_7d: Schema.NullOr(BetaWeights),
  updated_at: IsoUtcTimestamp,
});
export interface ProviderTierSummary extends Schema.Schema.Type<typeof ProviderTierSummary> {}

export const DashboardSummaryResponse = Schema.Struct({
  generated_at: IsoUtcTimestamp,
  pricing_version: Schema.NonEmptyString,
  summaries: Schema.Array(ProviderTierSummary),
  active_alerts: Schema.Array(NerfAlert),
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

export const TimeseriesResponse = Schema.Struct({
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
  canary_count: Schema.Int,
  created_at: IsoUtcTimestamp,
});
export interface SnapshotMetadata extends Schema.Schema.Type<typeof SnapshotMetadata> {}

export const GitHubDeviceStartResponse = Schema.Struct({
  device_code: Schema.NonEmptyString,
  user_code: Schema.NonEmptyString,
  verification_uri: Schema.NonEmptyString,
  expires_in: Schema.Int,
  interval: Schema.Int,
});
export interface GitHubDeviceStartResponse extends Schema.Schema.Type<typeof GitHubDeviceStartResponse> {}

export const GitHubDevicePollRequest = Schema.Struct({
  device_code: Schema.NonEmptyString,
});
export interface GitHubDevicePollRequest extends Schema.Schema.Type<typeof GitHubDevicePollRequest> {}

export const GitHubDevicePollResponse = Schema.Struct({
  status: Schema.Literals(["pending", "slow_down", "authorized", "expired", "denied"]),
  contributor_token: Schema.optionalKey(Schema.NonEmptyString),
  account_age_days: Schema.optionalKey(Schema.Int),
  message: Schema.optionalKey(Schema.String),
});
export interface GitHubDevicePollResponse extends Schema.Schema.Type<typeof GitHubDevicePollResponse> {}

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
  pricing_version: Schema.String,
  pricing_table: Schema.Array(MethodologyPricingRow),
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
    canary_min_runs: Schema.Int,
    shift_threshold_pct: Schema.Finite,
  }),
});
export interface MethodologyResponse extends Schema.Schema.Type<typeof MethodologyResponse> {}

const StrictTelemetryJson = Schema.fromJsonString(TelemetryPayload);
const StrictBatchJson = Schema.fromJsonString(TelemetryBatchRequest);
const StrictCanaryJson = Schema.fromJsonString(CanarySubmission);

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

export function decodeStrictBatchJson(
  jsonText: string,
): Effect.Effect<TelemetryBatchRequest, TelemetryValidationError> {
  return decodeStrictJson(StrictBatchJson, jsonText);
}

export function decodeStrictCanaryJson(
  jsonText: string,
): Effect.Effect<CanarySubmission, TelemetryValidationError> {
  return decodeStrictJson(StrictCanaryJson, jsonText);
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
