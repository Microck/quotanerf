import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import { formatUtcIso } from "@quotanerf/shared";
import type { ClaudeMessageWatermark, FileCursor } from "../config.ts";
import { assertPathNotCredential } from "../paths.ts";
import {
  normalizeCliVersion,
  normalizeModelId,
  readAppendedBytes,
  readStoredQuotaFile,
  unixSecondsToIsoUtc,
  walkMatchingFiles,
  type ProviderScanResult,
  type TokenTurnEvent,
} from "./types.ts";

const ClaudeUsage = Schema.Struct({
  input_tokens: Schema.optionalKey(Schema.Finite),
  cache_read_input_tokens: Schema.optionalKey(Schema.Finite),
  cache_creation_input_tokens: Schema.optionalKey(Schema.Finite),
  output_tokens: Schema.optionalKey(Schema.Finite),
});

const ClaudeProjectLine = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  timestamp: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(
    Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      model: Schema.optionalKey(Schema.String),
      usage: Schema.optionalKey(ClaudeUsage),
    }),
  ),
});

const ClaudeStatusLineWindow = Schema.Struct({
  used_percentage: Schema.Finite,
  resets_at: Schema.Finite,
});

const ClaudeStatusLineInput = Schema.Struct({
  version: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(
    Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      display_name: Schema.optionalKey(Schema.String),
    }),
  ),
  rate_limits: Schema.optionalKey(
    Schema.Struct({
      five_hour: Schema.optionalKey(Schema.NullOr(ClaudeStatusLineWindow)),
      seven_day: Schema.optionalKey(Schema.NullOr(ClaudeStatusLineWindow)),
    }),
  ),
});

const ClaudeSettings = Schema.Struct({
  statusLine: Schema.optionalKey(
    Schema.Struct({
      type: Schema.optionalKey(Schema.String),
      command: Schema.optionalKey(Schema.String),
      padding: Schema.optionalKey(Schema.Finite),
    }),
  ),
});

const ClaudeProjectLineJson = Schema.fromJsonString(ClaudeProjectLine);
const ClaudeStatusLineJson = Schema.fromJsonString(ClaudeStatusLineInput);
const SettingsRecordJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

/**
 * Parse Claude Code's official statusLine stdin JSON and append only numeric
 * quota percentages and enum metadata to QuotaNerf's local quota log.
 */
export async function recordClaudeStatusLineSnapshot(
  stdinJson: string,
  quotaFilePath: string,
  nowDate?: Date,
): Promise<number> {
  assertPathNotCredential(quotaFilePath);
  const decoded = Schema.decodeUnknownOption(ClaudeStatusLineJson)(stdinJson);
  if (Option.isNone(decoded)) return 0;

  const data = decoded.value;
  const limits = data.rate_limits;
  if (limits === undefined) return 0;

  const ts = formatUtcIso(nowDate ?? new Date());
  const model = normalizeModelId(data.model?.id, "claude-sonnet-4-6");
  const cliVersion = normalizeCliVersion(data.version);
  const lines: Array<string> = [];

  for (const [windowType, win] of [
    ["5h", limits.five_hour],
    ["7d", limits.seven_day],
  ] as const) {
    if (win !== null && win !== undefined && win.resets_at > 0) {
      lines.push(
        JSON.stringify({
          ts,
          window_type: windowType,
          used_percent: Math.min(100, Math.max(0, Number(win.used_percentage.toFixed(4)))),
          resets_at: unixSecondsToIsoUtc(win.resets_at),
          model,
          cli_version: cliVersion,
        }),
      );
    }
  }

  if (lines.length === 0) return 0;
  await mkdir(path.dirname(quotaFilePath), { recursive: true });
  await appendFile(quotaFilePath, lines.join("\n") + "\n", "utf8");
  return lines.length;
}

export interface StatusLineInstallResult {
  readonly installed: boolean;
  readonly previousCommand?: string | undefined;
}

const QUOTANERF_HOOK_MARKER = "quotanerf hook claude-statusline";

/**
 * Add QuotaNerf's lightweight statusLine wrapper to ~/.claude/settings.json while
 * preserving any existing user statusLine command via --chain.
 */
