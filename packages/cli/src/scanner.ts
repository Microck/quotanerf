import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { promisify } from "node:util";
import {
  computeTokenUsd,
  fitWeightedQuantileRegression,
  formatUtcIso,
  PROVIDERS,
  resolveTokenPrices,
  WINDOW_TYPES,
  type Provider,
  type TelemetryPayload,
  type WindowType,
} from "@quotanerf/shared";
import { buildSettledBurstsWithCarryover, type BuiltBurstEntry } from "./burst-builder.ts";
import {
  getConfiguredPlanTier,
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
import { pollAgyUsageCli, scanAntigravityLogs } from "./parsers/antigravity.ts";
import { scanClaudeLogs } from "./parsers/claude.ts";
import { scanCodexLogs } from "./parsers/codex.ts";
import {
  latestQuotaForWindow,
  type ProviderScanResult,
  type QuotaSnapshotEvent,
  type TokenTurnEvent,
} from "./parsers/types.ts";
import type { CliPaths } from "./paths.ts";

const execFileAsync = promisify(execFile);

export interface DetectedProviderCli {
  readonly provider: Provider;
  readonly binary: string;
  readonly installed: boolean;
  readonly version: string | null;
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    await access(dirPath);
    return true;
  } catch {
    return false;
  }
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
    candidates.map(async (item) => {
      try {
        const out = await execFileAsync(item.binary, ["--version"], { timeout: 2_500 });
        const firstLine = out.stdout.trim().split("\n")[0] ?? out.stderr.trim().split("\n")[0] ?? "";
        return {
          provider: item.provider,
          binary: item.binary,
          installed: true,
          version: firstLine.length > 0 ? firstLine : null,
        };
      } catch {
        const logsFound = item.logDir !== undefined ? await dirExists(item.logDir) : false;
        return {
          provider: item.provider,
          binary: item.binary,
          installed: logsFound,
          version: logsFound ? "logs present" : null,
        };
      }
    }),
  );
}

export interface ScanSingleProviderOptions {
  readonly provider: Provider;
  readonly paths: CliPaths;
  readonly cursors: Map<string, FileCursor>;
  readonly watermarks: Map<string, ClaudeMessageWatermark>;
  readonly ignoreCursors: boolean;
  readonly pollAgy: boolean;
}

export async function scanSingleProvider(
  options: ScanSingleProviderOptions,
): Promise<ProviderScanResult> {
  if (options.provider === "codex") {
    return scanCodexLogs({
      sessionsDir: options.paths.codexSessionsDir,
      cursors: options.cursors,
      ignoreCursors: options.ignoreCursors,
    });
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
    await pollAgyUsageCli(options.paths.antigravityQuotaFile).catch(() => []);
  }
  return scanAntigravityLogs({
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
    const k = `${q.window_type}|${q.timestamp_ms}|${q.used_percent}|${q.resets_at_iso}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(q);
  }
  return out;
}

function dedupeTurns(
  prior: ReadonlyArray<TokenTurnEvent>,
  fresh: ReadonlyArray<TokenTurnEvent>,
): ReadonlyArray<TokenTurnEvent> {
  const seen = new Set<string>();
  const out: Array<TokenTurnEvent> = [];
  for (const t of [...prior, ...fresh]) {
    const k = `${t.timestamp_ms}|${t.model}|${t.input_tokens}|${t.cached_tokens}|${t.cache_write_tokens}|${t.output_tokens}|${t.reasoning_tokens}|${t.turns}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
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
  readonly config: CliConfig;
  readonly state: CliState;
  readonly scans: ReadonlyArray<ProviderScanResult>;
  readonly bursts: ReadonlyArray<BuiltBurstEntry>;
}

export interface ScanLocalOptions {
  readonly paths: CliPaths;
  readonly providers?: ReadonlyArray<Provider> | undefined;
  readonly dryRun?: boolean;
  readonly pollAgy?: boolean;
  readonly minDelta5h?: number;
  readonly minDelta7d?: number;
}

export async function scanLocalProviders(options: ScanLocalOptions): Promise<FullLocalScanResult> {
  const [config, state] = await Promise.all([readConfig(options.paths), readState(options.paths)]);
  const isDryRun = options.dryRun === true;

  const cursors = new Map<string, FileCursor>();
  for (const c of state.cursors) cursors.set(c.path, c);

  const watermarks = new Map<string, ClaudeMessageWatermark>();
  for (const w of state.claude_watermarks) watermarks.set(w.message_id, w);

  const emittedKeys = new Set<string>(isDryRun ? [] : state.emitted_burst_keys);
  const targetProviders = options.providers ?? PROVIDERS;
  const targetSet = new Set<Provider>(targetProviders);

  const scans = await Promise.all(
    targetProviders.map((provider) =>
      scanSingleProvider({
        provider,
        paths: options.paths,
        cursors,
        watermarks,
        ignoreCursors: isDryRun,
        pollAgy: options.pollAgy === true,
      }),
    ),
  );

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
  for (const scan of scans) {
    const mergedQuotas = isDryRun
      ? scan.quotas
      : dedupeQuotas(
          state.pending_anchors.filter((a) => a.provider === scan.provider),
          scan.quotas,
        );
    const mergedTurns = isDryRun
      ? scan.turns
      : dedupeTurns(
          state.pending_turns.filter((t) => t.provider === scan.provider),
          scan.turns,
        );

    const carried = buildSettledBurstsWithCarryover({
      provider: scan.provider,
      planTier: getConfiguredPlanTier(config, scan.provider) ?? scan.detectedPlanTier,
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
    version: 1,
    cursors: [...cursors.values()],
    claude_watermarks: [...watermarks.values()],
    emitted_burst_keys: [...emittedKeys],
    pending_anchors: nextAnchors,
    pending_turns: nextPendingTurns,
    pending_uploads: [...pendingUploadsMap.values()],
    last_sync_at: formatUtcIso(),
  };

  if (!isDryRun) {
    await writeState(options.paths, nextState);
  }

  return { config, state: nextState, scans, bursts: newlyBuilt };
}

/**
 * Remove delivered bursts from the durable pending upload queue after the API confirms HTTP 200.
 */
export async function acknowledgePendingUploads(
  paths: CliPaths,
  deliveredKeys: ReadonlySet<string>,
): Promise<void> {
  if (deliveredKeys.size === 0) return;
  const current = await readState(paths);
  const remaining = current.pending_uploads.filter((entry) => !deliveredKeys.has(entry.key));
  await writeState(paths, { ...current, pending_uploads: remaining });
}

export interface LocalProviderStatRow {
  readonly provider: Provider;
  readonly window_type: WindowType;
  readonly burst_count: number;
  readonly total_turns: number;
  readonly total_api_usd: number;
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
      let totalDeltaPct = 0;
      for (const p of matching) {
        totalTurns += p.turns;
        totalDeltaPct += p.delta_pct;
        totalUsd += computeTokenUsd(p, resolveTokenPrices(p.provider, p.model));
      }

      const localObs = matching.map((p) => ({ ...p, contributor_hash: "local" }));
      const fit25 = matching.length > 0 ? fitWeightedQuantileRegression(localObs, scan.provider, 0.25) : null;
      const fit50 = matching.length > 0 ? fitWeightedQuantileRegression(localObs, scan.provider, 0.5) : null;

      rows.push({
        provider: scan.provider,
        window_type: windowType,
        burst_count: matching.length,
        total_turns: totalTurns,
        total_api_usd: Number(totalUsd.toFixed(2)),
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
