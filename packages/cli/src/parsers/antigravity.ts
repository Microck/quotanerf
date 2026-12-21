import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, appendFile, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Option, Schema } from "effect";
import { ACCOUNT_TAG_PATTERN, formatUtcIso, type PlanTier, type WindowType } from "@quotanerf/shared";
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

/** The status-line plan applies only while its weekly reset matches this usage reading. */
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
  return matches ? cached : undefined;
}

function statusLineTier(plan: typeof PlanJson.Type | undefined) {
  return plan?.tier === "google_ai_ultra_ambiguous" ? undefined : plan?.tier;
}

/** The account tag the status-line hook derived for this weekly window, if any. */
function statusLineTag(plan: typeof PlanJson.Type | undefined) {
  const tag = plan?.account_tag;
  return tag !== undefined && ACCOUNT_TAG_PATTERN.test(tag) ? tag : undefined;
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
  const matched = matchingPlan(groups, cached, tsMs);
  const tier = label == null ? statusLineTier(matched) : googlePlan(label);
  const tag = statusLineTag(matched);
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
        account_tag: tag,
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
    "google_ai_ultra_ambiguous",
  ]),
  reset: Schema.String,
  account_tag: Schema.optionalKey(Schema.String),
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
const InstallComplete = Schema.fromJsonString(
  Schema.Struct({
    executable: Schema.optionalKey(
      Schema.Struct({
        name: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);

function isValidExecutableBasename(name: string): boolean {
  return (
    name.length > 0 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) &&
    !name.includes("..") &&
    path.basename(name) === name
  );
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  assertPathNotCredential(filePath);
  const info = await stat(filePath).catch(() => undefined);
  if (!info?.isFile()) return false;
  if (process.platform === "win32") return true;
  return access(filePath, constants.X_OK).then(() => true, () => false);
}

function windowsPathExts(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const raw = env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD";
  return raw.split(";").map((ext) => ext.trim()).filter((ext) => ext.length > 0);
}

async function findExecutableOnPath(command: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const search = env["PATH"]?.trim();
  if (!search) return undefined;
  const exts = process.platform === "win32"
    ? (path.extname(command) ? ["", ...windowsPathExts(env)] : windowsPathExts(env))
    : [""];
  for (const dir of search.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      if (await isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

async function resolveManagedReleaseDir(homeDir: string): Promise<string | undefined> {
  const root = path.join(homeDir, ".t3", "tools", "antigravity-acp", process.platform + "-" + process.arch);
  const manifest = path.join(root, "active.json");
  assertPathNotCredential(manifest);
  const raw = await readFile(manifest, "utf8").catch(() => "");
  const active = Schema.decodeUnknownOption(ActiveRelease)(raw);
  if (Option.isNone(active) || !/^[a-f0-9]{64}$/.test(active.value.releaseId)) return undefined;
  const dir = path.join(root, "versions", active.value.releaseId);
  assertPathNotCredential(dir);
  const realRoot = await realpath(root).catch(() => undefined);
  const realDir = await realpath(dir).catch(() => undefined);
  if (!realRoot || !realDir || realDir !== path.join(realRoot, "versions", active.value.releaseId)) {
    return undefined;
  }
  return dir;
}

async function managedCandidateNames(dir: string): Promise<ReadonlyArray<string> | undefined> {
  const manifest = path.join(dir, ".install-complete.json");
  assertPathNotCredential(manifest);
  let raw: string | undefined;
  try {
    raw = await readFile(manifest, "utf8");
  } catch (error) {
    if (!isEnoentError(error)) return undefined;
  }
  if (raw !== undefined) {
    const parsed = Schema.decodeUnknownOption(InstallComplete)(raw);
    if (Option.isNone(parsed)) return undefined;
    const configured = parsed.value.executable?.name;
    if (configured !== undefined) {
      if (!isValidExecutableBasename(configured)) return undefined;
      if (process.platform === "win32" && !configured.toLowerCase().endsWith(".exe")) {
        return [configured, `${configured}.exe`];
      }
      return [configured];
    }
  }
  return process.platform === "win32" ? ["antigravity.exe", "agy.exe"] : ["antigravity", "agy"];
}

async function resolveManagedAgyBinary(homeDir = homedir()): Promise<string | undefined> {
  if (!process.env["PATH"]?.trim()) return undefined;
  const dir = await resolveManagedReleaseDir(homeDir);
  if (!dir) return undefined;
  const realDir = await realpath(dir).catch(() => undefined);
  if (!realDir) return undefined;
  const names = await managedCandidateNames(dir);
  if (!names) return undefined;
  for (const name of names) {
    const candidate = path.join(dir, name);
    assertPathNotCredential(candidate);
    const realCandidate = await realpath(candidate).catch(() => undefined);
    if (!realCandidate) continue;
    const rel = path.relative(realDir, realCandidate);
    if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (await isExecutableFile(realCandidate)) return candidate;
  }
  return undefined;
}

export interface ResolvedAgyCommand {
  readonly binary: string;
  readonly managed: boolean;
}

/**
 * Resolve the Antigravity CLI executable, preferring standalone `agy` on PATH
 * before falling back to T3 Code's active managed `antigravity-acp` release.
 */
export async function resolveAgyCommand(homeDir = homedir()): Promise<ResolvedAgyCommand | undefined> {
  if (!process.env["PATH"]?.trim()) return undefined;
  if (await findExecutableOnPath("agy", process.env)) {
    return { binary: "agy", managed: false };
  }
  const managed = await resolveManagedAgyBinary(homeDir);
  if (managed) {
    return { binary: managed, managed: true };
  }
  return undefined;
}

// T3 replaces active.json on upgrade. Resolve it per check without changing the user's PATH.
export async function agyEnvironment(homeDir = homedir()): Promise<NodeJS.ProcessEnv> {
  const search = process.env["PATH"];
  if (!search) return process.env;
  const dir = await resolveManagedReleaseDir(homeDir);
  if (!dir) return process.env;
  return { ...process.env, PATH: search + path.delimiter + dir };
}

function agyUsageEnv(usageHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (
      upper === "GEMINI_HOME" ||
      upper === "ANTIGRAVITY_APP_DATA_DIR" ||
      upper === "HOME" ||
      (process.platform === "win32" && upper === "USERPROFILE")
    ) {
      continue;
    }
    env[key] = value;
  }
  env["HOME"] = usageHome;
  if (process.platform === "win32") {
    env["USERPROFILE"] = usageHome;
  }
  return env;
}

async function execAgyCommand(
  binary: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<{ readonly stdout?: string; readonly enoent: boolean }> {
  try {
    const res = await execFileAsync(binary, args, { env, timeout, windowsHide: true });
    return { stdout: res.stdout, enoent: false };
  } catch (error) {
    return { enoent: isEnoentError(error) };
  }
}

async function queryAgyUsageReadings(
  binary: string,
  candidateEnvs: ReadonlyArray<NodeJS.ProcessEnv>,
  nowIso: string,
  cachedPlan: typeof PlanJson.Type | undefined,
): Promise<ReadonlyArray<QuotaSnapshotEvent>> {
  const firstEnv = candidateEnvs[0];
  if (!firstEnv) return [];

  const [verRes, firstUsage] = await Promise.all([
    execAgyCommand(binary, ["--version"], process.env, 3_000),
    execAgyCommand(binary, ["usage", "--json"], firstEnv, 12_000),
  ]);
  const cliVersion = verRes.stdout !== undefined ? normalizeCliVersion(verRes.stdout) : "unknown";

  for (let i = 0; i < candidateEnvs.length; i++) {
    const result = i === 0
      ? firstUsage
      : await execAgyCommand(binary, ["usage", "--json"], candidateEnvs[i]!, 12_000);
    if (result.enoent) return [];
    if (result.stdout) {
      const readings = parseAgyUsageOutput(result.stdout, nowIso, cliVersion, cachedPlan);
      if (readings.length > 0) return readings;
    }
  }

  for (const env of candidateEnvs) {
    const fallback = await execAgyCommand(binary, ["-p", "/usage", "--output-format", "json"], env, 8_000);
    if (fallback.enoent) return [];
    if (fallback.stdout) {
      const readings = parseAgyUsageOutput(fallback.stdout, nowIso, cliVersion, cachedPlan);
      if (readings.length > 0) return readings;
    }
  }

  return [];
}

export async function pollAgyUsageCli(
  quotaFilePath: string,
  nowDate?: Date,
  homeDir = homedir(),
): Promise<ReadonlyArray<QuotaSnapshotEvent>> {
  assertPathNotCredential(quotaFilePath);
  const resolved = await resolveAgyCommand(homeDir);
  if (!resolved) return [];

  const nowIso = formatUtcIso(nowDate ?? new Date());
  const usageHome = await managedUsageHome(homeDir);
  const defaultEnv = process.env;
  const usageEnv = usageHome ? agyUsageEnv(usageHome) : undefined;
  const candidateEnvs = resolved.managed && usageEnv
    ? [usageEnv, defaultEnv]
    : usageEnv
      ? [defaultEnv, usageEnv]
      : [defaultEnv];

  const readings = await queryAgyUsageReadings(
    resolved.binary,
    candidateEnvs,
    nowIso,
    await readAgyPlan(quotaFilePath),
  );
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
        account_tag: s.account_tag,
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

async function managedProfileDir(home: string): Promise<string | undefined> {
  if (!home) return undefined;
  const root = path.join(home, ".t3", "userdata", "providers", "antigravity");
  assertPathNotCredential(root);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const profiles = entries.filter(
    (entry) => entry.isDirectory() && /^[a-f0-9]{64}$/i.test(entry.name),
  );
  const profile = profiles[0];
  if (!profile || profiles.length !== 1) return undefined;
  const profileDir = path.join(root, profile.name);
  assertPathNotCredential(profileDir);
  const realRoot = await realpath(root).catch(() => undefined);
  const realProfile = await realpath(profileDir).catch(() => undefined);
  if (!realRoot || !realProfile || realProfile !== path.join(realRoot, profile.name)) {
    return undefined;
  }
  return profileDir;
}

async function managedProfileSubpath(
  home: string,
  expectDir: boolean,
  ...segments: ReadonlyArray<string>
): Promise<string | undefined> {
  const profileDir = await managedProfileDir(home);
  if (!profileDir) return undefined;
  const target = path.join(profileDir, ...segments);
  assertPathNotCredential(target);
  const realProfile = await realpath(profileDir).catch(() => undefined);
  const realTarget = await realpath(target).catch(() => undefined);
  if (!realProfile || !realTarget || realTarget !== path.join(realProfile, ...segments)) {
    return undefined;
  }
  const info = await stat(realTarget).catch(() => undefined);
  if (expectDir ? !info?.isDirectory() : !info?.isFile()) return undefined;
  return target;
}

export async function managedBrain(home: string): Promise<string | undefined> {
  return managedProfileSubpath(home, true, "antigravity-acp", "brain");
}

export async function managedUsageHome(home: string): Promise<string | undefined> {
  return managedProfileSubpath(home, true, "usage-home");
}

async function managedSettingsFile(home: string): Promise<string | undefined> {
  return managedProfileSubpath(home, false, "antigravity-acp", "settings.json");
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
  let defaultModel = files.length ? await readDefaultAgyModel(options.settingsFilePath) : "unknown";
  if (defaultModel === "unknown" && files.length && options.homeDir) {
    const managedSettings = await managedSettingsFile(options.homeDir);
    if (managedSettings) defaultModel = await readDefaultAgyModel(managedSettings);
  }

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
