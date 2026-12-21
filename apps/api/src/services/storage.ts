import { Context, Effect, Schema } from "effect";
import type {
  AccountBurstInterval,
  ExistingBurstInterval,
  QuotaReading,
  StreamBin,
  StreamChains,
  TokenMinuteBin,
  TelemetryPayloadV2,
  WindowChainState,
  NerfAlert,
  PlanTier,
  Provider,
  ProviderActivity,
  SnapshotMetadata,
  StoredBurst,
  TimeseriesPoint,
  WindowType,
} from "@quotanerf/shared";

export class StorageError extends Schema.TaggedError<StorageError>()(
  "QuotaNerf.StorageError",
  {
    operation: Schema.String,
    message: Schema.String,
  },
) {}

export class AuthError extends Schema.TaggedError<AuthError>()(
  "QuotaNerf.AuthError",
  {
    code: Schema.Literals(["unauthorized", "forbidden", "rate_limited"]),
    message: Schema.String,
  },
) {}

export interface BurstQuerySlice {
  readonly accountTag?: string;
  readonly provider?: Provider | undefined;
  readonly plan_tier?: PlanTier | undefined;
  readonly window_type?: WindowType | undefined;
  readonly since_bucket_utc?: string | undefined;
  readonly until_bucket_utc?: string | undefined;
}

export interface HourlyAggregateRow extends TimeseriesPoint {
  readonly provider: Provider;
  readonly plan_tier: PlanTier;
  readonly window_type: WindowType;
  readonly beta_q25_json: string | null;
  readonly updated_at: string;
}

export interface DailyReportCount {
  readonly day: string;
  readonly provider: Provider;
  readonly model: string;
  readonly reports: number;
  readonly rejected: number;
}

/** One installation's v2 data for one provider. */
export interface ReportStream {
  readonly contributorHash: string;
  readonly machineId: string;
  readonly provider: Provider;
}

/** An installation that reported with an account tag, and when the server first saw it. */
export interface AccountTagMember {
  readonly account_tag: string;
  readonly contributor_hash: string;
  readonly first_seen: string;
}

/** What the retention job needs to know about a tag's weekly window. */
export interface AccountTagWindow {
  readonly account_tag: string;
  readonly first_start_ts: string;
  /** Earliest weekly reset bucket among the tag's 7d reports, if any. */
  readonly weekly_reset: string | null;
}

export interface AccountInput {
  readonly revision: number;
  readonly contributor_hash: string;
  readonly received_at: string;
  readonly report: TelemetryPayloadV2;
}

