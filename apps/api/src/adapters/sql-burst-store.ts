import { Effect, Option, Schema } from "effect";
import {
  BurstModelUsage,
  BurstStatus,
  NerfAlert,
  PlanTier,
  Provider,
  ProviderActivity,
  ReasoningEffort,
  SnapshotMetadata,
  StoredBurst,
  WindowType,
  type StreamChains,
  type WindowChainState,
} from "@quotanerf/shared";
import {
  StorageError,
  type BurstQuerySlice,
  type BurstStoreInterface,
  type ReportStream,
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
  readonly batch: (
    statements: ReadonlyArray<{ readonly sql: string; readonly binds: ReadonlyArray<SqlPrimitive> }>,
  ) => Effect.Effect<void, StorageError>;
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
  status: BurstStatus,
  schema_version: Schema.Literals([1, 2]),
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
  account_tag: Schema.NullOr(Schema.String),
  models_json: Schema.NullOr(Schema.String),
});

const ModelsJson = Schema.fromJsonString(Schema.Array(BurstModelUsage));

const BinRowSchema = Schema.Struct({
  minute_ms: Schema.Int,
  minute_utc: Schema.String,
  model: Schema.String,
  reasoning_effort: ReasoningEffort,
  cli_version: Schema.String,
  input_tokens: Schema.Int,
  cached_tokens: Schema.Int,
  cache_write_tokens: Schema.Int,
  output_tokens: Schema.Int,
  reasoning_tokens: Schema.Int,
  turns: Schema.Int,
});

const ChainRowSchema = Schema.Struct({
  window_type: WindowType,
  last_ts_ms: Schema.Int,
  anchor_ts: Schema.String,
  anchor_used_pct: Schema.Finite,
  anchor_resets_at: Schema.String,
  anchor_plan_tier: Schema.String,
});

const decodePlanTier = Schema.decodeUnknownOption(PlanTier);

function streamBinds(stream: ReportStream): ReadonlyArray<SqlPrimitive> {
  return [stream.contributorHash, stream.machineId, stream.provider];
}

const AccountBurstRowSchema = Schema.Struct({
  id: Schema.String,
  contributor_hash: Schema.String,
  start_ts: Schema.String,
  end_ts: Schema.String,
  local_tokens: Schema.Int,
});

const AccountTagMemberSchema = Schema.Struct({
  account_tag: Schema.String,
  contributor_hash: Schema.String,
  first_seen: Schema.String,
});

const AccountTagWindowSchema = Schema.Struct({
  account_tag: Schema.String,
  first_start_ts: Schema.String,
  weekly_reset: Schema.NullOr(Schema.String),
});

// Move every report of the tag that is not already under `owner`. OR IGNORE skips accepted
// reports that would collide with one of owner's votes in the same hour.
const REASSIGN_ACCOUNT_SQL = `UPDATE OR IGNORE raw_bursts
  SET contributor_hash = ?1,
      machine_id = COALESCE((SELECT machine_id FROM raw_bursts WHERE contributor_hash = ?1 ORDER BY received_at LIMIT 1), machine_id)
  WHERE account_tag = ?2 AND contributor_hash != ?1`;

