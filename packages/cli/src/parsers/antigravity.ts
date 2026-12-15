import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Option, Schema } from "effect";
import { formatUtcIso, type WindowType } from "@quotanerf/shared";
import type { FileCursor } from "../config.ts";
import { assertPathNotCredential } from "../paths.ts";
import {
  normalizeCliVersion,
  normalizeModelId,
  readAppendedBytes,
  readStoredQuotaFile,
  walkMatchingFiles,
  type ProviderScanResult,
  type QuotaSnapshotEvent,
  type TokenTurnEvent,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const AgyTranscriptLine = Schema.Struct({
  source: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(Schema.String),
  created_at: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  input_tokens: Schema.optionalKey(Schema.Finite),
  cache_read_tokens: Schema.optionalKey(Schema.Finite),
  output_tokens: Schema.optionalKey(Schema.Finite),
  thinking_tokens: Schema.optionalKey(Schema.Finite),
});

const AgySettings = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
});

const AgyUsageBucket = Schema.Struct({
  id: Schema.String,
  remaining_fraction: Schema.Finite,
  reset_time: Schema.String,
});

const AgyUsageOutput = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  command: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      data: Schema.optionalKey(
        Schema.Struct({
          groups: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                buckets: Schema.optionalKey(Schema.Array(AgyUsageBucket)),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
});

const AgyTranscriptJson = Schema.fromJsonString(AgyTranscriptLine);
const AgySettingsJson = Schema.fromJsonString(AgySettings);
const AgyUsageJson = Schema.fromJsonString(AgyUsageOutput);

function mapAgyBucketWindow(bucketId: string): WindowType | null {
  const lower = bucketId.toLowerCase();
  if (lower === "gemini-5h" || lower.endsWith("-5h")) return "5h";
  if (lower === "gemini-weekly" || lower.endsWith("-weekly") || lower.endsWith("-7d")) return "7d";
  return null;
}

/**
 * Parse the JSON output of `agy usage --json` (v1.5.22+) or `agy -p "/usage" --output-format json`.
 * Ignores unused 100% pools that report epoch 1970-01-01T00:00:00Z.
 */
export function parseAgyUsageOutput(
  jsonText: string,
  observedAtIso: string,
  cliVersion?: string,
): ReadonlyArray<QuotaSnapshotEvent> {
  const decoded = Schema.decodeUnknownOption(AgyUsageJson)(jsonText);
  if (Option.isNone(decoded)) return [];

  const groups = decoded.value.command?.data?.groups ?? [];
  const tsMs = Date.parse(observedAtIso);
  if (Number.isNaN(tsMs)) return [];

  const snapshots: Array<QuotaSnapshotEvent> = [];
  const seenWindow = new Set<WindowType>();

  for (const group of groups) {
    for (const bucket of group.buckets ?? []) {
      const isPrimaryGemini = bucket.id.toLowerCase().startsWith("gemini-");
      const windowType = mapAgyBucketWindow(bucket.id);
      if (windowType === null) continue;
      if (!isPrimaryGemini && seenWindow.has(windowType)) continue;

      const resetMs = Date.parse(bucket.reset_time);
      if (Number.isNaN(resetMs) || resetMs <= 0) continue;

      const usedPercent = Math.min(100, Math.max(0, Number(((1 - bucket.remaining_fraction) * 100).toFixed(4))));
      snapshots.push({
        provider: "antigravity",
        timestamp_ms: tsMs,
        timestamp_iso: observedAtIso,
        window_type: windowType,
        used_percent: usedPercent,
        resets_at_iso: formatUtcIso(new Date(resetMs)),
        cli_version: normalizeCliVersion(cliVersion),
      });
      if (isPrimaryGemini) seenWindow.add(windowType);
    }
  }
  return snapshots;
}

export async function pollAgyUsageCli(
  quotaFilePath: string,
  nowDate?: Date,
): Promise<ReadonlyArray<QuotaSnapshotEvent>> {
  assertPathNotCredential(quotaFilePath);
  const nowIso = formatUtcIso(nowDate ?? new Date());

  const [verRes, usageRes] = await Promise.allSettled([
    execFileAsync("agy", ["--version"], { timeout: 3_000 }),
    execFileAsync("agy", ["usage", "--json"], { timeout: 5_000 }),
  ]);

  const cliVersion =
    verRes.status === "fulfilled" ? normalizeCliVersion(verRes.value.stdout) : "unknown";

  let stdout = "";
  if (usageRes.status === "fulfilled") {
    stdout = usageRes.value.stdout;
  } else {
    try {
      const fallback = await execFileAsync("agy", ["-p", "/usage", "--output-format", "json"], {
        timeout: 8_000,
      });
      stdout = fallback.stdout;
    } catch {
      return [];
    }
  }

  const snapshots = parseAgyUsageOutput(stdout, nowIso, cliVersion);
  if (snapshots.length > 0) {
    await mkdir(path.dirname(quotaFilePath), { recursive: true });
    const lines = snapshots.map((s) =>
      JSON.stringify({
        ts: s.timestamp_iso,
        window_type: s.window_type,
        used_percent: s.used_percent,
        resets_at: s.resets_at_iso,
        cli_version: s.cli_version,
      }),
    );
    await appendFile(quotaFilePath, lines.join("\n") + "\n", "utf8");
  }
  return snapshots;
}

async function readDefaultAgyModel(settingsFilePath: string): Promise<string> {
  assertPathNotCredential(settingsFilePath);
  try {
    const raw = await readFile(settingsFilePath, "utf8");
    const decoded = Schema.decodeUnknownOption(AgySettingsJson)(raw);
    if (Option.isSome(decoded) && decoded.value.model !== undefined) {
      return normalizeModelId(decoded.value.model, "gemini-4-neon");
    }
  } catch {
    // Missing or unreadable settings file falls back to default model enum.
  }
  return "gemini-4-neon";
}

export interface AntigravityScanOptions {
  readonly brainDir: string;
  readonly settingsFilePath: string;
  readonly quotaFilePath: string;
  readonly cursors: Map<string, FileCursor>;
  readonly ignoreCursors?: boolean;
}

function parseAgyTranscriptChunk(
  text: string,
  defaultModel: string,
  turns: Array<TokenTurnEvent>,
): void {
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0 || (!line.includes("PLANNER_RESPONSE") && !line.includes("MODEL"))) {
      continue;
    }
    const decoded = Schema.decodeUnknownOption(AgyTranscriptJson)(line);
    if (Option.isNone(decoded)) continue;

    const step = decoded.value;
    if ((step.type !== "PLANNER_RESPONSE" && step.source !== "MODEL") || step.created_at === undefined) {
      continue;
    }
    const tsMs = Date.parse(step.created_at);
    if (Number.isNaN(tsMs)) continue;

    const inputTokens = Math.max(0, Math.round(step.input_tokens ?? 0));
    const cachedTokens = Math.max(0, Math.round(step.cache_read_tokens ?? 0));
    const rawOutput = Math.max(0, Math.round(step.output_tokens ?? 0));
    const reasoningTokens = Math.max(0, Math.round(step.thinking_tokens ?? 0));
    const nonReasoningOutput = Math.max(0, rawOutput - reasoningTokens);
    if (inputTokens + cachedTokens + nonReasoningOutput + reasoningTokens <= 0) continue;

    turns.push({
      provider: "antigravity",
      timestamp_ms: tsMs,
      timestamp_iso: formatUtcIso(new Date(tsMs)),
      model: normalizeModelId(step.model, defaultModel),
      reasoning_effort: "unknown",
      cli_version: "unknown",
      input_tokens: inputTokens,
      cached_tokens: cachedTokens,
      cache_write_tokens: 0,
      output_tokens: nonReasoningOutput,
      reasoning_tokens: reasoningTokens,
      turns: 1,
    });
  }
}

