import {
  MAX_BURST_SPAN_MS,
  minReportDelta,
  isPlanTierForProvider,
  floorToUtcHourIso,
  type PlanTier,
  type Provider,
  type ReasoningEffort,
  type TelemetryPayload,
  type WindowType,
} from "@quotanerf/shared";
import type { QuotaSnapshotEvent, TokenTurnEvent } from "./parsers/types.ts";

export interface BurstBuildOptions {
  readonly provider: Provider;
  readonly planTier?: PlanTier | undefined;
  readonly machineId: string;
  readonly turns: ReadonlyArray<TokenTurnEvent>;
  readonly quotas: ReadonlyArray<QuotaSnapshotEvent>;
  readonly emittedKeys?: ReadonlySet<string>;
  readonly minDelta5h?: number | undefined;
  readonly minDelta7d?: number | undefined;
}

export interface BuiltBurstEntry {
  readonly key: string;
  readonly payload: TelemetryPayload;
}

export interface BurstCarryoverResult {
  readonly bursts: ReadonlyArray<BuiltBurstEntry>;
  readonly nextAnchors: ReadonlyArray<QuotaSnapshotEvent>;
  readonly remainingTurns: ReadonlyArray<TokenTurnEvent>;
}

interface DominantMetadata {
  readonly model: string;
  readonly reasoningEffort: ReasoningEffort;
  readonly cliVersion: string;
}

export interface AggregatedTurnTotals {
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly turnCount: number;
}

interface WindowTurnAccumulation {
  readonly nextIndex: number;
  readonly totals: AggregatedTurnTotals;
  readonly meta: DominantMetadata;
}

const MAX_PENDING_TURN_AGE_MS = 48 * 60 * 60 * 1000;

export function sumTurns(turns: ReadonlyArray<TokenTurnEvent>): AggregatedTurnTotals {
  let inputTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let turnCount = 0;

  for (const t of turns) {
    inputTokens += t.input_tokens;
    cachedTokens += t.cached_tokens;
    cacheWriteTokens += t.cache_write_tokens;
    outputTokens += t.output_tokens;
    reasoningTokens += t.reasoning_tokens;
    turnCount += t.turns;
  }
  return { inputTokens, cachedTokens, cacheWriteTokens, outputTokens, reasoningTokens, turnCount };
}

function accumulateWindowTurns(
  sortedTurns: ReadonlyArray<TokenTurnEvent>,
  startIndex: number,
  anchorTsMs: number,
  endTsMs: number,
  fallbackModel: string,
  fallbackCliVersion: string,
): WindowTurnAccumulation {
  let idx = startIndex;
  while (idx < sortedTurns.length && (sortedTurns[idx]?.timestamp_ms ?? 0) <= anchorTsMs) {
    idx += 1;
  }

  let inputTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let turnCount = 0;
  let bestWeight = -1;
  let reasoningEffort: ReasoningEffort = "unknown";
  let cliVersion = fallbackCliVersion;
  const modelWeights = new Map<string, number>();

  while (idx < sortedTurns.length) {
    const t = sortedTurns[idx];
    if (t === undefined || t.timestamp_ms > endTsMs) break;
    inputTokens += t.input_tokens;
    cachedTokens += t.cached_tokens;
    cacheWriteTokens += t.cache_write_tokens;
    outputTokens += t.output_tokens;
    reasoningTokens += t.reasoning_tokens;
    turnCount += t.turns;

    const w = t.input_tokens + t.cached_tokens + t.cache_write_tokens + t.output_tokens + t.reasoning_tokens;
    const nextW = (modelWeights.get(t.model) ?? 0) + w;
    modelWeights.set(t.model, nextW);
    if (nextW > bestWeight) {
      bestWeight = nextW;
      reasoningEffort = t.reasoning_effort;
      cliVersion = t.cli_version;
    }
    idx += 1;
  }

  return {
    nextIndex: idx,
    totals: { inputTokens, cachedTokens, cacheWriteTokens, outputTokens, reasoningTokens, turnCount },
    // A single quota delta cannot be attributed to individual models.
    meta: {
      model: modelWeights.size > 1 ? "mixed" : modelWeights.keys().next().value ?? fallbackModel,
      reasoningEffort,
      cliVersion,
    },
  };
}

