import { createHash } from "node:crypto";
import {
  ACCOUNT_TAG_PATTERN,
  binKey,
  floorToMinuteMs,
  formatUtcIso,
  isPlanTierForProvider,
  MAX_REPORT_BINS as SHARED_MAX_REPORT_BINS,
  MAX_REPORT_READINGS as SHARED_MAX_REPORT_READINGS,
  minuteUtcIso,
  readingKey,
  type PlanTier,
  type Provider,
  type QuotaReading,
  type TelemetryPayloadV2,
  type TokenMinuteBin,
} from "@quotanerf/shared";
import type { ActiveAccountTag } from "./config.ts";
import type { QuotaSnapshotEvent, TokenTurnEvent } from "./parsers/types.ts";

// Keep these rules in sync with reports.go. The benchmark compares both
// implementations on the same input.

/**
 * Data from the current minute and the one before stays local until the next
 * sync, so each uploaded minute is complete and late log lines still land in it.
 */
export const REPORT_HOLD_BACK_MS = 60_000;

/** Without a recognized plan, local data waits at most this long for one. */
export const MAX_UNPLANNED_AGE_MS = 48 * 60 * 60 * 1000;

/** Shared protocol limits enforced on every built v2 report and outbound batch. */
export const CLIENT_MAX_REPORT_READINGS = SHARED_MAX_REPORT_READINGS;
export const CLIENT_MAX_REPORT_BINS = SHARED_MAX_REPORT_BINS;
export const MAX_INGEST_BATCH_BYTES = 512 * 1024;

/** Bounded carryover for emitted minute bins so late turns send cumulative totals. */
export const MAX_EMITTED_BIN_AGE_MS = 4 * 60 * 60 * 1000;
export const MAX_EMITTED_BINS = 500;

const MAX_TOKEN_COUNT = 500_000_000;
const MAX_TURN_COUNT = 10_000;

export interface ReportBuildOptions {
  readonly provider: Provider;
  readonly planTier?: PlanTier | undefined;
  readonly machineId: string;
  readonly turns: ReadonlyArray<TokenTurnEvent>;
  readonly quotas: ReadonlyArray<QuotaSnapshotEvent>;
  readonly nowMs: number;
  /**
   * True when the server already has a chain for this provider. Otherwise the first
   * report is marked `restart`, and nothing is sent until a reading has a recognized
   * plan, so unsupported plans keep everything local as they did with v1.
   */
  readonly streaming: boolean;
  /**
   * Previously emitted minute bins for this provider's untagged stream. When late turns
   * arrive for an already-emitted minute, their tokens are added to the prior bin so the
   * server's upsert receives the cumulative minute total.
   */
  readonly priorBins?: ReadonlyArray<TokenMinuteBin> | undefined;
  /** Previously emitted minute bins keyed by account_tag ("" for untagged). */
  readonly priorTaggedBins?: ReadonlyMap<string, ReadonlyArray<TokenMinuteBin>> | undefined;
  /** Last recognized weekly account tag for this provider (used for non-Codex turns without readings). */
  readonly activeAccountTag?: ActiveAccountTag | undefined;
}

interface ReportChunk { readings: Array<QuotaReading>; bins: Array<TokenMinuteBin> }

export interface BuiltReportEntry {
  readonly key: string;
  readonly payload: TelemetryPayloadV2;
}

