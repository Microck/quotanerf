import { createHash } from "node:crypto";
import path from "node:path";
import { lstat, readFile } from "node:fs/promises";
import { Option, Schema } from "effect";
import { formatUtcIso, isPlanTierForProvider, MAX_BURST_SPAN_MS, TelemetryPayload } from "@quotanerf/shared";
import { buildSettledBurstsWithCarryover } from "./burst-builder.ts";
import type { CliConfig, PendingUploadEntry, ProxyCursor, StoredQuotaAnchor, StoredTurnEvent } from "./config.ts";
import { classifyWindowMinutes, mapCodexPlanType } from "./parsers/codex.ts";
import { normalizeModelId, normalizeReasoningEffort } from "./parsers/types.ts";
import { assertPathNotCredential } from "./paths.ts";

const optionalString = Schema.optionalKey(Schema.NullOr(Schema.String));
const isQuota = Schema.is(Schema.Struct({
  observed_at: optionalString, signals: Schema.Record(Schema.String, Schema.String),
}));
const Account = Schema.Struct({
  auth_index: optionalString, type: optionalString, provider: optionalString,
  organization_type: optionalString, rate_limit_tier: optionalString,
  success: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  disabled: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  id_token: Schema.optionalKey(Schema.NullOr(Schema.Struct({ plan_type: optionalString }))),
  model_quotas: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
});
type Account = typeof Account.Type;
const isAccount = Schema.is(Account);
// Even if a Claude credential is malformed, it can make the global tier ambiguous.
const isClaude = Schema.is(Schema.Union([
  Schema.Struct({ type: Schema.Literal("claude") }),
  Schema.Struct({ provider: Schema.Literal("claude") }),
]));
const AuthFiles = Schema.fromJsonString(Schema.Struct({ files: Schema.Array(Schema.Unknown) }));
const Queue = Schema.fromJsonString(Schema.Array(Schema.Unknown));
const optionalCount = Schema.optionalKey(Schema.NullOr(Schema.Int));
const Usage = Schema.Struct({
  auth_index: Schema.NonEmptyString, timestamp: Schema.NonEmptyString, model: Schema.NonEmptyString,
  failed: Schema.optionalKey(Schema.NullOr(Schema.Boolean)), reasoning_effort: Schema.optionalKey(Schema.NullOr(Schema.String)),
  tokens: Schema.Struct({
    input_tokens: Schema.Int, output_tokens: Schema.Int, cached_tokens: optionalCount,
    cache_read_tokens: optionalCount, cache_creation_tokens: optionalCount, reasoning_tokens: optionalCount,
  }),
  token_breakdown: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    schema_version: Schema.Int, unclassified_tokens: Schema.Int,
    input: Schema.Struct({ uncached_tokens: Schema.Int, cache_read_tokens: Schema.Int, cache_write_tokens: Schema.Int }),
    output: Schema.Struct({ non_reasoning_tokens: Schema.Int, reasoning_tokens: Schema.Int }),
  }))),
});
type Usage = typeof Usage.Type;
type ProxyProvider = "codex" | "claude";

function isKnownProxyModel(provider: ProxyProvider, model: string): boolean {
  if (provider === "codex") {
    return model.startsWith("gpt-") ||
      model.startsWith("codex-") ||
      model === "o1" || model.startsWith("o1-") ||
      model === "o3" || model.startsWith("o3-") ||
      model === "o4" || model.startsWith("o4-");
  }
  return model.startsWith("claude-");
}

export function proxyUrl(raw: string, retention: number) {
  const url = new URL(raw);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.username || url.password || /[?#@\\\s]/.test(raw) ||
      !/^\/(?:v[08]\/management\/?)?$/.test(url.pathname) ||
      !Number.isInteger(retention) || retention < 900 || retention > 3600) throw new Error("Invalid proxy settings");
  return url.origin + "/v8/management";
}

export async function checkProxyKeyFile(file: string) {
  if (/^[\\/]{2}/.test(file)) throw new Error("Use a local management key file");
  assertPathNotCredential(file);
  if (!path.isAbsolute(file) || path.basename(file).toLowerCase() === "reporter.key" ||
      !(await lstat(file)).isFile()) throw new Error("Invalid management key file");
}

function claudePlan(account: Account, fallback: CliConfig["plan_tiers"]["claude"]) {
  const org = account.organization_type;
  const rate = account.rate_limit_tier;
  if (org === "claude_team") {
    return fallback === "claude_team_standard" || fallback === "claude_team_premium" ? fallback : undefined;
  }
  if (org && org !== "claude_pro" && org !== "claude_max") return;
  if (org === "claude_pro" || rate === "default_claude_pro") return "claude_pro_20";
  if (rate === "default_claude_max_5x") return "claude_max_100";
  if (rate === "default_claude_max_20x") return "claude_max_200";
  if (!org && !rate) return fallback;
}

