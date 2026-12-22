import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, appendFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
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
        // Windows runs name.exe for a bare name, so check that exact file.
        return [`${configured}.exe`];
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
): Promise<string | undefined> {
  try {
    return (await execFileAsync(binary, args, { env, timeout, windowsHide: true })).stdout;
  } catch {
    return undefined;
  }
}

/**
 * Which Antigravity logins the recorded quota covers. Tokens must come from the same
 * account as the quota, so only these transcripts are counted. Both are set when they
 * share an account or cannot be told apart. The Go runner reads and writes the same file.
 */
const AgyLogins = Schema.Struct({
  standalone: Schema.Boolean,
  managed: Schema.Boolean,
  weekly_reset: Schema.String,
  // When each login became covered. Its older turns belong to no recorded quota and
  // could otherwise land next to the previous account's last readings. An uncovered
  // login keeps its date only while a confirmed match is in doubt, else AGY_SEPARATE.
  standalone_since_ms: Schema.Finite,
  managed_since_ms: Schema.Finite,
});
export type AgyLogins = typeof AgyLogins.Type;
const AgyLoginsJson = Schema.fromJsonString(AgyLogins);
const AGY_SEPARATE = -1;

/** What a poll showed about the login that was not chosen. */
type AgyMatch = "unknown" | "same" | "separate";

function agyLoginsPath(quotaFilePath: string): string {
  const file = path.join(path.dirname(quotaFilePath), "agy-logins.json");
  assertPathNotCredential(file);
  return file;
}

/** The last decision, or both logins before the first one. */
async function storedAgyLogins(quotaFilePath: string): Promise<AgyLogins> {
  const raw = await readFile(agyLoginsPath(quotaFilePath), "utf8").catch(() => "");
  const stored = Option.getOrUndefined(Schema.decodeUnknownOption(AgyLoginsJson)(raw));
  return stored && (stored.standalone || stored.managed)
    ? stored
    : { standalone: true, managed: true, weekly_reset: "", standalone_since_ms: 0, managed_since_ms: 0 };
}

/** When the current account became the source of the quota log, or 0 when no login is covered. */
function quotaSinceMs(logins: AgyLogins): number {
  if (logins.standalone && logins.managed) return Math.min(logins.standalone_since_ms, logins.managed_since_ms);
  if (logins.managed) return logins.managed_since_ms;
  return logins.standalone ? logins.standalone_since_ms : 0;
}

/** Replace the decision in one step, so a failed write keeps the previous one. */
async function saveAgyLogins(quotaFilePath: string, logins: AgyLogins): Promise<void> {
  const file = agyLoginsPath(quotaFilePath);
  const staging = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(staging, JSON.stringify(logins) + "\n", { mode: 0o600 });
    await rename(staging, file);
  } finally {
    await rm(staging, { force: true });
  }
}

interface AgyLogin {
  readonly managed: boolean;
  readonly env: NodeJS.ProcessEnv;
}

interface AgyLoginAnswer {
  readonly managed: boolean;
  readonly readings: ReadonlyArray<QuotaSnapshotEvent>;
}

/** Ask one login for its quota. A signed-out or failing CLI gives no readings. */
async function queryAgyLogin(
  binary: string,
  login: AgyLogin,
  nowIso: string,
  cachedPlan: typeof PlanJson.Type | undefined,
): Promise<AgyLoginAnswer> {
  const attempts = [
    { args: ["usage", "--json"], timeout: 12_000 },
    { args: ["-p", "/usage", "--output-format", "json"], timeout: 8_000 },
  ];
  for (const { args, timeout } of attempts) {
    const stdout = await execAgyCommand(binary, args, login.env, timeout);
    const readings = stdout ? parseAgyUsageOutput(stdout, nowIso, undefined, cachedPlan) : [];
    if (readings.length > 0) return { managed: login.managed, readings };
  }
  return { managed: login.managed, readings: [] };
}

function weeklyReset(readings: ReadonlyArray<QuotaSnapshotEvent>): string {
  return readings.find((r) => r.window_type === "7d")?.resets_at_iso ?? "";
}

/**
 * How two logins are matched to one account. agy exposes no opaque account ID, but
 * each account has its own weekly reset time.
 */
function sameWeeklyReset(a: string, b: string): boolean {
  return Math.abs(Date.parse(a) - Date.parse(b)) <= 1000;
}

/**
 * Whether next is the reset of the week after prev on one account. A new week keeps
 * the time of the old one, so this is as strict as sameWeeklyReset.
 */
function newWeekAfter(prev: string, next: string): boolean {
  const weekMs = 7 * 24 * 60 * 60_000;
  return Math.abs(Date.parse(next) - Date.parse(prev) - weekMs) <= 1000;
}

/**
 * Whether a new week began between two answers of one poll, in either order. The older
 * reset must be close to the poll. Five minutes covers the time the poll takes and a
 * local clock that is slightly off.
 */
