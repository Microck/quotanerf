import type { SyncLock } from "./sync-lock.ts";
import { pollProxy } from "./proxy.ts";
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import { promisify } from "node:util";
import {
  MIN_REPORT_DELTA,
  computeTokenUsd,
  totalTokensOf,
  fitWeightedQuantileRegression,
  formatUtcIso,
  PROVIDERS,
  resolveTokenPrices,
  WINDOW_TYPES,
  Provider,
  type TelemetryPayload,
  type WindowType,
} from "@quotanerf/shared";
import { buildSettledBurstsWithCarryover, type BuiltBurstEntry } from "./burst-builder.ts";
import {
  getConfiguredPlanTier,
  loadState,
  readConfig,
  readState,
  writeState,
  type ClaudeMessageWatermark,
  type CliConfig,
  type CliState,
  type FileCursor,
  type PendingUploadEntry,
  type StoredQuotaAnchor,
  type StoredTurnEvent,
} from "./config.ts";
import { managedBrain, pollAgyUsageCli, resolveAgyCommand, scanAntigravityLogs } from "./parsers/antigravity.ts";
import { queryClaude, scanClaudeLogs } from "./parsers/claude.ts";
import { scanCodexLogs } from "./parsers/codex.ts";
import { OmpSeenStore, pollOmpUsageCli, scanOmpLogs } from "./parsers/omp.ts";
import {
  scanAppendedLines,
  latestQuotaForWindow,
  readStoredQuotaFile,
  type ProviderScanResult,
  type QuotaSnapshotEvent,
} from "./parsers/types.ts";
import type { CliPaths } from "./paths.ts";

const execFileAsync = promisify(execFile);

