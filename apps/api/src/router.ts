import { Effect, Option, Schema } from "effect";
import {
  defaultPlanTierForProvider,
  isPlanTierForProvider,
  PlanTier,
  Provider,
  TimeRange,
  WindowType,
  type TelemetryValidationError,
} from "@quotanerf/shared";
import { providerHealth } from "./services/maintenance.ts";
import { InMemoryRateLimiter } from "./adapters/memory.ts";
import {
  buildMethodologyDocument,
  getDashboardSummary,
  getHeatmap,
  getTimeseries,
} from "./services/aggregator.ts";
import { ingestCommunityBatch } from "./services/ingestion.ts";
import {
  AlertWebhook,
  BurstStore,
  CacheStore,
  SnapshotStore,
  type AuthError,
  type StorageError,
} from "./services/storage.ts";


const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-expose-headers": "Retry-After",
  "access-control-allow-headers": "content-type, authorization",
} as const;

function jsonResponse<T>(body: T, status = 200, cacheControl = "no-store"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl,
      ...CORS_HEADERS,
    },
  });
}

function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse({ error: code, message }, status);
}

function storageErrorResponse(): Response {
  return errorResponse(500, "storage_error", "QuotaNerf couldn’t access stored reports. Please retry shortly.");
}

function rateLimited(limiter: InMemoryRateLimiter): Response {
  const response = errorResponse(429, "rate_limited", "Too many requests. Wait before retrying.");
  response.headers.set("retry-after", String(Math.ceil(limiter.windowMs / 1000)));
  return response;
}

function readEphemeralRateKey(request: Request): string {
  // Used strictly inside in-memory isolate rate limiting; never persisted or logged.
  const cfIp = request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for") ?? "local";
  return `net:${cfIp.split(",")[0]?.trim() ?? "local"}`;
}

function parseSliceParams(url: URL): {
  readonly provider: Provider;
  readonly planTier: PlanTier;
  readonly windowType: WindowType;
  readonly range: TimeRange;
} | null {
  const p = Schema.decodeUnknownOption(Provider)(url.searchParams.get("provider") ?? "codex");
  const w = Schema.decodeUnknownOption(WindowType)(url.searchParams.get("window_type") ?? "5h");
  const r = Schema.decodeUnknownOption(TimeRange)(url.searchParams.get("range") ?? "30d");
  if (Option.isNone(p) || Option.isNone(w) || Option.isNone(r)) return null;

  const rawTier = url.searchParams.get("plan_tier");
  const t =
    rawTier !== null
      ? Schema.decodeUnknownOption(PlanTier)(rawTier)
      : Option.some(defaultPlanTierForProvider(p.value));
  if (Option.isNone(t) || !isPlanTierForProvider(p.value, t.value)) return null;

  return { provider: p.value, planTier: t.value, windowType: w.value, range: r.value };
}

export type ApiServices =
  | BurstStore
  | CacheStore
  | SnapshotStore
  | AlertWebhook;

const defaultWriteLimiter = new InMemoryRateLimiter(30, 60_000);
const defaultAuthLimiter = new InMemoryRateLimiter(5, 3600_000);

function catchIngestErrors(
  effect: Effect.Effect<Response, AuthError | TelemetryValidationError | StorageError, ApiServices>,
): Effect.Effect<Response, never, ApiServices> {
  return effect.pipe(
    Effect.catchTag("QuotaNerf.AuthError", (err) =>
      Effect.succeed(errorResponse(err.code === "unauthorized" ? 401 : err.code === "rate_limited" ? 429 : 403, err.code, err.message)),
    ),
    Effect.catchTag("TelemetryValidationError", (err) =>
      Effect.succeed(errorResponse(400, "allowlist_rejected", err.message)),
    ),
    Effect.catchTag("QuotaNerf.StorageError", () =>
      Effect.succeed(storageErrorResponse()),
    ),
  );
}