const HourlyAggregateRowSchema = Schema.Struct({
  provider: Provider,
  plan_tier: PlanTier,
  window_type: WindowType,
  bucket_utc: Schema.String,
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
    priceRevisions: () => sql.all(
      "SELECT day, rates FROM price_revisions ORDER BY day", [],
      Schema.Struct({ day: Schema.String, rates: Schema.String }),
    ),
    addPriceRevision: (day, rates) => sql.run(
      "INSERT INTO price_revisions (day, rates) VALUES (?, ?) ON CONFLICT(day) DO NOTHING",
      [day, rates],
    ).pipe(Effect.asVoid),

    providerActivity: (since, until) => sql.all(
      `SELECT provider, MAX(end_ts) AS latest, COUNT(*) AS received,
              SUM(status = 'web_bleed_diagnostic') AS quota_only, SUM(status = 'accepted' AND end_ts >= ?) AS accepted
       FROM raw_bursts WHERE is_canary = 0 AND received_at >= ? AND received_at < ? AND end_ts <= ?
       GROUP BY provider`,
      [since, since, until, until],
      ProviderActivity,
    ),

    dailyReportCounts: (since, until) => sql.all(
      `SELECT substr(received_at, 1, 10) AS day, provider, model, SUM(is_canary = 0) AS reports,
              SUM(is_canary = 0 AND status = 'monotonicity_rejected') AS rejected
       FROM raw_bursts
       WHERE received_at >= ? AND received_at < ? AND status != 'web_bleed_diagnostic'
       GROUP BY day, provider, model ORDER BY day, provider, model`,
      [since, until],
      Schema.Struct({ day: Schema.String, provider: Provider, model: Schema.String, reports: Schema.Int, rejected: Schema.Int }),
    ),

    hasReporter: hash => sql.exists(
      `SELECT 1 FROM raw_bursts WHERE contributor_hash = ?
       UNION ALL SELECT 1 FROM quota_readings WHERE contributor_hash = ?
       UNION ALL SELECT 1 FROM token_bins WHERE contributor_hash = ? LIMIT 1`,
      [hash, hash, hash],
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

    insertBurst: (burst: StoredBurst) =>
      Effect.gen(function* () {
        const insertSql = `INSERT OR IGNORE INTO raw_bursts (
           id, contributor_hash, machine_id, is_canary, canary_nonce, status, schema_version,
           provider, plan_tier, model, reasoning_effort, cli_version, window_type,
           window_resets_at_bucket, bucket_utc, start_ts, end_ts,
           delta_pct, delta_input_tokens, delta_cached_tokens, delta_cache_write_tokens,
           delta_output_tokens, delta_reasoning_tokens, turns, received_at, models_json, account_tag
         ) VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
        const makeBinds = (status: StoredBurst["status"]): ReadonlyArray<SqlPrimitive> => [
          burst.id,
          burst.contributor_hash,
          burst.machine_id,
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
          burst.models === undefined ? null : JSON.stringify(burst.models),
          burst.account_tag ?? null,
        ];

        const changes = yield* sql.run(insertSql, makeBinds(burst.status));
        if (changes > 0) return { kind: "inserted" } as const;

        const previous = yield* sql.first("SELECT status FROM raw_bursts WHERE id = ?", [burst.id], Schema.Struct({ status: BurstStatus }));
        if (previous) return { kind: "replayed", previousStatus: previous.status } as const;
        if (burst.status === "accepted") {
          // Concurrent request won the atomic hourly vote slot; persist this burst as excluded.
          yield* sql.run(insertSql, makeBinds("outlier_excluded"));
          return { kind: "hourly_vote_conflict" } as const;
        }
        return { kind: "inserted" } as const;
      }),

    findAccountBursts: (params) =>
      sql.all(
        `SELECT id, contributor_hash, start_ts, end_ts,
                delta_input_tokens + delta_cached_tokens + delta_cache_write_tokens
                  + delta_output_tokens + delta_reasoning_tokens AS local_tokens
         FROM raw_bursts
         WHERE account_tag = ?
           AND provider = ?
           AND status != 'monotonicity_rejected'
           AND start_ts <= ?
           AND end_ts >= ?
           AND contributor_hash != ?
           AND is_canary = 0`,
        [params.accountTag, params.provider, params.untilIso, params.sinceIso, params.excludeContributor],
        AccountBurstRowSchema,
      ),

    excludeAccountOverlaps: (ids, relabel) => {
      const encodedIds = JSON.stringify(ids);
      return sql.batch([
        {
          sql: `UPDATE raw_bursts SET status = 'overlap_excluded'
                WHERE id IN (SELECT value FROM json_each(?))
                  AND (status = 'accepted' OR (id = ? AND status = 'outlier_excluded'))`,
          binds: [encodedIds, relabel],
        },
        {
          sql: `DELETE FROM hourly_aggregates
                WHERE EXISTS (
                  SELECT 1 FROM raw_bursts rb
                  WHERE rb.id IN (SELECT value FROM json_each(?))
                    AND rb.provider = hourly_aggregates.provider
                    AND rb.plan_tier = hourly_aggregates.plan_tier
                    AND rb.window_type = hourly_aggregates.window_type
                    AND hourly_aggregates.bucket_utc >= rb.bucket_utc
                    AND hourly_aggregates.bucket_utc <= strftime('%Y-%m-%dT%H:%M:%SZ', datetime(rb.bucket_utc, '+24 hours'))
                )`,
          binds: [encodedIds],
        },
      ]);
    },

    accountTagMembers: () =>
      sql.all(
        `SELECT m.account_tag, m.contributor_hash,
                (SELECT MIN(f.received_at) FROM raw_bursts f WHERE f.contributor_hash = m.contributor_hash AND f.is_canary = 0) AS first_seen
         FROM (SELECT DISTINCT account_tag, contributor_hash FROM raw_bursts
               WHERE account_tag IS NOT NULL AND is_canary = 0 AND status != 'monotonicity_rejected') m`,
        [],
        AccountTagMemberSchema,
      ),

    accountTagWindows: () =>
      sql.all(
        `SELECT account_tag, MIN(start_ts) AS first_start_ts,
                MIN(CASE WHEN window_type = '7d' THEN window_resets_at_bucket END) AS weekly_reset
         FROM raw_bursts
         WHERE account_tag IS NOT NULL AND is_canary = 0 AND status != 'monotonicity_rejected'
         GROUP BY account_tag`,
        [],
        AccountTagWindowSchema,
      ),

    retireAccountTag: (accountTag, owner) =>
      sql.batch([
        {
          // Invalidate cached hourly rows (>48h included) whose 24h trailing window saw this tag.
          sql: `DELETE FROM hourly_aggregates
                WHERE EXISTS (
                  SELECT 1 FROM raw_bursts rb
                  WHERE rb.account_tag = ? AND rb.is_canary = 0
                    AND rb.provider = hourly_aggregates.provider
                    AND rb.plan_tier = hourly_aggregates.plan_tier
                    AND rb.window_type = hourly_aggregates.window_type
                    AND hourly_aggregates.bucket_utc >= rb.bucket_utc
                    AND hourly_aggregates.bucket_utc <= strftime('%Y-%m-%dT%H:%M:%SZ', datetime(rb.bucket_utc, '+24 hours'))
                )`,
          binds: [accountTag],
        },
        { sql: REASSIGN_ACCOUNT_SQL, binds: [owner, accountTag] },
        {
          // Left behind only by a vote collision: one account keeps one vote per hour.
          sql: `UPDATE raw_bursts SET status = 'outlier_excluded'
                WHERE account_tag = ? AND contributor_hash != ? AND status = 'accepted'`,
          binds: [accountTag, owner],
        },
        { sql: REASSIGN_ACCOUNT_SQL, binds: [owner, accountTag] },
        { sql: "UPDATE raw_bursts SET account_tag = NULL WHERE account_tag = ?", binds: [accountTag] },
      ]),

    queryBursts: (slice: BurstQuerySlice) => {
      const clauses: Array<string> = ["is_canary = 0"];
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
      const where = `WHERE ${clauses.join(" AND ")}`;
      return sql.all(
        `SELECT id, contributor_hash, machine_id, status, schema_version,
                provider, plan_tier, model, reasoning_effort, cli_version, window_type,
                window_resets_at_bucket, bucket_utc, start_ts, end_ts,
                delta_pct, delta_input_tokens, delta_cached_tokens, delta_cache_write_tokens,
                delta_output_tokens, delta_reasoning_tokens, turns, received_at, models_json, account_tag
         FROM raw_bursts ${where} ORDER BY bucket_utc ASC, start_ts ASC`,
        binds,
        RawBurstRowSchema,
      ).pipe(Effect.map(rows => rows.map(({ models_json, account_tag, ...fields }): StoredBurst => {
        const row = account_tag === null ? fields : { ...fields, account_tag };
        const models = models_json === null ? Option.none() : Schema.decodeUnknownOption(ModelsJson)(models_json);
        return Option.isSome(models) ? { ...row, models: models.value } : row;
      })));
    },

    insertReadings: (stream, readings, receivedAt) => readings.length === 0 ? Effect.void : sql.run(
      `INSERT OR IGNORE INTO quota_readings (
         contributor_hash, machine_id, provider, window_type, ts, ts_ms, used_pct, resets_at, plan_tier, received_at
       ) SELECT ?, ?, ?,
         json_extract(value, '$.window_type'), json_extract(value, '$.ts'), json_extract(value, '$.ts_ms'),
         json_extract(value, '$.used_pct'), json_extract(value, '$.resets_at'), json_extract(value, '$.plan_tier'), ?
       FROM json_each(?)`,
      [...streamBinds(stream), receivedAt, JSON.stringify(readings.map(r => ({
        ...r, ts_ms: Date.parse(r.ts), plan_tier: r.plan_tier ?? "",
      })))],
    ).pipe(Effect.asVoid),

    upsertBins: (stream, bins, receivedAt) => bins.length === 0 ? Effect.void : sql.run(
      `INSERT INTO token_bins (
         contributor_hash, machine_id, provider, minute_ms, minute_utc, model, reasoning_effort, cli_version,
         input_tokens, cached_tokens, cache_write_tokens, output_tokens, reasoning_tokens, turns, received_at
       ) SELECT ?, ?, ?,
         json_extract(value, '$.minute_ms'), json_extract(value, '$.minute_utc'), json_extract(value, '$.model'),
         json_extract(value, '$.reasoning_effort'), json_extract(value, '$.cli_version'),
         json_extract(value, '$.input_tokens'), json_extract(value, '$.cached_tokens'),
         json_extract(value, '$.cache_write_tokens'), json_extract(value, '$.output_tokens'),
         json_extract(value, '$.reasoning_tokens'), json_extract(value, '$.turns'), ?
       FROM json_each(?) WHERE true
       ON CONFLICT(contributor_hash, machine_id, provider, minute_ms, model, reasoning_effort, cli_version) DO UPDATE SET
         input_tokens = MAX(token_bins.input_tokens, excluded.input_tokens),
         cached_tokens = MAX(token_bins.cached_tokens, excluded.cached_tokens),
         cache_write_tokens = MAX(token_bins.cache_write_tokens, excluded.cache_write_tokens),
         output_tokens = MAX(token_bins.output_tokens, excluded.output_tokens),
         reasoning_tokens = MAX(token_bins.reasoning_tokens, excluded.reasoning_tokens),
         turns = MAX(token_bins.turns, excluded.turns),
         received_at = MAX(token_bins.received_at, excluded.received_at)`,
      [...streamBinds(stream), receivedAt, JSON.stringify(bins.map(b => ({ ...b, minute_ms: Date.parse(b.minute_utc) })))],
    ).pipe(Effect.asVoid),

    queryBins: (stream, ranges, limit) => sql.all(
      `SELECT DISTINCT minute_ms, minute_utc, model, reasoning_effort, cli_version,
              input_tokens, cached_tokens, cache_write_tokens, output_tokens, reasoning_tokens, turns
       FROM json_each(?) AS spans CROSS JOIN token_bins
       WHERE contributor_hash = ? AND machine_id = ? AND provider = ?
         AND minute_ms > json_extract(spans.value, '$[0]') AND minute_ms <= json_extract(spans.value, '$[1]')
       ORDER BY minute_ms, model, reasoning_effort, cli_version LIMIT ?`,
      [JSON.stringify(ranges), ...streamBinds(stream), limit],
      BinRowSchema,
    ),

    loadChains: stream => sql.all(
      `SELECT window_type, last_ts_ms, anchor_ts, anchor_used_pct, anchor_resets_at, anchor_plan_tier
       FROM burst_chains WHERE contributor_hash = ? AND machine_id = ? AND provider = ?`,
      streamBinds(stream),
      ChainRowSchema,
    ).pipe(Effect.map(rows => {
      const chains: { -readonly [K in WindowType]?: WindowChainState } = {};
      for (const row of rows) {
        const tier = decodePlanTier(row.anchor_plan_tier);
        chains[row.window_type] = {
          last_ts_ms: row.last_ts_ms,
          anchor: {
            ts: row.anchor_ts,
            ts_ms: Date.parse(row.anchor_ts),
            window_type: row.window_type,
            used_pct: row.anchor_used_pct,
            resets_at: row.anchor_resets_at,
            plan_tier: Option.isSome(tier) ? tier.value : null,
          },
        };
      }
      return chains satisfies StreamChains;
    })),

    advanceChain: (stream, chain, expectedLastTsMs, updatedAt) => expectedLastTsMs === null
      ? sql.run(
          `INSERT OR IGNORE INTO burst_chains (
             contributor_hash, machine_id, provider, window_type, last_ts_ms,
             anchor_ts, anchor_used_pct, anchor_resets_at, anchor_plan_tier, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [...streamBinds(stream), chain.anchor.window_type, chain.last_ts_ms, chain.anchor.ts,
            chain.anchor.used_pct, chain.anchor.resets_at, chain.anchor.plan_tier ?? "", updatedAt],
        ).pipe(Effect.map(changes => changes > 0))
      : sql.run(
          `UPDATE burst_chains
           SET last_ts_ms = ?,
               anchor_ts = ?,
               anchor_used_pct = ?,
               anchor_resets_at = ?,
               anchor_plan_tier = ?,
               updated_at = ?
           WHERE contributor_hash = ?
             AND machine_id = ?
             AND provider = ?
             AND window_type = ?
             AND last_ts_ms = ?
             AND ? > last_ts_ms`,
          [chain.last_ts_ms, chain.anchor.ts, chain.anchor.used_pct, chain.anchor.resets_at,
            chain.anchor.plan_tier ?? "", updatedAt, ...streamBinds(stream), chain.anchor.window_type,
            expectedLastTsMs, chain.last_ts_ms],
        ).pipe(Effect.map(changes => changes > 0)),

    beginWrite: (stream, owner) => sql.run(
      `INSERT INTO stream_writers VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(contributor_hash, machine_id, provider) DO UPDATE SET
         owner = excluded.owner, expires_ms = excluded.expires_ms
       WHERE stream_writers.expires_ms <= ?`,
      [...streamBinds(stream), owner, Date.now() + 120_000, Date.now()],
    ).pipe(Effect.map(changes => changes > 0)),
    endWrite: (stream, owner) => sql.run(
      "DELETE FROM stream_writers WHERE contributor_hash = ? AND machine_id = ? AND provider = ? AND owner = ?",
      [...streamBinds(stream), owner],
    ).pipe(Effect.asVoid),
    hasRestart: receipt => sql.exists("SELECT 1 FROM stream_restarts WHERE receipt = ?", [receipt]),
    rememberRestart: (receipt, receivedAt) => sql.run(
      "INSERT OR IGNORE INTO stream_restarts (receipt, received_at) VALUES (?, ?)", [receipt, receivedAt],
    ).pipe(Effect.asVoid),
    resetChains: (stream, firstMs) => sql.run(
      "DELETE FROM burst_chains WHERE contributor_hash = ? AND machine_id = ? AND provider = ? AND last_ts_ms < ?",
      [...streamBinds(stream), firstMs],
    ).pipe(Effect.asVoid),

    purgeRawTelemetry: (cutoffIso) => Effect.gen(function* () {
      yield* sql.run("DELETE FROM stream_writers WHERE expires_ms <= ?", [Date.now()]);
      const readings = yield* sql.run("DELETE FROM quota_readings WHERE received_at < ?", [cutoffIso]);
      const bins = yield* sql.run("DELETE FROM token_bins WHERE received_at < ?", [cutoffIso]);
      const restarts = yield* sql.run("DELETE FROM stream_restarts WHERE received_at < ?", [cutoffIso]);
      return readings + bins + restarts;
    }),

    upsertHourlyAggregates: (rows, pricingVersion) =>
      sql.run(
        `INSERT INTO hourly_aggregates (
           provider, plan_tier, window_type, bucket_utc,
           canary_usd, canary_runs, community_q20_usd, community_q25_usd,
           community_q30_usd, community_q50_usd, ci95_low_usd, ci95_high_usd,
           iqr_p25_usd, iqr_p75_usd, unique_contributors, burst_count,
           median_output_per_turn, median_reasoning_per_turn, beta_q25_json, updated_at, pricing_version
         ) SELECT
           json_extract(value, '$.provider'),
           json_extract(value, '$.plan_tier'),
           json_extract(value, '$.window_type'),
           json_extract(value, '$.bucket_utc'),
           NULL,
           0,
           json_extract(value, '$.community_q20_usd'),
           json_extract(value, '$.community_q25_usd'),
           json_extract(value, '$.community_q30_usd'),
           json_extract(value, '$.community_q50_usd'),
           json_extract(value, '$.ci95_low_usd'),
           json_extract(value, '$.ci95_high_usd'),
           json_extract(value, '$.iqr_p25_usd'),
           json_extract(value, '$.iqr_p75_usd'),
           json_extract(value, '$.unique_contributors'),
           json_extract(value, '$.burst_count'),
           json_extract(value, '$.median_output_per_turn'),
           json_extract(value, '$.median_reasoning_per_turn'),
           json_extract(value, '$.beta_q25_json'),
           json_extract(value, '$.updated_at'), ?
         FROM json_each(?) WHERE true
         ON CONFLICT(provider, plan_tier, window_type, bucket_utc) DO UPDATE SET
           canary_usd = NULL,
           canary_runs = 0,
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
           pricing_version = excluded.pricing_version,
           beta_q25_json = excluded.beta_q25_json,
           updated_at = excluded.updated_at`,
        [pricingVersion, JSON.stringify(rows)],
      ).pipe(Effect.asVoid),

    queryHourlyAggregates: (params) =>
      sql.all(
        `SELECT provider, plan_tier, window_type, bucket_utc,
                community_q20_usd, community_q25_usd, community_q30_usd, community_q50_usd,
                ci95_low_usd, ci95_high_usd, iqr_p25_usd, iqr_p75_usd,
                unique_contributors, burst_count, median_output_per_turn,
                median_reasoning_per_turn, beta_q25_json, updated_at
         FROM hourly_aggregates
         WHERE provider = ? AND plan_tier = ? AND window_type = ? AND bucket_utc >= ? AND pricing_version = ?
         ORDER BY bucket_utc ASC`,
        [params.provider, params.planTier, params.windowType, params.sinceBucketUtc, params.pricingVersion],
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
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             severity = excluded.severity,
             current_6h_usd = excluded.current_6h_usd,
             change_pct = excluded.change_pct,
             canary_current_usd = NULL,
             canary_change_pct = NULL,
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
                shifted_contributors, total_contributors, matched_delta_pct, summary
         FROM nerf_alerts
         WHERE severity != 'canary_confirmed'
         ORDER BY detected_at DESC
         LIMIT ?`,
        [limit],
        NerfAlert,
      ),

    upsertSnapshotMetadata: (meta: SnapshotMetadata) =>
      sql.run(
        `INSERT INTO daily_snapshots (date_utc, json_key, csv_key, burst_count, canary_count, created_at)
         VALUES (?, ?, ?, ?, 0, ?)
         ON CONFLICT(date_utc) DO UPDATE SET
           json_key = excluded.json_key,
           csv_key = excluded.csv_key,
           burst_count = excluded.burst_count,
           canary_count = 0,
           created_at = excluded.created_at`,
        [meta.date_utc, meta.json_key, meta.csv_key, meta.burst_count, meta.created_at],
      ).pipe(Effect.asVoid),

    listSnapshots: (limit: number) =>
      sql.all(
        "SELECT date_utc, json_key, csv_key, burst_count, created_at FROM daily_snapshots ORDER BY date_utc DESC LIMIT ?",
        [limit],
        SnapshotMetadata,
      ),
  };
}
