import { Effect, Layer } from "effect";
import {
  AlertWebhook,
  CacheStore,
  SnapshotStore,
  type SnapshotObject,
} from "../services/storage.ts";

export function memoryCacheLayer(): Layer.Layer<CacheStore> {
  const store = new Map<string, { readonly value: string; readonly expiresAt: number | null }>();
  return Layer.succeed(CacheStore, {
    get: (key: string) =>
      Effect.sync(() => {
        const entry = store.get(key);
        if (entry === undefined) return null;
        if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
          store.delete(key);
          return null;
        }
        return entry.value;
      }),
    put: (key: string, value: string, ttlSeconds?: number) =>
      Effect.sync(() => {
        store.set(key, {
          value,
          expiresAt: ttlSeconds !== undefined ? Date.now() + ttlSeconds * 1000 : null,
        });
      }),
  });
}

export function memorySnapshotLayer(): Layer.Layer<SnapshotStore> {
  const objects = new Map<string, SnapshotObject>();
  return Layer.succeed(SnapshotStore, {
    put: (key: string, body: string, contentType: string) =>
      Effect.sync(() => {
        objects.set(key, { body, contentType });
      }),
    get: (key: string) => Effect.sync(() => objects.get(key) ?? null),
  });
}

export function httpAlertWebhookLayer(webhookUrl: string | undefined): Layer.Layer<AlertWebhook> {
  return Layer.succeed(AlertWebhook, {
    notify: (alert) => {
      if (webhookUrl === undefined || webhookUrl.trim().length === 0) {
        return Effect.succeed(false);
      }
      return Effect.tryPromise({
        try: async () => {
          const res = await fetch(webhookUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              content: `[QuotaNerf ${alert.severity}] ${alert.summary}`,
              alert,
            }),
          });
          return res.ok;
        },
        catch: () => false,
      }).pipe(Effect.catch(() => Effect.succeed(false)));
    },
  });
}

/**
 * In-memory ephemeral sliding-window rate limiter.
 * Privacy guarantee: never writes client IPs or keys to disk or D1.
 */
export class InMemoryRateLimiter {
  private readonly buckets = new Map<string, Array<number>>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests = 60, windowMs = 60_000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  allow(ephemeralKey: string, nowMs = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    const prev = this.buckets.get(ephemeralKey) ?? [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= this.maxRequests) {
      this.buckets.set(ephemeralKey, recent);
      return false;
    }
    recent.push(nowMs);
    this.buckets.set(ephemeralKey, recent);
    // Keep memory bounded on long-lived isolates.
    if (this.buckets.size > 5_000) {
      this.buckets.clear();
    }
    return true;
  }
}
