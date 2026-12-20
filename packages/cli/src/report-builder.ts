import { createHash } from "node:crypto";
import {
  ACCOUNT_TAG_PATTERN,
  binKey,
  floorToMinuteMs,
  formatUtcIso,
  isPlanTierForProvider,
  MAX_REPORT_BINS,
  MAX_REPORT_READINGS,
  minuteUtcIso,
  readingKey,
  type PlanTier,
  type Provider,
  type QuotaReading,
  type TelemetryPayloadV2,
  type TokenMinuteBin,
} from "@quotanerf/shared";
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
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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

export function binTurns(turns: ReadonlyArray<TokenTurnEvent>): ReadonlyArray<TokenMinuteBin> {
  const bins = new Map<string, TokenMinuteBin>();
  for (const t of turns) {
    const base = {
      minute_utc: minuteUtcIso(t.timestamp_ms),
      model: t.model,
      reasoning_effort: t.reasoning_effort,
      cli_version: t.cli_version,
    };
    const key = binKey(base);
    const prior = bins.get(key);
    bins.set(key, {
      ...base,
      input_tokens: (prior?.input_tokens ?? 0) + t.input_tokens,
      cached_tokens: (prior?.cached_tokens ?? 0) + t.cached_tokens,
      cache_write_tokens: (prior?.cache_write_tokens ?? 0) + t.cache_write_tokens,
      output_tokens: (prior?.output_tokens ?? 0) + t.output_tokens,
      reasoning_tokens: (prior?.reasoning_tokens ?? 0) + t.reasoning_tokens,
      turns: (prior?.turns ?? 0) + t.turns,
    });
  }
  return [...bins.values()].sort((a, b) =>
    compareText(a.minute_utc, b.minute_utc) || compareText(a.model, b.model) ||
    compareText(a.reasoning_effort, b.reasoning_effort) || compareText(a.cli_version, b.cli_version));
}

function sortReadings(readings: Array<QuotaReading & { readonly ms: number }>) {
  return readings.sort((a, b) =>
    a.ms - b.ms || compareText(a.window_type, b.window_type) || a.used_pct - b.used_pct ||
    compareText(a.resets_at, b.resets_at) || compareText(a.plan_tier ?? "", b.plan_tier ?? ""));
}

function reportKey(payload: TelemetryPayloadV2): string {
  return `v2:${payload.provider}:${createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32)}`;
}

/**
 * Turn local turns and readings into v2 reports. Each report covers whole minutes in
 * time order, and a minute's bins always travel with or before that minute's readings,
 * so the server has every bin a burst needs when it sees the burst's closing reading.
 */
export function buildReports(options: ReportBuildOptions): ReportBuildResult {
  // Partition before deduplication and binning. Codex tags turns at the source
  // (Pi/OMP turns must stay untagged). Other providers sample quota separately.
  const groups = new Map<string, { turns: TokenTurnEvent[]; quotas: QuotaSnapshotEvent[] }>();
  const group = (tag?: string) => {
    const key = tag && ACCOUNT_TAG_PATTERN.test(tag) ? tag : "";
    const value = groups.get(key) ?? { turns: [], quotas: [] };
    groups.set(key, value);
    return value;
  };
  for (const q of options.quotas) group(q.account_tag).quotas.push(q);
  const sampled = options.provider !== "codex" && groups.size === 1 ? [...groups.keys()][0] : undefined;
  for (const t of options.turns) {
    const tag = t.account_tag ?? sampled;
    group(tag).turns.push(tag && ACCOUNT_TAG_PATTERN.test(tag) ? { ...t, account_tag: tag } : t);
  }
  const results = [...groups.keys()].sort().map(tag => buildStream({ ...options, ...groups.get(tag)! }, tag));
  return {
    reports: results.flatMap(r => r.reports),
    heldTurns: results.flatMap(r => r.heldTurns),
    heldQuotas: results.flatMap(r => r.heldQuotas),
  };
}

function buildStream(options: ReportBuildOptions, tag: string): ReportBuildResult {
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
    };
  }
  const bins = binTurns(options.turns.filter(t => sendable(t.timestamp_ms)));

  const reports: Array<BuiltReportEntry> = [];
  // Repeat a weekly sample on split chunks so even a bins-only retry carries
  // the retention boundary. Account replay deduplicates simultaneous readings.
  const weekly = tag ? readings.find(r => r.window_type === "7d") : undefined;
  let current: ReportChunk = { readings: [], bins: [] };
  const flush = () => {
    if (current.readings.length === 0 && current.bins.length === 0) return;
    if (weekly && !current.readings.some(r => r.window_type === "7d")) {
      const { ms: _ms, ...sample } = weekly;
      current.readings.push(sample);
    }
    const restart = !options.streaming && reports.length === 0;
    const base: TelemetryPayloadV2 = {
      schema_version: 2,
      provider: options.provider,
      machine_id: options.machineId,
      readings: current.readings,
      bins: current.bins,
    };
    const tagged = tag ? { ...base, account_tag: tag } : base;
    const payload: TelemetryPayloadV2 = restart ? { ...tagged, restart: true } : tagged;
    reports.push({ key: reportKey(payload), payload });
    current = { readings: [], bins: [] };
  };
  let r = 0;
  let b = 0;
  while (r < readings.length || b < bins.length) {
    const binMinute = b < bins.length ? Date.parse(bins[b]!.minute_utc) : Number.POSITIVE_INFINITY;
    const readingMinute = r < readings.length ? floorToMinuteMs(readings[r]!.ms) : Number.POSITIVE_INFINITY;
    if (binMinute <= readingMinute) {
      if (current.bins.length >= MAX_REPORT_BINS) flush();
      current.bins.push(bins[b++]!);
    } else {
      if (current.readings.length >= MAX_REPORT_READINGS - (weekly ? 1 : 0)) flush();
      const { ms: _ms, ...reading } = readings[r++]!;
      current.readings.push(reading);
    }
  }
  flush();
  return { reports, heldTurns, heldQuotas };
}