function readWindow(h: Map<string, string>, slot: string, codex: boolean, ms: number): {
  window: "5h" | "7d"; percent: number; reset: number; valid: boolean;
} | undefined {
  const prefix = codex ? "x-codex-" + slot : "anthropic-ratelimit-unified-" + slot;
  const window = codex ? classifyWindowMinutes(Number(h.get(prefix + "-window-minutes"))) : slot;
  if (window !== "5h" && window !== "7d") return;
  const raw = h.get(prefix + (codex ? "-used-percent" : "-utilization"));
  const percent = Number(raw) * (codex ? 1 : 100);
  const reset = Number(h.get(prefix + (codex ? "-reset-at" : "-reset"))) * 1000;
  if (!codex && raw === undefined && !h.has(prefix + "-reset")) return;
  const valid = !!raw?.trim() && percent >= 0 && percent <= 100 && reset > ms && reset < 1e13;
  return { window, percent, reset, valid };
}

function observations(account: Account, enabledAt: number) {
  const result = [];
  const models = account.model_quotas ?? {};
  // Match Go's UTF-8 ordering. Equal timestamps keep the first model.
  for (const name of Object.keys(models).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    const quota = models[name];
    if (!isQuota(quota)) continue;
    const ms = Date.parse(quota.observed_at ?? "");
    if (Number.isFinite(ms) && ms >= enabledAt) result.push({ ms, signals: quota.signals });
  }
  return result;
}

function snapshots(account: Account, provider: ProxyProvider, fallback: CliConfig["plan_tiers"]["claude"], enabledAt: number) {
  const latest = new Map<string, StoredQuotaAnchor>();
  const observed = new Map<string, number>();
  for (const { ms, signals } of observations(account, enabledAt)) {
    const h = new Map(Object.entries(signals).map(([k, v]) => [k.toLowerCase(), v.trim()]));
    const tier = provider === "codex"
      ? mapCodexPlanType(h.get("x-codex-plan-type") || account.id_token?.plan_type || undefined)
      : claudePlan(account, fallback);

    for (const slot of provider === "codex" ? ["primary", "secondary"] : ["5h", "7d"]) {
      const reading = readWindow(h, slot, provider === "codex", ms);
      if (!reading || (observed.get(reading.window) ?? 0) >= ms) continue;
      const { window, percent, reset } = reading;
      // A newer invalid reading masks older models for this window.
      observed.set(window, ms);
      latest.delete(window);
      if (!reading.valid || !tier || !isPlanTierForProvider(provider, tier)) continue;
      latest.set(window, {
        provider, window_type: window, used_percent: percent, detected_plan_tier: tier,
        timestamp_ms: ms, timestamp_iso: formatUtcIso(new Date(ms)), resets_at_iso: formatUtcIso(new Date(reset)),
      });
    }
  }
  return latest;
}

function turn(row: Usage, provider: ProxyProvider): StoredTurnEvent | undefined {
  const ms = Date.parse(row.timestamp);
  const t = row.tokens;
  const b = row.token_breakdown;
  const canonical = b?.schema_version === 2;
  if (!Number.isFinite(ms) || (canonical && b.unclassified_tokens > 0)) return;
  const cached = canonical ? b.input.cache_read_tokens : t.cache_read_tokens ?? t.cached_tokens ?? 0;
  const write = canonical ? b.input.cache_write_tokens : t.cache_creation_tokens ?? 0;
  const reasoning = canonical ? b.output.reasoning_tokens : t.reasoning_tokens ?? 0;
  const input = canonical ? b.input.uncached_tokens : t.input_tokens - (provider === "codex" ? cached + write : 0);
  const output = canonical ? b.output.non_reasoning_tokens : t.output_tokens - reasoning;
  if (![input, cached, write, output, reasoning].every(n => Number.isSafeInteger(n) && n >= 0) ||
      input + cached + write + output + reasoning === 0) return;
  const model = normalizeModelId(row.model);
  const known = isKnownProxyModel(provider, model);
  return {
    provider, timestamp_ms: ms, timestamp_iso: formatUtcIso(new Date(ms)), turns: 1,
    model: known ? model : "unknown", reasoning_effort: normalizeReasoningEffort(row.reasoning_effort ?? undefined),
    cli_version: "unknown", input_tokens: input, cached_tokens: cached, cache_write_tokens: write,
    output_tokens: output, reasoning_tokens: reasoning,
  };
}

