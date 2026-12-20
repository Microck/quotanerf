import * as Cloudflare from "@alchemy.run/cloudflare";
import { Config, Effect, Layer, Redacted } from "effect";
import { HttpServerResponse } from "effect/http";
import { floorToUtcDayIso, formatUtcIso } from "@quotanerf/shared";
import {
  d1BurstStoreLayer,
  kvCacheStoreLayer,
  r2SnapshotStoreLayer,
} from "./adapters/cloudflare.ts";
import { httpAlertWebhookLayer } from "./adapters/memory.ts";
import { QuotaNerfCache, QuotaNerfDb, QuotaNerfSnapshots } from "./resources.ts";
import { handleApiRequest } from "./router.ts";
import { runAccountTagRetention } from "./services/account-tags.ts";
import { runHourlyAggregation, runNightlySnapshotExport } from "./services/aggregator.ts";
import { bootstrapPrices } from "./services/catalog.ts";
import { runMaintenance } from "./services/maintenance.ts";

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
    name: "quotanerf",
    workersDev: true,
    assets: {
      directory: "./apps/web/dist",
      runWorkerFirst: ["/api/*", "/health"],
      htmlHandling: "drop-trailing-slash",
      notFoundHandling: "none",
    },
  },
  Effect.gen(function* () {
    const db = yield* Cloudflare.D1.QueryDatabase(QuotaNerfDb);
    const kv = yield* Cloudflare.KV.ReadWriteNamespace(QuotaNerfCache);
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(QuotaNerfSnapshots);

    const maintenanceUrl = yield* optionalRedacted("MAINTENANCE_WEBHOOK_URL", "");
    const alertWebhookUrl = yield* optionalRedacted("ALERT_WEBHOOK_URL", "");

    // Build the immutable Layer descriptor once; each Effect.provide binds it to that invocation's RuntimeContext.
    const burstLayer = d1BurstStoreLayer(db);
    const cacheLayer = kvCacheStoreLayer(kv);
    const snapshotLayer = r2SnapshotStoreLayer(bucket);
    const webhookLayer = httpAlertWebhookLayer(Redacted.value(alertWebhookUrl));
    const requestLayer = Layer.mergeAll(
      burstLayer,
      cacheLayer,
      snapshotLayer,
      webhookLayer,
    );

    // Hourly quantile regression (Q20/Q25/Q30/Q50) + Nerf Shift detection + KV cache precompute.
    yield* Cloudflare.Workers.cron("0 * * * *", (controller) =>
      Effect.gen(function* () {
        const nowIso = formatUtcIso(new Date(controller.scheduledTime));
        // Retire expired account tags first, so this run already sees their reassigned reports.
        yield* runAccountTagRetention(nowIso).pipe(
          Effect.provide(requestLayer),
          Effect.catch((err) => Effect.logError("Account tag retention failed: " + err.message)),
        );
        const catalog = yield* bootstrapPrices(nowIso).pipe(
          Effect.provide(requestLayer),
          Effect.catch((err) => Effect.logError("Price bootstrap failed: " + err.message)),
        );
        const res = yield* runHourlyAggregation(nowIso, catalog || undefined).pipe(Effect.provide(requestLayer));
        yield* Effect.log(`Hourly aggregation finished: ${res.slicesProcessed} slices, ${res.alertsTriggered} alerts`);
      }).pipe(Effect.catch((err) => Effect.logError(`Hourly aggregation failed: ${err.message}`))),
    );

    yield* Cloudflare.Workers.cron("30 2 * * *", (controller) =>
      runMaintenance(controller.scheduledTime, Redacted.value(maintenanceUrl).trim()).pipe(
        Effect.provide(requestLayer),
      ),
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