function dispatchGetRoute(url: URL): Effect.Effect<Response, StorageError, ApiServices> {
  const pathname = url.pathname;

  if (pathname === "/health" || pathname === "/api/health") {
    return Effect.succeed(
      jsonResponse({ ok: true, service: "quotanerf-api", schema_version: 1 }, 200),
    );
  }

  if (pathname === "/api/v1/report-health") {
    return providerHealth(Date.now()).pipe(
      Effect.map(providers => jsonResponse({ window_hours: 24, providers }, 200, "public, max-age=300")),
    );
  }

  if (pathname === "/api/v1/methodology") {
    return buildMethodologyDocument().pipe(
      Effect.map(document => jsonResponse(document, 200, "public, max-age=3600")),
    );
  }

  if (pathname === "/api/v1/dashboard/summary") {
    return getDashboardSummary().pipe(
      Effect.map((data) => {
        const response = jsonResponse(data, 200, "public, max-age=60, stale-while-revalidate=300");
        // Netlify's edge answers at once with a copy up to an hour old and refreshes it behind the
        // scenes. Estimates only change hourly. Browsers never see this header.
        response.headers.set("netlify-cdn-cache-control", "public, max-age=60, stale-while-revalidate=3600");
        return response;
      }),
    );
  }

  if (pathname === "/api/v1/dashboard/timeseries") {
    const slice = parseSliceParams(url);
    if (slice === null) {
      return Effect.succeed(
        errorResponse(400, "invalid_query", "Invalid provider, plan_tier, window_type, or range."),
      );
    }
    return getTimeseries(slice).pipe(
      Effect.map((data) => jsonResponse(data, 200, "public, max-age=60, stale-while-revalidate=300")),
    );
  }

  if (pathname === "/api/v1/dashboard/heatmap") {
    const slice = parseSliceParams(url);
    if (slice === null) {
      return Effect.succeed(
        errorResponse(400, "invalid_query", "Invalid provider, plan_tier, or window_type."),
      );
    }
    return getHeatmap(slice).pipe(
      Effect.map((data) => jsonResponse(data, 200, "public, max-age=300")),
    );
  }

  if (pathname === "/api/v1/alerts") {
    return Effect.gen(function* () {
      const store = yield* BurstStore;
      const alerts = yield* store.listAlerts(50);
      return jsonResponse({ alerts }, 200, "public, max-age=60");
    });
  }

  if (pathname === "/api/v1/snapshots") {
    return Effect.gen(function* () {
      const store = yield* BurstStore;
      const snapshots = yield* store.listSnapshots(90);
      return jsonResponse({ snapshots }, 200, "public, max-age=300");
    });
  }

  const snapMatch = pathname.match(/^\/api\/v1\/snapshots\/(\d{4}-\d{2}-\d{2}\.(?:json|csv))$/);
  if (snapMatch !== null && snapMatch[1] !== undefined) {
    const filename = snapMatch[1];
    return Effect.gen(function* () {
      const snapshots = yield* SnapshotStore;
      const obj = yield* snapshots.get(`snapshots/${filename}`);
      if (obj === null) {
        return errorResponse(404, "not_found", `Snapshot ${filename} not found.`);
      }
      return new Response(obj.body, {
        status: 200,
        headers: {
          "content-type": obj.contentType,
          "cache-control": "public, max-age=86400",
          "content-disposition": `attachment; filename="quotanerf-${filename}"`,
          ...CORS_HEADERS,
        },
      });
    });
  }

  return Effect.succeed(errorResponse(404, "not_found", `No route for GET ${pathname}`));
}

function handleGetRoutes(url: URL): Effect.Effect<Response, never, ApiServices> {
  return dispatchGetRoute(url).pipe(
    Effect.catch(() => Effect.succeed(storageErrorResponse())),
  );
}

const MAX_INGEST_BODY_BYTES = 512 * 1024;

async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) return null;
  if (request.body === null) {
    const text = await request.text();
    return new TextEncoder().encode(text).byteLength > maxBytes ? null : text;
  }
  const reader = request.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function handlePostRoutes(
  request: Request,
  url: URL,
  writeLimiter: InMemoryRateLimiter,
  authLimiter: InMemoryRateLimiter,
): Effect.Effect<Response, never, ApiServices> {
  const pathname = url.pathname;
  const rateKey = readEphemeralRateKey(request);

  if (pathname === "/api/v1/ingest") {
    if (!writeLimiter.allow(rateKey)) {
      return Effect.succeed(rateLimited(writeLimiter));
    }
    return catchIngestErrors(
      Effect.gen(function* () {
        const bodyText = yield* Effect.promise(() => readBoundedText(request, MAX_INGEST_BODY_BYTES));
        if (bodyText === null) {
          return errorResponse(413, "payload_too_large", "Ingest request exceeds 512 KiB limit.");
        }
        const res = yield* ingestCommunityBatch(request.headers.get("authorization"), bodyText, () => authLimiter.allow(rateKey));
        return jsonResponse(res, 200);
      }),
    );
  }

  return Effect.succeed(errorResponse(404, "not_found", `No route for POST ${pathname}`));
}

export interface RouterOptions {
  readonly writeLimiter?: InMemoryRateLimiter;
  readonly authLimiter?: InMemoryRateLimiter;
}

export function handleApiRequest(
  request: Request,
  options?: RouterOptions,
): Effect.Effect<Response, never, ApiServices> {
  if (request.method === "OPTIONS") {
    return Effect.succeed(new Response(null, { status: 204, headers: CORS_HEADERS }));
  }

  const url = new URL(request.url);
  if (request.method === "GET") {
    return handleGetRoutes(url);
  }
  if (request.method === "POST") {
    return handlePostRoutes(
      request,
      url,
      options?.writeLimiter ?? defaultWriteLimiter,
      options?.authLimiter ?? defaultAuthLimiter,
    );
  }
  return Effect.succeed(errorResponse(405, "method_not_allowed", `Method ${request.method} not allowed`));
}
