import { execFile } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Option, Schema } from "effect";
import { formatUtcIso, type PlanTier, type WindowType } from "@quotanerf/shared";
import type { FileCursor } from "../config.ts";
import { assertPathNotCredential } from "../paths.ts";
import {
  normalizeCliVersion,
  normalizeModelId,
  readStoredQuotaFile,
  scanAppendedLines,
  STREAM_CHUNK_BYTES,
  walkMatchingFiles,
  type ProviderScanResult,
  type QuotaSnapshotEvent,
  type TokenTurnEvent,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const BUF_PLANNER_RESPONSE = Buffer.from("PLANNER_RESPONSE");
const BUF_MODEL = Buffer.from("MODEL");

function isRelevantAgyLineBytes(lineBytes: Buffer): boolean {
  return lineBytes.includes(BUF_PLANNER_RESPONSE) || lineBytes.includes(BUF_MODEL);
}

const ErrnoCode = Schema.Struct({ code: Schema.String });

function isEnoentError(cause: unknown): boolean {
  const parsed = Schema.decodeUnknownOption(ErrnoCode)(cause);
  return Option.isSome(parsed) && parsed.value.code === "ENOENT";
}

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

function googlePlan(label: string | null | undefined): PlanTier | undefined {
  switch (label?.trim().toLowerCase().replace(/[-_]/g, " ").replace(/\s+/g, " ")) {
    case "pro":
    case "google ai pro":
    case "g1 pro":
    case "g1 pro tier": return "google_ai_pro_20";
    case "ultra 100":
    case "ultra 5x":
    case "ultra lite":
    case "google ai ultra 100":
    case "google ai ultra 5x":
    case "google ai ultra lite":
    case "g1 ultra lite":
    case "g1 ultra lite tier": return "google_ai_ultra_100";
    case "ultra 200":
    case "ultra 20x":
    case "google ai ultra 200":
    case "google ai ultra 20x":
    case "g1 ultra":
    case "g1 ultra tier": return "google_ai_ultra_200";
    default: return undefined;
  }
}

const AgySettings = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
});

