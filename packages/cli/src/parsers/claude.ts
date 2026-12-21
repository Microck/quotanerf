import { appendFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { formatUtcIso, type PlanTier } from "@quotanerf/shared";
import { accountTag, claudeAccountIdentifier } from "../account-tag.ts";
import type { ClaudeMessageWatermark, FileCursor } from "../config.ts";
import { assertPathNotCredential } from "../paths.ts";
import {
  normalizeCliVersion,
  normalizeModelId,
  readStoredQuotaFile,
  scanAppendedLines,
  STREAM_CHUNK_BYTES,
  unixSecondsToIsoUtc,
  walkMatchingFiles,
  type ProviderScanResult,
  type TokenTurnEvent,
} from "./types.ts";

const BUF_ASSISTANT = Buffer.from("assistant");
const BUF_USAGE = Buffer.from("usage");

function isRelevantClaudeLineBytes(lineBytes: Buffer): boolean {
  return lineBytes.includes(BUF_ASSISTANT) && lineBytes.includes(BUF_USAGE);
}

const ClaudeUsage = Schema.Struct({
  input_tokens: Schema.optionalKey(Schema.Finite),
  cache_read_input_tokens: Schema.optionalKey(Schema.Finite),
  cache_creation_input_tokens: Schema.optionalKey(Schema.Finite),
  output_tokens: Schema.optionalKey(Schema.Finite),
});

const ClaudeProjectLine = Schema.Struct({
  requestId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  type: Schema.optionalKey(Schema.String),
  timestamp: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(
    Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      model: Schema.optionalKey(Schema.String),
      stop_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
      usage: Schema.optionalKey(ClaudeUsage),
    }),
  ),
});

const ClaudeStatus = Schema.fromJsonString(Schema.Struct({
  loggedIn: Schema.Boolean,
  subscriptionType: Schema.optionalKey(Schema.NullOr(Schema.String)),
  planTier: Schema.optionalKey(Schema.NullOr(Schema.String)),
  orgId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  email: Schema.optionalKey(Schema.NullOr(Schema.String)),
}));

function signedInSubscription(text: string) {
  const decoded = Schema.decodeUnknownOption(ClaudeStatus)(text);
  if (Option.isNone(decoded) || !decoded.value.loggedIn) return undefined;
  return { subscription: decoded.value.subscriptionType?.toLowerCase(), planTier: decoded.value.planTier };
}

/**
 * The user identifier behind Claude's account tag, kept in memory only. Undefined when
 * signed out. See claudeAccountIdentifier for why Team seats add the email.
 */
export function claudeIdentifierFromStatus(text: string | undefined): ReadonlyArray<string | undefined> | undefined {
  const decoded = Schema.decodeUnknownOption(ClaudeStatus)(text ?? "");
  if (Option.isNone(decoded) || !decoded.value.loggedIn) return undefined;
  const { subscriptionType, orgId, email } = decoded.value;
  return claudeAccountIdentifier(subscriptionType, orgId, email);
}

export function claudeAccountTag(statusText: string | undefined, weeklyResetIso: string | undefined): string | undefined {
  const identifier = claudeIdentifierFromStatus(statusText);
  return identifier === undefined ? undefined : accountTag("claude", weeklyResetIso, identifier);
}

// Team seats report subscriptionType "team" with planTier "other" for both Standard
// (1.25x Pro) and Premium (6.25x Pro), so Team stays unmapped. Users pick their seat
// with an explicit claude_team_standard or claude_team_premium override instead.
export function claudePlanFromStatus(text: string): PlanTier | undefined {
  const status = signedInSubscription(text);
  const planTier = status?.planTier;
  switch (status?.subscription) {
    case "pro": return "claude_pro_20";
    case "ultra": return "claude_max_200";
    case "max":
      if (planTier === "max_5x") return "claude_max_100";
      if (planTier === "max_20x") return "claude_max_200";
  }
  return undefined;
}

const runClaude = promisify(execFile);