export interface BurstStoreInterface {
  readonly appendAccountInput: (
    hash: string,
    report: TelemetryPayloadV2,
    receipt: string,
    receivedAt: string,
    maxInputs: number,
  ) => Effect.Effect<"inserted" | "replayed" | "limit_exceeded", StorageError>;
  readonly accountInputs: (tag: string, provider: Provider, limit: number) => Effect.Effect<readonly AccountInput[], StorageError>;
  readonly publishAccount: (tag: string, provider: Provider, revision: number, legacyCount: number, rows: readonly StoredBurst[], changed: readonly string[]) => Effect.Effect<boolean, StorageError>;
  readonly priceRevisions: () => Effect.Effect<readonly { readonly day: string; readonly rates: string }[], StorageError>;
  readonly addPriceRevision: (day: string, rates: string) => Effect.Effect<void, StorageError>;
  readonly providerActivity: (since: string, until: string) => Effect.Effect<readonly (typeof ProviderActivity.Type)[], StorageError>;
  readonly dailyReportCounts: (since: string, until: string) => Effect.Effect<readonly DailyReportCount[], StorageError>;
  readonly hasReporter: (hash: string) => Effect.Effect<boolean, StorageError>;
  readonly hasAcceptedVoteInHour: (params: {
    readonly contributorHash: string;
    readonly provider: Provider;
    readonly planTier: PlanTier;
    readonly windowType: WindowType;
    readonly bucketUtc: string;
  }) => Effect.Effect<boolean, StorageError>;
  readonly findRecentIntervalsForContributor: (params: {
    readonly contributorHash: string;
    readonly provider: Provider;
    readonly windowType: WindowType;
    readonly sinceIso: string;
    readonly accountTag?: string | undefined;
  }) => Effect.Effect<ReadonlyArray<ExistingBurstInterval>, StorageError>;
  readonly insertBurst: (
    burst: StoredBurst,
  ) => Effect.Effect<
    | { readonly kind: "inserted" | "hourly_vote_conflict" }
    | { readonly kind: "replayed"; readonly previousStatus: StoredBurst["status"] },
    StorageError
  >;
  /** Stores readings, ignoring exact repeats. */
  readonly insertReadings: (stream: ReportStream, readings: ReadonlyArray<QuotaReading>, receivedAt: string) => Effect.Effect<void, StorageError>;
  /** Stores bins. Cumulative totals only advance (MAX), so retries or races never regress them. */
  readonly upsertBins: (stream: ReportStream, bins: ReadonlyArray<TokenMinuteBin>, receivedAt: string) => Effect.Effect<void, StorageError>;
  readonly queryBins: (stream: ReportStream, ranges: ReadonlyArray<readonly [number, number]>, limit: number) => Effect.Effect<ReadonlyArray<StreamBin>, StorageError>;
  readonly loadChains: (stream: ReportStream) => Effect.Effect<StreamChains, StorageError>;
  /** Atomically advances one window chain via CAS; returns false if a concurrent writer moved it first. */
  readonly advanceChain: (
    stream: ReportStream,
    chain: WindowChainState,
    expectedLastTsMs: number | null,
    updatedAt: string,
  ) => Effect.Effect<boolean, StorageError>;
  readonly beginWrite: (stream: ReportStream, owner: string) => Effect.Effect<boolean, StorageError>;
  readonly endWrite: (stream: ReportStream, owner: string) => Effect.Effect<void, StorageError>;
  readonly hasRestart: (receipt: string) => Effect.Effect<boolean, StorageError>;
  readonly rememberRestart: (receipt: string, receivedAt: string) => Effect.Effect<void, StorageError>;
  readonly resetChains: (stream: ReportStream, firstMs: number) => Effect.Effect<void, StorageError>;
  /** Purges raw v2 tables (quota_readings, token_bins, stream_restarts) older than cutoffIso. */
  readonly purgeRawTelemetry: (cutoffIso: string) => Effect.Effect<number, StorageError>;
  /** Reports from other installations with this tag whose span may touch [sinceIso, untilIso]. */
  readonly findAccountBursts: (params: {
    readonly accountTag: string;
    readonly provider: Provider;
    readonly excludeContributor: string;
    readonly sinceIso: string;
    readonly untilIso: string;
  }) => Effect.Effect<ReadonlyArray<AccountBurstInterval>, StorageError>;
  /**
   * Mark the accepted reports among `ids` as overlap_excluded, and `relabel` too when the
   * hourly cap excluded it (the overlap is the more useful reason).
   */
  readonly excludeAccountOverlaps: (ids: ReadonlyArray<string>, relabel: string | null) => Effect.Effect<void, StorageError>;
  readonly accountTagMembers: (tag?: string, provider?: Provider) => Effect.Effect<ReadonlyArray<AccountTagMember>, StorageError>;
  readonly accountTagWindows: (tag?: string) => Effect.Effect<ReadonlyArray<AccountTagWindow>, StorageError>;
  readonly isRetiredAccountTag: (tag: string) => Effect.Effect<boolean, StorageError>;
  /**
   * Store the tag's reports under `owner` and delete the tag. Accepted reports that would
   * give `owner` two votes in one hour are excluded, as the hourly cap would have done.
   */
  readonly retireAccountTag: (accountTag: string, owner: string, retiredAt?: string) => Effect.Effect<void, StorageError>;
  readonly queryBursts: (slice: BurstQuerySlice) => Effect.Effect<ReadonlyArray<StoredBurst>, StorageError>;
  readonly upsertHourlyAggregates: (rows: readonly HourlyAggregateRow[], pricingVersion: string) => Effect.Effect<void, StorageError>;
  readonly queryHourlyAggregates: (params: {
    readonly provider: Provider;
    readonly planTier: PlanTier;
    readonly windowType: WindowType;
    readonly sinceBucketUtc: string;
    readonly pricingVersion: string;
  }) => Effect.Effect<ReadonlyArray<HourlyAggregateRow>, StorageError>;
  readonly upsertAlert: (alert: NerfAlert, webhookDispatchedAt: string | null) => Effect.Effect<boolean, StorageError>;
  readonly listAlerts: (limit: number) => Effect.Effect<ReadonlyArray<NerfAlert>, StorageError>;
  readonly upsertSnapshotMetadata: (meta: SnapshotMetadata) => Effect.Effect<void, StorageError>;
  readonly listSnapshots: (limit: number) => Effect.Effect<ReadonlyArray<SnapshotMetadata>, StorageError>;
}

export class BurstStore extends Context.Service<BurstStore, BurstStoreInterface>()(
  "@quotanerf/BurstStore",
) {}

export interface CacheStoreInterface {
  readonly get: (key: string) => Effect.Effect<string | null, StorageError>;
  readonly put: (key: string, value: string, ttlSeconds?: number) => Effect.Effect<void, StorageError>;
}

export class CacheStore extends Context.Service<CacheStore, CacheStoreInterface>()(
  "@quotanerf/CacheStore",
) {}

export interface SnapshotObject {
  readonly body: string;
  readonly contentType: string;
}

export interface SnapshotStoreInterface {
  readonly put: (key: string, body: string, contentType: string) => Effect.Effect<void, StorageError>;
  readonly get: (key: string) => Effect.Effect<SnapshotObject | null, StorageError>;
}

export class SnapshotStore extends Context.Service<SnapshotStore, SnapshotStoreInterface>()(
  "@quotanerf/SnapshotStore",
) {}

export interface AlertWebhookInterface {
  readonly notify: (alert: NerfAlert) => Effect.Effect<boolean, never>;
}

export class AlertWebhook extends Context.Service<AlertWebhook, AlertWebhookInterface>()(
  "@quotanerf/AlertWebhook",
) {}
