import * as Cloudflare from "@alchemy.run/cloudflare";
import { Config, Effect, Layer, Redacted } from "effect";
import { HttpServerResponse } from "effect/http";
import { floorToUtcDayIso, formatUtcIso } from "@quotanerf/shared";
import {
  d1BurstStoreLayer,
  kvCacheStoreLayer,
  r2SnapshotStoreLayer,
} from "./adapters/cloudflare.ts";
import { liveGitHubAuthLayer } from "./adapters/github.ts";
import { httpAlertWebhookLayer } from "./adapters/memory.ts";
import { QuotaNerfCache, QuotaNerfDb, QuotaNerfSnapshots } from "./resources.ts";
import { handleApiRequest } from "./router.ts";
import { runHourlyAggregation, runNightlySnapshotExport } from "./services/aggregator.ts";
import { ApiSecrets } from "./services/storage.ts";

function optionalRedacted(name: string, fallback: string) {
  return Config.withDefault(Config.Redacted(name), Redacted.make(fallback));
}

/**
 * QuotaNerf production Cloudflare Worker managed by Alchemy.
 * Serves /api/v1/* + static dashboard assets under quotanerf.micr.dev and runs
 * hourly quantile aggregation (0 * * * *) and nightly R2 snapshot exports (15 2 * * *).
 */
export default Cloudflare.Worker(
  "QuotaNerfApi",
  {
    main: import.meta.url,
    domain: {
      name: "quotanerf.micr.dev",
    },
    assets: {
      directory: "../../apps/web/dist",
      runWorkerFirst: ["/api/*", "/health"],
      htmlHandling: "drop-trailing-slash",
      notFoundHandling: "single-page-application",
    },
  },
  Effect.gen(function* () {
    const db = yield* Cloudflare.D1.QueryDatabase(QuotaNerfDb);
    const kv = yield* Cloudflare.KV.ReadWriteNamespace(QuotaNerfCache);
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(QuotaNerfSnapshots);

    // Require production cryptographic secrets so deployment fails fast if unconfigured.
    // Development fallbacks live strictly in apps/api/src/dev-server.ts.
    const githubClientId = yield* optionalRedacted("GITHUB_CLIENT_ID", "");
    const githubTokenSalt = yield* Config.Redacted("GITHUB_TOKEN_SALT");
    const canarySigningSecret = yield* Config.Redacted("CANARY_SIGNING_SECRET");
    const alertWebhookUrl = yield* optionalRedacted("ALERT_WEBHOOK_URL", "");

    const resolvedSalt = Redacted.value(githubTokenSalt).trim();
    const resolvedCanarySecret = Redacted.value(canarySigningSecret).trim();
    if (resolvedSalt.length < 8 || resolvedCanarySecret.length < 8) {
      return yield* Effect.die(
        new Error("GITHUB_TOKEN_SALT and CANARY_SIGNING_SECRET must be non-empty secrets (>= 8 chars)."),
      );
    }

    // Build the immutable Layer descriptor once; each Effect.provide binds it to that invocation's RuntimeContext.
    const secretsLayer = Layer.succeed(ApiSecrets, {
      githubTokenSalt: resolvedSalt,
      canarySigningSecret: resolvedCanarySecret,
      minGitHubAccountAgeDays: 30,
    });
    const burstLayer = d1BurstStoreLayer(db);
    const cacheLayer = kvCacheStoreLayer(kv);
    const snapshotLayer = r2SnapshotStoreLayer(bucket);
    const webhookLayer = httpAlertWebhookLayer(Redacted.value(alertWebhookUrl));
    const githubLayer = liveGitHubAuthLayer({
      clientId: Redacted.value(githubClientId),
    }).pipe(Layer.provide(Layer.mergeAll(burstLayer, secretsLayer)));

    const requestLayer = Layer.mergeAll(
      burstLayer,
      cacheLayer,
      snapshotLayer,
      webhookLayer,
      secretsLayer,
      githubLayer,
    );

    // Hourly quantile regression (Q20/Q25/Q30/Q50) + Nerf Shift detection + KV cache precompute.
    yield* Cloudflare.Workers.cron("0 * * * *", (controller) =>
      Effect.gen(function* () {
        const nowIso = formatUtcIso(new Date(controller.scheduledTime));
        const res = yield* runHourlyAggregation(nowIso).pipe(Effect.provide(requestLayer));
        yield* Effect.log(`Hourly aggregation finished: ${res.slicesProcessed} slices, ${res.alertsTriggered} alerts`);
      }).pipe(Effect.catch((err) => Effect.logError(`Hourly aggregation failed: ${err.message}`))),
    );

    // Nightly anonymized JSON + CSV snapshot export to Cloudflare R2 (zero egress).
    yield* Cloudflare.Workers.cron("15 2 * * *", (controller) =>
      Effect.gen(function* () {
        const yesterdayMs = controller.scheduledTime - 24 * 60 * 60 * 1000;
        const dateUtc = floorToUtcDayIso(formatUtcIso(new Date(yesterdayMs)));
        const meta = yield* runNightlySnapshotExport(dateUtc).pipe(Effect.provide(requestLayer));
        yield* Effect.log(`Nightly R2 snapshot exported for ${meta.date_utc}: ${meta.burst_count} bursts`);
      }).pipe(Effect.catch((err) => Effect.logError(`Nightly snapshot export failed: ${err.message}`))),
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* Cloudflare.Workers.Request;
        const response = yield* handleApiRequest(request).pipe(Effect.provide(requestLayer));
        return HttpServerResponse.fromWeb(response);
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.D1.QueryDatabaseBinding,
        Cloudflare.KV.ReadWriteNamespaceBinding,
        Cloudflare.R2.ReadWriteBucketBinding,
        Cloudflare.Workers.CronEventSourceLive,
      ),
    ),
  ),
);
