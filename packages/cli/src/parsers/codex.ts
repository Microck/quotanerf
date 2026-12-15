import { Option, Schema } from "effect";
import { formatUtcIso, type PlanTier, type WindowType } from "@quotanerf/shared";
import type { FileCursor } from "../config.ts";
import {
  normalizeCliVersion,
  normalizeModelId,
  normalizeReasoningEffort,
  readAppendedBytes,
  unixSecondsToIsoUtc,
  walkMatchingFiles,
  type ProviderScanResult,
  type QuotaSnapshotEvent,
  type TokenTurnEvent,
} from "./types.ts";

const CodexTokenUsage = Schema.Struct({
  input_tokens: Schema.optionalKey(Schema.Finite),
  cached_input_tokens: Schema.optionalKey(Schema.Finite),
  output_tokens: Schema.optionalKey(Schema.Finite),
  reasoning_output_tokens: Schema.optionalKey(Schema.Finite),
  total_tokens: Schema.optionalKey(Schema.Finite),
});

const CodexRateWindow = Schema.Struct({
  used_percent: Schema.Finite,
  window_minutes: Schema.Finite,
  resets_at: Schema.Finite,
});

const CodexRateLimits = Schema.Struct({
  primary: Schema.optionalKey(Schema.NullOr(CodexRateWindow)),
  secondary: Schema.optionalKey(Schema.NullOr(CodexRateWindow)),
  plan_type: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const CodexTokenInfo = Schema.Struct({
  last_token_usage: Schema.optionalKey(Schema.NullOr(CodexTokenUsage)),
  total_token_usage: Schema.optionalKey(Schema.NullOr(CodexTokenUsage)),
});

const CodexPayload = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  cli_version: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  collaboration_mode: Schema.optionalKey(
    Schema.Struct({
      settings: Schema.optionalKey(
        Schema.Struct({
          model: Schema.optionalKey(Schema.NullOr(Schema.String)),
          reasoning_effort: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
  info: Schema.optionalKey(Schema.NullOr(CodexTokenInfo)),
  rate_limits: Schema.optionalKey(Schema.NullOr(CodexRateLimits)),
});

const CodexLine = Schema.Struct({
  timestamp: Schema.optionalKey(Schema.String),
  type: Schema.String,
  payload: Schema.optionalKey(CodexPayload),
});

const CodexLineJson = Schema.fromJsonString(CodexLine);

function mapCodexPlanType(raw: string | null | undefined): PlanTier | undefined {
  if (raw === null || raw === undefined) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower.includes("pro")) return "pro_200";
  if (lower.includes("team") || lower.includes("business") || lower.includes("enterprise")) {
    return "team";
  }
  if (lower.includes("plus")) return "plus_20";
  return undefined;
}

/**
 * Identify 5h vs 7d windows strictly by window_minutes, never by primary/secondary
 * position (Codex Pro accounts report 7d in primary).
 */
function classifyWindowMinutes(windowMinutes: number): WindowType | null {
  if (windowMinutes > 0 && windowMinutes <= 360) return "5h";
  if (windowMinutes >= 1440) return "7d";
  return null;
}

interface MutableCodexFileState {
  cliVersion: string;
  model: string;
  effort: string;
  lastTotalInput: number;
  lastTotalCached: number;
  lastTotalOutput: number;
  lastTotalReasoning: number;
}

function extractTurnFromInfo(
  info: typeof CodexTokenInfo.Type,
  fileState: MutableCodexFileState,
  timestampIso: string,
  timestampMs: number,
): TokenTurnEvent | null {
  let rawInput = 0;
  let cached = 0;
  let rawOutput = 0;
  let reasoning = 0;

  const last = info.last_token_usage;
  const total = info.total_token_usage;

  if (last !== null && last !== undefined) {
    rawInput = Math.max(0, Math.round(last.input_tokens ?? 0));
    cached = Math.max(0, Math.round(last.cached_input_tokens ?? 0));
    rawOutput = Math.max(0, Math.round(last.output_tokens ?? 0));
    reasoning = Math.max(0, Math.round(last.reasoning_output_tokens ?? 0));
  } else if (total !== null && total !== undefined) {
    const tIn = Math.max(0, Math.round(total.input_tokens ?? 0));
    const tCached = Math.max(0, Math.round(total.cached_input_tokens ?? 0));
    const tOut = Math.max(0, Math.round(total.output_tokens ?? 0));
    const tReason = Math.max(0, Math.round(total.reasoning_output_tokens ?? 0));
    rawInput = Math.max(0, tIn - fileState.lastTotalInput);
    cached = Math.max(0, tCached - fileState.lastTotalCached);
    rawOutput = Math.max(0, tOut - fileState.lastTotalOutput);
    reasoning = Math.max(0, tReason - fileState.lastTotalReasoning);
    fileState.lastTotalInput = tIn;
    fileState.lastTotalCached = tCached;
    fileState.lastTotalOutput = tOut;
    fileState.lastTotalReasoning = tReason;
  }

  // Codex reports input_tokens inclusive of cached_input_tokens and output_tokens
  // inclusive of reasoning_output_tokens; convert to mutually exclusive counts.
  const uncachedInput = Math.max(0, rawInput - cached);
  const nonReasoningOutput = Math.max(0, rawOutput - reasoning);
  if (uncachedInput + cached + nonReasoningOutput + reasoning <= 0) {
    return null;
  }

  return {
    provider: "codex",
    timestamp_ms: timestampMs,
    timestamp_iso: timestampIso,
    model: normalizeModelId(fileState.model, "gpt-5.3-codex"),
    reasoning_effort: normalizeReasoningEffort(fileState.effort),
    cli_version: normalizeCliVersion(fileState.cliVersion),
    input_tokens: uncachedInput,
    cached_tokens: cached,
    cache_write_tokens: 0,
    output_tokens: nonReasoningOutput,
    reasoning_tokens: reasoning,
    turns: 1,
  };
}

function appendRateSnapshots(
  rateLimits: typeof CodexRateLimits.Type,
  fileState: MutableCodexFileState,
  timestampIso: string,
  timestampMs: number,
  quotas: Array<QuotaSnapshotEvent>,
): PlanTier | undefined {
  const tier = mapCodexPlanType(rateLimits.plan_type);
  const windows = [rateLimits.primary, rateLimits.secondary];
  for (const win of windows) {
    if (win === null || win === undefined) continue;
    const windowType = classifyWindowMinutes(win.window_minutes);
    if (windowType === null || win.resets_at <= 0) continue;
    quotas.push({
      provider: "codex",
      timestamp_ms: timestampMs,
      timestamp_iso: timestampIso,
      window_type: windowType,
      used_percent: Math.min(100, Math.max(0, Number(win.used_percent.toFixed(4)))),
      resets_at_iso: unixSecondsToIsoUtc(win.resets_at),
      detected_plan_tier: tier,
      model: normalizeModelId(fileState.model, "gpt-5.3-codex"),
      cli_version: normalizeCliVersion(fileState.cliVersion),
    });
  }
  return tier;
}

export interface CodexScanOptions {
  readonly sessionsDir: string;
  readonly cursors: Map<string, FileCursor>;
  readonly ignoreCursors?: boolean;
}

function applyCodexTurnContext(
  payload: typeof CodexPayload.Type,
  fileState: MutableCodexFileState,
): void {
  const settings = payload.collaboration_mode?.settings;
  const nextModel = payload.model ?? settings?.model ?? undefined;
  if (nextModel !== undefined) fileState.model = nextModel;
  const nextEffort = payload.effort ?? settings?.reasoning_effort ?? undefined;
  if (nextEffort !== undefined) fileState.effort = nextEffort;
}

function processCodexLine(
  line: string,
  fileState: MutableCodexFileState,
  turns: Array<TokenTurnEvent>,
  quotas: Array<QuotaSnapshotEvent>,
): PlanTier | undefined {
  // Fast substring pre-filter skips large prompt/tool-result JSONL lines before parsing.
  if (
    !line.includes("token_count") &&
    !line.includes("turn_context") &&
    !line.includes("session_meta")
  ) {
    return undefined;
  }

  const decoded = Schema.decodeUnknownOption(CodexLineJson)(line);
  if (Option.isNone(decoded)) return undefined;

  const record = decoded.value;
  const payload = record.payload;
  if (payload === undefined) return undefined;

  if (record.type === "session_meta") {
    if (fileState.cliVersion === "unknown" && payload.cli_version !== undefined) {
      fileState.cliVersion = payload.cli_version;
    }
    return undefined;
  }

  if (record.type === "turn_context") {
    applyCodexTurnContext(payload, fileState);
    return undefined;
  }

  if (record.type !== "event_msg" || payload.type !== "token_count" || record.timestamp === undefined) {
    return undefined;
  }

  const tsMs = Date.parse(record.timestamp);
  if (Number.isNaN(tsMs)) return undefined;
  const tsIso = formatUtcIso(new Date(tsMs));

  if (payload.info !== null && payload.info !== undefined) {
    const turn = extractTurnFromInfo(payload.info, fileState, tsIso, tsMs);
    if (turn !== null) turns.push(turn);
  }
  if (payload.rate_limits !== null && payload.rate_limits !== undefined) {
    return appendRateSnapshots(payload.rate_limits, fileState, tsIso, tsMs, quotas);
  }
  return undefined;
}

function initialCodexFileState(prev: FileCursor | undefined): MutableCodexFileState {
  return {
    cliVersion: prev?.cli_version ?? "unknown",
    model: prev?.model ?? "gpt-5.3-codex",
    effort: prev?.reasoning_effort ?? "unknown",
    lastTotalInput: prev?.last_total_input ?? 0,
    lastTotalCached: prev?.last_total_cached ?? 0,
    lastTotalOutput: prev?.last_total_output ?? 0,
    lastTotalReasoning: prev?.last_total_reasoning ?? 0,
  };
}

export async function scanCodexLogs(options: CodexScanOptions): Promise<ProviderScanResult> {
  const files = await walkMatchingFiles(
    options.sessionsDir,
    (_full, name) => name.startsWith("rollout-") && name.endsWith(".jsonl"),
  );

  const turns: Array<TokenTurnEvent> = [];
  const quotas: Array<QuotaSnapshotEvent> = [];
  let detectedPlanTier: PlanTier | undefined;
  let totalBytes = 0;

  for (const filePath of files) {
    const prev = options.ignoreCursors === true ? undefined : options.cursors.get(filePath);
    const { text, bytesRead, nextOffset, fileSize } = await readAppendedBytes(filePath, prev?.offset ?? 0);
    if (bytesRead === 0) continue;
    totalBytes += bytesRead;
    const fileState = initialCodexFileState(prev);

    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      const foundTier = processCodexLine(line, fileState, turns, quotas);
      if (foundTier !== undefined) detectedPlanTier = foundTier;
    }

    if (options.ignoreCursors !== true) {
      options.cursors.set(filePath, {
        path: filePath,
        offset: nextOffset,
        inode_size: fileSize,
        cli_version: fileState.cliVersion,
        model: fileState.model,
        reasoning_effort: fileState.effort,
        last_total_input: fileState.lastTotalInput,
        last_total_cached: fileState.lastTotalCached,
        last_total_output: fileState.lastTotalOutput,
        last_total_reasoning: fileState.lastTotalReasoning,
      });
    }
  }

  return {
    provider: "codex",
    turns,
    quotas,
    detectedPlanTier,
    filesScanned: files.length,
    bytesRead: totalBytes,
  };
}