const AgyUsageBucket = Schema.Struct({
  id: Schema.String,
  remaining_fraction: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  remainingFraction: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  resetTime: Schema.optionalKey(Schema.NullOr(Schema.String)),
  reset_time: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

function matchingPlan(
  groups: readonly { readonly buckets?: readonly (typeof AgyUsageBucket.Type)[] }[],
  cached: typeof PlanJson.Type | undefined,
  now: number,
) {
  if (!cached) return undefined;
  const reset = Date.parse(cached.reset);
  if (!(reset > now)) return undefined;
  const matches = groups.some(group => group.buckets?.some(bucket =>
    bucket.id === "gemini-weekly" && Date.parse(bucket.reset_time ?? bucket.resetTime ?? "") === reset));
  return matches ? cached.tier : undefined;
}

function readAgyBucket(bucket: typeof AgyUsageBucket.Type) {
  const fraction = bucket.remaining_fraction ?? bucket.remainingFraction;
  const resetMs = Date.parse(bucket.reset_time ?? bucket.resetTime ?? "");
  if (fraction == null || fraction < 0 || fraction > 1 || !(resetMs > 0)) return null;
  return { resetMs, usedPercent: Number(((1 - fraction) * 100).toFixed(4)) };
}

const AgyUsageOutput = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  command: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      data: Schema.optionalKey(
        Schema.Struct({
          plan: Schema.optionalKey(Schema.NullOr(Schema.String)),
          tier: Schema.optionalKey(Schema.NullOr(Schema.String)),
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
  cached?: typeof PlanJson.Type,
): ReadonlyArray<QuotaSnapshotEvent> {
  const decoded = Schema.decodeUnknownOption(AgyUsageJson)(jsonText);
  if (Option.isNone(decoded)) return [];

  const usage = decoded.value.command?.data;
  const groups = usage?.groups ?? [];
  const label = usage?.plan ?? usage?.tier;
  const tsMs = Date.parse(observedAtIso);
  const tier = label == null ? matchingPlan(groups, cached, tsMs) : googlePlan(label);
  if (Number.isNaN(tsMs)) return [];

  const snapshots: Array<QuotaSnapshotEvent> = [];
  const seenWindow = new Set<WindowType>();

  for (const group of groups) {
    for (const bucket of group.buckets ?? []) {
      const isPrimaryGemini = bucket.id.toLowerCase().startsWith("gemini-");
      const windowType = mapAgyBucketWindow(bucket.id);
      if (windowType === null) continue;
      if (!isPrimaryGemini && seenWindow.has(windowType)) continue;

      const reading = readAgyBucket(bucket);
      if (!reading) continue;
      const { resetMs, usedPercent } = reading;
      snapshots.push({
        provider: "antigravity",
        detected_plan_tier: tier,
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

const SettingsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));
const StatusCommand = Schema.Struct({ command: Schema.String });
const PlanJson = Schema.fromJsonString(Schema.Struct({
  tier: Schema.Literals([
    "google_ai_pro_20",
    "google_ai_ultra_100",
    "google_ai_ultra_200",
  ]),
  reset: Schema.String,
}));

export async function configureAgyStatus(file: string, runner: string, install: boolean) {
  assertPathNotCredential(file);
  const win = process.platform === "win32";
  // agy escapes embedded quotes before cmd /c. The cd builtin accepts unquoted spaces.
  if (win && (!path.isAbsolute(runner) || /[%!"&|<>^\r\n]/.test(runner) || runner.startsWith("\\\\"))) {
    throw new Error("Unsupported Windows status line path");
  }
  const command = win
    ? "cd /d " + path.dirname(runner) + " && .\\" + path.basename(runner) + " --agy-status"
    : "'" + runner.replaceAll("'", "'\\''") + "' --agy-status";
  const raw = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (isEnoentError(error)) return "{}";
    throw error;
  });
  if (!install && !raw.includes("--agy-status")) return false;
  const settings = { ...Schema.decodeUnknownSync(SettingsJson)(raw) };
  const existing = Schema.decodeUnknownOption(StatusCommand)(settings["statusLine"]);
  const ours = Option.isSome(existing) && existing.value.command === command;
  if (install) {
    if ("statusLine" in settings) return ours;
    settings["statusLine"] = { type: "command", command, stack_with_default: true };
    await mkdir(path.dirname(file), { recursive: true });
  } else {
    if (!ours) return false;
    delete settings["statusLine"];
  }
  await writeFile(file, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
  return true;
}

const AGY_HOOK_MARKER = /\bquotanerf-sync(?:\.exe)?(?:['"]|\s|$).*--agy-status(?:\s|$)/;

export type AgyStatusLineHook =
  | { readonly kind: "local"; readonly runner: string }
  | { readonly kind: "custom" };

/** The QuotaNerf status line currently configured for Antigravity, if any. */
export async function readAgyStatusRunner(file: string): Promise<AgyStatusLineHook | undefined> {
  assertPathNotCredential(file);
  const raw = await readFile(file, "utf8").catch(() => "");
  const settings = Schema.decodeUnknownOption(SettingsJson)(raw);
  if (Option.isNone(settings)) return undefined;
  const status = Schema.decodeUnknownOption(StatusCommand)(settings.value["statusLine"]);
  if (Option.isNone(status)) return undefined;
  const command = status.value.command;
  const win = /^cd \/d (.+) && \.\\(\S+) --agy-status$/.exec(command);
  if (win?.[1] !== undefined && win[2] !== undefined) {
    return { kind: "local", runner: path.join(win[1], win[2]) };
  }
  const posix = /^'((?:[^']|'\\'')*)' --agy-status$/.exec(command);
  if (posix?.[1] !== undefined) {
    return { kind: "local", runner: posix[1].replaceAll("'\\''", "'") };
  }
  return AGY_HOOK_MARKER.test(command) ? { kind: "custom" } : undefined;
}

async function readAgyPlan(file: string) {
  const planPath = path.join(path.dirname(file), "agy-plan.json");
  assertPathNotCredential(planPath);
  const plan = Schema.decodeUnknownOption(PlanJson)(await readFile(planPath, "utf8").catch(() => ""));
  return Option.getOrUndefined(plan);
}

const ActiveRelease = Schema.fromJsonString(Schema.Struct({ releaseId: Schema.String }));

// T3 replaces active.json on upgrade. Resolve it per check without changing the user's PATH.
export async function agyEnvironment(homeDir = homedir()): Promise<NodeJS.ProcessEnv> {
  const search = process.env["PATH"];
  if (!search) return process.env;
  const root = path.join(homeDir, ".t3", "tools", "antigravity-acp", process.platform + "-" + process.arch);
  const manifest = path.join(root, "active.json");
  assertPathNotCredential(manifest);
  const raw = await readFile(manifest, "utf8").catch(() => "");
  const active = Schema.decodeUnknownOption(ActiveRelease)(raw);
  if (Option.isNone(active) || !/^[a-f0-9]{64}$/.test(active.value.releaseId)) return process.env;
  const dir = path.join(root, "versions", active.value.releaseId);
  assertPathNotCredential(dir);
  return { ...process.env, PATH: search + path.delimiter + dir };
}

export async function pollAgyUsageCli(
  quotaFilePath: string,
  nowDate?: Date,
  homeDir?: string,
): Promise<ReadonlyArray<QuotaSnapshotEvent>> {
  assertPathNotCredential(quotaFilePath);
  const nowIso = formatUtcIso(nowDate ?? new Date());

  const env = await agyEnvironment(homeDir);
  const [verRes, usageRes] = await Promise.allSettled([
    execFileAsync("agy", ["--version"], { env, timeout: 3_000, windowsHide: true }),
    execFileAsync("agy", ["usage", "--json"], { env, timeout: 12_000, windowsHide: true }),
  ]);

  const cliVersion =
    verRes.status === "fulfilled" ? normalizeCliVersion(verRes.value.stdout) : "unknown";

  let stdout = "";
  if (usageRes.status === "fulfilled") {
    stdout = usageRes.value.stdout;
  } else {
    if (isEnoentError(usageRes.reason)) return [];
    try {
      const fallback = await execFileAsync("agy", ["-p", "/usage", "--output-format", "json"], {
        env, timeout: 8_000, windowsHide: true,
      });
      stdout = fallback.stdout;
    } catch {
      return [];
    }
  }

  const readings = parseAgyUsageOutput(stdout, nowIso, cliVersion, await readAgyPlan(quotaFilePath));
  if (readings.length > 0) {
    await mkdir(path.dirname(quotaFilePath), { recursive: true });
    const lines = readings.map((s) =>
      JSON.stringify({
        ts: s.timestamp_iso,
        detected_plan_tier: s.detected_plan_tier,
        window_type: s.window_type,
        used_percent: s.used_percent,
        resets_at: s.resets_at_iso,
        cli_version: s.cli_version,
      }),
    );
    await appendFile(quotaFilePath, lines.join("\n") + "\n", "utf8");
  }
  return readings;
}

async function readDefaultAgyModel(settingsFilePath: string): Promise<string> {
  assertPathNotCredential(settingsFilePath);
  try {
    const raw = await readFile(settingsFilePath, "utf8");
    const decoded = Schema.decodeUnknownOption(AgySettingsJson)(raw);
    if (Option.isSome(decoded) && decoded.value.model !== undefined) {
      return normalizeModelId(decoded.value.model);
    }
  } catch {
    // Missing settings cannot establish a model price.
  }
  return "unknown";
}

export interface AntigravityScanOptions {
  readonly homeDir?: string;
  readonly brainDir: string;
  readonly settingsFilePath: string;
  readonly quotaFilePath: string;
  readonly cursors: Map<string, FileCursor>;
  readonly ignoreCursors?: boolean;
}

function processAgyTranscriptLine(
  line: string,
  defaultModel: string,
  turns: Array<TokenTurnEvent>,
): void {
  const decoded = Schema.decodeUnknownOption(AgyTranscriptJson)(line);
  if (Option.isNone(decoded)) return;

  const step = decoded.value;
  if ((step.type !== "PLANNER_RESPONSE" && step.source !== "MODEL") || step.created_at === undefined) {
    return;
  }
  const tsMs = Date.parse(step.created_at);
  if (Number.isNaN(tsMs)) return;

  const inputTokens = Math.max(0, Math.round(step.input_tokens ?? 0));
  const cachedTokens = Math.max(0, Math.round(step.cache_read_tokens ?? 0));
  const rawOutput = Math.max(0, Math.round(step.output_tokens ?? 0));
  const reasoningTokens = Math.max(0, Math.round(step.thinking_tokens ?? 0));
  const nonReasoningOutput = Math.max(0, rawOutput - reasoningTokens);
  if (inputTokens + cachedTokens + nonReasoningOutput + reasoningTokens <= 0) return;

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

async function managedBrain(home: string) {
  const root = path.join(home, ".t3", "userdata", "providers", "antigravity");
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const profiles = entries.filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/i.test(entry.name));
  const profile = profiles[0];
  if (!profile || profiles.length !== 1) return;
  const brain = path.join(root, profile.name, "antigravity-acp", "brain");
  if (await realpath(brain).catch(() => undefined) === brain) return brain;
}

/**
 * Scan Antigravity CLI local conversation transcripts incrementally.
 * Picks transcript_full.jsonl over transcript.jsonl inside each conversation folder
 * so steps are never double-counted.
 */
export async function scanAntigravityLogs(
  options: AntigravityScanOptions,
): Promise<ProviderScanResult> {
  const chunkBuffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const ignore = options.ignoreCursors === true;
  const managed = options.homeDir && await managedBrain(options.homeDir);
  const allTranscripts: string[] = [];
  for (const root of new Set([options.brainDir, managed])) {
    if (!root) continue;
    const files = await walkMatchingFiles(root, (_full, name) =>
      name === "transcript_full.jsonl" || name === "transcript.jsonl");
    allTranscripts.push(...files);
  }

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
  const defaultModel = files.length ? await readDefaultAgyModel(options.settingsFilePath) : "unknown";

  for (const filePath of files) {
    const prev = ignore ? undefined : options.cursors.get(filePath);
    const { bytesRead, nextOffset, fileSize } = await scanAppendedLines({
      filePath,
      previousOffset: prev?.offset ?? 0,
      chunkBuffer,
      shouldDecodeLine: isRelevantAgyLineBytes,
      onLine: (line) => {
        processAgyTranscriptLine(line, defaultModel, turns);
      },
    });
    if (bytesRead === 0) continue;
    totalBytes += bytesRead;

    if (!ignore) {
      options.cursors.set(filePath, {
        path: filePath,
        offset: nextOffset,
        inode_size: fileSize,
      });
    }
  }

  const quotas = await readStoredQuotaFile("antigravity", options.quotaFilePath, {
    cursors: options.cursors,
    ignoreCursors: ignore,
    chunkBuffer,
  });

  return {
    provider: "antigravity",
    turns,
    quotas,
    filesScanned: files.length,
    bytesRead: totalBytes,
  };
}
