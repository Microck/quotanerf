import { Context, Effect, Schema } from "effect";
import type {
  ExistingBurstInterval,
  GitHubDevicePollResponse,
  GitHubDeviceStartResponse,
  NerfAlert,
  PlanTier,
  Provider,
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
    code: Schema.Literals(["unauthorized", "forbidden", "upstream_failed", "not_configured"]),
    message: Schema.String,
  },
) {}

export interface ContributorRecord {
  readonly contributor_hash: string;
  readonly token_hash: string;
  readonly account_age_days: number;
  readonly created_at: string;
}

export interface BurstQuerySlice {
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

export interface BurstStoreInterface {
  readonly upsertContributor: (record: ContributorRecord) => Effect.Effect<void, StorageError>;
  readonly findContributorByTokenHash: (
    tokenHash: string,
  ) => Effect.Effect<ContributorRecord | null, StorageError>;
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
  }) => Effect.Effect<ReadonlyArray<ExistingBurstInterval>, StorageError>;
  readonly insertBurst: (
    burst: StoredBurst,
    options?: { readonly canaryNonce?: string },
  ) => Effect.Effect<"inserted" | "hourly_vote_conflict" | "canary_nonce_conflict", StorageError>;
  readonly queryBursts: (slice: BurstQuerySlice) => Effect.Effect<ReadonlyArray<StoredBurst>, StorageError>;
  readonly upsertHourlyAggregate: (row: HourlyAggregateRow) => Effect.Effect<void, StorageError>;
  readonly queryHourlyAggregates: (params: {
    readonly provider: Provider;
    readonly planTier: PlanTier;
    readonly windowType: WindowType;
    readonly sinceBucketUtc: string;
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

export interface GitHubAuthInterface {
  readonly startDeviceFlow: () => Effect.Effect<GitHubDeviceStartResponse, AuthError>;
  readonly pollDeviceFlow: (deviceCode: string) => Effect.Effect<GitHubDevicePollResponse, AuthError>;
}

export class GitHubAuth extends Context.Service<GitHubAuth, GitHubAuthInterface>()(
  "@quotanerf/GitHubAuth",
) {}

export interface AlertWebhookInterface {
  readonly notify: (alert: NerfAlert) => Effect.Effect<boolean, never>;
}

export class AlertWebhook extends Context.Service<AlertWebhook, AlertWebhookInterface>()(
  "@quotanerf/AlertWebhook",
) {}

export interface ApiSecretsConfig {
  readonly githubTokenSalt: string;
  readonly canarySigningSecret: string;
  readonly minGitHubAccountAgeDays: number;
}

export class ApiSecrets extends Context.Service<ApiSecrets, ApiSecretsConfig>()(
  "@quotanerf/ApiSecrets",
) {}