export async function installClaudeStatusLineHook(
  settingsFilePath: string,
): Promise<StatusLineInstallResult> {
  assertPathNotCredential(settingsFilePath);
  let rawText = "{}";
  try {
    rawText = await readFile(settingsFilePath, "utf8");
  } catch {
    rawText = "{}";
  }

  const rawMap = Schema.decodeUnknownOption(SettingsRecordJson)(rawText);
  const baseObj = Option.isSome(rawMap) ? rawMap.value : {};
  const parsedSettings = Schema.decodeUnknownOption(ClaudeSettings)(baseObj);
  const existingCmd = Option.isSome(parsedSettings) ? parsedSettings.value.statusLine?.command : undefined;
  if (existingCmd !== undefined && existingCmd.includes(QUOTANERF_HOOK_MARKER)) {
    return { installed: true, previousCommand: undefined };
  }

  const nextObj = { ...baseObj };
  const escapedPrev = existingCmd !== undefined ? existingCmd.replace(/'/g, "'\\''") : undefined;
  const wrappedCommand =
    escapedPrev !== undefined
      ? `npx --yes quotanerf hook claude-statusline --chain '${escapedPrev}'`
      : "npx --yes quotanerf hook claude-statusline";

  nextObj["statusLine"] = {
    type: "command",
    command: wrappedCommand,
  };

  await mkdir(path.dirname(settingsFilePath), { recursive: true });
  await writeFile(settingsFilePath, JSON.stringify(nextObj, null, 2) + "\n", "utf8");
  return { installed: true, previousCommand: existingCmd };
}

export async function removeClaudeStatusLineHook(
  settingsFilePath: string,
  originalCommand?: string,
): Promise<boolean> {
  assertPathNotCredential(settingsFilePath);
  let rawText: string;
  try {
    rawText = await readFile(settingsFilePath, "utf8");
  } catch {
    return false;
  }

  const rawMap = Schema.decodeUnknownOption(SettingsRecordJson)(rawText);
  if (Option.isNone(rawMap)) return false;

  const parsedSettings = Schema.decodeUnknownOption(ClaudeSettings)(rawMap.value);
  const currentCmd = Option.isSome(parsedSettings) ? parsedSettings.value.statusLine?.command : undefined;
  if (currentCmd === undefined || !currentCmd.includes(QUOTANERF_HOOK_MARKER)) {
    return false;
  }

  const nextObj = { ...rawMap.value };
  if (originalCommand !== undefined && originalCommand.trim().length > 0) {
    nextObj["statusLine"] = { type: "command", command: originalCommand };
  } else {
    delete nextObj["statusLine"];
  }
  await writeFile(settingsFilePath, JSON.stringify(nextObj, null, 2) + "\n", "utf8");
  return true;
}

export interface ClaudeScanOptions {
  readonly projectsDir: string;
  readonly quotaFilePath: string;
  readonly cursors: Map<string, FileCursor>;
  readonly watermarks: Map<string, ClaudeMessageWatermark>;
  readonly ignoreCursors?: boolean;
}

interface PendingMessageSnapshot {
  readonly messageId: string;
  readonly timestampMs: number;
  readonly timestampIso: string;
  readonly model: string;
  readonly cliVersion: string;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
}

function collectClaudeBatchSnapshots(
  text: string,
  filePath: string,
): Map<string, PendingMessageSnapshot> {
  const batchBest = new Map<string, PendingMessageSnapshot>();
  let anonymousIndex = 0;

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0 || !line.includes("assistant") || !line.includes("usage")) continue;
    const decoded = Schema.decodeUnknownOption(ClaudeProjectLineJson)(line);
    if (Option.isNone(decoded)) continue;

    const rec = decoded.value;
    if (rec.type !== "assistant" || rec.message?.usage === undefined || rec.timestamp === undefined) {
      continue;
    }
    const tsMs = Date.parse(rec.timestamp);
    if (Number.isNaN(tsMs)) continue;

    const usage = rec.message.usage;
    const inputTokens = Math.max(0, Math.round(usage.input_tokens ?? 0));
    const cachedTokens = Math.max(0, Math.round(usage.cache_read_input_tokens ?? 0));
    const cacheWriteTokens = Math.max(0, Math.round(usage.cache_creation_input_tokens ?? 0));
    const outputTokens = Math.max(0, Math.round(usage.output_tokens ?? 0));
    if (inputTokens + cachedTokens + cacheWriteTokens + outputTokens <= 0) continue;

    const msgId = rec.message.id ?? `${filePath}#${anonymousIndex++}`;
    const existing = batchBest.get(msgId);
    if (existing === undefined || outputTokens >= existing.outputTokens) {
      batchBest.set(msgId, {
        messageId: msgId,
        timestampMs: tsMs,
        timestampIso: formatUtcIso(new Date(tsMs)),
        model: normalizeModelId(rec.message.model, "claude-sonnet-4-6"),
        cliVersion: normalizeCliVersion(rec.version),
        inputTokens,
        cachedTokens,
        cacheWriteTokens,
        outputTokens,
      });
    }
  }
  return batchBest;
}

