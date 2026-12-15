import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import {
  formatUtcIso,
  WindowType,
  type PlanTier,
  type Provider,
  type ReasoningEffort,
  type WindowType as WindowTypeValue,
} from "@quotanerf/shared";
import { assertPathNotCredential } from "../paths.ts";

/**
 * Strictly numeric & enum turn event extracted from a local CLI transcript.
 * Prompts, replies, tool arguments, and file paths are never stored in memory.
 */
export interface TokenTurnEvent {
  readonly provider: Provider;
  readonly timestamp_ms: number;
  readonly timestamp_iso: string;
  readonly model: string;
  readonly reasoning_effort: ReasoningEffort;
  readonly cli_version: string;
  readonly input_tokens: number;
  readonly cached_tokens: number;
  readonly cache_write_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  readonly turns: number;
}

/**
 * Settled quota reading for a provider window (5h or 7d).
 */
export interface QuotaSnapshotEvent {
  readonly provider: Provider;
  readonly timestamp_ms: number;
  readonly timestamp_iso: string;
  readonly window_type: WindowTypeValue;
  readonly used_percent: number;
  readonly resets_at_iso: string;
  readonly detected_plan_tier?: PlanTier | undefined;
  readonly model?: string | undefined;
  readonly cli_version?: string | undefined;
}

export interface ProviderScanResult {
  readonly provider: Provider;
  readonly turns: ReadonlyArray<TokenTurnEvent>;
  readonly quotas: ReadonlyArray<QuotaSnapshotEvent>;
  readonly detectedPlanTier?: PlanTier | undefined;
  readonly filesScanned: number;
  readonly bytesRead: number;
}

export interface IncrementalReadResult {
  readonly text: string;
  readonly bytesRead: number;
  readonly nextOffset: number;
  readonly fileSize: number;
}

const StoredQuotaLine = Schema.Struct({
  ts: Schema.String,
  window_type: WindowType,
  used_percent: Schema.Finite,
  resets_at: Schema.String,
  model: Schema.optionalKey(Schema.String),
  cli_version: Schema.optionalKey(Schema.String),
});
const StoredQuotaLineJson = Schema.fromJsonString(StoredQuotaLine);

/**
 * Read only bytes appended since previousOffset (resetting to 0 if the file was truncated).
 * Guards every read through assertPathNotCredential.
 */
export async function readAppendedBytes(
  filePath: string,
  previousOffset: number,
): Promise<IncrementalReadResult> {
  assertPathNotCredential(filePath);
  const info = await stat(filePath);
  const fileSize = info.size;
  const startOffset = previousOffset > fileSize ? 0 : Math.max(0, previousOffset);
  const length = fileSize - startOffset;
  if (length <= 0) {
    return { text: "", bytesRead: 0, nextOffset: fileSize, fileSize };
  }

  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, startOffset);
    const slice = buffer.subarray(0, bytesRead);
    // Stop at the last complete newline so a half-written JSONL line is retried next wakeup.
    const lastNewline = slice.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      return { text: "", bytesRead: 0, nextOffset: startOffset, fileSize };
    }
    const complete = slice.subarray(0, lastNewline + 1);
    return {
      text: complete.toString("utf8"),
      bytesRead: complete.length,
      nextOffset: startOffset + complete.length,
      fileSize,
    };
  } finally {
    await handle.close();
  }
}

export async function readStoredQuotaFile(
  provider: Provider,
  quotaFilePath: string,
): Promise<ReadonlyArray<QuotaSnapshotEvent>> {
  const quotas: Array<QuotaSnapshotEvent> = [];
  try {
    assertPathNotCredential(quotaFilePath);
    const quotaRaw = await readFile(quotaFilePath, "utf8");
    for (const rawLine of quotaRaw.split("\n")) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      const decoded = Schema.decodeUnknownOption(StoredQuotaLineJson)(line);
      if (Option.isNone(decoded)) continue;
      const q = decoded.value;
      const tsMs = Date.parse(q.ts);
      if (Number.isNaN(tsMs)) continue;
      quotas.push({
        provider,
        timestamp_ms: tsMs,
        timestamp_iso: q.ts,
        window_type: q.window_type,
        used_percent: q.used_percent,
        resets_at_iso: q.resets_at,
        model: q.model,
        cli_version: q.cli_version,
      });
    }
  } catch {
    // Quota log does not exist yet before the first recorded quota sample.
  }
  return quotas;
}

export function latestQuotaForWindow(
  quotas: ReadonlyArray<QuotaSnapshotEvent>,
  windowType: WindowTypeValue,
): QuotaSnapshotEvent | undefined {
  let latest: QuotaSnapshotEvent | undefined;
  for (const q of quotas) {
    if (q.window_type !== windowType) continue;
    if (latest === undefined || q.timestamp_ms >= latest.timestamp_ms) {
      latest = q;
    }
  }
  return latest;
}

export async function walkMatchingFiles(
  rootDir: string,
  predicate: (fullPath: string, name: string) => boolean,
): Promise<ReadonlyArray<string>> {
  const results: Array<string> = [];
  const stack: Array<string> = [rootDir];

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && predicate(fullPath, entry.name)) {
        results.push(fullPath);
      }
    }
  }

  results.sort();
  return results;
}

export function normalizeModelId(raw: string | undefined, fallback: string): string {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (/^[a-z0-9][a-z0-9._-]{1,63}$/.test(cleaned)) {
    return cleaned;
  }
  return fallback;
}

export function normalizeCliVersion(raw: string | undefined): string {
  if (raw === undefined) return "unknown";
  const match = raw.trim().match(/^v?([0-9]+.[0-9]+.[0-9]+(?:-[a-z0-9.-]{1,32})?)/i);
  const captured = match?.[1]?.toLowerCase();
  return captured ?? "unknown";
}

export function normalizeReasoningEffort(raw: string | undefined): ReasoningEffort {
  if (raw === undefined) return "unknown";
  const lower = raw.trim().toLowerCase();
  if (lower === "none" || lower === "off" || lower === "0") return "none";
  if (lower === "low" || lower === "minimal") return "low";
  if (lower === "medium" || lower === "med") return "medium";
  if (lower === "high") return "high";
  if (lower === "xhigh" || lower === "max" || lower === "very_high") return "xhigh";
  return "unknown";
}

export function unixSecondsToIsoUtc(seconds: number): string {
  return formatUtcIso(new Date(seconds * 1000));
}