const isUsage = Schema.is(Usage);
const hasIndex = Schema.is(Schema.Struct({ auth_index: Schema.NonEmptyString }));
const hasTimestamp = Schema.is(Schema.Struct({ timestamp: Schema.String }));

function groupUsage(rows: readonly unknown[], enabledAt: number) {
  const usage = new Map<string, Usage[]>();
  const incomplete = new Map<string, number[]>();
  let dropped = 0;
  for (const row of rows) {
    if (hasTimestamp(row) && Date.parse(row.timestamp) < enabledAt) continue;
    if (!hasIndex(row)) {
      dropped++;
      continue;
    }
    if (!isUsage(row)) {
      const times = incomplete.get(row.auth_index) ?? [];
      times.push(hasTimestamp(row) ? Date.parse(row.timestamp) || 0 : 0);
      incomplete.set(row.auth_index, times);
      continue;
    }
    if (row.failed) continue;
    const group = usage.get(row.auth_index) ?? [];
    group.push(row);
    usage.set(row.auth_index, group);
  }
  return { usage, incomplete, dropped };
}

function canSettle(old: StoredQuotaAnchor | undefined, q: StoredQuotaAnchor, turns: StoredTurnEvent[], enabledAt: number): old is StoredQuotaAnchor {
  return !!old && old.timestamp_ms >= enabledAt && old.timestamp_ms < q.timestamp_ms &&
    turns.some(t => t.timestamp_ms > old.timestamp_ms && t.timestamp_ms <= q.timestamp_ms);
}

function singleClaudePlan(files: readonly Account[], config: CliConfig) {
  const enabled = files.filter(f => !f.disabled && (f.type || f.provider) === "claude");
  return enabled.length === 1 ? config.plan_tiers.claude : undefined;
}

function accountUsage(file: Account, grouped: ReturnType<typeof groupUsage>, cursor: ProxyCursor | undefined) {
  const provider = file.type || file.provider;
  const index = file.auth_index;
  if (file.disabled || !index || (provider !== "codex" && provider !== "claude")) return;
  const account = createHash("sha256").update(provider + ":" + index).digest("hex");
  const prior = cursor?.success[account];
  const received = grouped.usage.get(index) ?? [];
  const rejected = [...(grouped.incomplete.get(index) ?? [])];
  const fresh: StoredTurnEvent[] = [];
  for (const row of received) {
    const event = turn(row, provider);
    if (event) fresh.push(event);
    else rejected.push(Date.parse(row.timestamp) || 0);
  }
  // Only count this poll's rows. Earlier pops can already be in both windows' trailing turns.
  const partial = prior === undefined || file.success < prior || file.success - prior > received.length;
  return { provider, index, account, fresh, partial, rejected } as const;
}

function windowUsage(cursor: ProxyCursor | undefined, id: string, reading: StoredQuotaAnchor | undefined,
  fresh: StoredTurnEvent[], rejected: number[], now: number) {
  const old = cursor?.snapshots[id];
  const q = old && (!reading || reading.timestamp_ms < old.timestamp_ms) ? old : reading;
  const missing = [...(cursor?.incomplete?.[id] ?? []), ...rejected];
  if (!q) return { q, remaining: [...new Set(missing)] };
  // Zero marks a request of unknown time. Consume it only on advancement.
  const advances = old && q.timestamp_ms > old.timestamp_ms;
  const remaining = missing.filter(ms => ms > q.timestamp_ms || (!ms && !advances));
  const blocked = missing.some(ms => !ms || (old && ms > old.timestamp_ms && ms <= q.timestamp_ms));
  const turns = [...(cursor?.trailing[id] ?? []), ...fresh];
  const trailing = turns.filter(t => t.timestamp_ms > q.timestamp_ms && t.timestamp_ms >= now - MAX_BURST_SPAN_MS);
  return { q, turns, trailing, remaining: [...new Set(remaining)], blocked };
}

