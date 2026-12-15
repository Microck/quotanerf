import { Effect, Option, Schema } from "effect";
import {
  defaultPlanTierForProvider,
  GitHubDevicePollRequest,
  PlanTier,
  Provider,
  TimeRange,
  WindowType,
  type TelemetryValidationError,
} from "@quotanerf/shared";
import { InMemoryRateLimiter } from "./adapters/memory.ts";
import {
  buildMethodologyDocument,
  getDashboardSummary,
  getHeatmap,
  getTimeseries,
} from "./services/aggregator.ts";
import { ingestCanarySubmission, ingestCommunityBatch } from "./services/ingestion.ts";
import {
  AlertWebhook,
  ApiSecrets,
  BurstStore,
  CacheStore,
  GitHubAuth,
  SnapshotStore,
  type AuthError,
  type StorageError,
} from "./services/storage.ts";

const PollReqJson = Schema.fromJsonString(GitHubDevicePollRequest);

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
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

function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (auth === null) return null;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? null;
}

function readEphemeralRateKey(request: Request): string {
  // Used strictly inside in-memory isolate rate limiting; never persisted or logged.
  const token = extractBearerToken(request);
  if (token !== null) return `tok:${token.slice(0, 12)}`;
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
  if (Option.isNone(t)) return null;

  return { provider: p.value, planTier: t.value, windowType: w.value, range: r.value };
}

export type ApiServices =
  | BurstStore
  | CacheStore
  | SnapshotStore
  | GitHubAuth
  | AlertWebhook
  | ApiSecrets;

const defaultWriteLimiter = new InMemoryRateLimiter(30, 60_000);
const defaultAuthLimiter = new InMemoryRateLimiter(20, 60_000);

function catchGitHubAuthError(
  effect: Effect.Effect<Response, AuthError, ApiServices>,
): Effect.Effect<Response, never, ApiServices> {
  return effect.pipe(
    Effect.catch((err) =>
      Effect.succeed(errorResponse(err.code === "not_configured" ? 503 : 502, err.code, err.message)),
    ),
  );
}

function catchIngestErrors(
  effect: Effect.Effect<Response, AuthError | TelemetryValidationError | StorageError, ApiServices>,
): Effect.Effect<Response, never, ApiServices> {
  return effect.pipe(
    Effect.catchTag("QuotaNerf.AuthError", (err) =>
      Effect.succeed(errorResponse(err.code === "unauthorized" ? 401 : 403, err.code, err.message)),
    ),
    Effect.catchTag("TelemetryValidationError", (err) =>
      Effect.succeed(errorResponse(400, "allowlist_rejected", err.message)),
    ),
    Effect.catchTag("QuotaNerf.StorageError", (err) =>
      Effect.succeed(errorResponse(500, "storage_error", err.message)),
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

  if (pathname === "/api/v1/methodology") {
    return Effect.succeed(
      jsonResponse(buildMethodologyDocument(), 200, "public, max-age=3600"),
    );
  }

  if (pathname === "/api/v1/dashboard/summary") {
    return getDashboardSummary().pipe(
      Effect.map((data) => jsonResponse(data, 200, "public, max-age=60, stale-while-revalidate=300")),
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
    Effect.catch((err) => Effect.succeed(errorResponse(500, "storage_error", err.message))),
  );
}

function handlePostRoutes(
  request: Request,
  url: URL,
  writeLimiter: InMemoryRateLimiter,
  authLimiter: InMemoryRateLimiter,
): Effect.Effect<Response, never, ApiServices> {
  const pathname = url.pathname;
  const rateKey = readEphemeralRateKey(request);

  if (pathname === "/api/v1/auth/github/device") {
    if (!authLimiter.allow(rateKey)) {
      return Effect.succeed(errorResponse(429, "rate_limited", "Too many authentication requests."));
    }
    return catchGitHubAuthError(
      Effect.gen(function* () {
        const auth = yield* GitHubAuth;
        const res = yield* auth.startDeviceFlow();
        return jsonResponse(res, 200);
      }),
    );
  }

  if (pathname === "/api/v1/auth/github/poll") {
    if (!authLimiter.allow(rateKey)) {
      return Effect.succeed(errorResponse(429, "rate_limited", "Too many poll requests."));
    }
    return catchGitHubAuthError(
      Effect.gen(function* () {
        const bodyText = yield* Effect.promise(() => request.text());
        const decoded = Schema.decodeUnknownOption(PollReqJson)(bodyText);
        if (Option.isNone(decoded)) {
          return errorResponse(400, "invalid_body", "Expected JSON with device_code.");
        }
        const auth = yield* GitHubAuth;
        const res = yield* auth.pollDeviceFlow(decoded.value.device_code);
        return jsonResponse(res, 200);
      }),
    );
  }

  if (pathname === "/api/v1/ingest") {
    if (!writeLimiter.allow(rateKey)) {
      return Effect.succeed(errorResponse(429, "rate_limited", "Rate limit exceeded."));
    }
    return catchIngestErrors(
      Effect.gen(function* () {
        const bodyText = yield* Effect.promise(() => request.text());
        const res = yield* ingestCommunityBatch(extractBearerToken(request), bodyText);
        return jsonResponse(res, 200);
      }),
    );
  }

  if (pathname === "/api/v1/canary/ingest") {
    if (!writeLimiter.allow(rateKey)) {
      return Effect.succeed(errorResponse(429, "rate_limited", "Rate limit exceeded."));
    }
    return catchIngestErrors(
      Effect.gen(function* () {
        const bodyText = yield* Effect.promise(() => request.text());
        const res = yield* ingestCanarySubmission(bodyText);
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