function applyClaudeWatermarks(
  batchBest: Map<string, PendingMessageSnapshot>,
  watermarks: Map<string, ClaudeMessageWatermark>,
  ignoreCursors: boolean,
  turns: Array<TokenTurnEvent>,
): void {
  for (const snap of batchBest.values()) {
    const prevMark = ignoreCursors ? undefined : watermarks.get(snap.messageId);
    const deltaInput = Math.max(0, snap.inputTokens - (prevMark?.input_tokens ?? 0));
    const deltaCached = Math.max(0, snap.cachedTokens - (prevMark?.cached_tokens ?? 0));
    const deltaWrite = Math.max(0, snap.cacheWriteTokens - (prevMark?.cache_write_tokens ?? 0));
    const deltaOutput = Math.max(0, snap.outputTokens - (prevMark?.output_tokens ?? 0));

    if (deltaInput + deltaCached + deltaWrite + deltaOutput > 0) {
      turns.push({
        provider: "claude",
        timestamp_ms: snap.timestampMs,
        timestamp_iso: snap.timestampIso,
        model: snap.model,
        reasoning_effort: "unknown",
        cli_version: snap.cliVersion,
        input_tokens: deltaInput,
        cached_tokens: deltaCached,
        cache_write_tokens: deltaWrite,
        output_tokens: deltaOutput,
        reasoning_tokens: 0,
        turns: prevMark === undefined ? 1 : 0,
      });
    }

    if (!ignoreCursors) {
      watermarks.set(snap.messageId, {
        message_id: snap.messageId,
        input_tokens: snap.inputTokens,
        cached_tokens: snap.cachedTokens,
        cache_write_tokens: snap.cacheWriteTokens,
        output_tokens: snap.outputTokens,
      });
    }
  }
}

/**
 * Scan Claude Code project JSONL logs incrementally, deduplicating streaming
 * assistant snapshots sharing the same message.id (keeping the highest output_tokens
 * record per message.id so no turn is double-counted).
 */
export async function scanClaudeLogs(options: ClaudeScanOptions): Promise<ProviderScanResult> {
  const files = await walkMatchingFiles(
    options.projectsDir,
    (_full, name) => name.endsWith(".jsonl"),
  );

  const turns: Array<TokenTurnEvent> = [];
  let totalBytes = 0;
  const ignore = options.ignoreCursors === true;

  for (const filePath of files) {
    const prev = ignore ? undefined : options.cursors.get(filePath);
    const { text, bytesRead, nextOffset, fileSize } = await readAppendedBytes(filePath, prev?.offset ?? 0);
    if (bytesRead === 0) continue;
    totalBytes += bytesRead;

    const batchBest = collectClaudeBatchSnapshots(text, filePath);
    applyClaudeWatermarks(batchBest, options.watermarks, ignore, turns);

    if (!ignore) {
      options.cursors.set(filePath, {
        path: filePath,
        offset: nextOffset,
        inode_size: fileSize,
      });
    }
  }

  const quotas = await readStoredQuotaFile("claude", options.quotaFilePath);
  return {
    provider: "claude",
    turns,
    quotas,
    filesScanned: files.length,
    bytesRead: totalBytes,
  };
}
