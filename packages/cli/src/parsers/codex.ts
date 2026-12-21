import { Option, Schema } from "effect";
import { open, stat } from "node:fs/promises";
import { formatUtcIso, type PlanTier, type WindowType } from "@quotanerf/shared";
import { accountTag } from "../account-tag.ts";
import type { FileCursor } from "../config.ts";
import { assertPathNotCredential } from "../paths.ts";
import {
  normalizeCliVersion,
  normalizeModelId,
  normalizeReasoningEffort,
  scanAppendedLines,
  STREAM_CHUNK_BYTES,
  unixSecondsToIsoUtc,
  walkMatchingFiles,
  type ProviderScanResult,
  type QuotaSnapshotEvent,
  type TokenTurnEvent,
} from "./types.ts";

const BUF_TOKEN_COUNT = Buffer.from("token_count");
const BUF_TURN_CONTEXT = Buffer.from("turn_context");
const BUF_SESSION_META = Buffer.from("session_meta");

function isRelevantCodexLineBytes(lineBytes: Buffer): boolean {
  return (
    lineBytes.includes(BUF_TOKEN_COUNT) ||
    lineBytes.includes(BUF_TURN_CONTEXT) ||
    lineBytes.includes(BUF_SESSION_META)
  );
}

const CodexTokenUsage = Schema.Struct({
  input_tokens: Schema.optionalKey(Schema.Finite),
  cached_input_tokens: Schema.optionalKey(Schema.Finite),
  cache_read_input_tokens: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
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
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  last_token_usage: Schema.optionalKey(Schema.NullOr(CodexTokenUsage)),
  total_token_usage: Schema.optionalKey(Schema.NullOr(CodexTokenUsage)),
});

