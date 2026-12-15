import { Effect, Option, Schema } from "effect";
import {
  BurstStatus,
  NerfAlert,
  PlanTier,
  Provider,
  ReasoningEffort,
  SnapshotMetadata,
  StoredBurst,
  WindowType,
} from "@quotanerf/shared";
import {
  StorageError,
  type BurstQuerySlice,
  type BurstStoreInterface,
  type ContributorRecord,
  type HourlyAggregateRow,
} from "../services/storage.ts";

export type SqlPrimitive = string | number | null;

/**
 * Minimal portable SQL executor satisfied by both Cloudflare D1 (production)
 * and Node 24's built-in node:sqlite DatabaseSync (local dev & integration tests).
 * Decodes SQL rows at the boundary so untyped rows never escape the adapter.
 */
export interface SqlExecutor {
  readonly all: <T>(
    sql: string,
    binds: ReadonlyArray<SqlPrimitive>,
    schema: Schema.Codec<T, unknown, never, never>,
  ) => Effect.Effect<ReadonlyArray<T>, StorageError>;
  readonly first: <T>(
    sql: string,
    binds: ReadonlyArray<SqlPrimitive>,
    schema: Schema.Codec<T, unknown, never, never>,
  ) => Effect.Effect<T | null, StorageError>;
  readonly exists: (sql: string, binds: ReadonlyArray<SqlPrimitive>) => Effect.Effect<boolean, StorageError>;
  readonly run: (sql: string, binds: ReadonlyArray<SqlPrimitive>) => Effect.Effect<number, StorageError>;
}

export function decodeSqlRows<T>(
  rows: ReadonlyArray<unknown>,
  schema: Schema.Codec<T, unknown, never, never>,
): ReadonlyArray<T> {
  const out: Array<T> = [];
  for (const raw of rows) {
    const decoded = Schema.decodeUnknownOption(schema)(raw);
    if (Option.isSome(decoded)) out.push(decoded.value);
  }
  return out;
}

const ContributorRowSchema = Schema.Struct({
  contributor_hash: Schema.String,
  token_hash: Schema.String,
  account_age_days: Schema.Int,
  created_at: Schema.String,
});

const ExistingIntervalRowSchema = Schema.Struct({
  machine_id: Schema.String,
  window_resets_at_bucket: Schema.String,
  start_ts: Schema.String,
  end_ts: Schema.String,
  delta_pct: Schema.Finite,
  status: BurstStatus,
});

const RawBurstRowSchema = Schema.Struct({
  id: Schema.String,
  contributor_hash: Schema.String,
  machine_id: Schema.String,
  is_canary: Schema.Int,
  status: BurstStatus,
  schema_version: Schema.Literal(1),
  provider: Provider,
  plan_tier: PlanTier,
  model: Schema.String,
  reasoning_effort: ReasoningEffort,
  cli_version: Schema.String,
  window_type: WindowType,
  window_resets_at_bucket: Schema.String,
  bucket_utc: Schema.String,
  start_ts: Schema.String,
  end_ts: Schema.String,
  delta_pct: Schema.Finite,
  delta_input_tokens: Schema.Int,
  delta_cached_tokens: Schema.Int,
  delta_cache_write_tokens: Schema.Int,
  delta_output_tokens: Schema.Int,
  delta_reasoning_tokens: Schema.Int,
  turns: Schema.Int,
  received_at: Schema.String,
});

const HourlyAggregateRowSchema = Schema.Struct({
  provider: Provider,
  plan_tier: PlanTier,
  window_type: WindowType,
  bucket_utc: Schema.String,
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
  beta_q25_json: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
});

