import { MAX_BURST_SPAN_MS, minReportDelta } from "./filters.ts";
import {
  floorToUtcHourIso,
  isPlanTierForProvider,
  WINDOW_TYPES,
  type BurstModelUsage,
  type PlanTier,
  type Provider,
  type QuotaReading,
  type ReasoningEffort,
  type TelemetryPayload,
  type TokenMinuteBin,
  type WindowType,
} from "./schemas.ts";

/**
 * The single implementation of the burst rules. It turns a stream of absolute
 * quota readings and per-minute token bins into the same bursts that v1 clients
 * built locally:
 *
 * - a burst runs from an anchor reading to a later reading of the same window;
 * - the plan must be known and unchanged, and the reset must be the same;
 * - more than MAX_BURST_SPAN_MS, a falling value (rolling decay) or a value of
 *   100% or more ends the chain, and the later reading becomes the new anchor;
 * - a change below the minimum delta keeps the anchor and waits for more movement.
 *
 * Tokens are attributed by minute: a bin belongs to a burst when its minute is
 * after the anchor's minute and at or before the closing reading's minute, so
 * consecutive bursts never share a bin.
 *
 * The function only sees one stream (one installation and provider today). It
 * takes the chain state left by earlier calls and returns the next one, so the
 * server can feed it each upload in turn or replay a whole history at once.
 */

export interface StreamReading extends QuotaReading {
  readonly ts_ms: number;
}

export interface StreamBin extends TokenMinuteBin {
  readonly minute_ms: number;
}

export interface WindowChainState {
  /** Latest anchor of this window's chain. */
  readonly anchor: StreamReading;
  /** Readings at or before this time were already processed. */
  readonly last_ts_ms: number;
}

export type StreamChains = Partial<Record<WindowType, WindowChainState>>;

export interface StreamBurst {
  /** Identifies the interval within its stream. Rebuilding it yields the same key. */
  readonly key: string;
  readonly payload: Omit<TelemetryPayload, "schema_version"> & { readonly schema_version: 2 };
  readonly models: ReadonlyArray<BurstModelUsage>;
}

export interface BuildStreamOptions {
  readonly provider: Provider;
  readonly machineId: string;
  /** New readings, in any order. Readings at or before a window's last processed time are skipped. */
  readonly readings: ReadonlyArray<StreamReading>;
  /** Bins covering at least the minutes the new bursts can span. Extra bins are ignored. */
  readonly bins: ReadonlyArray<StreamBin>;
  readonly chains?: StreamChains | undefined;
  readonly minDelta5h?: number | undefined;
  readonly minDelta7d?: number | undefined;
}

export interface BuildStreamResult {
  readonly bursts: ReadonlyArray<StreamBurst>;
  readonly chains: StreamChains;
}

const MINUTE_MS = 60_000;