const CodexPayload = Schema.Struct({
  model_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  type: Schema.optionalKey(Schema.String),
  cli_version: Schema.optionalKey(Schema.String),
  creator_user_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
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

export function mapCodexPlanType(raw: string | null | undefined): PlanTier | undefined {
  switch (raw?.trim().toLowerCase()) {
    case "pro_lite":
    case "pro-lite":
    case "pro lite":
    case "prolite":
    case "self_serve_business_prolite":
    case "business_prolite": return "pro_100";
    case "pro_500":
    case "pro-500":
    case "pro 500":
    case "pro500":
    case "pro_max":
    case "promax": return "pro_500";
    case "pro":
    case "self_serve_business_pro": return "pro_200";
    case "team":
    case "business":
    case "self_serve_business": return "plus_20";
    case "plus": return "plus_20";
    default: return undefined;
  }
}

/**
 * Identify 5h vs 7d windows strictly by window_minutes, never by primary/secondary
 * position (Codex Pro accounts report 7d in primary).
 */
export function classifyWindowMinutes(windowMinutes: number): WindowType | null {
  if (windowMinutes > 0 && windowMinutes <= 360) return "5h";
  if (windowMinutes >= 1440) return "7d";
  return null;
}

interface MutableCodexFileState {
  cliVersion: string;
  normalizedCliVersion: string;
  model: string;
  normalizedModel: string;
  effort: string;
  normalizedEffort: ReturnType<typeof normalizeReasoningEffort>;
  lastTotalInput: number;
  lastTotalCached: number;
  lastTotalOutput: number;
  lastTotalReasoning: number;
  // Held in memory for this scan only. Only the derived account tag is stored or sent.
  userId: string | undefined;
  accountTag: string | undefined;
  accountTagResetMs: number;
}

interface RawTokenCounts {
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly reasoning: number;
}

function readTokenCounts(usage: typeof CodexTokenUsage.Type): RawTokenCounts {
  return {
    input: Math.max(0, Math.round(usage.input_tokens ?? 0)),
    cached: Math.max(0, Math.round(usage.cached_input_tokens ?? usage.cache_read_input_tokens ?? 0)),
    output: Math.max(0, Math.round(usage.output_tokens ?? 0)),
    reasoning: Math.max(0, Math.round(usage.reasoning_output_tokens ?? 0)),
  };
}

function isUnchangedCumulativeTotal(total: RawTokenCounts, fileState: MutableCodexFileState): boolean {
  const hasPrior = fileState.lastTotalInput > 0 || fileState.lastTotalOutput > 0;
  return (
    hasPrior &&
    total.input === fileState.lastTotalInput &&
    total.cached === fileState.lastTotalCached &&
    total.output === fileState.lastTotalOutput &&
    total.reasoning === fileState.lastTotalReasoning
  );
}

function advanceCumulativeWatermarks(total: RawTokenCounts, fileState: MutableCodexFileState): void {
  fileState.lastTotalInput = Math.max(fileState.lastTotalInput, total.input);
  fileState.lastTotalCached = Math.max(fileState.lastTotalCached, total.cached);
  fileState.lastTotalOutput = Math.max(fileState.lastTotalOutput, total.output);
  fileState.lastTotalReasoning = Math.max(fileState.lastTotalReasoning, total.reasoning);
}

function resolveRawDelta(
  info: typeof CodexTokenInfo.Type,
  fileState: MutableCodexFileState,
): RawTokenCounts | null {
  const totalCounts =
    info.total_token_usage !== null && info.total_token_usage !== undefined
      ? readTokenCounts(info.total_token_usage)
      : null;

  let delta: RawTokenCounts | null = null;
  if (info.last_token_usage !== null && info.last_token_usage !== undefined) {
    if (totalCounts !== null && isUnchangedCumulativeTotal(totalCounts, fileState)) {
      return null;
    }
    delta = readTokenCounts(info.last_token_usage);
  } else if (totalCounts !== null) {
    delta = {
      input: Math.max(0, totalCounts.input - fileState.lastTotalInput),
      cached: Math.max(0, totalCounts.cached - fileState.lastTotalCached),
      output: Math.max(0, totalCounts.output - fileState.lastTotalOutput),
      reasoning: Math.max(0, totalCounts.reasoning - fileState.lastTotalReasoning),
    };
  }

  // Always update cumulative watermarks when total_token_usage is present so a
  // subsequent total-only line never recounts tokens already emitted via last_token_usage.
  if (totalCounts !== null) {
    advanceCumulativeWatermarks(totalCounts, fileState);
  }
  return delta;
}

function extractTurnFromInfo(
  payload: typeof CodexPayload.Type,
  info: typeof CodexTokenInfo.Type,
  fileState: MutableCodexFileState,
  timestampIso: string,
  timestampMs: number,
): TokenTurnEvent | null {
  const delta = resolveRawDelta(info, fileState);
  if (delta === null) return null;

  // Codex reports input_tokens inclusive of cached_input_tokens and output_tokens
  // inclusive of reasoning_output_tokens; convert to mutually exclusive counts.
  const uncachedInput = Math.max(0, delta.input - delta.cached);
  const nonReasoningOutput = Math.max(0, delta.output - delta.reasoning);
  const cached = Math.min(delta.cached, delta.input);
  const reasoning = Math.min(delta.reasoning, delta.output);
  const eventModel = info.model ?? info.model_name ?? payload.model ?? payload.model_name;
  if (uncachedInput + cached + nonReasoningOutput + reasoning <= 0) {
    return null;
  }

  return {
    provider: "codex",
    timestamp_ms: timestampMs,
    timestamp_iso: timestampIso,
    model: eventModel == null ? fileState.normalizedModel : normalizeModelId(eventModel),
    reasoning_effort: fileState.normalizedEffort,
    cli_version: fileState.normalizedCliVersion,
    input_tokens: uncachedInput,
    cached_tokens: cached,
    cache_write_tokens: 0,
    output_tokens: nonReasoningOutput,
    reasoning_tokens: reasoning,
    turns: 1,
  };
}

function activeCodexTag(fileState: MutableCodexFileState, timestampMs: number): string | undefined {
  if (fileState.accountTag && timestampMs < fileState.accountTagResetMs) return fileState.accountTag;
  return undefined;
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
  // Every reading of this event, 5h included, is tagged with the weekly reset.
  const weekly = windows.find(win => win != null && win.resets_at > 0 && classifyWindowMinutes(win.window_minutes) === "7d");
  let tag: string | undefined;
  if (weekly != null) {
    tag = accountTag("codex", unixSecondsToIsoUtc(weekly.resets_at), [fileState.userId]);
    fileState.accountTag = tag;
    fileState.accountTagResetMs = tag ? Math.round(weekly.resets_at * 1000) : 0;
  } else {
    tag = activeCodexTag(fileState, timestampMs);
  }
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
      model: fileState.normalizedModel,
      cli_version: fileState.normalizedCliVersion,
      account_tag: tag,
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
  const nextModel = payload.model ?? payload.model_name ?? settings?.model ?? undefined;
  if (nextModel !== undefined) {
    fileState.model = nextModel;
    fileState.normalizedModel = normalizeModelId(nextModel);
  }
  const nextEffort = payload.effort ?? settings?.reasoning_effort ?? undefined;
  if (nextEffort !== undefined) {
    fileState.effort = nextEffort;
    fileState.normalizedEffort = normalizeReasoningEffort(nextEffort);
  }
}

function processCodexLine(
  line: string,
  fileState: MutableCodexFileState,
  turns: Array<TokenTurnEvent>,
  quotas: Array<QuotaSnapshotEvent>,
): PlanTier | undefined {
  const decoded = Schema.decodeUnknownOption(CodexLineJson)(line);
  if (Option.isNone(decoded)) return undefined;

  const record = decoded.value;
  const payload = record.payload;
  if (payload === undefined) return undefined;

  if (record.type === "session_meta") {
    if (fileState.cliVersion === "unknown" && payload.cli_version !== undefined) {
      fileState.cliVersion = payload.cli_version;
      fileState.normalizedCliVersion = normalizeCliVersion(payload.cli_version);
    }
    if (payload.creator_user_id) fileState.userId = payload.creator_user_id;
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

  const before = quotas.length;
  const tier = payload.rate_limits == null ? undefined : appendRateSnapshots(payload.rate_limits, fileState, tsIso, tsMs, quotas);
  const tag = quotas.length > before ? quotas[before]?.account_tag : activeCodexTag(fileState, tsMs);
  if (payload.info !== null && payload.info !== undefined) {
    const turn = extractTurnFromInfo(payload, payload.info, fileState, tsIso, tsMs);
    if (turn !== null) turns.push(tag ? { ...turn, account_tag: tag } : turn);
  }
  return tier;
}

function initialCodexFileState(prev: FileCursor | undefined): MutableCodexFileState {
  const cliVersion = prev?.cli_version ?? "unknown";
  const model = prev?.model ?? "unknown";
  const effort = prev?.reasoning_effort ?? "unknown";
  return {
    cliVersion,
    normalizedCliVersion: normalizeCliVersion(cliVersion),
    model,
    normalizedModel: normalizeModelId(model),
    effort,
    normalizedEffort: normalizeReasoningEffort(effort),
    lastTotalInput: prev?.last_total_input ?? 0,
    lastTotalCached: prev?.last_total_cached ?? 0,
    lastTotalOutput: prev?.last_total_output ?? 0,
    lastTotalReasoning: prev?.last_total_reasoning ?? 0,
    userId: undefined,
    accountTag: prev?.account_tag,
    accountTagResetMs: prev?.account_tag_reset_ms ?? 0,
  };
}

const MAX_SESSION_META_BYTES = 1024 * 1024;

/**
 * session_meta is the first line of a rollout file, so a scan that resumes past it
 * reads it again instead of storing the user ID in the cursor.
 */
async function readSessionMetaUserId(filePath: string): Promise<string | undefined> {
  assertPathNotCredential(filePath);
  const handle = await open(filePath, "r");
  const parts: Array<Buffer> = [];
  try {
    for (let offset = 0; offset < MAX_SESSION_META_BYTES; offset += STREAM_CHUNK_BYTES) {
      const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      const end = chunk.subarray(0, bytesRead).indexOf(0x0a);
      parts.push(chunk.subarray(0, end === -1 ? bytesRead : end));
      if (end !== -1) break;
      if (bytesRead < chunk.length) return undefined;
    }
  } finally {
    await handle.close();
  }
  const decoded = Schema.decodeUnknownOption(CodexLineJson)(Buffer.concat(parts).toString("utf8").trim());
  if (Option.isNone(decoded) || decoded.value.type !== "session_meta") return undefined;
  return decoded.value.payload?.creator_user_id ?? undefined;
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
  const chunkBuffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);

  for (const filePath of files) {
    const prev = options.ignoreCursors === true ? undefined : options.cursors.get(filePath);
    const fileState = initialCodexFileState(prev);
    if ((prev?.offset ?? 0) > 0) {
      const fileSize = (await stat(filePath).catch(() => undefined))?.size ?? 0;
      if (fileSize > (prev?.offset ?? 0)) {
        fileState.userId = await readSessionMetaUserId(filePath).catch(() => undefined);
      } else if (fileSize < (prev?.offset ?? 0)) {
        fileState.lastTotalInput = 0;
        fileState.lastTotalCached = 0;
        fileState.lastTotalOutput = 0;
        fileState.lastTotalReasoning = 0;
        fileState.accountTag = undefined;
        fileState.accountTagResetMs = 0;
      }
    }
    const { bytesRead, nextOffset, fileSize } = await scanAppendedLines({
      filePath,
      previousOffset: prev?.offset ?? 0,
      chunkBuffer,
      shouldDecodeLine: isRelevantCodexLineBytes,
      onLine: (line) => {
        const foundTier = processCodexLine(line, fileState, turns, quotas);
        if (foundTier !== undefined) detectedPlanTier = foundTier;
      },
    });
    if (bytesRead === 0) continue;
    totalBytes += bytesRead;

    if (options.ignoreCursors !== true) {
      const baseCursor: FileCursor = {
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
      };
      const cursor: FileCursor = fileState.accountTag && fileState.accountTagResetMs > 0
        ? { ...baseCursor, account_tag: fileState.accountTag, account_tag_reset_ms: fileState.accountTagResetMs }
        : baseCursor;
      options.cursors.set(filePath, cursor);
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