function buildSinglePayload(params: {
  readonly provider: Provider;
  readonly planTier: PlanTier;
  readonly windowType: WindowType;
  readonly machineId: string;
  readonly anchor: QuotaSnapshotEvent;
  readonly current: QuotaSnapshotEvent;
  readonly deltaPct: number;
  readonly totals: AggregatedTurnTotals;
  readonly meta: DominantMetadata;
}): TelemetryPayload {
  const base: TelemetryPayload = {
    schema_version: 1,
    provider: params.provider,
    plan_tier: params.planTier,
    model: params.meta.model,
    reasoning_effort: params.meta.reasoningEffort,
    cli_version: params.meta.cliVersion,
    window_type: params.windowType,
    window_resets_at_bucket: floorToUtcHourIso(new Date(params.current.resets_at_iso)),
    bucket_utc: floorToUtcHourIso(new Date(params.current.timestamp_ms)),
    start_ts: params.anchor.timestamp_iso,
    end_ts: params.current.timestamp_iso,
    machine_id: params.machineId,
    delta_pct: params.deltaPct,
    delta_input_tokens: params.totals.inputTokens,
    delta_cached_tokens: params.totals.cachedTokens,
    delta_output_tokens: params.totals.outputTokens,
    delta_reasoning_tokens: params.totals.reasoningTokens,
    turns: params.totals.turnCount,
  };
  const withCacheWrite = params.totals.cacheWriteTokens > 0
    ? { ...base, delta_cache_write_tokens: params.totals.cacheWriteTokens }
    : base;
  const tag = intervalAccountTag(params.anchor, params.current);
  return tag === undefined ? withCacheWrite : { ...withCacheWrite, account_tag: tag };
}

/**
 * Both readings of a report come from one account, so they carry the same tag, or the
 * anchor has none (for example a reading from a source that cannot derive one).
 * Conflicting tags send none.
 */
export function intervalAccountTag(start: QuotaSnapshotEvent, end: QuotaSnapshotEvent): string | undefined {
  if (start.account_tag !== undefined && end.account_tag !== undefined && start.account_tag !== end.account_tag) {
    return undefined;
  }
  return end.account_tag ?? start.account_tag;
}

interface WindowBuildResult {
  readonly emitted: ReadonlyArray<BuiltBurstEntry>;
  readonly anchor: QuotaSnapshotEvent | null;
}

export function intervalPlan(
  provider: Provider,
  override: PlanTier | undefined,
  start: QuotaSnapshotEvent,
  end: QuotaSnapshotEvent,
): PlanTier | undefined {
  if (!override && start.detected_plan_tier !== end.detected_plan_tier) return undefined;
  const tier = override ?? end.detected_plan_tier;
  return tier && isPlanTierForProvider(provider, tier) ? tier : undefined;
}

function sameReset(a: QuotaSnapshotEvent, b: QuotaSnapshotEvent) {
  if (a.resets_at_iso === b.resets_at_iso) return true;
  if (b.provider !== "codex") return false;
  const start = Date.parse(a.resets_at_iso);
  const end = Date.parse(b.resets_at_iso);
  return Math.min(start, end) > b.timestamp_ms && Math.abs(start - end) <= 1000;
}