// npm can leave a placeholder in bin/claude.exe when install scripts are disabled.
// Only use the launcher shipped beside the selected Claude package.
async function npmLauncher() {
  for (const dir of (process.env["PATH"] ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const command = await realpath(path.join(dir, process.platform === "win32" ? "claude.cmd" : "claude")).catch(() => undefined);
    if (!command) continue;
    const root = process.platform === "win32"
      ? path.join(path.dirname(command), "node_modules", "@anthropic-ai", "claude-code")
      : path.dirname(path.dirname(command));
    if (process.platform !== "win32" && !command.endsWith("/@anthropic-ai/claude-code/bin/claude.exe")) return;
    const launcher = path.join(root, "cli-wrapper.cjs");
    if (await realpath(launcher).catch(() => undefined) !== launcher) {
      throw new Error("Claude’s npm launcher is missing or invalid.");
    }
    return launcher;
  }
}

export async function queryClaude(args: string[], timeout: number) {
  const options = { timeout, maxBuffer: 65536, windowsHide: true };
  try {
    return await runClaude("claude", args, options);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error;
    const placeholder = error.code === 126 && "stderr" in error && Schema.is(Schema.String)(error.stderr) &&
      error.stderr.includes("claude native binary not installed");
    if (!placeholder && !(process.platform === "win32" && error.code === "ENOENT")) throw error;
    const launcher = await npmLauncher();
    if (!launcher) throw error;
    const output = await runClaude(process.execPath, [launcher, ...args], options);
    return { ...output, npmLauncher: true };
  }
}

export async function readClaudeStatus(): Promise<string | undefined> {
  try {
    const { stdout } = await queryClaude(["auth", "status", "--json"], 3000);
    return stdout;
  } catch {
    // Status can contain account details. Never log the response or subprocess error.
    return undefined;
  }
}

export async function detectClaudePlan(): Promise<PlanTier | undefined> {
  const status = await readClaudeStatus();
  return status === undefined ? undefined : claudePlanFromStatus(status);
}

/** True when the signed-in Claude account is on a Team seat, whose size status can't tell. */
export async function detectClaudeTeam(): Promise<boolean> {
  const status = await readClaudeStatus();
  return status !== undefined && signedInSubscription(status)?.subscription === "team";
}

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
    Schema.StructWithRest(
      Schema.Struct({ type: Schema.optionalKey(Schema.String), command: Schema.String }),
      [Schema.Record(Schema.String, Schema.Json)],
    ),
  ),
});

function claudeMessageKey(messageId: string | undefined, requestId: string | null | undefined) {
  if (!messageId) return undefined;
  const request = requestId?.trim();
  return request ? messageId + ":" + request : messageId;
}

function skipClaudeUsage(rec: typeof ClaudeProjectLine.Type) {
  const message = rec.message;
  const usage = message?.usage;
  // Vertex requests are billed outside Claude subscriptions.
  if (message?.id?.includes("_vrtx_") || rec.requestId?.includes("_vrtx_") ||
      /^claude-.*@\d{8}$/.test(message?.model ?? "")) return true;
  return message?.stop_reason === null && (usage?.input_tokens ?? 0) > 0 &&
    usage?.output_tokens === 0 && usage.cache_read_input_tokens === undefined &&
    usage.cache_creation_input_tokens === undefined;
}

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
  readPlan?: () => Promise<PlanTier | undefined>,
  readIdentifier?: () => Promise<ReadonlyArray<string | undefined> | undefined>,
): Promise<number> {
  assertPathNotCredential(quotaFilePath);
  const decoded = Schema.decodeUnknownOption(ClaudeStatusLineJson)(stdinJson);
  if (Option.isNone(decoded)) return 0;

  const data = decoded.value;
  const limits = data.rate_limits;
  if (!limits || ![limits.five_hour, limits.seven_day].some(win => win && win.resets_at > 0)) return 0;

  const ts = formatUtcIso(nowDate ?? new Date());
  const plan = await readPlan?.();
  const identifier = await readIdentifier?.();
  const weekly = limits.seven_day;
  // Both windows carry the tag of the weekly window, the only one that rotates it.
  const tag = identifier === undefined || !weekly || !(weekly.resets_at > 0)
    ? undefined
    : accountTag("claude", unixSecondsToIsoUtc(weekly.resets_at), identifier);
  const model = normalizeModelId(data.model?.id);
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
          detected_plan_tier: plan,
          account_tag: tag,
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
  /** True when an older QuotaNerf status line was rewritten to the installed runner. */
  readonly migrated?: boolean;
}