export function createSqlBurstStore(sql: SqlExecutor): BurstStoreInterface {
  return {
    upsertContributor: (record: ContributorRecord) =>
      Effect.gen(function* () {
        yield* sql.run(
          `INSERT INTO contributors (contributor_hash, account_age_days, created_at)
           VALUES (?, ?, ?)
           ON CONFLICT(contributor_hash) DO UPDATE SET
             account_age_days = excluded.account_age_days`,
          [record.contributor_hash, record.account_age_days, record.created_at],
        );
        // Append device token without revoking tokens belonging to other machines of the same GitHub account.
        yield* sql.run(
          `INSERT OR IGNORE INTO contributor_tokens (token_hash, contributor_hash, created_at)
           VALUES (?, ?, ?)`,
          [record.token_hash, record.contributor_hash, record.created_at],
        );
      }),

    findContributorByTokenHash: (tokenHash: string) =>
      sql.first(
        `SELECT c.contributor_hash, t.token_hash, c.account_age_days, c.created_at
         FROM contributor_tokens t
         JOIN contributors c ON c.contributor_hash = t.contributor_hash
         WHERE t.token_hash = ?
         LIMIT 1`,
        [tokenHash],
        ContributorRowSchema,
      ),

    hasAcceptedVoteInHour: (params) =>
      sql.exists(
        `SELECT id FROM raw_bursts
         WHERE contributor_hash = ?
           AND provider = ?
           AND plan_tier = ?
           AND window_type = ?
           AND bucket_utc = ?
           AND status = 'accepted'
           AND is_canary = 0
         LIMIT 1`,
        [
          params.contributorHash,
          params.provider,
          params.planTier,
          params.windowType,
          params.bucketUtc,
        ],
      ),

    findRecentIntervalsForContributor: (params) =>
      sql.all(
        `SELECT machine_id, window_resets_at_bucket, start_ts, end_ts, delta_pct, status
         FROM raw_bursts
         WHERE contributor_hash = ?
           AND provider = ?
           AND window_type = ?
           AND end_ts >= ?
         ORDER BY start_ts ASC`,
        [params.contributorHash, params.provider, params.windowType, params.sinceIso],
        ExistingIntervalRowSchema,
      ),

    insertBurst: (burst: StoredBurst, options?: { readonly canaryNonce?: string }) =>
      Effect.gen(function* () {
        const insertSql = `INSERT OR IGNORE INTO raw_bursts (
           id, contributor_hash, machine_id, is_canary, canary_nonce, status, schema_version,
           provider, plan_tier, model, reasoning_effort, cli_version, window_type,
           window_resets_at_bucket, bucket_utc, start_ts, end_ts,
           delta_pct, delta_input_tokens, delta_cached_tokens, delta_cache_write_tokens,
           delta_output_tokens, delta_reasoning_tokens, turns, received_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
        const makeBinds = (status: StoredBurst["status"], nonce: string | null): ReadonlyArray<SqlPrimitive> => [
          burst.id,
          burst.contributor_hash,
          burst.machine_id,
          burst.is_canary ? 1 : 0,
          nonce,
          status,
          burst.schema_version,
          burst.provider,
          burst.plan_tier,
          burst.model,
          burst.reasoning_effort,
          burst.cli_version,
          burst.window_type,
          burst.window_resets_at_bucket,
          burst.bucket_utc,
          burst.start_ts,
          burst.end_ts,
          burst.delta_pct,
          burst.delta_input_tokens,
          burst.delta_cached_tokens,
          burst.delta_cache_write_tokens,
          burst.delta_output_tokens,
          burst.delta_reasoning_tokens,
          burst.turns,
          burst.received_at,
        ];

        const nonce = options?.canaryNonce ?? null;
        const changes = yield* sql.run(insertSql, makeBinds(burst.status, nonce));
        if (changes > 0) return "inserted";

        if (nonce !== null) {
          return "canary_nonce_conflict";
        }
        if (!burst.is_canary && burst.status === "accepted") {
          // Concurrent request won the atomic hourly vote slot; persist this burst as excluded.
          yield* sql.run(insertSql, makeBinds("outlier_excluded", null));
          return "hourly_vote_conflict";
        }
        return "inserted";
      }),

    queryBursts: (slice: BurstQuerySlice) => {
      const clauses: Array<string> = [];
      const binds: Array<SqlPrimitive> = [];
      if (slice.provider !== undefined) {
        clauses.push("provider = ?");
        binds.push(slice.provider);
      }
      if (slice.plan_tier !== undefined) {
        clauses.push("plan_tier = ?");
        binds.push(slice.plan_tier);
      }
      if (slice.window_type !== undefined) {
        clauses.push("window_type = ?");
        binds.push(slice.window_type);
      }
      if (slice.since_bucket_utc !== undefined) {
        clauses.push("bucket_utc >= ?");
        binds.push(slice.since_bucket_utc);
      }
      if (slice.until_bucket_utc !== undefined) {
        clauses.push("bucket_utc <= ?");
        binds.push(slice.until_bucket_utc);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      return sql
        .all(
          `SELECT * FROM raw_bursts ${where} ORDER BY bucket_utc ASC, start_ts ASC`,
          binds,
          RawBurstRowSchema,
        )
        .pipe(Effect.map((rows) => rows.map((r): StoredBurst => ({ ...r, is_canary: r.is_canary === 1 }))));
    },

    upsertHourlyAggregate: (row: HourlyAggregateRow) =>
      sql.run(
        `INSERT INTO hourly_aggregates (
           provider, plan_tier, window_type, bucket_utc,
           canary_usd, canary_runs, community_q20_usd, community_q25_usd,
           community_q30_usd, community_q50_usd, ci95_low_usd, ci95_high_usd,
           iqr_p25_usd, iqr_p75_usd, unique_contributors, burst_count,
           median_output_per_turn, median_reasoning_per_turn, beta_q25_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, plan_tier, window_type, bucket_utc) DO UPDATE SET
           canary_usd = excluded.canary_usd,
           canary_runs = excluded.canary_runs,
           community_q20_usd = excluded.community_q20_usd,
           community_q25_usd = excluded.community_q25_usd,
           community_q30_usd = excluded.community_q30_usd,
           community_q50_usd = excluded.community_q50_usd,
           ci95_low_usd = excluded.ci95_low_usd,
           ci95_high_usd = excluded.ci95_high_usd,
           iqr_p25_usd = excluded.iqr_p25_usd,
           iqr_p75_usd = excluded.iqr_p75_usd,
           unique_contributors = excluded.unique_contributors,
           burst_count = excluded.burst_count,
           median_output_per_turn = excluded.median_output_per_turn,
           median_reasoning_per_turn = excluded.median_reasoning_per_turn,
           beta_q25_json = excluded.beta_q25_json,
           updated_at = excluded.updated_at`,
        [
          row.provider,
          row.plan_tier,
          row.window_type,
          row.bucket_utc,
          row.canary_usd,
          row.canary_runs,
          row.community_q20_usd,
          row.community_q25_usd,
          row.community_q30_usd,
          row.community_q50_usd,
          row.ci95_low_usd,
          row.ci95_high_usd,
          row.iqr_p25_usd,
          row.iqr_p75_usd,
          row.unique_contributors,
          row.burst_count,
          row.median_output_per_turn,
          row.median_reasoning_per_turn,
          row.beta_q25_json,
          row.updated_at,
        ],
      ).pipe(Effect.asVoid),

    queryHourlyAggregates: (params) =>
      sql.all(
        `SELECT * FROM hourly_aggregates
         WHERE provider = ? AND plan_tier = ? AND window_type = ? AND bucket_utc >= ?
         ORDER BY bucket_utc ASC`,
        [params.provider, params.planTier, params.windowType, params.sinceBucketUtc],
        HourlyAggregateRowSchema,
      ),

    upsertAlert: (alert: NerfAlert, webhookDispatchedAt: string | null) =>
      Effect.gen(function* () {
        const exists = yield* sql.exists("SELECT id FROM nerf_alerts WHERE id = ? LIMIT 1", [alert.id]);
        yield* sql.run(
          `INSERT INTO nerf_alerts (
             id, provider, plan_tier, window_type, severity, detected_at,
             baseline_7d_usd, current_6h_usd, change_pct,
             canary_baseline_usd, canary_current_usd, canary_change_pct,
             shifted_contributors, total_contributors, matched_delta_pct,
             summary, webhook_dispatched_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             severity = excluded.severity,
             current_6h_usd = excluded.current_6h_usd,
             change_pct = excluded.change_pct,
             canary_current_usd = excluded.canary_current_usd,
             canary_change_pct = excluded.canary_change_pct,
             shifted_contributors = excluded.shifted_contributors,
             total_contributors = excluded.total_contributors,
             matched_delta_pct = excluded.matched_delta_pct,
             summary = excluded.summary`,
          [
            alert.id,
            alert.provider,
            alert.plan_tier,
            alert.window_type,
            alert.severity,
            alert.detected_at,
            alert.baseline_7d_usd,
            alert.current_6h_usd,
            alert.change_pct,
            alert.canary_baseline_usd,
            alert.canary_current_usd,
            alert.canary_change_pct,
            alert.shifted_contributors,
            alert.total_contributors,
            alert.matched_delta_pct,
            alert.summary,
            webhookDispatchedAt,
          ],
        );
        return !exists;
      }),

    listAlerts: (limit: number) =>
      sql.all(
        `SELECT id, provider, plan_tier, window_type, severity, detected_at,
                baseline_7d_usd, current_6h_usd, change_pct,
                canary_baseline_usd, canary_current_usd, canary_change_pct,
                shifted_contributors, total_contributors, matched_delta_pct, summary
         FROM nerf_alerts
         ORDER BY detected_at DESC
         LIMIT ?`,
        [limit],
        NerfAlert,
      ),

    upsertSnapshotMetadata: (meta: SnapshotMetadata) =>
      sql.run(
        `INSERT INTO daily_snapshots (date_utc, json_key, csv_key, burst_count, canary_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(date_utc) DO UPDATE SET
           json_key = excluded.json_key,
           csv_key = excluded.csv_key,
           burst_count = excluded.burst_count,
           canary_count = excluded.canary_count,
           created_at = excluded.created_at`,
        [meta.date_utc, meta.json_key, meta.csv_key, meta.burst_count, meta.canary_count, meta.created_at],
      ).pipe(Effect.asVoid),

    listSnapshots: (limit: number) =>
      sql.all(
        "SELECT date_utc, json_key, csv_key, burst_count, canary_count, created_at FROM daily_snapshots ORDER BY date_utc DESC LIMIT ?",
        [limit],
        SnapshotMetadata,
      ),
  };
}