function newWeekBetween(a: string, b: string, nowMs: number): boolean {
  const slackMs = 5 * 60_000;
  return (newWeekAfter(a, b) && Math.abs(Date.parse(a) - nowMs) <= slackMs)
    || (newWeekAfter(b, a) && Math.abs(Date.parse(b) - nowMs) <= slackMs);
}

/**
 * Whether the quota moved to another account since the last decision. A weekly reset
 * only moves once it is due, so an earlier move means a different account, even when
 * the same login answered. A move one week ahead is a new week that began during the poll
 * or ahead of a slow local clock.
 */
function changedAccount(reset: string, prior: AgyLogins, nowMs: number): boolean {
  return reset !== "" && Date.parse(prior.weekly_reset) > nowMs
    && !sameWeeklyReset(reset, prior.weekly_reset) && !newWeekAfter(prior.weekly_reset, reset);
}

export interface AgyPollResult {
  readonly readings: ReadonlyArray<QuotaSnapshotEvent>;
  readonly logins: AgyLogins;
}

/**
 * Whether a poll has shown both logins on one account. The default before the first
 * poll covers both too, but has no reset.
 */
function confirmedSame(logins: AgyLogins): boolean {
  return logins.standalone && logins.managed && logins.weekly_reset !== "";
}

/** Compare the login that was not chosen with the reset of the one that was. */
function matchOtherLogin(
  other: AgyLoginAnswer | undefined,
  reset: string,
  prior: AgyLogins,
  nowMs: number,
): AgyMatch {
  if (!other) return "unknown";
  if (other.readings.length > 0) {
    const otherReset = weeklyReset(other.readings);
    return sameWeeklyReset(reset, otherReset) || newWeekBetween(reset, otherReset, nowMs) ? "same" : "separate";
  }
  if (!confirmedSame(prior)) return "unknown";
  // Keep a known match through a failed poll.
  if (sameWeeklyReset(reset, prior.weekly_reset)) return "same";
  return changedAccount(reset, prior, nowMs) ? "separate" : "unknown";
}

/**
 * Pick the first login that answered and decide whose transcripts match it. With two
 * logins and no answer nothing is covered, which leaves new transcripts for a later sync.
 */
function chooseAgyLogin(answers: ReadonlyArray<AgyLoginAnswer>, prior: AgyLogins, nowMs: number) {
  const chosen = answers.find((a) => a.readings.length > 0);
  if (!chosen) {
    const match: AgyMatch = "unknown";
    return { readings: [], standalone: false, managed: false, weekly_reset: "", match };
  }
  const reset = weeklyReset(chosen.readings);
  const match = matchOtherLogin(answers.find((a) => a !== chosen), reset, prior, nowMs);
  return {
    readings: chosen.readings,
    standalone: match === "same" || !chosen.managed,
    managed: match === "same" || chosen.managed,
    weekly_reset: reset,
    match,
  };
}

/**
 * When a login counts from after a poll. One that joins the covered ones counts from
 * now, unless it was confirmed before, only failed to answer and matches again. After
 * an account change every date starts over.
 */
function sinceMs(
  login: { readonly covered: boolean; readonly wasCovered: boolean; readonly otherWasCovered: boolean; readonly priorMs: number },
  match: AgyMatch,
  wasSame: boolean,
  changed: boolean,
  nowMs: number,
): number {
  if (changed) return login.covered ? nowMs : AGY_SEPARATE;
  if (!login.covered) return match === "unknown" && (wasSame || !login.wasCovered) ? login.priorMs : AGY_SEPARATE;
  if (login.wasCovered) return login.priorMs;
  return match === "same" && login.otherWasCovered && login.priorMs !== AGY_SEPARATE ? login.priorMs : nowMs;
}

