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
import { buildSettledBursts, type BuiltBurstEntry } from "./burst-builder.ts";
import {
  getConfiguredPlanTier,
  readConfig,
  readState,
  writeState,
  type ClaudeMessageWatermark,
  type CliConfig,
  type CliState,
  type FileCursor,
} from "./config.ts";
import { pollAgyUsageCli, scanAntigravityLogs } from "./parsers/antigravity.ts";
import { scanClaudeLogs } from "./parsers/claude.ts";
import { scanCodexLogs } from "./parsers/codex.ts";
import { latestQuotaForWindow, type ProviderScanResult } from "./parsers/types.ts";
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

  const cursors = new Map<string, FileCursor>();
  for (const c of state.cursors) cursors.set(c.path, c);

  const watermarks = new Map<string, ClaudeMessageWatermark>();
  for (const w of state.claude_watermarks) watermarks.set(w.message_id, w);

  const emittedKeys = new Set<string>(options.dryRun === true ? [] : state.emitted_burst_keys);
  const targetProviders = options.providers ?? PROVIDERS;

  // Scan disjoint providers concurrently, then preserve deterministic provider order when building bursts.
  const scans = await Promise.all(
    targetProviders.map((provider) =>
      scanSingleProvider({
        provider,
        paths: options.paths,
        cursors,
        watermarks,
        ignoreCursors: options.dryRun === true,
        pollAgy: options.pollAgy === true,
      }),
    ),
  );

  const bursts: Array<BuiltBurstEntry> = [];
  for (const scan of scans) {
    const built = buildSettledBursts({
      provider: scan.provider,
      planTier: getConfiguredPlanTier(config, scan.provider) ?? scan.detectedPlanTier,
      machineId: config.machine_id,
      turns: scan.turns,
      quotas: scan.quotas,
      emittedKeys,
      minDelta5h: options.minDelta5h,
      minDelta7d: options.minDelta7d,
    });

    for (const item of built) {
      bursts.push(item);
      emittedKeys.add(item.key);
    }
  }

  const nextState: CliState = {
    version: 1,
    cursors: [...cursors.values()],
    claude_watermarks: [...watermarks.values()],
    emitted_burst_keys: [...emittedKeys],
    last_sync_at: formatUtcIso(),
  };

  if (options.dryRun !== true) {
    await writeState(options.paths, nextState);
  }

  return { config, state: nextState, scans, bursts };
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