export interface ReportBuildResult {
  readonly reports: ReadonlyArray<BuiltReportEntry>;
  /** Turns and readings too recent to send. They stay in local state. */
  readonly heldTurns: ReadonlyArray<TokenTurnEvent>;
  readonly heldQuotas: ReadonlyArray<QuotaSnapshotEvent>;
  /** Bounded set of recently emitted untagged minute bins. */
  readonly emittedBins: ReadonlyArray<TokenMinuteBin>;
  /** Bounded set of recently emitted minute bins keyed by account_tag ("" for untagged). */
  readonly taggedEmittedBins: ReadonlyMap<string, ReadonlyArray<TokenMinuteBin>>;
  /** Updated active weekly account tag for this provider, if recognized and still valid. */
  readonly activeAccountTag: ActiveAccountTag | undefined;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clampToken(value: number): number {
  return Math.min(MAX_TOKEN_COUNT, Math.max(0, Math.trunc(value)));
}

function clampTurns(value: number): number {
  return Math.min(MAX_TURN_COUNT, Math.max(0, Math.trunc(value)));
}

function sortBins(bins: Array<TokenMinuteBin>): Array<TokenMinuteBin> {
  return bins.sort((a, b) =>
    compareText(a.minute_utc, b.minute_utc) || compareText(a.model, b.model) ||
    compareText(a.reasoning_effort, b.reasoning_effort) || compareText(a.cli_version, b.cli_version));
}

export function pruneEmittedBins(
  bins: ReadonlyArray<TokenMinuteBin>,
  nowMs: number,
  maxAgeMs = MAX_EMITTED_BIN_AGE_MS,
  maxCount = MAX_EMITTED_BINS,
): ReadonlyArray<TokenMinuteBin> {
  const floorMs = floorToMinuteMs(nowMs) - maxAgeMs;
  const deduped = new Map<string, TokenMinuteBin>();
  for (const bin of bins) {
    const ms = Date.parse(bin.minute_utc);
    if (Number.isNaN(ms) || ms < floorMs) continue;
    deduped.set(binKey(bin), bin);
  }
  const sorted = sortBins([...deduped.values()]);
  return sorted.length > maxCount ? sorted.slice(sorted.length - maxCount) : sorted;
}

export function toQuotaReading(provider: Provider, override: PlanTier | undefined, q: QuotaSnapshotEvent): QuotaReading | undefined {
  const resetsMs = Date.parse(q.resets_at_iso);
  if (!Number.isFinite(q.used_percent) || !Number.isFinite(q.timestamp_ms) || Number.isNaN(resetsMs)) return undefined;
  const tier = override ?? q.detected_plan_tier;
  return {
    ts: formatUtcIso(new Date(q.timestamp_ms)),
    window_type: q.window_type,
    used_pct: Math.min(100, Math.max(0, q.used_percent)),
    resets_at: formatUtcIso(new Date(resetsMs)),
    plan_tier: tier !== undefined && isPlanTierForProvider(provider, tier) ? tier : null,
  };
}

export function binTurns(
  turns: ReadonlyArray<TokenTurnEvent>,
  priorBins?: ReadonlyArray<TokenMinuteBin> | undefined,
): ReadonlyArray<TokenMinuteBin> {
  const priorByKey = new Map<string, TokenMinuteBin>();
  if (priorBins) {
    for (const bin of priorBins) priorByKey.set(binKey(bin), bin);
  }
  const bins = new Map<string, TokenMinuteBin>();
  for (const t of turns) {
    const base = {
      minute_utc: minuteUtcIso(t.timestamp_ms),
      model: t.model,
      reasoning_effort: t.reasoning_effort,
      cli_version: t.cli_version.length <= 128 ? t.cli_version : "unknown",
    };
    const key = binKey(base);
    const prior = bins.get(key) ?? priorByKey.get(key);
    bins.set(key, {
      ...base,
      input_tokens: clampToken((prior?.input_tokens ?? 0) + t.input_tokens),
      cached_tokens: clampToken((prior?.cached_tokens ?? 0) + t.cached_tokens),
      cache_write_tokens: clampToken((prior?.cache_write_tokens ?? 0) + t.cache_write_tokens),
      output_tokens: clampToken((prior?.output_tokens ?? 0) + t.output_tokens),
      reasoning_tokens: clampToken((prior?.reasoning_tokens ?? 0) + t.reasoning_tokens),
      turns: clampTurns((prior?.turns ?? 0) + t.turns),
    });
  }
  return sortBins([...bins.values()]);
}

function sortReadings(readings: Array<QuotaReading & { readonly ms: number }>) {
  return readings.sort((a, b) =>
    a.ms - b.ms || compareText(a.window_type, b.window_type) || a.used_pct - b.used_pct ||
    compareText(a.resets_at, b.resets_at) || compareText(a.plan_tier ?? "", b.plan_tier ?? ""));
}

function reportKey(payload: TelemetryPayloadV2): string {
  return `v2:${payload.provider}:${createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32)}`;
}

function makePayload(provider: Provider, machineId: string, restart: boolean, chunk: ReportChunk): TelemetryPayloadV2 {
  const base: TelemetryPayloadV2 = {
    schema_version: 2,
    provider,
    machine_id: machineId,
    readings: chunk.readings,
    bins: chunk.bins,
  };
  return restart ? { ...base, restart: true } : base;
}

/**
 * Turn local turns and readings into v2 reports. Each report covers whole minutes in
 * time order, and a minute's bins always travel with or before that minute's readings,
 * so the server has every bin a burst needs when it sees the burst's closing reading.
 */
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function validActiveTag(active: ActiveAccountTag | undefined): ActiveAccountTag | undefined {
  if (!active || !ACCOUNT_TAG_PATTERN.test(active.tag) || !Number.isFinite(active.reset_ms)) return undefined;
  return active;
}

function nextActiveAccountTag(
  options: ReportBuildOptions,
  prior: ActiveAccountTag | undefined,
): ActiveAccountTag | undefined {
  const validPrior = validActiveTag(prior);
  if (options.quotas.length === 0) {
    return validPrior && validPrior.reset_ms > options.nowMs ? validPrior : undefined;
  }
  const tags = new Set(options.quotas.map(q => (q.account_tag && ACCOUNT_TAG_PATTERN.test(q.account_tag) ? q.account_tag : "")));
  if (tags.size !== 1) return undefined;
  const [tag] = tags;
  if (!tag) return undefined;
  let planned = validPrior?.tag === tag;
  let weeklyResetMs = Number.POSITIVE_INFINITY;
  let latestMs = 0;
  for (const q of options.quotas) {
    latestMs = Math.max(latestMs, q.timestamp_ms);
    const reading = toQuotaReading(options.provider, options.planTier, q);
    if (reading?.plan_tier !== null && reading !== undefined) planned = true;
    if (q.window_type === "7d") {
      const ms = Date.parse(q.resets_at_iso);
      if (!Number.isNaN(ms)) weeklyResetMs = Math.min(weeklyResetMs, ms);
    }
  }
  if (!planned) return undefined;
  const resetMs = Number.isFinite(weeklyResetMs)
    ? weeklyResetMs
    : validPrior?.tag === tag ? validPrior.reset_ms : latestMs + WEEK_MS;
  return { tag, reset_ms: resetMs };
}

function initialTaggedBins(options: ReportBuildOptions): Map<string, ReadonlyArray<TokenMinuteBin>> {
  const out = new Map<string, ReadonlyArray<TokenMinuteBin>>();
  if (options.priorTaggedBins) {
    for (const [tag, bins] of options.priorTaggedBins) {
      const pruned = pruneEmittedBins(bins, options.nowMs);
      if (pruned.length > 0) out.set(tag, pruned);
    }
  } else if (options.priorBins) {
    const pruned = pruneEmittedBins(options.priorBins, options.nowMs);
    if (pruned.length > 0) out.set("", pruned);
  }
  return out;
}

function groupByAccountTag(options: ReportBuildOptions, priorActive: ActiveAccountTag | undefined) {
  const groups = new Map<string, { turns: TokenTurnEvent[]; quotas: QuotaSnapshotEvent[] }>();
  const group = (tag?: string) => {
    const key = tag && ACCOUNT_TAG_PATTERN.test(tag) ? tag : "";
    const value = groups.get(key) ?? { turns: [], quotas: [] };
    groups.set(key, value);
    return value;
  };
  for (const q of options.quotas) group(q.account_tag).quotas.push(q);
  const sampled = options.provider !== "codex" && groups.size === 1 ? [...groups.keys()][0] : undefined;
  const useActiveFallback = options.provider !== "codex" && groups.size === 0 && priorActive !== undefined;
  for (const t of options.turns) {
    const fallback = useActiveFallback && t.timestamp_ms < priorActive.reset_ms ? priorActive.tag : undefined;
    const tag = t.account_tag ?? sampled ?? fallback;
    group(tag).turns.push(tag && ACCOUNT_TAG_PATTERN.test(tag) ? { ...t, account_tag: tag } : t);
  }
  return groups;
}

export function buildReports(options: ReportBuildOptions): ReportBuildResult {
  // Partition before deduplication and binning. Codex tags turns at the source
  // (Pi/OMP turns must stay untagged). Other providers sample quota separately.
  const taggedEmittedBins = initialTaggedBins(options);
  const priorActive = validActiveTag(options.activeAccountTag);
  const groups = groupByAccountTag(options, priorActive);
  const activeAccountTag = nextActiveAccountTag(options, priorActive);
  if (groups.size === 0) {
    return {
      reports: [],
      heldTurns: [],
      heldQuotas: [],
      emittedBins: taggedEmittedBins.get("") ?? [],
      taggedEmittedBins,
      activeAccountTag,
    };
  }
  const sortedTags = [...groups.keys()].sort();
  const reports: Array<BuiltReportEntry> = [];
  const heldTurns: Array<TokenTurnEvent> = [];
  const heldQuotas: Array<QuotaSnapshotEvent> = [];
  for (const tag of sortedTags) {
    const streamActive = tag === "" ? options.streaming : (options.streaming || priorActive?.tag === tag);
    const result = buildStream(
      { ...options, ...groups.get(tag)!, streaming: streamActive, priorBins: taggedEmittedBins.get(tag) ?? [] },
      tag,
    );
    reports.push(...result.reports);
    heldTurns.push(...result.heldTurns);
    heldQuotas.push(...result.heldQuotas);
    if (result.emittedBins.length > 0) taggedEmittedBins.set(tag, result.emittedBins);
    else taggedEmittedBins.delete(tag);
  }
  return {
    reports,
    heldTurns,
    heldQuotas,
    emittedBins: taggedEmittedBins.get("") ?? [],
    taggedEmittedBins,
    activeAccountTag,
  };
}

interface StreamBuildResult {
  readonly reports: ReadonlyArray<BuiltReportEntry>;
  readonly heldTurns: ReadonlyArray<TokenTurnEvent>;
  readonly heldQuotas: ReadonlyArray<QuotaSnapshotEvent>;
  readonly emittedBins: ReadonlyArray<TokenMinuteBin>;
}

function buildStream(options: ReportBuildOptions, tag: string): StreamBuildResult {
  const priorBins = options.priorBins ?? [];
  const holdFrom = floorToMinuteMs(options.nowMs) - REPORT_HOLD_BACK_MS;
  const sendable = (ms: number) => floorToMinuteMs(ms) < holdFrom;
  const heldTurns = options.turns.filter(t => !sendable(t.timestamp_ms));
  const heldQuotas = options.quotas.filter(q => !sendable(q.timestamp_ms));

  const seen = new Set<string>();
  const readings: Array<QuotaReading & { readonly ms: number }> = [];
  for (const q of options.quotas) {
    if (!sendable(q.timestamp_ms)) continue;
    const reading = toQuotaReading(options.provider, options.planTier, q);
    if (reading === undefined) continue;
    const key = readingKey(reading);
    if (seen.has(key)) continue;
    seen.add(key);
    readings.push({ ...reading, ms: Date.parse(reading.ts) });
  }
  sortReadings(readings);
  if (!options.streaming && !readings.some(r => r.plan_tier !== null)) {
    let latest = 0;
    for (const t of options.turns) latest = Math.max(latest, t.timestamp_ms);
    for (const q of options.quotas) latest = Math.max(latest, q.timestamp_ms);
    const floor = latest - MAX_UNPLANNED_AGE_MS;
    return {
      reports: [],
      heldTurns: options.turns.filter(t => t.timestamp_ms > floor),
      heldQuotas: options.quotas.filter(q => q.timestamp_ms > floor),
      emittedBins: pruneEmittedBins(priorBins, options.nowMs),
    };
  }
  const bins = binTurns(options.turns.filter(t => sendable(t.timestamp_ms)), priorBins);

  const reports: Array<BuiltReportEntry> = [];
  // Repeat a weekly sample on split chunks so even a bins-only retry carries
  // the retention boundary. Account replay deduplicates simultaneous readings.
  const weekly = tag ? readings.find(r => r.window_type === "7d") : undefined;
  let current: ReportChunk = { readings: [], bins: [] };
  // Tagged streams replay from account_inputs on the server; restart applies only to untagged streams.
  let restartPending = !tag && !options.streaming;
  const flush = () => {
    if (current.readings.length === 0 && current.bins.length === 0) return;
    if (weekly && !current.readings.some(r => r.window_type === "7d")) {
      const { ms: _ms, ...sample } = weekly;
      current.readings.push(sample);
    }
    const restart = restartPending && current.readings.length > 0;
    if (restart) restartPending = false;
    const base = makePayload(options.provider, options.machineId, restart, current);
    const payload: TelemetryPayloadV2 = tag ? { ...base, account_tag: tag } : base;
    reports.push({ key: reportKey(payload), payload });
    current = { readings: [], bins: [] };
  };
  let r = 0;
  let b = 0;
  while (r < readings.length || b < bins.length) {
    const binMinute = b < bins.length ? Date.parse(bins[b]!.minute_utc) : Number.POSITIVE_INFINITY;
    const readingMinute = r < readings.length ? floorToMinuteMs(readings[r]!.ms) : Number.POSITIVE_INFINITY;
    if (binMinute <= readingMinute) {
      const nextBin = bins[b++]!;
      if (current.bins.length >= CLIENT_MAX_REPORT_BINS) flush();
      current.bins.push(nextBin);
    } else {
      const { ms: _ms, ...reading } = readings[r++]!;
      if (current.readings.length >= CLIENT_MAX_REPORT_READINGS - (weekly ? 1 : 0)) flush();
      current.readings.push(reading);
    }
  }
  flush();
  const emittedBins = pruneEmittedBins([...priorBins, ...bins], options.nowMs);
  return { reports, heldTurns, heldQuotas, emittedBins };
}
