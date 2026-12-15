import {
  defaultPlanTierForProvider,
  floorToUtcHourIso,
  REFERENCE_WORKLOADS,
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

const DEFAULT_MIN_DELTA_5H = 5.0;
const DEFAULT_MIN_DELTA_7D = 2.0;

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

interface WindowTurnAccumulation {
  readonly nextIndex: number;
  readonly totals: AggregatedTurnTotals;
  readonly meta: DominantMetadata;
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
  let model = fallbackModel;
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
      model = t.model;
      reasoningEffort = t.reasoning_effort;
      cliVersion = t.cli_version;
    }
    idx += 1;
  }

  return {
    nextIndex: idx,
    totals: { inputTokens, cachedTokens, cacheWriteTokens, outputTokens, reasoningTokens, turnCount },
    meta: { model, reasoningEffort, cliVersion },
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
  return params.totals.cacheWriteTokens > 0
    ? { ...base, delta_cache_write_tokens: params.totals.cacheWriteTokens }
    : base;
}

function buildBurstsForWindow(
  options: BurstBuildOptions,
  windowType: WindowType,
  snapshots: Array<QuotaSnapshotEvent>,
  sortedTurns: ReadonlyArray<TokenTurnEvent>,
  seenKeys: Set<string>,
): ReadonlyArray<BuiltBurstEntry> {
  snapshots.sort((a, b) => a.timestamp_ms - b.timestamp_ms);
  const first = snapshots[0];
  if (snapshots.length < 2 || first === undefined) return [];

  const minDelta =
    windowType === "5h"
      ? (options.minDelta5h ?? DEFAULT_MIN_DELTA_5H)
      : (options.minDelta7d ?? DEFAULT_MIN_DELTA_7D);
  const fallbackModel = REFERENCE_WORKLOADS[options.provider].referenceModel;
  const emitted: Array<BuiltBurstEntry> = [];
  let anchor = first;
  let turnIdx = 0;

  for (let i = 1; i < snapshots.length; i++) {
    const current = snapshots[i];
    if (current === undefined) continue;

    // Reset crossing, rolling decay (E_i > 0), or saturation (>=100%) breaks the anchor.
    if (
      current.resets_at_iso !== anchor.resets_at_iso ||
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
      current.model ?? anchor.model ?? fallbackModel,
      current.cli_version ?? anchor.cli_version ?? "unknown",
    );
    turnIdx = acc.nextIndex;

    const planTier =
      options.planTier ??
      current.detected_plan_tier ??
      anchor.detected_plan_tier ??
      defaultPlanTierForProvider(options.provider);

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

  return emitted;
}

/**
 * Segment contiguous settled quota intervals and aggregate concurrent local sessions
 * across the same provider into strict numbers-only TelemetryPayload bursts.
 */
export function buildSettledBursts(options: BurstBuildOptions): ReadonlyArray<BuiltBurstEntry> {
  const sortedTurns = [...options.turns].sort((a, b) => a.timestamp_ms - b.timestamp_ms);
  const byWindow = new Map<WindowType, Array<QuotaSnapshotEvent>>();

  for (const q of options.quotas) {
    const list = byWindow.get(q.window_type);
    if (list !== undefined) list.push(q);
    else byWindow.set(q.window_type, [q]);
  }

  const emitted: Array<BuiltBurstEntry> = [];
  const seenKeys = new Set<string>(options.emittedKeys ?? []);

  for (const [windowType, snapshots] of byWindow.entries()) {
    for (const entry of buildBurstsForWindow(options, windowType, snapshots, sortedTurns, seenKeys)) {
      emitted.push(entry);
    }
  }
  return emitted;
}
