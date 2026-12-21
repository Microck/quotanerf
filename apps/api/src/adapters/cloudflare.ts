import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { Effect, Layer, Option, Schema } from "effect";
import { BurstStore, CacheStore, SnapshotStore, StorageError } from "../services/storage.ts";
import {
  createSqlBurstStore,
  decodeSqlRows,
  type SqlExecutor,
  type SqlPrimitive,
} from "./sql-burst-store.ts";

/**
 * Wrap Alchemy's Cloudflare D1 QueryDatabaseClient into the portable SqlExecutor
 * contract so production D1 executes the exact same SQL as local SQLite tests.
 */
export function d1BurstStoreLayer(
  db: Cloudflare.D1.QueryDatabaseClient,
): Layer.Layer<BurstStore, never, RuntimeContext> {
  return Layer.effect(
    BurstStore,
    Effect.gen(function* () {
      const runtime = yield* Effect.context<RuntimeContext>();

      const executor: SqlExecutor = {
        all: <T>(
          sql: string,
          binds: ReadonlyArray<SqlPrimitive>,
          schema: Schema.Codec<T, unknown, never, never>,
        ) =>
          db
            .prepare(sql)
            .bind(...binds)
            .all()
            .pipe(
              Effect.provide(runtime),
              Effect.map((res) => decodeSqlRows(res.results, schema)),
            ),
        first: <T>(
          sql: string,
          binds: ReadonlyArray<SqlPrimitive>,
          schema: Schema.Codec<T, unknown, never, never>,
        ) =>
          db
            .prepare(sql)
            .bind(...binds)
            .first()
            .pipe(
              Effect.provide(runtime),
              Effect.map((row) => {
                if (row === null) return null;
                const decoded = Schema.decodeUnknownOption(schema)(row);
                return Option.isSome(decoded) ? decoded.value : null;
              }),
            ),
        exists: (sql: string, binds: ReadonlyArray<SqlPrimitive>) =>
          db
            .prepare(sql)
            .bind(...binds)
            .first()
            .pipe(
              Effect.provide(runtime),
              Effect.map((row) => row !== null),
            ),
        run: (sql: string, binds: ReadonlyArray<SqlPrimitive>) =>
          db
            .prepare(sql)
            .bind(...binds)
            .run()
            .pipe(
              Effect.provide(runtime),
              Effect.map((res) => Number(res.meta.changes ?? 0)),
            ),
        batch: (statements) =>
          statements.length === 0
            ? Effect.void
            : db
                .batch(statements.map((stmt) => db.prepare(stmt.sql).bind(...stmt.binds)))
                .pipe(
                  Effect.provide(runtime),
                  Effect.asVoid,
                  Effect.mapError((err) => new StorageError({ operation: "d1.batch", message: String(err) })),
                ),
      };

      return createSqlBurstStore(executor);
    }),
  );
}

export function kvCacheStoreLayer(
  kv: Cloudflare.KV.ReadWriteNamespaceClient,
): Layer.Layer<CacheStore, never, RuntimeContext> {
  return Layer.effect(
    CacheStore,
    Effect.gen(function* () {
      const runtime = yield* Effect.context<RuntimeContext>();
      return CacheStore.of({
        get: (key: string) =>
          kv.get(key).pipe(
            Effect.provide(runtime),
            Effect.mapError((err) => new StorageError({ operation: "kv.get", message: String(err) })),
          ),
        put: (key: string, value: string, ttlSeconds?: number) =>
          (ttlSeconds !== undefined ? kv.put(key, value, { expirationTtl: ttlSeconds }) : kv.put(key, value)).pipe(
            Effect.provide(runtime),
            Effect.mapError((err) => new StorageError({ operation: "kv.put", message: String(err) })),
          ),
      });
    }),
  );
}

export function r2SnapshotStoreLayer(
  bucket: Cloudflare.R2.ReadWriteBucketClient,
): Layer.Layer<SnapshotStore, never, RuntimeContext> {
  return Layer.effect(
    SnapshotStore,
    Effect.gen(function* () {
      const runtime = yield* Effect.context<RuntimeContext>();
      return SnapshotStore.of({
        put: (key: string, body: string, contentType: string) =>
          bucket
            .put(key, body, { httpMetadata: { contentType } })
            .pipe(
              Effect.provide(runtime),
              Effect.asVoid,
              Effect.mapError((err) => new StorageError({ operation: "r2.put", message: String(err) })),
            ),
        get: (key: string) =>
          bucket.get(key).pipe(
            Effect.flatMap((obj) => {
              if (obj === null) return Effect.succeed(null);
              const contentType = obj.httpMetadata?.contentType ?? "application/octet-stream";
              return obj.text().pipe(Effect.map((body) => ({ body, contentType })));
            }),
            Effect.provide(runtime),
            Effect.mapError((err) => new StorageError({ operation: "r2.get", message: String(err) })),
          ),
      });
    }),
  );
}