/**
 * Scan Antigravity CLI local conversation transcripts incrementally.
 * Picks transcript_full.jsonl over transcript.jsonl inside each conversation folder
 * so steps are never double-counted.
 */
export async function scanAntigravityLogs(
  options: AntigravityScanOptions,
): Promise<ProviderScanResult> {
  const [allTranscripts, defaultModel, quotas] = await Promise.all([
    walkMatchingFiles(
      options.brainDir,
      (_full, name) => name === "transcript_full.jsonl" || name === "transcript.jsonl",
    ),
    readDefaultAgyModel(options.settingsFilePath),
    readStoredQuotaFile("antigravity", options.quotaFilePath),
  ]);

  // Deduplicate per parent directory, preferring transcript_full.jsonl.
  const byDir = new Map<string, string>();
  for (const filePath of allTranscripts) {
    const dir = path.dirname(filePath);
    const existing = byDir.get(dir);
    if (existing === undefined || filePath.endsWith("transcript_full.jsonl")) {
      byDir.set(dir, filePath);
    }
  }
  const files = [...byDir.values()].sort();

  const turns: Array<TokenTurnEvent> = [];
  let totalBytes = 0;

  for (const filePath of files) {
    const prev = options.ignoreCursors === true ? undefined : options.cursors.get(filePath);
    const { text, bytesRead, nextOffset, fileSize } = await readAppendedBytes(filePath, prev?.offset ?? 0);
    if (bytesRead === 0) continue;
    totalBytes += bytesRead;
    parseAgyTranscriptChunk(text, defaultModel, turns);

    if (options.ignoreCursors !== true) {
      options.cursors.set(filePath, {
        path: filePath,
        offset: nextOffset,
        inode_size: fileSize,
      });
    }
  }

  return {
    provider: "antigravity",
    turns,
    quotas,
    filesScanned: files.length,
    bytesRead: totalBytes,
  };
}