// The queue pops on read. Retain only sanitized turns newer than each window's observation.
export function settleProxy(config: CliConfig, previous: ProxyCursor | undefined, files: readonly Account[], rows: readonly unknown[], now: number): ProxyCursor {
  const success: Record<string, number> = {};
  const next: Record<string, StoredQuotaAnchor> = {};
  const incomplete: Record<string, number[]> = {};
  const trailing: Record<string, StoredTurnEvent[]> = {};
  const preview: PendingUploadEntry[] = [];
  const proxy = config.proxy;
  if (!proxy) throw new Error("Missing proxy settings");
  const enabledAt = proxy.enabled_at ?? 0;
  const cursor = previous && now >= previous.checked_ms && now - previous.checked_ms <= proxy.retention_seconds * 1000
    ? previous : undefined;
  const grouped = groupUsage(rows, enabledAt);
  const singlePlan = singleClaudePlan(files, config);
  for (const file of files) {
    const usage = accountUsage(file, grouped, cursor);
    if (!usage) continue;
    const { account, provider, index, fresh, partial, rejected } = usage;
    success[account] = file.success;
    const fallback = proxy.claude_plans?.[account] ?? singlePlan;
    const readings = snapshots(file, provider, fallback, enabledAt);
    for (const window of ["5h", "7d"]) {
      const id = createHash("sha256").update([provider, index, window].join(":")).digest("hex");
      const old = cursor?.snapshots[id];
      const result = windowUsage(cursor, id, readings.get(window), fresh, rejected, now);
      const { q, turns, remaining, blocked } = result;
      if (remaining.length) incomplete[id] = remaining;
      if (!q) continue;
      next[id] = q;
      trailing[id] = result.trailing;
      if (partial || blocked || !canSettle(old, q, turns, enabledAt)) continue;
      const { bursts } = buildSettledBurstsWithCarryover({
        provider: q.provider, machineId: config.machine_id, turns, quotas: [old, q],
      });
      for (const { key, payload } of bursts) {
        if (Schema.is(TelemetryPayload)(payload)) preview.push({ key: "proxy:" + id + ":" + key, payload });
      }
    }
  }
  return { checked_ms: now, success, incomplete, dropped_rows: grouped.dropped, snapshots: next, trailing, preview };
}

const UsageSettings = Schema.fromJsonString(Schema.Struct({
  "usage-statistics-enabled": Schema.Literal(true),
  "redis-usage-queue-retention-seconds": Schema.Int.check(Schema.isGreaterThanOrEqualTo(900)),
}));
const lockLost = new Error("Sync lock lost. Skipped the CLIProxyAPI queue read.");
const settingsError = new Error("Enable CLIProxyAPI usage statistics and set queue retention to at least 900 seconds.");

export async function pollProxy(config: CliConfig, previous: ProxyCursor | undefined, dry: boolean, beforePop: () => Promise<void | boolean>) {
  const proxy = config.proxy;
  if (!proxy) return;
  try {
    let url = proxyUrl(proxy.url, proxy.retention_seconds);
    await checkProxyKeyFile(proxy.key_file);
    const key = (await readFile(proxy.key_file, "utf8")).trim();
    if (!key || /[\r\n]/.test(key)) throw new Error();
    async function get(endpoint: string) {
      const response = await fetch(url + endpoint, {
        headers: { Authorization: "Bearer " + key }, redirect: "error", signal: AbortSignal.timeout(15000),
      });
      if (response.status === 404 && endpoint === "/credentials") return undefined;
      if (response.status !== 200) throw new Error();
      const body = await response.text();
      if (body.includes(key)) throw new Error();
      return body;
    }
    let auth = await get("/credentials");
    const legacy = auth === undefined;
    if (legacy) {
      url = new URL(url).origin + "/v0/management";
      auth = await get("/auth-files");
    }
    const raw = Schema.decodeUnknownSync(AuthFiles)(auth).files;
    const files: Account[] = [];
    let plan_tiers = config.plan_tiers;
    for (const file of raw) {
      if (isAccount(file)) files.push(file);
      else if (isClaude(file)) plan_tiers = {};
    }
    if (dry) return { accounts: files.length, cursor: previous };
    // Read only the usage subtree on v8. The full config can contain unrelated secrets.
    const body = await get(legacy ? "/config" : "/config/observability/usage");
    const settings = Schema.decodeUnknownOption(UsageSettings)(body);
    if (Option.isNone(settings)) throw settingsError;
    const retention_seconds = Math.min(proxy.retention_seconds, settings.value["redis-usage-queue-retention-seconds"]);
    const current = { ...config, plan_tiers, proxy: { ...proxy, retention_seconds } };
    if (await beforePop() === false) throw lockLost;
    const started = Date.now();
    try {
      const queue = legacy ? "/usage-queue" : "/observability/usage/queue";
      const rows = Schema.decodeUnknownSync(Queue)(await get(queue + "?count=10000"));
      if (rows.length < 10000) {
        // Bound the gap from the previous request's start through this response.
        const cursor = settleProxy(current, previous, files, rows, Date.now());
        return { accounts: files.length, cursor: { ...cursor, checked_ms: started } };
      }
    } catch {
      // A drained queue cannot be retried. Start fresh on the next poll.
    }
    return { accounts: files.length, cursor: undefined };
  } catch (error) {
    if (error === settingsError || error === lockLost) throw error;
    throw new Error("CLIProxyAPI collection failed. Check management access and queue settings.");
  }
}
