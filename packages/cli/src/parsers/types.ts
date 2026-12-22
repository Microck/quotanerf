import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import {
  ACCOUNT_TAG_PATTERN,
  formatUtcIso,
  WindowType,
  PlanTier,
  type Provider,
  type ReasoningEffort,
  type WindowType as WindowTypeValue,
} from "@quotanerf/shared";
import type { FileCursor } from "../config.ts";
import { assertPathNotCredential } from "../paths.ts";

/**
 * Strictly numeric & enum turn event extracted from a local CLI transcript.
 * Prompts, replies, tool arguments, and file paths are never stored in memory.
 */
export interface TokenTurnEvent {
  readonly account_tag?: string;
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
  /** See account-tag.ts. Never the raw identifier. */
  readonly account_tag?: string | undefined;
}

export interface ProviderScanResult {
  readonly provider: Provider;
  readonly turns: ReadonlyArray<TokenTurnEvent>;
  readonly quotas: ReadonlyArray<QuotaSnapshotEvent>;
  readonly detectedPlanTier?: PlanTier | undefined;
  readonly filesScanned: number;
  readonly bytesRead: number;
  /** Turns and readings held from before this belong to another account. */
  readonly since_ms?: number | undefined;
}

export interface StreamScanResult {
  readonly bytesRead: number;
  readonly nextOffset: number;
  readonly fileSize: number;
}

export interface ScanAppendedLinesOptions {
  readonly filePath: string;
  readonly previousOffset: number;
  readonly chunkBuffer?: Buffer | undefined;
  readonly shouldDecodeLine?: ((lineBytes: Buffer) => boolean) | undefined;
  readonly onLine: (line: string) => void;
}

export const STREAM_CHUNK_BYTES = 64 * 1024;

const StoredQuotaLine = Schema.Struct({
  detected_plan_tier: Schema.optionalKey(PlanTier),
  ts: Schema.String,
  window_type: WindowType,
  used_percent: Schema.Finite,
  resets_at: Schema.String,
  model: Schema.optionalKey(Schema.String),
  cli_version: Schema.optionalKey(Schema.String),
  account_tag: Schema.optionalKey(Schema.String),
});
const StoredQuotaLineJson = Schema.fromJsonString(StoredQuotaLine);

function dispatchLineBytes(
  rawBuf: Buffer,
  shouldDecodeLine: ((lineBytes: Buffer) => boolean) | undefined,
  onLine: (line: string) => void,
): void {
  if (shouldDecodeLine && !shouldDecodeLine(rawBuf)) return;
  const line = rawBuf.toString("utf8").trim();
  if (line) onLine(line);
}

/**
 * Stream complete newline-terminated lines appended since previousOffset using a
 * reusable 64 KB chunk buffer so peak memory is bounded by the largest single line
 * rather than total appended file size. Trailing bytes without a final `\n` remain
 * unconsumed so half-written lines retry cleanly on the next wakeup.
 * Guards every read through assertPathNotCredential.
 */
export async function scanAppendedLines(
  options: ScanAppendedLinesOptions,
): Promise<StreamScanResult> {
  assertPathNotCredential(options.filePath);
  const info = await stat(options.filePath);
  const fileSize = info.size;
  const startOffset = options.previousOffset > fileSize ? 0 : Math.max(0, options.previousOffset);
  if (fileSize - startOffset <= 0) {
    return { bytesRead: 0, nextOffset: fileSize, fileSize };
  }

  const chunkBuf = options.chunkBuffer ?? Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const handle = await open(options.filePath, "r");
  let readPos = startOffset;
  let consumedBytes = 0;
  let pendingParts: Array<Buffer> = [];
  let pendingBytes = 0;

  try {
    while (readPos < fileSize) {
      const toRead = Math.min(chunkBuf.length, fileSize - readPos);
      const { bytesRead } = await handle.read(chunkBuf, 0, toRead, readPos);
      if (bytesRead <= 0) break;
      readPos += bytesRead;

      const chunk = chunkBuf.subarray(0, bytesRead);
      let cursor = 0;
      while (cursor < chunk.length) {
        const nlIdx = chunk.indexOf(0x0a, cursor);
        if (nlIdx === -1) {
          const tail = chunk.subarray(cursor);
          // The next read overwrites the reusable buffer.
          pendingParts.push(Buffer.from(tail));
          pendingBytes += tail.length;
          break;
        }
        const segment = chunk.subarray(cursor, nlIdx);
        consumedBytes += pendingBytes + segment.length + 1;

        if (pendingParts.length === 0) {
          dispatchLineBytes(segment, options.shouldDecodeLine, options.onLine);
        } else {
          pendingParts.push(segment);
          const joined = Buffer.concat(pendingParts, pendingBytes + segment.length);
          pendingParts = [];
          pendingBytes = 0;
          dispatchLineBytes(joined, options.shouldDecodeLine, options.onLine);
        }
        cursor = nlIdx + 1;
      }
    }
  } finally {
    await handle.close();
  }

  return {
    bytesRead: consumedBytes,
    nextOffset: startOffset + consumedBytes,
    fileSize,
  };
}

export async function readStoredQuotaFile(
  provider: Provider,
  quotaFilePath: string,
  options?: {
    readonly cursors?: Map<string, FileCursor> | undefined;
    readonly ignoreCursors?: boolean | undefined;
    readonly chunkBuffer?: Buffer | undefined;
  },
): Promise<ReadonlyArray<QuotaSnapshotEvent>> {
  const quotas: Array<QuotaSnapshotEvent> = [];
  const useCursor = options?.cursors !== undefined && options.ignoreCursors !== true;
  const prevOffset = useCursor ? (options.cursors?.get(quotaFilePath)?.offset ?? 0) : 0;

  try {
    const res = await scanAppendedLines({
      filePath: quotaFilePath,
      previousOffset: prevOffset,
      chunkBuffer: options?.chunkBuffer,
      onLine: (line) => {
        const decoded = Schema.decodeUnknownOption(StoredQuotaLineJson)(line);
        if (Option.isNone(decoded)) return;
        const q = decoded.value;
        const tsMs = Date.parse(q.ts);
        if (Number.isNaN(tsMs)) return;
        quotas.push({
          provider,
          timestamp_ms: tsMs,
          timestamp_iso: q.ts,
          window_type: q.window_type,
          used_percent: q.used_percent,
          resets_at_iso: q.resets_at,
          model: q.model,
          cli_version: q.cli_version,
          detected_plan_tier: q.detected_plan_tier,
          account_tag: q.account_tag !== undefined && ACCOUNT_TAG_PATTERN.test(q.account_tag) ? q.account_tag : undefined,
        });
      },
    });
    if (useCursor && res.bytesRead > 0) {
      options.cursors?.set(quotaFilePath, {
        path: quotaFilePath,
        offset: res.nextOffset,
        inode_size: res.fileSize,
      });
    }
  } catch (cause) {
    if (cause instanceof Error && cause.message.startsWith("Privacy violation blocked:")) {
      throw cause;
    }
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

export function normalizeModelId(raw: string | undefined, fallback = "unknown"): string {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const cleaned = raw.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{1,63}$/.test(cleaned) ? cleaned : "unknown";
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