/** Ask each Antigravity login for its quota and append the readings of one of them. */
export async function pollAgyUsageCli(
  quotaFilePath: string,
  nowDate?: Date,
  homeDir = homedir(),
): Promise<AgyPollResult> {
  assertPathNotCredential(quotaFilePath);
  const prior = await storedAgyLogins(quotaFilePath);
  const resolved = await resolveAgyCommand(homeDir);
  if (!resolved) return { readings: [], logins: prior };

  const nowIso = formatUtcIso(nowDate ?? new Date());
  const nowMs = Date.parse(nowIso);
  const usageHome = await managedUsageHome(homeDir);
  const candidates: AgyLogin[] = [{ managed: false, env: process.env }];
  if (usageHome) {
    candidates.push({ managed: true, env: agyUsageEnv(usageHome) });
    if (resolved.managed) candidates.reverse();
  }

  const cachedPlan = await readAgyPlan(quotaFilePath);
  const [version, ...answers] = await Promise.all([
    execAgyCommand(resolved.binary, ["--version"], process.env, 3_000),
    ...candidates.map((login) => queryAgyLogin(resolved.binary, login, nowIso, cachedPlan)),
  ]);
  const chosen = chooseAgyLogin(answers, prior, nowMs);
  // T3 has no login of its own to ask. Its binary then uses the default login.
  const covered = usageHome ? chosen : {
    standalone: true,
    managed: resolved.managed || await managedBrain(homeDir) === undefined,
    weekly_reset: "", // Nothing was compared, so this confirms no match.
  };
  const changed = changedAccount(covered.weekly_reset, prior, nowMs);
  const logins: AgyLogins = {
    standalone: covered.standalone,
    managed: covered.managed,
    weekly_reset: covered.weekly_reset,
    standalone_since_ms: sinceMs({
      covered: covered.standalone, wasCovered: prior.standalone, otherWasCovered: prior.managed, priorMs: prior.standalone_since_ms,
    }, chosen.match, confirmedSame(prior), changed, nowMs),
    managed_since_ms: sinceMs({
      covered: covered.managed, wasCovered: prior.managed, otherWasCovered: prior.standalone, priorMs: prior.managed_since_ms,
    }, chosen.match, confirmedSame(prior), changed, nowMs),
  };
  const cliVersion = version === undefined ? "unknown" : normalizeCliVersion(version);
  const readings = chosen.readings.map((r) => ({ ...r, cli_version: cliVersion }));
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
    // Save the decision before the readings it explains. If either write fails, no reading
    // is left next to the previous account's decision. scanAntigravityLogs relies on this order.
    await saveAgyLogins(quotaFilePath, logins);
    await appendFile(quotaFilePath, lines.join("\n") + "\n", "utf8");
  }
  return { readings, logins };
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
  /** Logins covered by the quota readings. Defaults to the last stored decision. */
  readonly logins?: AgyLogins;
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
 * List the transcripts of the logins the quota covers, with the model to assume for
 * unlabeled turns. Picks transcript_full.jsonl over transcript.jsonl inside each
 * conversation folder so steps are never double-counted.
 */
async function coveredTranscripts(options: AntigravityScanOptions, logins: AgyLogins) {
  const standalone = logins.standalone ? options.brainDir : undefined;
  const managed = logins.managed && options.homeDir ? await managedBrain(options.homeDir) : undefined;
  const allTranscripts: string[] = [];
  const sinceByFile = new Map<string, number>();
  for (const root of new Set([standalone, managed])) {
    if (!root) continue;
    const files = await walkMatchingFiles(root, (_full, name) =>
      name === "transcript_full.jsonl" || name === "transcript.jsonl");
    allTranscripts.push(...files);
    const since = root === standalone ? logins.standalone_since_ms : logins.managed_since_ms;
    for (const file of files) sinceByFile.set(file, since);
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

  let defaultModel = files.length && logins.standalone ? await readDefaultAgyModel(options.settingsFilePath) : "unknown";
  if (defaultModel === "unknown" && files.length && logins.managed && options.homeDir) {
    const managedSettings = await managedSettingsFile(options.homeDir);
    if (managedSettings) defaultModel = await readDefaultAgyModel(managedSettings);
  }
  return { files, defaultModel, sinceByFile };
}

/**
 * Scan Antigravity CLI local conversation transcripts incrementally. Transcripts of an
 * uncovered login stay unread, so they still count if it proves to share the account.
 * Turns and quota from before a login became covered are skipped.
 */
export async function scanAntigravityLogs(
  options: AntigravityScanOptions,
): Promise<ProviderScanResult> {
  const chunkBuffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const ignore = options.ignoreCursors === true;
  // Stats and dry runs take no lock. A poll saves its decision before its readings, so
  // reading them in the opposite order never pairs new readings with an old decision.
  const quotas = await readStoredQuotaFile("antigravity", options.quotaFilePath, {
    cursors: options.cursors,
    ignoreCursors: ignore,
    chunkBuffer,
  });
  const logins = options.logins ?? await storedAgyLogins(options.quotaFilePath);
  const { files, defaultModel, sinceByFile } = await coveredTranscripts(options, logins);

  const turns: Array<TokenTurnEvent> = [];
  let totalBytes = 0;

  for (const filePath of files) {
    const prev = ignore ? undefined : options.cursors.get(filePath);
    const fileTurns: Array<TokenTurnEvent> = [];
    const since = sinceByFile.get(filePath) ?? 0;
    const { bytesRead, nextOffset, fileSize } = await scanAppendedLines({
      filePath,
      previousOffset: prev?.offset ?? 0,
      chunkBuffer,
      shouldDecodeLine: isRelevantAgyLineBytes,
      onLine: (line) => {
        processAgyTranscriptLine(line, defaultModel, fileTurns);
      },
    });
    for (const turn of fileTurns) if (turn.timestamp_ms > since) turns.push(turn);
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

  const sinceMs = quotaSinceMs(logins);
  return {
    provider: "antigravity",
    turns,
    quotas: quotas.filter((q) => q.timestamp_ms >= sinceMs),
    since_ms: sinceMs,
    filesScanned: files.length,
    bytesRead: totalBytes,
  };
}
