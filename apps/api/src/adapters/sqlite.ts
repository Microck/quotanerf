import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Layer, Option, Schema } from "effect";
import { BurstStore, StorageError } from "../services/storage.ts";
import {
  createSqlBurstStore,
  decodeSqlRows,
  type SqlExecutor,
  type SqlPrimitive,
} from "./sql-burst-store.ts";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(CURRENT_DIR, "../../migrations");

function makeSqliteExecutor(db: DatabaseSync): SqlExecutor {
  const stmtCache = new Map<string, StatementSync>();
  const getStmt = (sql: string): StatementSync => {
    const existing = stmtCache.get(sql);
    if (existing !== undefined) return existing;
    const prepared = db.prepare(sql);
    stmtCache.set(sql, prepared);
    return prepared;
  };

  return {
    all: <T>(
      sql: string,
      binds: ReadonlyArray<SqlPrimitive>,
      schema: Schema.Codec<T, unknown, never, never>,
    ) =>
      Effect.try({
        try: () => decodeSqlRows(getStmt(sql).all(...binds), schema),
        catch: (cause) =>
          new StorageError({
            operation: "sqlite.all",
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      }),
    first: <T>(
      sql: string,
      binds: ReadonlyArray<SqlPrimitive>,
      schema: Schema.Codec<T, unknown, never, never>,
    ) =>
      Effect.try({
        try: () => {
          const row = getStmt(sql).get(...binds);
          if (row === undefined) return null;
          const decoded = Schema.decodeUnknownOption(schema)(row);
          return Option.isSome(decoded) ? decoded.value : null;
        },
        catch: (cause) =>
          new StorageError({
            operation: "sqlite.first",
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      }),
    exists: (sql: string, binds: ReadonlyArray<SqlPrimitive>) =>
      Effect.try({
        try: () => getStmt(sql).get(...binds) !== undefined,
        catch: (cause) =>
          new StorageError({
            operation: "sqlite.exists",
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      }),
    run: (sql: string, binds: ReadonlyArray<SqlPrimitive>) =>
      Effect.try({
        try: () => Number(getStmt(sql).run(...binds).changes),
        catch: (cause) =>
          new StorageError({
            operation: "sqlite.run",
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      }),
    batch: (statements) =>
      Effect.try({
        try: () => {
          db.exec("BEGIN IMMEDIATE");
          try {
            for (const stmt of statements) getStmt(stmt.sql).run(...stmt.binds);
            db.exec("COMMIT");
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        },
        catch: (cause) =>
          new StorageError({
            operation: "sqlite.batch",
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      }),
  };
}

export interface SqliteBurstStoreHandle {
  readonly db: DatabaseSync;
  readonly layer: Layer.Layer<BurstStore>;
  readonly close: () => void;
}

/**
 * Create a real SQLite BurstStore backed by Node 24's built-in node:sqlite and
 * migrated with the D1 schema. Pass ":memory:" for tests
 * or a file path for local development.
 */
export function createSqliteBurstStore(dbPath = ":memory:"): SqliteBurstStoreHandle {
  const db = new DatabaseSync(dbPath);
  const applied = Number(db.prepare("PRAGMA user_version").get()?.["user_version"]);
  for (const file of readdirSync(MIGRATIONS).filter(name => name.endsWith(".sql")).sort()) {
    const version = Number.parseInt(file, 10);
    if (version <= applied) continue;
    const sql = readFileSync(path.join(MIGRATIONS, file), "utf8");
    db.exec(`BEGIN;
${sql}
PRAGMA user_version = ${version};
COMMIT;`);
  }
  const store = createSqlBurstStore(makeSqliteExecutor(db));
  return {
    db,
    layer: Layer.succeed(BurstStore, store),
    close: () => db.close(),
  };
}