export interface DetectedProviderCli {
  readonly provider: Provider;
  readonly binary: string;
  readonly source: "cli" | "data_only" | "not_detected" | "broken";
  readonly notice?: string | undefined;
  readonly hasLocalData?: boolean;
  readonly version: string | null;
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function commandMissing(code: string | undefined, binary: string, env: NodeJS.ProcessEnv) {
  if (code !== "EACCES") return code === "ENOENT";
  if (path.isAbsolute(binary)) {
    const entry = await stat(binary).catch(() => undefined);
    return !entry?.isFile();
  }
  // A directory named like the command on PATH also causes EACCES on Unix.
  for (const dir of (env["PATH"] ?? "").split(path.delimiter)) {
    const entry = await stat(path.join(dir, binary)).catch(() => undefined);
    if (entry?.isFile()) return false;
  }
  return true;
}

async function hasProviderLogs(provider: Provider, logDir: string | undefined, homeDir: string | undefined): Promise<boolean> {
  if (logDir !== undefined && await dirExists(logDir)) return true;
  if (provider === "antigravity" && homeDir !== undefined) {
    return (await managedBrain(homeDir)) !== undefined;
  }
  return false;
}

export async function detectInstalledClis(
  paths?: CliPaths,
): Promise<ReadonlyArray<DetectedProviderCli>> {
  const candidates: ReadonlyArray<{
    readonly provider: Provider;
    readonly binary: string;
    readonly logDir?: string | undefined;
  }> = [
    { provider: "codex", binary: "codex", logDir: paths?.codexSessionsDir },
    { provider: "claude", binary: "claude", logDir: paths?.claudeProjectsDir },
    { provider: "antigravity", binary: "agy", logDir: paths?.antigravityBrainDir },
  ];

  return Promise.all(
    candidates.map(async (item): Promise<DetectedProviderCli> => {
      const agy = item.provider === "antigravity" ? await resolveAgyCommand(paths?.homeDir) : undefined;
      const execBinary = agy?.binary ?? item.binary;
      const displayBinary = agy ? path.basename(agy.binary) : item.binary;
      try {
        const out = item.provider === "claude"
          ? await queryClaude(["--version"], 2500)
          : await execFileAsync(execBinary, ["--version"], { env: process.env, timeout: 2500, windowsHide: true });
        const firstLine = (out.stdout.trim() || out.stderr.trim()).split("\n")[0] ?? "";
        return {
          provider: item.provider,
          binary: displayBinary,
          source: "cli",
          notice: "npmLauncher" in out ? "Using Claude’s npm launcher. Check your installation with claude --version." : undefined,
          version: firstLine.length > 0 ? firstLine : null,
        };
      } catch (error) {
        const logsFound = await hasProviderLogs(item.provider, item.logDir, paths?.homeDir);
        const code = error instanceof Error && "code" in error && Schema.is(Schema.String)(error.code) ? error.code : undefined;
        if (!await commandMissing(code, execBinary, process.env)) {
          const notice = agy?.managed
            ? `Managed Antigravity binary at ${execBinary} failed --version. Repair T3 Code’s Antigravity tool installation.`
            : `Run ${displayBinary} --version to see the error, then repair the installation.`;
          return {
            provider: item.provider, binary: displayBinary, source: "broken", version: null, hasLocalData: logsFound,
            notice,
          };
        }
        return {
          provider: item.provider,
          binary: displayBinary,
          source: logsFound ? "data_only" : "not_detected",
          version: null,
        };
      }
    }),
  );
}

const UploadReceipt = Schema.fromJsonString(Schema.Struct({
  sent_at: Schema.String,
  status: Schema.Int,
  payload: Schema.Struct({
    provider: Provider, end_ts: Schema.String,
    delta_input_tokens: Schema.Int, delta_cached_tokens: Schema.Int,
    delta_cache_write_tokens: Schema.optionalKey(Schema.Int), delta_output_tokens: Schema.Int, delta_reasoning_tokens: Schema.Int,
  }),
}));

const probeAdvice = new Map(Object.entries({
  unsafe_folder: "Claude needs an empty, private claude-usage directory in the QuotaNerf data folder.",
  signed_out: "Sign in to Claude Code on this machine.",
  trust_required: "Open Claude in the claude-usage folder inside QuotaNerf’s data directory and review its trust prompt.",
  unavailable: "Open Claude Code and check whether /usage shows percentages and reset times.",
  unknown_plan: "Claude did not identify this subscription. Check your plan in Claude Code.",
  launch_failed: "Check that claude --version works and update Claude Code.",
}));

export async function collectionHealth(paths: CliPaths, config: CliConfig, detected: readonly DetectedProviderCli[]) {
  const state = await readState(paths);
  const decodeReceipt = Schema.decodeUnknownOption(UploadReceipt);
  const receipts = new Map<Provider, { sent: string; usage: string; quotaOnly: boolean }>();
  await scanAppendedLines({
    filePath: paths.sentLogFile, previousOffset: 0,
    onLine: line => {
      const row = decodeReceipt(line);
      if (Option.isNone(row)) return;
      const { payload, sent_at, status } = row.value;
      if (status < 200 || status >= 300) return;
      const previous = receipts.get(payload.provider);
      if (previous && Date.parse(previous.usage) > Date.parse(payload.end_ts)) {
        previous.sent = sent_at;
        return;
      }
      receipts.set(payload.provider, { sent: sent_at, usage: payload.end_ts, quotaOnly: totalTokensOf(payload) === 0 });
    },
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const now = Date.now();
  const providers = Object.fromEntries(detected.map(({ provider, source }) => {
    const receipt = receipts.get(provider);
    const anchor = state.pending_anchors.filter(q => q.provider === provider)
      .sort((a, b) => b.timestamp_ms - a.timestamp_ms)[0];
    const sample = state.last_quota_ms?.[provider] ?? anchor?.timestamp_ms;
    const queued = state.pending_uploads.filter(entry => entry.payload.provider === provider).length;
    const tier = config.proxy && provider !== "antigravity"
      ? undefined
      : config.plan_tiers[provider] ?? anchor?.detected_plan_tier;
    const probe = provider === "claude" ? state.claude_probe : undefined;
    const advice = probe && probe.checked_ms >= (sample ?? 0) ? probeAdvice.get(probe.outcome) : undefined;
    function reason() {
      if (!config.sharing_enabled) return "Sharing is paused.";
      if (queued) return "Reports are waiting for upload. Check the network and run quotanerf sync.";
      if (config.proxy && provider !== "antigravity") return "CLIProxyAPI enabled. Local session scanning skipped.";
      if (advice) return advice;
      if (source === "not_detected") return "No CLI or usage logs found.";
      if (!sample) return "Waiting for a quota reading.";
      if (!tier) return "No recognized plan for the latest quota reading.";
      if (now - sample > 86400000) return "No new quota reading in the past 24 hours.";
      if (anchor && anchor.used_percent >= 100 && Date.parse(anchor.resets_at_iso) > now) {
        return "Quota exhausted. Waiting for the next reset.";
      }
      if (receipt && now - Date.parse(receipt.usage) < 86400000) {
        return receipt.quotaOnly ? "Quota changed without matching local tokens. Sent for diagnostics only." : "Uploaded recent usage.";
      }
      if (!state.pending_turns.some(turn => turn.provider === provider)) return "Waiting for local token usage after a quota reading.";
      return `Waiting for a change of ${MIN_REPORT_DELTA["5h"]} percentage points in five hours or ${MIN_REPORT_DELTA["7d"]} in a week.`;
    }
    return [provider, {
      status: reason(), plan: tier ?? null, last_quota_at: sample ? new Date(sample).toISOString() : null,
      last_upload_at: receipt?.sent ?? null, latest_uploaded_usage_at: receipt?.usage ?? null, queued,
    }];
  }));
  const last = state.last_sync_at;
  return { last_check_at: last ?? null, check_overdue: config.scheduler_installed && (!last || now - Date.parse(last) > 3600000), providers };
}

export interface ScanSingleProviderOptions {
  readonly provider: Provider;
  readonly paths: CliPaths;
  readonly cursors: Map<string, FileCursor>;
  readonly watermarks: Map<string, ClaudeMessageWatermark>;
  readonly ompSeen: OmpSeenStore;
  readonly ignoreCursors: boolean;
  readonly pollAgy: boolean;
  readonly pollOmp: boolean;
}

export async function scanSingleProvider(
  options: ScanSingleProviderOptions,
): Promise<ProviderScanResult> {
  if (options.provider === "codex") {
    const codex = await scanCodexLogs({
      sessionsDir: options.paths.codexSessionsDir,
      cursors: options.cursors,
      ignoreCursors: options.ignoreCursors,
    });
    // OMP and Pi openai-codex turns, `omp usage` windows, and the Pi extension's
    // rate-limit log all join the codex stream.
    if (options.pollOmp) {
      await pollOmpUsageCli(options.paths.ompQuotaFile).catch(() => []);
    }
    const omp = await scanOmpLogs({
      sessionDirs: options.paths.agentSessionDirs,
      cursors: options.cursors,
      seen: options.ompSeen,
      ignoreCursors: options.ignoreCursors,
    });
    const agentQuotas: Array<QuotaSnapshotEvent> = [];
    for (const quotaFile of [options.paths.ompQuotaFile, options.paths.piQuotaFile]) {
      agentQuotas.push(...await readStoredQuotaFile("codex", quotaFile, {
        cursors: options.cursors,
        ignoreCursors: options.ignoreCursors,
      }));
    }
    return {
      ...codex,
      turns: [...codex.turns, ...omp.turns],
      quotas: [...codex.quotas, ...agentQuotas],
      filesScanned: codex.filesScanned + omp.filesScanned,
      bytesRead: codex.bytesRead + omp.bytesRead,
    };
  }
  if (options.provider === "claude") {
    return scanClaudeLogs({
      projectsDir: options.paths.claudeProjectsDir,
      quotaFilePath: options.paths.claudeQuotaFile,
      cursors: options.cursors,
      watermarks: options.watermarks,
      ignoreCursors: options.ignoreCursors,
    });
  }
  if (options.pollAgy) {
    await pollAgyUsageCli(options.paths.antigravityQuotaFile, undefined, options.paths.homeDir).catch(() => []);
  }
  return scanAntigravityLogs({
    homeDir: options.paths.homeDir,
    brainDir: options.paths.antigravityBrainDir,
    settingsFilePath: options.paths.antigravitySettingsFile,
    quotaFilePath: options.paths.antigravityQuotaFile,
    cursors: options.cursors,
    ignoreCursors: options.ignoreCursors,
  });
}

function dedupeQuotas(
  prior: ReadonlyArray<QuotaSnapshotEvent>,
  fresh: ReadonlyArray<QuotaSnapshotEvent>,
): ReadonlyArray<QuotaSnapshotEvent> {
  const seen = new Set<string>();
  const out: Array<QuotaSnapshotEvent> = [];
  for (const q of [...prior, ...fresh]) {
    const k = `${q.window_type}|${q.timestamp_ms}|${q.used_percent}|${q.resets_at_iso}|${q.detected_plan_tier ?? ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(q);
  }
  return out;
}

function toStoredAnchor(q: QuotaSnapshotEvent): StoredQuotaAnchor {
  let anchor: StoredQuotaAnchor = {
    provider: q.provider,
    timestamp_ms: q.timestamp_ms,
    timestamp_iso: q.timestamp_iso,
    window_type: q.window_type,
    used_percent: q.used_percent,
    resets_at_iso: q.resets_at_iso,
  };
  if (q.detected_plan_tier !== undefined) {
    anchor = { ...anchor, detected_plan_tier: q.detected_plan_tier };
  }
  if (q.model !== undefined) {
    anchor = { ...anchor, model: q.model };
  }
  if (q.cli_version !== undefined) {
    anchor = { ...anchor, cli_version: q.cli_version };
  }
  return anchor;
}

export interface FullLocalScanResult {
  readonly proxyAccounts?: number | undefined;
  readonly config: CliConfig;
  readonly state: CliState;
  readonly scans: ReadonlyArray<ProviderScanResult>;
  readonly bursts: ReadonlyArray<BuiltBurstEntry>;
}

export interface ScanLocalOptions {
  readonly lock?: SyncLock | undefined;
  readonly paths: CliPaths;
  readonly providers?: ReadonlyArray<Provider> | undefined;
  readonly dryRun?: boolean;
  readonly pollAgy?: boolean;
  readonly pollOmp?: boolean;
  readonly minDelta5h?: number;
  readonly minDelta7d?: number;
}

/** Dry runs reread every log from the start, so they also start with no OMP marks. */
function ompSeenStore(state: CliState, dryRun: boolean): OmpSeenStore {
  return dryRun ? new OmpSeenStore([], 0) : new OmpSeenStore(state.omp_seen ?? [], state.omp_floor_ms ?? 0);
}

export async function scanLocalProviders(options: ScanLocalOptions): Promise<FullLocalScanResult> {
  const [config, loaded] = await Promise.all([readConfig(options.paths), loadState(options.paths)]);
  const { state } = loaded;
  const isDryRun = options.dryRun === true;

  const cursors = new Map<string, FileCursor>();
  for (const c of state.cursors) cursors.set(c.path, c);

  const watermarks = new Map<string, ClaudeMessageWatermark>();
  for (const w of state.claude_watermarks) watermarks.set(w.message_id, w);
  const ompSeen = ompSeenStore(state, isDryRun);

  const emittedKeys = new Set<string>(isDryRun ? [] : state.emitted_burst_keys);
  const targetProviders = options.providers ?? PROVIDERS;
  const targetSet = new Set<Provider>(targetProviders);

  const local = targetProviders.filter(p => !config.proxy || p === "antigravity");
  const rawScans = await Promise.all(
    local.map((provider) =>
      scanSingleProvider({
        provider,
        paths: options.paths,
        cursors,
        watermarks,
        ompSeen,
        ignoreCursors: isDryRun,
        pollAgy: options.pollAgy === true,
        pollOmp: options.pollOmp === true,
      }),
    ),
  );

  // Also cover rotated logs and files first discovered after proxy disable.
  const cutoff = state.local_since_ms;
  const scans = rawScans.map(scan => !cutoff || scan.provider === "antigravity" ? scan : {
    ...scan,
    turns: scan.turns.filter(t => t.timestamp_ms > cutoff),
    quotas: scan.quotas.filter(q => q.timestamp_ms > cutoff),
  });

  // Keep untouched providers' carryover anchors & turns intact when scanning a subset.
  const nextAnchors: Array<StoredQuotaAnchor> = state.pending_anchors.filter(
    (a) => !targetSet.has(a.provider),
  );
  const nextPendingTurns: Array<StoredTurnEvent> = state.pending_turns.filter(
    (t) => !targetSet.has(t.provider),
  );

  const pendingUploadsMap = new Map<string, PendingUploadEntry>();
  if (!isDryRun) {
    for (const item of state.pending_uploads) {
      pendingUploadsMap.set(item.key, item);
    }
  }

  const newlyBuilt: Array<BuiltBurstEntry> = [];
  const lastQuota = { ...state.last_quota_ms };
  for (const scan of scans) {
    for (const q of scan.quotas) lastQuota[q.provider] = Math.max(lastQuota[q.provider] ?? 0, q.timestamp_ms);
    const mergedQuotas = isDryRun
      ? scan.quotas
      : dedupeQuotas(
          state.pending_anchors.filter((a) => a.provider === scan.provider),
          scan.quotas,
        );
    // All provider parsers advance byte cursors and message watermarks, so newly read
    // turns are disjoint from prior pending_turns and must keep full event multiplicity.
    const mergedTurns = isDryRun
      ? scan.turns
      : [...state.pending_turns.filter((t) => t.provider === scan.provider), ...scan.turns];

    const carried = buildSettledBurstsWithCarryover({
      provider: scan.provider,
      planTier: getConfiguredPlanTier(config, scan.provider),
      machineId: config.machine_id,
      turns: mergedTurns,
      quotas: mergedQuotas,
      emittedKeys,
      minDelta5h: options.minDelta5h,
      minDelta7d: options.minDelta7d,
    });

    for (const item of carried.bursts) {
      newlyBuilt.push(item);
      emittedKeys.add(item.key);
      if (!isDryRun && !pendingUploadsMap.has(item.key)) {
        pendingUploadsMap.set(item.key, { key: item.key, payload: item.payload });
      }
    }
    if (!isDryRun) {
      for (const anchor of carried.nextAnchors) nextAnchors.push(toStoredAnchor(anchor));
      for (const turn of carried.remainingTurns) nextPendingTurns.push(turn);
    }
  }

  const nextState: CliState = {
    ...state,
    last_quota_ms: lastQuota,
    version: 1,
    cursors: [...cursors.values()],
    claude_watermarks: [...watermarks.values()],
    omp_seen: ompSeen.items,
    omp_floor_ms: ompSeen.floorMs,
    emitted_burst_keys: [...emittedKeys],
    pending_anchors: nextAnchors,
    pending_turns: nextPendingTurns,
    pending_uploads: [...pendingUploadsMap.values()],
    last_sync_at: formatUtcIso(),
  };

  const result = { config, state: nextState, scans, bursts: newlyBuilt };
  const collected = local.length === targetProviders.length ? result :
    await withProxy(options, state, result, async () => {
      // Invalidate the old cursor before draining. Compare against our own checkpoint on lock loss.
      const { proxy: previous, ...rest } = nextState;
      if (previous) loaded.hash = await writeState(options.paths, rest, options.lock, loaded.hash);
    });
  if (!isDryRun) await writeState(options.paths, collected.state, options.lock, loaded.hash);
  return collected;
}

async function withProxy(options: ScanLocalOptions, state: CliState, local: FullLocalScanResult, checkpoint: () => Promise<void>): Promise<FullLocalScanResult> {
  const dry = options.dryRun === true;
  const lock = options.lock;
  if (!dry && !lock) {
    return { ...local, state: { ...local.state, proxy_error: "CLIProxyAPI skipped. Native runner unavailable on this platform." } };
  }
  if (local.config.proxy && local.config.proxy.lock_protocol !== undefined && local.config.proxy.lock_protocol !== 1) {
    return { ...local, state: { ...local.state, proxy_error: "Unsupported proxy lock protocol. Update QuotaNerf." } };
  }
  let proxy;
  try {
    proxy = await pollProxy(local.config, state.proxy, dry, async () => {
      if (!lock || !await lock.held()) return false;
      await checkpoint();
      return lock.held();
    });
  } catch (error) {
    if (dry || !(error instanceof Error)) throw error;
    return { ...local, state: { ...local.state, proxy_error: error.message } };
  }
  if (!proxy) return local;
  return mergeProxy(options, local, proxy);
}

function mergeProxy(options: ScanLocalOptions, local: FullLocalScanResult, proxy: NonNullable<Awaited<ReturnType<typeof pollProxy>>>): FullLocalScanResult {
  const dry = options.dryRun === true;
  const targets = options.providers ?? PROVIDERS;
  const scans = [...local.scans];
  const lastQuota = { ...local.state.last_quota_ms };
  for (const provider of targets) {
    if (provider === "antigravity") continue;
    const quotas = Object.values(proxy.cursor?.snapshots ?? {}).filter(q => q.provider === provider);
    scans.push({ provider, quotas, turns: [], bytesRead: 0, filesScanned: 0 });
    for (const q of quotas) lastQuota[provider] = Math.max(lastQuota[provider] ?? 0, q.timestamp_ms);
  }
  const seen = new Set(local.state.emitted_burst_keys);
  const entries = (proxy.cursor?.preview ?? []).filter(e => targets.includes(e.payload.provider) && !seen.has(e.key));
  const { proxy: _stale, proxy_error: _error, ...rest } = local.state;
  const next = proxy.cursor ? { ...rest, proxy: proxy.cursor } :
    { ...rest, proxy_error: "CLIProxyAPI queue response incomplete. Starting a new baseline." };
  return {
    config: local.config, scans, proxyAccounts: proxy.accounts, bursts: [...local.bursts, ...entries],
    state: {
      ...next, last_quota_ms: lastQuota,
      emitted_burst_keys: [...seen, ...entries.map(e => e.key)],
      pending_uploads: dry ? [] : [...next.pending_uploads, ...entries],
    },
  };
}

/**
 * Remove delivered bursts from the durable pending upload queue after the API confirms HTTP 200.
 */
export async function acknowledgePendingUploads(
  paths: CliPaths,
  deliveredKeys: ReadonlySet<string>,
  lock?: SyncLock,
): Promise<void> {
  if (deliveredKeys.size === 0) return;
  const { state: current, hash } = await loadState(paths);
  const remaining = current.pending_uploads.filter((entry) => !deliveredKeys.has(entry.key));
  await writeState(paths, { ...current, pending_uploads: remaining }, lock, hash);
}

export interface LocalProviderStatRow {
  readonly provider: Provider;
  readonly window_type: WindowType;
  readonly burst_count: number;
  readonly total_turns: number;
  readonly total_api_usd: number | null;
  readonly total_delta_pct: number;
  readonly implied_window_q25_usd: number | null;
  readonly implied_window_q50_usd: number | null;
  readonly tokens_per_1pct_output: number | null;
  readonly latest_used_pct: number | null;
  readonly latest_resets_at: string | null;
}

export function summarizeLocalStats(
  scans: ReadonlyArray<ProviderScanResult>,
  payloads: ReadonlyArray<TelemetryPayload>,
): ReadonlyArray<LocalProviderStatRow> {
  const rows: Array<LocalProviderStatRow> = [];

  for (const scan of scans) {
    for (const windowType of WINDOW_TYPES) {
      const matching = payloads.filter(
        (p) => p.provider === scan.provider && p.window_type === windowType,
      );
      const latestQuota = latestQuotaForWindow(scan.quotas, windowType);

      if (matching.length === 0 && latestQuota === undefined) continue;

      let totalTurns = 0;
      let totalUsd = 0;
      const localObs = [];
      let totalDeltaPct = 0;
      for (const p of matching) {
        totalTurns += p.turns;
        totalDeltaPct += p.delta_pct;
        const rates = resolveTokenPrices(p.provider, p.model);
        if (rates) {
          totalUsd += computeTokenUsd(p, rates);
          localObs.push({ ...p, contributor_hash: "local" });
        }
      }

      const fit25 = localObs.length > 0 ? fitWeightedQuantileRegression(localObs, scan.provider, 0.25) : null;
      const fit50 = localObs.length > 0 ? fitWeightedQuantileRegression(localObs, scan.provider, 0.5) : null;

      rows.push({
        provider: scan.provider,
        window_type: windowType,
        burst_count: matching.length,
        total_turns: totalTurns,
        total_api_usd: localObs.length === matching.length ? Number(totalUsd.toFixed(2)) : null,
        total_delta_pct: Number(totalDeltaPct.toFixed(2)),
        implied_window_q25_usd: fit25 !== null && fit25.impliedWindowUsd > 0 ? fit25.impliedWindowUsd : null,
        implied_window_q50_usd: fit50 !== null && fit50.impliedWindowUsd > 0 ? fit50.impliedWindowUsd : null,
        tokens_per_1pct_output: fit25?.weights.tokens_per_1pct_output ?? null,
        latest_used_pct: latestQuota?.used_percent ?? null,
        latest_resets_at: latestQuota?.resets_at_iso ?? null,
      });
    }
  }

  return rows;
}