export function floorToMinuteMs(ms: number): number {
  return Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

export function minuteUtcIso(ms: number): string {
  return new Date(floorToMinuteMs(ms)).toISOString().replace(".000Z", "Z");
}

export function toStreamReading(reading: QuotaReading): StreamReading {
  return { ...reading, ts_ms: Date.parse(reading.ts) };
}

export function toStreamBin(bin: TokenMinuteBin): StreamBin {
  return { ...bin, minute_ms: Date.parse(bin.minute_utc) };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareReadings(a: StreamReading, b: StreamReading): number {
  return a.ts_ms - b.ts_ms || a.used_pct - b.used_pct ||
    compareText(a.resets_at, b.resets_at) || compareText(a.plan_tier ?? "", b.plan_tier ?? "");
}

// Codex can round the same future reset to neighboring seconds.
function sameReset(provider: Provider, a: StreamReading, b: StreamReading): boolean {
  if (a.resets_at === b.resets_at) return true;
  if (provider !== "codex") return false;
  const start = Date.parse(a.resets_at);
  const end = Date.parse(b.resets_at);
  return Math.min(start, end) > b.ts_ms && Math.abs(start - end) <= 1000;
}

function intervalPlan(provider: Provider, anchor: StreamReading, current: StreamReading): PlanTier | undefined {
  if (anchor.plan_tier === null || anchor.plan_tier !== current.plan_tier) return undefined;
  return isPlanTierForProvider(provider, current.plan_tier) ? current.plan_tier : undefined;
}

function binWeight(bin: TokenMinuteBin): number {
  return bin.input_tokens + bin.cached_tokens + bin.cache_write_tokens + bin.output_tokens + bin.reasoning_tokens;
}

interface IntervalTokens {
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly turns: number;
  readonly model: string;
  readonly reasoningEffort: ReasoningEffort;
  readonly cliVersion: string;
  readonly models: ReadonlyArray<BurstModelUsage>;
}

function addUsage(models: Map<string, BurstModelUsage>, bin: StreamBin) {
  const usageKey = `${bin.model}|${bin.reasoning_effort}`;
  const prior = models.get(usageKey);
  models.set(usageKey, {
    model: bin.model,
    reasoning_effort: bin.reasoning_effort,
    input_tokens: (prior?.input_tokens ?? 0) + bin.input_tokens,
    cached_tokens: (prior?.cached_tokens ?? 0) + bin.cached_tokens,
    cache_write_tokens: (prior?.cache_write_tokens ?? 0) + bin.cache_write_tokens,
    output_tokens: (prior?.output_tokens ?? 0) + bin.output_tokens,
    reasoning_tokens: (prior?.reasoning_tokens ?? 0) + bin.reasoning_tokens,
    turns: (prior?.turns ?? 0) + bin.turns,
  });
}

function sumInterval(sortedBins: ReadonlyArray<StreamBin>, fromMinuteMs: number, toMinuteMs: number): IntervalTokens {
  let inputTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let turns = 0;
  const models = new Map<string, BurstModelUsage>();
  const groups = new Map<string, { model: string; effort: ReasoningEffort; cli: string; weight: number }>();
  const modelNames = new Set<string>();

  for (const bin of sortedBins) {
    if (bin.minute_ms <= fromMinuteMs) continue;
    if (bin.minute_ms > toMinuteMs) break;
    inputTokens += bin.input_tokens;
    cachedTokens += bin.cached_tokens;
    cacheWriteTokens += bin.cache_write_tokens;
    outputTokens += bin.output_tokens;
    reasoningTokens += bin.reasoning_tokens;
    turns += bin.turns;
    modelNames.add(bin.model);

    const weight = binWeight(bin);
    addUsage(models, bin);
    const groupKey = `${bin.model}|${bin.reasoning_effort}|${bin.cli_version}`;
    const group = groups.get(groupKey);
    if (group) group.weight += weight;
    else groups.set(groupKey, { model: bin.model, effort: bin.reasoning_effort, cli: bin.cli_version, weight });
  }

  // Effort and CLI version come from the heaviest group. The first group wins ties,
  // and bins are sorted by minute, so the earliest activity breaks them.
  let best: { effort: ReasoningEffort; cli: string; weight: number } | undefined;
  for (const group of groups.values()) {
    if (best === undefined || group.weight > best.weight) best = group;
  }
  const [onlyModel] = modelNames;
  return {
    inputTokens,
    cachedTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    turns,
    // The burst label stays comparable with v1. Pricing uses `models`.
    model: modelNames.size > 1 ? "mixed" : onlyModel ?? "unknown",
    reasoningEffort: best?.effort ?? "unknown",
    cliVersion: best?.cli ?? "unknown",
    models: [...models.values()]
      .sort((a, b) => compareText(a.model, b.model) || compareText(a.reasoning_effort, b.reasoning_effort)),
  };
}

function burstFor(
  options: BuildStreamOptions,
  windowType: WindowType,
  planTier: PlanTier,
  anchor: StreamReading,
  current: StreamReading,
  deltaPct: number,
  tokens: IntervalTokens,
): StreamBurst {
  return {
    key: `${options.provider}:${windowType}:${anchor.ts}:${current.ts}`,
    payload: {
      schema_version: 2,
      provider: options.provider,
      plan_tier: planTier,
      model: tokens.model,
      reasoning_effort: tokens.reasoningEffort,
      cli_version: tokens.cliVersion,
      window_type: windowType,
      window_resets_at_bucket: floorToUtcHourIso(new Date(current.resets_at)),
      bucket_utc: floorToUtcHourIso(new Date(current.ts_ms)),
      start_ts: anchor.ts,
      end_ts: current.ts,
      machine_id: options.machineId,
      delta_pct: deltaPct,
      delta_input_tokens: tokens.inputTokens,
      delta_cached_tokens: tokens.cachedTokens,
      delta_cache_write_tokens: tokens.cacheWriteTokens,
      delta_output_tokens: tokens.outputTokens,
      delta_reasoning_tokens: tokens.reasoningTokens,
      turns: tokens.turns,
    },
    models: tokens.models,
  };
}

export function buildBurstsFromStream(options: BuildStreamOptions): BuildStreamResult {
  const sortedBins = [...options.bins].sort((a, b) => a.minute_ms - b.minute_ms);
  const bursts: Array<StreamBurst> = [];
  const chains: { [K in WindowType]?: WindowChainState } = {};

  for (const windowType of WINDOW_TYPES) {
    const previous = options.chains?.[windowType];
    const fresh = options.readings
      .filter(reading => reading.window_type === windowType && !Number.isNaN(reading.ts_ms) &&
        (previous === undefined || reading.ts_ms > previous.last_ts_ms))
      .sort(compareReadings);
    if (fresh.length === 0) {
      if (previous !== undefined) chains[windowType] = previous;
      continue;
    }
    const minDelta = windowType === "5h"
      ? (options.minDelta5h ?? minReportDelta(options.provider, "5h"))
      : (options.minDelta7d ?? minReportDelta(options.provider, "7d"));

    let anchor = previous?.anchor ?? fresh[0]!;
    for (const current of previous === undefined ? fresh.slice(1) : fresh) {
      const planTier = intervalPlan(options.provider, anchor, current);
      if (
        planTier === undefined ||
        !sameReset(options.provider, anchor, current) ||
        current.ts_ms - anchor.ts_ms > MAX_BURST_SPAN_MS ||
        current.used_pct < anchor.used_pct ||
        current.used_pct >= 100
      ) {
        anchor = current;
        continue;
      }
      const deltaPct = Number((current.used_pct - anchor.used_pct).toFixed(4));
      // (opening minute, closing minute] is empty until the minute changes.
      if (deltaPct < minDelta) continue;
      if (floorToMinuteMs(current.ts_ms) === floorToMinuteMs(anchor.ts_ms)) continue;
      const tokens = sumInterval(sortedBins, floorToMinuteMs(anchor.ts_ms), floorToMinuteMs(current.ts_ms));
      bursts.push(burstFor(options, windowType, planTier, anchor, current, deltaPct, tokens));
      anchor = current;
    }
    chains[windowType] = { anchor, last_ts_ms: fresh[fresh.length - 1]!.ts_ms };
  }
  return { bursts, chains };
}

/** The earliest minute whose bins the next call may need for the given readings. */
export function earliestBinMinuteMs(readings: ReadonlyArray<StreamReading>, chains: StreamChains | undefined): number | undefined {
  let earliest: number | undefined;
  for (const windowType of WINDOW_TYPES) {
    const previous = chains?.[windowType];
    const fresh = readings.filter(r => r.window_type === windowType && (previous === undefined || r.ts_ms > previous.last_ts_ms));
    if (fresh.length === 0) continue;
    const start = previous?.anchor.ts_ms ?? Math.min(...fresh.map(r => r.ts_ms));
    earliest = Math.min(earliest ?? Number.POSITIVE_INFINITY, floorToMinuteMs(start));
  }
  return earliest;
}