function buildBurstsForWindow(
  options: BurstBuildOptions,
  windowType: WindowType,
  snapshots: Array<QuotaSnapshotEvent>,
  sortedTurns: ReadonlyArray<TokenTurnEvent>,
  seenKeys: Set<string>,
): WindowBuildResult {
  snapshots.sort((a, b) => a.timestamp_ms - b.timestamp_ms);
  const first = snapshots[0];
  if (first === undefined) return { emitted: [], anchor: null };
  if (snapshots.length < 2) return { emitted: [], anchor: first };

  const minDelta =
    windowType === "5h"
      ? (options.minDelta5h ?? minReportDelta(options.provider, "5h"))
      : (options.minDelta7d ?? minReportDelta(options.provider, "7d"));
  const emitted: Array<BuiltBurstEntry> = [];
  let anchor = first;
  let turnIdx = 0;

  for (let i = 1; i < snapshots.length; i++) {
    const current = snapshots[i];
    if (current === undefined) continue;

    const planTier = intervalPlan(options.provider, options.planTier, anchor, current);
    // Reset crossing, idle gap (>3h), rolling decay (E_i > 0), or saturation (>=100%) breaks the anchor.
    if (
      !planTier ||
      !sameReset(anchor, current) ||
      current.timestamp_ms - anchor.timestamp_ms > MAX_BURST_SPAN_MS ||
      current.used_percent < anchor.used_percent ||
      current.used_percent >= 100
    ) {
      anchor = current;
      continue;
    }

    const deltaPct = Number((current.used_percent - anchor.used_percent).toFixed(4));
    if (deltaPct < minDelta) continue;

    const acc = accumulateWindowTurns(
      sortedTurns,
      turnIdx,
      anchor.timestamp_ms,
      current.timestamp_ms,
      current.model ?? anchor.model ?? "unknown",
      current.cli_version ?? anchor.cli_version ?? "unknown",
    );
    turnIdx = acc.nextIndex;

    const burstKey = `${options.provider}:${windowType}:${anchor.timestamp_iso}:${current.timestamp_iso}`;
    if (!seenKeys.has(burstKey)) {
      seenKeys.add(burstKey);
      emitted.push({
        key: burstKey,
        payload: buildSinglePayload({
          provider: options.provider,
          planTier,
          windowType,
          machineId: options.machineId,
          anchor,
          current,
          deltaPct,
          totals: acc.totals,
          meta: acc.meta,
        }),
      });
    }
    anchor = current;
  }

  return { emitted, anchor };
}

/**
 * Segment contiguous settled quota intervals and return both emitted bursts and
 * unresolved carryover state (latest anchor per window + unconsumed turns) so
 * incremental 15-minute wakeups never drop multi-wakeup intervals or tokens.
 */
export function buildSettledBurstsWithCarryover(options: BurstBuildOptions): BurstCarryoverResult {
  const sortedTurns = [...options.turns].sort((a, b) => a.timestamp_ms - b.timestamp_ms);
  const byWindow = new Map<WindowType, Array<QuotaSnapshotEvent>>();

  for (const q of options.quotas) {
    const list = byWindow.get(q.window_type);
    if (list !== undefined) list.push(q);
    else byWindow.set(q.window_type, [q]);
  }

  const emitted: Array<BuiltBurstEntry> = [];
  const nextAnchors: Array<QuotaSnapshotEvent> = [];
  const seenKeys = new Set<string>(options.emittedKeys ?? []);

  for (const [windowType, snapshots] of byWindow.entries()) {
    const res = buildBurstsForWindow(options, windowType, snapshots, sortedTurns, seenKeys);
    for (const entry of res.emitted) emitted.push(entry);
    if (res.anchor !== null) nextAnchors.push(res.anchor);
  }

  // Retain unconsumed turns newer than the oldest unresolved window anchor (bounded to 48h).
  const latestEventMs = Math.max(
    nextAnchors.reduce((acc, a) => Math.max(acc, a.timestamp_ms), 0),
    sortedTurns[sortedTurns.length - 1]?.timestamp_ms ?? 0,
  );
  const retentionFloor = latestEventMs > 0 ? latestEventMs - MAX_PENDING_TURN_AGE_MS : 0;
  const oldestAnchorMs =
    nextAnchors.length > 0
      ? nextAnchors.reduce((acc, a) => Math.min(acc, a.timestamp_ms), Number.POSITIVE_INFINITY)
      : retentionFloor;
  const keepAfterMs = Math.max(retentionFloor, oldestAnchorMs);
  const remainingTurns = sortedTurns.filter((t) => t.timestamp_ms > keepAfterMs);

  return { bursts: emitted, nextAnchors, remainingTurns };
}

export function buildSettledBursts(options: BurstBuildOptions): ReadonlyArray<BuiltBurstEntry> {
  return buildSettledBurstsWithCarryover(options).bursts;
}
