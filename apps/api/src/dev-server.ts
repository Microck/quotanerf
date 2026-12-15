import { createServer } from "node:http";
import { buffer as readStreamBuffer } from "node:stream/consumers";
import { Effect, Layer } from "effect";
import { formatUtcIso } from "@quotanerf/shared";
import { liveGitHubAuthLayer } from "./adapters/github.ts";
import {
  httpAlertWebhookLayer,
  memoryCacheLayer,
  memorySnapshotLayer,
} from "./adapters/memory.ts";
import { createSqliteBurstStore } from "./adapters/sqlite.ts";
import { handleApiRequest } from "./router.ts";
import { seedLocalDatabase } from "./seed.ts";
import { ApiSecrets } from "./services/storage.ts";

const PORT = Number(process.env["PORT"] ?? 8787);
const HOST = process.env["HOST"] ?? "0.0.0.0";
const DB_PATH = process.env["QUOTANERF_DB_PATH"] ?? ":memory:";
const SHOULD_SEED = process.env["QUOTANERF_NO_SEED"] !== "1";

async function main(): Promise<void> {
  const sqlite = createSqliteBurstStore(DB_PATH);
  const secretsLayer = Layer.succeed(ApiSecrets, {
    githubTokenSalt: process.env["GITHUB_TOKEN_SALT"] ?? "quotanerf-local-salt",
    canarySigningSecret: process.env["CANARY_SIGNING_SECRET"] ?? "quotanerf-local-canary-secret",
    minGitHubAccountAgeDays: 30,
  });
  const cacheLayer = memoryCacheLayer();
  const snapshotLayer = memorySnapshotLayer();
  const webhookLayer = httpAlertWebhookLayer(process.env["ALERT_WEBHOOK_URL"]);
  const githubLayer = liveGitHubAuthLayer({
    clientId: process.env["GITHUB_CLIENT_ID"],
  }).pipe(Layer.provide(Layer.mergeAll(sqlite.layer, secretsLayer)));

  const appLayer = Layer.mergeAll(
    sqlite.layer,
    cacheLayer,
    snapshotLayer,
    webhookLayer,
    secretsLayer,
    githubLayer,
  );

  if (SHOULD_SEED) {
    const nowIso = formatUtcIso();
    const seeded = await Effect.runPromise(
      seedLocalDatabase(nowIso).pipe(Effect.provide(appLayer)),
    );
    process.stdout.write(
      `Seeded local SQLite with ${seeded.burstsInserted} bursts and ${seeded.snapshotsExported} daily snapshots.\n`,
    );
  }

  const server = createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host ?? `127.0.0.1:${PORT}`}`;
      const url = new URL(req.url ?? "/", origin);
      const rawBody = req.method !== "GET" && req.method !== "HEAD" ? await readStreamBuffer(req) : undefined;
      const body = rawBody !== undefined && rawBody.length > 0 ? rawBody : undefined;
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) headers.set(key, value.join(", "));
        else if (value !== undefined) headers.set(key, value);
      }

      const init: RequestInit = { method: req.method ?? "GET", headers };
      if (body !== undefined && req.method !== "GET" && req.method !== "HEAD") {
        init.body = body;
      }

      const webRequest = new Request(url.toString(), init);
      const webResponse = await Effect.runPromise(
        handleApiRequest(webRequest).pipe(Effect.provide(appLayer)),
      );

      res.statusCode = webResponse.status;
      webResponse.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const buf = Buffer.from(await webResponse.arrayBuffer());
      res.end(buf);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "internal_error", message: String(err) }));
    }
  });

  server.listen(PORT, HOST, () => {
    process.stdout.write(`QuotaNerf API listening on http://${HOST}:${PORT}\n`);
  });
}

main().catch((err) => {
  process.stderr.write(`Fatal server error: ${String(err)}\n`);
  process.exit(1);
});