/** Status line commands written by QuotaNerf 0.1.23 and earlier, resolved from npm on every refresh. */
const LEGACY_HOOK_MARKER = /\bquotanerf(?:@\S+)?\s+hook\s+claude-statusline\b/;
const LOCAL_HOOK_MARKER = /\bquotanerf-sync(?:\.exe)?(?:['"]|\s|$).*--claude-status(?:\s|$)/;
const QUOTED = String.raw`'(?:[^']|'\\'')*'`;
const LOCAL_HOOK = new RegExp(`^(${QUOTED}) --claude-status((?: ${QUOTED})*)(?: --chain (${QUOTED}))?$`);
const LEGACY_HOOK = new RegExp(`^npx --yes quotanerf hook claude-statusline(?: --chain (${QUOTED}))?$`);

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function shellUnquote(quoted: string): string {
  return quoted.slice(1, -1).replaceAll("'\\''", "'");
}

/**
 * The Claude Code status line runs the installed runner's --claude-status mode, like the
 * Antigravity hook. It never resolves a package from the network. Claude Code runs status
 * line commands through a POSIX shell, so arguments use single quotes.
 */
export function claudeStatusLineCommand(runnerArgv: ReadonlyArray<string>, chain?: string): string {
  const [runner, ...dirs] = runnerArgv;
  if (runner === undefined) throw new Error("Missing QuotaNerf runner path.");
  const chained = chain === undefined ? [] : ["--chain", shellQuote(chain)];
  return [shellQuote(runner), "--claude-status", ...dirs.map(shellQuote), ...chained].join(" ");
}

export interface ClaudeStatusLineHook {
  /** local: the installed runner. npx: an older hook that npm resolves on every refresh. */
  kind: "local" | "npx";
  runner?: string;
  /** The user's own status line command that QuotaNerf forwards input to. */
  chain?: string;
}

/** Recognize the exact status line commands QuotaNerf writes. */
export function parseClaudeStatusLineHook(command: string): ClaudeStatusLineHook | undefined {
  const local = LOCAL_HOOK.exec(command);
  const legacy = local === null ? LEGACY_HOOK.exec(command) : null;
  const runner = local?.[1];
  const chain = local === null ? legacy?.[1] : local[3];
  if (local === null && legacy === null) return undefined;
  const hook: ClaudeStatusLineHook = { kind: runner === undefined ? "npx" : "local" };
  if (runner !== undefined) hook.runner = shellUnquote(runner);
  if (chain !== undefined) hook.chain = shellUnquote(chain);
  return hook;
}

function isCustomQuotaNerfStatusLine(command: string): boolean {
  return LEGACY_HOOK_MARKER.test(command) || LOCAL_HOOK_MARKER.test(command);
}

async function readClaudeSettings(settingsFilePath: string) {
  assertPathNotCredential(settingsFilePath);
  let rawText = "{}";
  try {
    rawText = await readFile(settingsFilePath, "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const rawMap = Schema.decodeUnknownOption(SettingsRecordJson)(rawText);
  if (Option.isNone(rawMap)) throw new Error("Claude settings contain invalid JSON. Fix settings.json before installing the status line.");
  const parsedSettings = Schema.decodeUnknownOption(ClaudeSettings)(rawMap.value);
  if (Option.isNone(parsedSettings)) throw new Error("Cannot safely update the existing Claude status line.");
  return { raw: rawMap.value, settings: parsedSettings.value };
}

export async function canInstallClaudeHook(settingsFilePath: string): Promise<boolean> {
  const command = (await readClaudeSettings(settingsFilePath)).settings.statusLine?.command;
  return command === undefined || parseClaudeStatusLineHook(command) !== undefined || !isCustomQuotaNerfStatusLine(command);
}

/** The QuotaNerf status line currently configured for Claude Code, if any. */
export async function readClaudeStatusLineHook(
  settingsFilePath: string,
): Promise<ClaudeStatusLineHook | { readonly kind: "custom" } | undefined> {
  const command = await readClaudeSettings(settingsFilePath)
    .then(({ settings }) => settings.statusLine?.command, () => undefined);
  if (command === undefined) return undefined;
  return parseClaudeStatusLineHook(command) ?? (isCustomQuotaNerfStatusLine(command) ? { kind: "custom" } : undefined);
}

/**
 * Point ~/.claude/settings.json at the installed runner's status line mode while
 * preserving any existing user statusLine command via --chain. An older npx hook
 * is rewritten in place and keeps its chained command.
 */
export async function installClaudeStatusLineHook(
  settingsFilePath: string,
  runnerArgv: ReadonlyArray<string>,
  saveOriginal?: (command: string | undefined) => Promise<void>,
): Promise<StatusLineInstallResult> {
  const { raw, settings } = await readClaudeSettings(settingsFilePath);
  const existingCmd = settings.statusLine?.command;
  const existingHook = existingCmd === undefined ? undefined : parseClaudeStatusLineHook(existingCmd);
  // A hand-edited QuotaNerf command: neither chain it nor guess the user's original.
  if (existingHook === undefined && existingCmd !== undefined && isCustomQuotaNerfStatusLine(existingCmd)) return { installed: false };
  const original = existingHook === undefined ? existingCmd : existingHook.chain;
  const command = claudeStatusLineCommand(runnerArgv, original);
  if (existingCmd === command) return { installed: true, previousCommand: undefined };

  const nextObj = { ...raw };
  nextObj["statusLine"] = {
    ...settings.statusLine,
    type: "command",
    command,
  };

  await saveOriginal?.(original);
  await mkdir(path.dirname(settingsFilePath), { recursive: true });
  await writeFile(settingsFilePath, JSON.stringify(nextObj, null, 2) + "\n", "utf8");
  return { installed: true, previousCommand: original, migrated: existingHook !== undefined };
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
  if (Option.isNone(parsedSettings)) return false;
  const currentCmd = parsedSettings.value.statusLine?.command;
  if (currentCmd === undefined || parseClaudeStatusLineHook(currentCmd) === undefined) {
    return false;
  }

  const nextObj = { ...rawMap.value };
  const restore = originalCommand ?? parseClaudeStatusLineHook(currentCmd)?.chain;
  if (restore !== undefined && restore.trim().length > 0) {
    nextObj["statusLine"] = { ...parsedSettings.value.statusLine, command: restore };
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

function processClaudeLine(
  line: string,
  filePath: string,
  batchBest: Map<string, PendingMessageSnapshot>,
  nextAnonymousIndex: () => number,
): void {
  const decoded = Schema.decodeUnknownOption(ClaudeProjectLineJson)(line);
  if (Option.isNone(decoded)) return;

  const rec = decoded.value;
  if (rec.type !== "assistant" || rec.message?.usage === undefined || rec.timestamp === undefined) {
    return;
  }
  const tsMs = Date.parse(rec.timestamp);
  if (Number.isNaN(tsMs)) return;

  if (skipClaudeUsage(rec)) return;
  const usage = rec.message.usage;
  const inputTokens = Math.max(0, Math.round(usage.input_tokens ?? 0));
  const cachedTokens = Math.max(0, Math.round(usage.cache_read_input_tokens ?? 0));
  const cacheWriteTokens = Math.max(0, Math.round(usage.cache_creation_input_tokens ?? 0));
  const outputTokens = Math.max(0, Math.round(usage.output_tokens ?? 0));
  if (inputTokens + cachedTokens + cacheWriteTokens + outputTokens <= 0) return;

  const msgId = claudeMessageKey(rec.message.id, rec.requestId) ?? `${filePath}#${nextAnonymousIndex()}`;
  const existing = batchBest.get(msgId);
  if (existing === undefined || outputTokens >= existing.outputTokens) {
    batchBest.set(msgId, {
      messageId: msgId,
      timestampMs: tsMs,
      timestampIso: formatUtcIso(new Date(tsMs)),
      model: normalizeModelId(rec.message.model),
      cliVersion: normalizeCliVersion(rec.version),
      inputTokens,
      cachedTokens,
      cacheWriteTokens,
      outputTokens,
    });
  }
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
  const chunkBuffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);

  for (const filePath of files) {
    const prev = ignore ? undefined : options.cursors.get(filePath);
    const batchBest = new Map<string, PendingMessageSnapshot>();
    let anonymousIndex = 0;
    const nextAnonymousIndex = () => anonymousIndex++;
    const { bytesRead, nextOffset, fileSize } = await scanAppendedLines({
      filePath,
      previousOffset: prev?.offset ?? 0,
      chunkBuffer,
      shouldDecodeLine: isRelevantClaudeLineBytes,
      onLine: (line) => {
        processClaudeLine(line, filePath, batchBest, nextAnonymousIndex);
      },
    });
    if (bytesRead === 0) continue;
    totalBytes += bytesRead;

    applyClaudeWatermarks(batchBest, options.watermarks, ignore, turns);

    if (!ignore) {
      options.cursors.set(filePath, {
        path: filePath,
        offset: nextOffset,
        inode_size: fileSize,
      });
    }
  }

  const quotas = await readStoredQuotaFile("claude", options.quotaFilePath, {
    cursors: options.cursors,
    ignoreCursors: ignore,
    chunkBuffer,
  });
  return {
    provider: "claude",
    turns,
    quotas,
    filesScanned: files.length,
    bytesRead: totalBytes,
  };
}
