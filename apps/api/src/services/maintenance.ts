import { Effect, Schema } from "effect";
import { median, PROVIDERS } from "@quotanerf/shared";
import { BurstStore, CacheStore, type DailyReportCount } from "./storage.ts";
import { refreshPrices, sources } from "./catalog.ts";

const DAY = 86_400_000;
const RAW_TELEMETRY_RETENTION_DAYS = 30;
const stateKey = "maintenance:v1";
const State = Schema.fromJsonString(Schema.Struct({
  day: Schema.String,
  issues: Schema.Array(Schema.String),
}));

export const providerHealth = Effect.fn("Maintenance.providerHealth")(function* (until: number) {
  const store = yield* BurstStore;
  const since = new Date(until - DAY).toISOString();
  const rows = yield* store.providerActivity(since, new Date(until).toISOString());
  return Object.fromEntries(PROVIDERS.map(provider => {
    const row = rows.find(entry => entry.provider === provider);
    if (!row) return [provider, "no_reports"];
    if (row.latest < since) return [provider, "older_usage_only"];
    return [provider, row.accepted > 0 ? "receiving" : "no_fresh_accepted_reports"];
  }));
});

function reportIssues(rows: readonly DailyReportCount[], day: string) {
  const issues = new Map<string, string>();
  for (const provider of PROVIDERS) {
    const history = Array.from({ length: 7 }, () => 0);
    let reports = 0;
    let missing = 0;
    let rejected = 0;
    for (const row of rows) {
      if (row.provider !== provider) continue;
      if (row.day !== day) {
        const index = (Date.parse(day) - Date.parse(row.day)) / DAY - 1;
        history[index] = history[index]! + row.reports;
        continue;
      }
      reports += row.reports;
      rejected += row.rejected;
      if (row.model === "unknown") missing += row.reports;
    }
    const baseline = median(history);
    if (baseline >= 20 && reports <= baseline * 0.3) {
      issues.set(`${provider}:drop`, `${provider} · ${reports} reports yesterday, down from a daily median of ${baseline}. Check the parser and uploads.`);
    }
    if (reports >= 10 && (missing >= reports * 0.2 || rejected >= reports * 0.2)) {
      issues.set(`${provider}:parser`, `${provider} · Of ${reports} reports, ${missing} lack model IDs and ${rejected} failed quota checks. Review the parser.`);
    }
  }
  return issues;
}

export const runMaintenance = Effect.fn("Maintenance.daily")(function* (
  scheduledTime: number,
  webhook: string,
  pages: typeof sources = sources,
) {
  const cache = yield* CacheStore;
  const store = yield* BurstStore;
  const date = (offset: number) => new Date(scheduledTime - offset * DAY).toISOString().slice(0, 10);
  const day = date(1);
  const raw = yield* cache.get(stateKey);
  const previous = raw === null ? null : yield* Schema.decodeUnknownEffect(State)(raw);
  if (previous && previous.day >= day) return;
  yield* store.purgeRawTelemetry(new Date(scheduledTime - RAW_TELEMETRY_RETENTION_DAYS * DAY).toISOString());
  const rows = yield* store.dailyReportCounts(date(8) + "T00:00:00", date(0) + "T00:00:00");
  const issues = reportIssues(rows, day);
  for (const [key, message] of yield* refreshPrices(new Date(scheduledTime).toISOString(), pages)) issues.set(key, message);
  if (previous) {
    const health = yield* providerHealth(Date.parse(date(0)));
    for (const [provider, status] of Object.entries(health)) {
      if (status === "receiving" || issues.has(`${provider}:drop`)) continue;
      const key = `${provider}:health:${status}`;
      issues.set(key, `${provider} · ${status.replaceAll("_", " ")} yesterday. Check provider health with npx -y quotanerf share status.`);
    }
  }
  const seen = new Set(previous?.issues);
  const fresh = [...issues].filter(([key]) => !seen.has(key)).map(([, message]) => message);
  if (fresh.length) {
    const content = [`QuotaNerf maintenance · ${day} UTC`, ...fresh].join("\n");
    if (!webhook) {
      yield* Effect.logWarning(content);
    } else {
      const sent = yield* Effect.tryPromise({
        try: () => fetch(webhook, {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": `maintenance-${day}` },
          body: JSON.stringify({ content: content.slice(0, 1900), issues: fresh }),
          signal: AbortSignal.timeout(10_000),
        }),
        catch: () => new Error("Maintenance webhook unavailable"),
      });
      if (!sent.ok) return yield* Effect.fail(new Error(`Maintenance webhook returned HTTP ${sent.status}`));
    }
  }
  // Advance only after successful delivery so a failed webhook can be retried.
  yield* cache.put(stateKey, JSON.stringify({ day, issues: [...issues.keys()] }));
});
