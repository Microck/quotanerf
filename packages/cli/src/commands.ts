import { withSyncLock, type SyncLock } from "./sync-lock.ts";
import { generateKeyPairSync } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { text as readStreamText } from "node:stream/consumers";
import * as prompts from "@clack/prompts";
import { Effect, Option, Schema } from "effect";
import { cli, define } from "gunshi";
import {
  isPlanTierForProvider,
  isReportV2,
  PlanTier,
  Provider,
  type PlanTier as PlanTierType,
  type Provider as ProviderType,
} from "@quotanerf/shared";
import {
  readSentLog,
  uploadBursts,
  validateTelemetryReport,
} from "./client.ts";
import {
  type CliConfig,
  type CliState,
  clearSigningKey,
  loadConfig,
  loadState,
  readConfig,
  readSigningKey,
  readState,
  writeState,
  writeConfig,
  writeSigningKey,
} from "./config.ts";
import {
  claudeIdentifierFromStatus,
  claudePlanFromStatus,
  detectClaudeTeam,
  installClaudeStatusLineHook,
  readClaudeStatus,
  readClaudeStatusLineHook,
  recordClaudeStatusLineSnapshot,
  removeClaudeStatusLineHook,
  canInstallClaudeHook,
} from "./parsers/claude.ts";
import { proxyUrl, checkProxyKeyFile } from "./proxy.ts";
import { resolveCliPaths, type CliPaths } from "./paths.ts";
import {
  acknowledgePendingUploads,
  collectionHealth,
  detectInstalledClis,
  type DetectedProviderCli,
  previewBursts,
  scanLocalProviders,
  summarizeLocalStats,
  type UploadEntry,
} from "./scanner.ts";
import { configureAgyStatus, readAgyStatusRunner } from "./parsers/antigravity.ts";
import { installPiExtension, removePiExtension } from "./parsers/omp.ts";
import {
  hookInvocation,
  installScheduledRunner,
  launcherPath,
  readActiveRelease,
  readInstalledLauncher,
  refreshScheduledRunner,
  resolveSchedulerInvocation,
  sha256File,
  uninstallScheduledRunner,
} from "./scheduler.ts";
import { CLI_VERSION } from "./version.ts";

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly readStdin: () => Promise<string>;
  readonly isTty: boolean;
}

export interface RunCliOptions {
  readonly paths?: CliPaths;
  readonly io?: CliIo;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => {
    process.stdout.write(line + "\n");
  },
  stderr: (line) => {
    process.stderr.write(line + "\n");
  },
  readStdin: () => readStreamText(process.stdin),
  isTty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
};

function formatTable(headers: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): string {
  const widths = headers.map((h, i) => {
    let max = h.length;
    for (const row of rows) {
      const cell = row[i] ?? "";
      if (cell.length > max) max = cell.length;
    }
    return max;
  });

  const formatRow = (cols: ReadonlyArray<string>): string =>
    cols.map((c, i) => c.padEnd(widths[i] ?? c.length)).join("  ");

  const divider = widths.map((w) => "-".repeat(w)).join("  ");
  return [formatRow(headers), divider, ...rows.map(formatRow)].join("\n");
}

function decodeOptionalProvider(raw: string | undefined): ReadonlyArray<ProviderType> | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const parsed = Schema.decodeUnknownOption(Provider)(raw.trim().toLowerCase());
  return Option.isSome(parsed) ? [parsed.value] : undefined;
}

async function runDryRunInspect(paths: CliPaths, io: CliIo, providerArg?: string): Promise<void> {
  const providers = decodeOptionalProvider(providerArg);
  const scan = await scanLocalProviders({
    paths,
    providers,
    dryRun: true,
    pollAgy: false,
  });

  const payloads = [...scan.state.pending_uploads, ...(scan.state.pending_reports ?? [])]
    .map(entry => entry.payload)
    .filter(payload => !providers || providers.includes(payload.provider));
  io.stdout(
    JSON.stringify(
      {
        dry_run: true,
        proxy_accounts: scan.proxyAccounts,
        sharing_enabled: scan.config.sharing_enabled,
        endpoint: `${scan.config.api_base_url.replace(/\/+$/, "")}/api/v1/ingest`,
        payload_count: payloads.length,
        payloads,
      },
      null,
      2,
    ),
  );
}

async function runStatsCommand(
  paths: CliPaths,
  io: CliIo,
  jsonMode: boolean,
  providerArg?: string,
  windowArg?: string,
): Promise<void> {
  const providers = decodeOptionalProvider(providerArg);
  const scan = await scanLocalProviders({
    paths,
    providers,
    dryRun: true,
    fullHistory: true,
    pollAgy: false,
  });

  let stats = summarizeLocalStats(scan.scans, previewBursts(scan.reports));
  if (windowArg === "5h" || windowArg === "7d") {
    stats = stats.filter((s) => s.window_type === windowArg);
  }

  if (jsonMode) {
    io.stdout(JSON.stringify({ sharing_enabled: scan.config.sharing_enabled, stats }, null, 2));
    return;
  }

  if (stats.length === 0) {
    io.stdout("No local quota bursts found yet. Run Codex, Claude Code, or Antigravity first, then run `quotanerf stats`.");
    return;
  }

  const rows = stats.map((s) => [
    s.provider,
    s.window_type,
    String(s.burst_count),
    String(s.total_turns),
    s.total_api_usd === null ? "Unpriced" : `$${s.total_api_usd.toFixed(2)}`,
    s.implied_window_q25_usd !== null ? `$${s.implied_window_q25_usd.toFixed(2)}` : "-",
    s.implied_window_q50_usd !== null ? `$${s.implied_window_q50_usd.toFixed(2)}` : "-",
    s.latest_used_pct !== null ? `${s.latest_used_pct.toFixed(1)}%` : "-",
  ]);

  io.stdout(
    formatTable(
      ["Provider", "Window", "Bursts", "Turns", "API USD", "Implied $/Win (Q25)", "Median (Q50)", "Latest %"],
      rows,
    ),
  );
  io.stdout(
    `\nSharing: ${scan.config.sharing_enabled ? "enabled" : "local-only (run `quotanerf share enable` to contribute)"}`,
  );
}

const harnessNames = { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity" };
const detectionLabels = { cli: "CLI detected", broken: "CLI failed to start", data_only: "Local data only", not_detected: "Not detected" };

function showHarnesses(io: CliIo, detected: readonly DetectedProviderCli[]) {
  for (const { provider, source, notice } of detected) {
    io.stdout(`  ${harnessNames[provider].padEnd(12)}  ${detectionLabels[source]}`);
    if (notice) io.stdout(`                ${notice}`);
  }
}

function hasClaude(detected: readonly DetectedProviderCli[]) {
  return detected.some(({ provider, source, hasLocalData }) =>
    provider === "claude" && (source === "cli" || source === "data_only" || hasLocalData));
}

/**
 * The Claude Code status line runs the installed runner. Setup installs this CLI's
 * runner when none with the status line mode is installed. It never replaces a
 * runner that already supports it just for the hook.
 */
async function claudeHookRunner(paths: CliPaths): Promise<ReadonlyArray<string> | undefined> {
  const invocation = resolveSchedulerInvocation(paths);
  if ((await readInstalledLauncher(paths)).version === undefined) {
    try {
      await refreshScheduledRunner(paths, invocation);
    } catch {
      return undefined;
    }
  }
  return hookInvocation(paths);
}

async function installClaudeHook(paths: CliPaths, existing: CliConfig, runner: ReadonlyArray<string>) {
  const config = { ...existing };
  const result = await installClaudeStatusLineHook(paths.claudeSettingsFile, runner, async (command) => {
    // Save the original command before changing Claude settings so an interrupted setup is reversible.
    if (command === undefined) delete config.claude_original_statusline;
    else config.claude_original_statusline = command;
    await writeConfig(paths, config);
  });
  return { config, result };
}

async function configureClaude(paths: CliPaths, existing: CliConfig, io: CliIo) {
  try {
    if (!(await canInstallClaudeHook(paths.claudeSettingsFile))) {
      io.stderr("Kept your customized QuotaNerf Claude status line. Remove it and rerun setup to use the installed runner.");
      return existing;
    }
  } catch {
    io.stderr("Claude Code tracking was skipped. Check that Claude’s settings.json is valid and writable, then rerun setup.");
    return existing;
  }
  const runner = await claudeHookRunner(paths);
  if (!runner) {
    io.stderr(`Claude Code tracking was skipped. QuotaNerf has no native runner for ${process.platform}/${process.arch}.`);
    return existing;
  }
  try {
    const { config, result } = await installClaudeHook(paths, existing, runner);
    if (!result.installed) {
      io.stderr("Kept your customized QuotaNerf Claude status line. Remove it and rerun setup to use the installed runner.");
    }
    return config;
  } catch {
    io.stderr("Claude Code tracking was skipped. Check that Claude’s settings.json is valid and writable, then rerun setup.");
    return existing;
  }
}

// launchd can start the native runner as soon as the job is loaded.
async function configureChecks(
  paths: CliPaths,
  config: CliConfig,
  install: boolean,
  detected: readonly DetectedProviderCli[],
  io: CliIo,
  options?: { readonly keepRunner?: boolean },
) {
  await writeConfig(paths, config);
  if (!install) return config.scheduler_installed;
  const invocation = resolveSchedulerInvocation(paths);
  const keepRunner = options?.keepRunner === true;
  const { activated } = await installScheduledRunner(paths, { invocation, keepRunner });
  if (detected.some(d => d.provider === "antigravity" && d.source === "cli")) {
    try {
      if (!await configureAgyStatus(paths.antigravitySettingsFile, invocation.argv[0]!, true)) {
        io.stderr("Kept your custom Antigravity status line. Plan detection may be unavailable.");
      }
    } catch {
      io.stderr("Couldn’t install Antigravity plan detection. Check settings.json and rerun setup.");
    }
  }
  if (activated !== config.scheduler_installed) {
    await writeConfig(paths, { ...config, scheduler_installed: activated });
  }
  if (activated && config.auto_updates === false && !keepRunner) {
    io.stdout(`Installed QuotaNerf ${CLI_VERSION} as the scheduled runner. Automatic updates are off, so it stays on this version.`);
  }
  return activated;
}

async function runInitCommand(
  paths: CliPaths,
  io: CliIo,
  options: { readonly noInput: boolean; readonly installClaudeHook: boolean; readonly installScheduler: boolean; readonly apiUrl?: string | undefined },
): Promise<void> {
  const existing = await readConfig(paths);
  const detected = await detectInstalledClis(paths);
  const nextApiUrl = options.apiUrl ?? existing.api_base_url;

  let nextConfig = { ...existing, api_base_url: nextApiUrl };
  const shouldInstallHook = options.installClaudeHook || (!options.noInput && io.isTty &&
    hasClaude(detected));
  if (!existing.proxy && shouldInstallHook) nextConfig = await configureClaude(paths, nextConfig, io);
  const schedulerInstalled = await configureChecks(paths, nextConfig, options.installScheduler, detected, io);

  if (options.installScheduler && !schedulerInstalled) reportScheduleFailure(io);
  io.stdout(existing.sharing_enabled ? "Community sharing remains enabled." : "QuotaNerf initialized in local-only mode. Nothing is uploaded.");
  io.stdout(`Config: ${paths.configFile}`);
  showHarnesses(io, detected);
  io.stdout("\nNext steps:");
  io.stdout("  quotanerf stats        View your local burn rate and implied $/window");
  io.stdout("  quotanerf --dry-run    Inspect the exact numbers-only JSON payload");
  io.stdout("  quotanerf share enable Opt in to anonymous community sharing");
}

/**
 * Install the runner bundled in this CLI over the scheduled launcher. With automatic
 * updates off, only explicit setup may change the launcher: other commands refuse
 * unless the user passes --replace-runner or the installed runner is already identical.
 */
async function replaceScheduledRunner(paths: CliPaths, config: CliConfig, source: string, allowed: boolean, command: string) {
  if (config.auto_updates === false && !allowed) {
    const installed = await readInstalledLauncher(paths);
    if (installed.installed && installed.sha256 !== await sha256File(source)) {
      const keep = installed.version === undefined
        ? ""
        : ` To keep ${installed.version}, run npx -y quotanerf@${installed.version} ${command} instead.`;
      throw new Error(
        `Automatic updates are off, so ${command} won’t replace the installed QuotaNerf runner ` +
        `(${installed.version ?? "unknown version"}) with ${CLI_VERSION}. ` +
        `Rerun with --replace-runner to install ${CLI_VERSION}.${keep}`,
      );
    }
  }
  await refreshScheduledRunner(paths, resolveSchedulerInvocation(paths, { source }));
}

async function upgradeProxyRunner(paths: CliPaths, lock: SyncLock | undefined, replace: boolean) {
  if (!lock) return;
  const { config, hash } = await loadConfig(paths);
  if (!config.proxy || config.proxy.lock_protocol !== undefined) return;
  if (!await lock.held()) throw new Error("Sync lock lost. Retry the command.");
  await replaceScheduledRunner(paths, config, lock.source, replace, "sync");
  await writeConfig(paths, { ...config, proxy: { ...config.proxy, lock_protocol: 1 } }, { lock, expected: hash });
}

async function dropInvalidQueuedEntries(
  paths: CliPaths,
  pendingEntries: ReadonlyArray<UploadEntry>,
  lock: SyncLock | undefined,
): Promise<Array<UploadEntry>> {
  // Drop permanently invalid queued entries consistently with the Go runner
  // so one corrupt or retired entry cannot wedge later uploads.
  const invalidKeys = new Set<string>();
  const droppedV2Providers = new Set<ProviderType>();
  let validEntries: Array<UploadEntry> = [];
  for (const entry of pendingEntries) {
    if (validateTelemetryReport(entry.payload) === undefined) {
      validEntries.push(entry);
    } else {
      invalidKeys.add(entry.key);
      if (isReportV2(entry.payload) && !entry.payload.account_tag) droppedV2Providers.add(entry.payload.provider);
    }
  }
  if (invalidKeys.size > 0) {
    const updatedReports = await acknowledgePendingUploads(paths, invalidKeys, lock, droppedV2Providers);
    if (droppedV2Providers.size > 0) {
      const v1Valid = validEntries.filter(entry => !isReportV2(entry.payload));
      validEntries = [...v1Valid, ...updatedReports];
    }
  }
  return validEntries;
}

async function runSyncCommand(
  paths: CliPaths,
  io: CliIo,
  options: {
    readonly lock: SyncLock | undefined; readonly dryRun: boolean; readonly pollAgy: boolean; readonly pollOmp: boolean;
    readonly json: boolean; readonly replaceRunner: boolean;
  },
): Promise<void> {
  if (!options.dryRun) await upgradeProxyRunner(paths, options.lock, options.replaceRunner);
  const scan = await scanLocalProviders({
    paths,
    lock: options.lock,
    dryRun: options.dryRun,
    pollAgy: options.pollAgy,
    pollOmp: options.pollOmp,
  });
  if (!options.dryRun && scan.state.proxy_error) io.stderr(scan.state.proxy_error);
  const pendingEntries: ReadonlyArray<UploadEntry> = [...scan.state.pending_uploads, ...(scan.state.pending_reports ?? [])];
  const payloads = pendingEntries.map((entry) => entry.payload);

  if (options.dryRun || !scan.config.sharing_enabled) {
    if (options.json) {
      io.stdout(
        JSON.stringify(
          {
            uploaded: false,
            dry_run: options.dryRun,
            sharing_enabled: scan.config.sharing_enabled,
            payload_count: payloads.length,
            payloads,
          },
          null,
          2,
        ),
      );
    } else if (options.dryRun) {
      io.stdout(JSON.stringify({ dry_run: true, payloads }, null, 2));
    } else {
      io.stdout(
        `Local scan complete (${scan.reports.length} new, ${payloads.length} queued). Sharing is disabled; nothing uploaded.`,
      );
    }
    return;
  }

  if (pendingEntries.length === 0) {
    if (options.json) {
      io.stdout(JSON.stringify({ uploaded: false, payload_count: 0 }));
    } else {
      io.stdout("No new usage ready to upload.");
    }
    return;
  }

  const validEntries = await dropInvalidQueuedEntries(paths, pendingEntries, options.lock);
  if (validEntries.length === 0) {
    if (options.json) {
      io.stdout(JSON.stringify({ uploaded: false, payload_count: 0 }));
    } else {
      io.stdout("No new usage ready to upload.");
    }
    return;
  }

  const token = await readSigningKey(paths);
  if (token === null) {
    io.stderr("Sharing is enabled, but no signing key is stored. Run `quotanerf share enable`.");
    process.exitCode = 1;
    return;
  }

  const validPayloads = validEntries.map((entry) => entry.payload);
  const ingest = await Effect.runPromise(
    uploadBursts({
      apiBaseUrl: scan.config.api_base_url,
      signingKey: token,
      payloads: validPayloads,
      sentLogFile: paths.sentLogFile,
      onChunkUploaded: async (startIndex, count) => {
        const delivered = new Set(
          validEntries.slice(startIndex, startIndex + count).map((e) => e.key),
        );
        await acknowledgePendingUploads(paths, delivered, options.lock);
      },
    }),
  );

  if (options.json) {
    io.stdout(JSON.stringify({ uploaded: true, ...ingest }, null, 2));
  } else {
    io.stdout(
      `Uploaded ${validPayloads.length} report(s). Bursts: ${ingest.accepted} accepted, ${ingest.diagnostics} diagnostic, ${ingest.excluded} excluded.`,
    );
  }
}

interface ShareCommandOptions {
  readonly updates?: string | undefined;
  readonly apiUrl?: string | undefined;
  readonly tier?: string | undefined;
  readonly provider?: string | undefined;
  readonly skipScheduler?: boolean | undefined;
}

interface MutablePlanTiers {
  codex?: PlanTierType;
  claude?: PlanTierType;
  antigravity?: PlanTierType;
}

function resolveUpdatedPlanTiers(current: MutablePlanTiers, options: ShareCommandOptions) {
  const next = { ...current };
  if (options.provider === undefined && options.tier === undefined) return next;
  const provider = Schema.decodeUnknownOption(Provider)(options.provider);
  if (Option.isNone(provider)) return null;
  if (options.tier === "auto") {
    delete next[provider.value];
    return next;
  }
  const tier = Schema.decodeUnknownOption(PlanTier)(options.tier);
  if (Option.isNone(tier) || !isPlanTierForProvider(provider.value, tier.value)) return null;
  next[provider.value] = tier.value;
  return next;
}

function reportScheduleFailure(io: CliIo) {
  process.exitCode = 1;
  io.stderr("Automatic checks couldn’t start. Run npx quotanerf sync for a single check, or retry npx quotanerf init --scheduler to set up 15-minute checks.");
}

async function maybeResolveAntigravityPlan(
  paths: CliPaths,
  config: CliConfig,
  detected: readonly DetectedProviderCli[],
  io: CliIo,
): Promise<CliConfig> {
  if (config.plan_tiers.antigravity !== undefined) return config;
  if (!detected.some(d => d.provider === "antigravity" && (d.source === "cli" || d.source === "data_only"))) {
    return config;
  }
  const storedPlan = Schema.fromJsonString(Schema.Struct({ tier: Schema.String }));
  let storedTier: string | undefined;
  try {
    const plan = await readFile(path.join(paths.dataDir, "agy-plan.json"), "utf8");
    const parsed = Schema.decodeUnknownOption(storedPlan)(plan);
    if (Option.isSome(parsed)) storedTier = parsed.value.tier;
  } catch {
    // No agy-plan.json yet on fresh installs — prompt below when interactive.
  }
  // Skip prompting if a concrete paid tier was already auto-detected.
  if (storedTier && storedTier !== "google_ai_ultra_ambiguous") return config;

  if (!io.isTty) {
    if (storedTier === "google_ai_ultra_ambiguous") {
      io.stdout("Antigravity reports \"Google AI Ultra\" without the price tier. Set yours with:");
      io.stdout(`  npx -y quotanerf@${CLI_VERSION} share enable --provider antigravity --tier google_ai_ultra_100  (or google_ai_ultra_200)`);
    }
    return config;
  }

  const picked = await prompts.select<PlanTierType | "auto">({
    message: storedTier === "google_ai_ultra_ambiguous"
      ? "Antigravity reports \"Google AI Ultra\". Which Ultra plan are you on?"
      : "Which Antigravity plan are you on?",
    options: [
      { value: "google_ai_pro_20", label: "Google AI Pro ($20)" },
      { value: "google_ai_ultra_100", label: "Google AI Ultra ($100 / 5x)" },
      { value: "google_ai_ultra_200", label: "Google AI Ultra ($200 / 20x)" },
      { value: "auto", label: "Auto-detect / skip" },
    ],
  });
  if (prompts.isCancel(picked) || picked === "auto") return config;
  return {
    ...config,
    plan_tiers: {
      ...config.plan_tiers,
      antigravity: picked,
    },
  };
}

/**
 * Claude reports Team Standard and Team Premium seats the same way, and their limits
 * differ fivefold, so Team accounts upload nothing until the user names their seat.
 * Ask once during interactive setup; elsewhere print the command that sets it.
 */
async function maybeResolveClaudeTeamPlan(config: CliConfig, io: CliIo): Promise<CliConfig> {
  if (config.plan_tiers.claude !== undefined || !await detectClaudeTeam()) return config;
  if (!io.isTty) {
    io.stdout("Claude reports a Team seat without its size. Set yours with:");
    io.stdout(`  npx -y quotanerf@${CLI_VERSION} share enable --provider claude --tier claude_team_standard  (or claude_team_premium)`);
    return config;
  }
  const picked = await prompts.select<PlanTierType | "skip">({
    message: "Claude reports a Team seat. Which seat do you have?",
    options: [
      { value: "claude_team_standard", label: "Claude Team Standard (1.25× Pro)" },
      { value: "claude_team_premium", label: "Claude Team Premium (6.25× Pro)" },
      { value: "skip", label: "Skip Claude Team for now" },
    ],
  });
  if (prompts.isCancel(picked) || picked === "skip") return config;
  return { ...config, plan_tiers: { ...config.plan_tiers, claude: picked } };
}

/**
 * Pi users without the Codex CLI have no Codex quota source, since Pi session logs
 * carry tokens but no rate limits. Offer once, interactively, to install the
 * read-only Pi extension that logs Codex rate-limit headers. A prior install or
 * decline leaves nothing to ask: the file exists, or the user can rerun setup.
 */
async function maybeOfferPiExtension(paths: CliPaths, detected: readonly DetectedProviderCli[], io: CliIo, provider?: string) {
  if (!io.isTty || (provider !== undefined && provider !== "codex")) return;
  if (detected.some(d => d.provider === "codex" && d.source === "cli")) return;
  if (!await stat(paths.piAgentDir).then(s => s.isDirectory(), () => false)) return;
  if (await stat(paths.piExtensionFile).then(() => true, () => false)) return;
  const accepted = await prompts.confirm({
    message: "Pi found without the Codex CLI. Install a small Pi extension that logs only Codex rate-limit percentages for QuotaNerf?",
    initialValue: true,
  });
  if (accepted !== true) return;
  try {
    await installPiExtension(paths.piExtensionFile, paths.piQuotaFile);
    io.stdout(`Installed ${paths.piExtensionFile}. Restart Pi to load it.`);
  } catch {
    io.stderr("Couldn’t install the Pi extension. Check that Pi’s extensions folder is writable.");
  }
}

async function configureSources(paths: CliPaths, enabled: CliConfig, detected: readonly DetectedProviderCli[], io: CliIo, options: ShareCommandOptions) {
  if (!options.provider && !options.tier) {
    enabled = await maybeResolveAntigravityPlan(paths, enabled, detected, io);
    if (!enabled.proxy && hasClaude(detected)) enabled = await maybeResolveClaudeTeamPlan(enabled, io);
  }
  if (!enabled.proxy && (!options.provider || options.provider === "claude") && hasClaude(detected)) {
    enabled = await configureClaude(paths, enabled, io);
  }
  if (!enabled.proxy) await maybeOfferPiExtension(paths, detected, io, options.provider);
  return enabled;
}

function pauseSharingState(state: CliState, nowMs: number): CliState {
  const { proxy: _proxy, proxy_error: _error, active_account_tags: _tags, ...rest } = state;
  return {
    ...rest,
    share_since_ms: Math.max(state.share_since_ms ?? 0, nowMs),
    pending_anchors: [],
    pending_turns: [],
    pending_uploads: [],
    pending_reports: [],
    v2_streams: [],
    emitted_bins: [],
  };
}

async function disableSharing(paths: CliPaths, io: CliIo) {
  const changed = await withSyncLock(paths, async lock => {
    const [{ config, hash }, loaded] = await Promise.all([loadConfig(paths), loadState(paths)]);
    const nowMs = Date.now();
    await writeState(paths, pauseSharingState(loaded.state, nowMs), lock, loaded.hash, true);
    await writeConfig(paths, { ...config, sharing_enabled: false, share_paused: true }, { lock, expected: hash });
  });
  if (!changed) {
    process.exitCode = 1;
    io.stderr("Sync in progress. Sharing settings unchanged. Retry the command.");
    return;
  }
  io.stdout("Community sharing disabled. Paused activity will not be uploaded on resume. Local `quotanerf stats` continues working offline.");
}

async function resumeSharing(paths: CliPaths, io: CliIo, config: CliConfig, hadKey: boolean) {
  const resumingFromPause = !config.sharing_enabled && (config.share_paused || hadKey);
  const nowMs = Date.now();
  const { share_paused: _clearedPause, ...baseConfig } = config;
  let enabled: CliConfig = {
    ...baseConfig,
    sharing_enabled: true,
  };
  if (resumingFromPause) {
    if (config.proxy) enabled = { ...enabled, proxy: { ...config.proxy, enabled_at: nowMs } };
    const updated = await withSyncLock(paths, async lock => {
      const loaded = await loadState(paths);
      await writeState(paths, pauseSharingState(loaded.state, nowMs), lock, loaded.hash, true);
    });
    if (!updated) {
      process.exitCode = 1;
      io.stderr("Sync in progress. Sharing settings unchanged. Retry the command.");
      return;
    }
  }
  if (!config.sharing_enabled) {
    io.stdout(resumingFromPause
      ? "Resuming from now. Activity while sharing was paused will not be uploaded."
      : "Existing local usage history will be included on the next sync.");
  }
  return enabled;
}

async function runShareCommand(
  paths: CliPaths,
  io: CliIo,
  action: string,
  options: ShareCommandOptions,
): Promise<void> {
  if (action === "disable") return disableSharing(paths, io);

  const config = await readConfig(paths);
  const apiBaseUrl = options.apiUrl ?? config.api_base_url;

  if (action === "status") {
    const [key, detected] = await Promise.all([readSigningKey(paths), detectInstalledClis(paths)]);
    io.stdout(
      JSON.stringify(
        {
          sharing_enabled: config.sharing_enabled,
          auto_updates: config.auto_updates !== false,
          api_base_url: config.api_base_url,
          has_signing_key: key !== null,
          installation: await describeInstallation(paths, config),
          proxy: proxyStatus(config, (await readState(paths)).proxy_error),
          collection: await collectionHealth(paths, config, detected),
          harnesses: Object.fromEntries(detected.map(({ provider, source }) => [provider, source])),
          harness_notices: Object.fromEntries(detected.flatMap(d => d.notice ? [[d.provider, d.notice]] : [])),
          plan_tiers: config.plan_tiers,
          scheduler_installed: config.scheduler_installed,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (action !== "enable") {
    io.stderr("Unknown share action. Use: quotanerf share enable | disable | status");
    process.exitCode = 2;
    return;
  }

  if (options.updates !== undefined && !["on", "off"].includes(options.updates)) {
    io.stderr("Use --updates on or --updates off.");
    process.exitCode = 2;
    return;
  }
  const nextTiers = resolveUpdatedPlanTiers(config.plan_tiers, options);
  if (!nextTiers) {
    io.stderr("Specify a matching --provider and --tier, or use --tier auto to restore detection.");
    process.exitCode = 2;
    return;
  }
  const priorKey = await readSigningKey(paths);
  // Legacy collectors only recorded sharing_enabled and retained their signing key.
  const resumed = await resumeSharing(paths, io, config, priorKey !== null);
  if (!resumed) return;
  if (!priorKey) {
    await writeSigningKey(paths, generateKeyPairSync("ed25519").privateKey.export({format: "der", type: "pkcs8"}).toString("hex"));
  }
  let enabled: CliConfig = {
    ...resumed,
    auto_updates: options.updates === undefined ? config.auto_updates !== false : options.updates === "on",
    api_base_url: apiBaseUrl,
    plan_tiers: nextTiers,
  };
  const detected = await detectInstalledClis(paths);
  showHarnesses(io, detected);
  enabled = await configureSources(paths, enabled, detected, io, options);
  const launcher = await readInstalledLauncher(paths);
  const keepFrozenRunner =
    config.auto_updates === false &&
    options.updates === undefined &&
    launcher.installed &&
    launcher.version !== undefined;
  const schedulerInstalled = await configureChecks(
    paths,
    enabled,
    !options.skipScheduler,
    detected,
    io,
    { keepRunner: keepFrozenRunner },
  );

  io.stdout("Community sharing enabled.");
  if (!options.skipScheduler && !schedulerInstalled) reportScheduleFailure(io);
  if (schedulerInstalled) {
    io.stdout("Automatic checks run every 15 minutes.");
    if (enabled.auto_updates !== false) io.stdout(`Signed collector updates run daily. Turn them off with \`npx -y quotanerf@${CLI_VERSION} updates off\`.`);
  }
  io.stdout("Inspect uploads with `npx -y quotanerf log` or pause with `npx -y quotanerf share disable`.");
}

async function runClaudeHookCommand(paths: CliPaths, io: CliIo, chainCmd?: string): Promise<void> {
  const stdinText = await io.readStdin();
  // One status call serves both the plan and the account tag. Its output stays in memory.
  let status: Promise<string | undefined> | undefined;
  const readStatus = () => (status ??= readClaudeStatus());
  const snapshot = recordClaudeStatusLineSnapshot(stdinText, paths.claudeQuotaFile, undefined, async () => {
    const config = await readConfig(paths);
    if (!config.plan_tiers.claude) return claudePlanFromStatus(await readStatus() ?? "");
    return undefined;
  }, async () => claudeIdentifierFromStatus(await readStatus())).catch(() => 0);

  if (chainCmd !== undefined && chainCmd.trim().length > 0) {
    await new Promise<void>((resolve) => {
      const child = spawn(chainCmd, { shell: true, windowsHide: true, stdio: ["pipe", "inherit", "inherit"] });
      // Static status lines can exit before reading stdin. Still wait for their output to finish.
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE" && error.code !== "EOF" && error.code !== "ECONNRESET") {
          io.stderr("Couldn’t forward Claude input to the existing status line.");
        }
      });
      child.stdin.end(stdinText);
      child.on("close", () => resolve());
      child.on("error", () => resolve());
    });
  }
  await snapshot;
}

async function runUninstallCommand(
  paths: CliPaths,
  io: CliIo,
  options: { readonly force: boolean; readonly noInput: boolean },
): Promise<void> {
  if (!options.force) {
    if (options.noInput || !io.isTty) {
      io.stderr("Refusing to uninstall in non-interactive mode without --force.");
      process.exitCode = 2;
      return;
    }
    const confirmed = await prompts.confirm({
      message: "Remove QuotaNerf scheduler, local state, config, and QuotaNerf status line hooks?",
      initialValue: false,
    });
    if (confirmed !== true) {
      io.stdout("Uninstall cancelled.");
      return;
    }
  }

  const config = await readConfig(paths);
  await configureAgyStatus(paths.antigravitySettingsFile, resolveSchedulerInvocation(paths).argv[0]!, false)
    .catch(() => io.stderr("Couldn’t check Antigravity settings. Remove the QuotaNerf status line if present."));
  await uninstallScheduledRunner(paths, undefined, config.scheduler_installed);
  const restoredClaude = await removeClaudeStatusLineHook(
    paths.claudeSettingsFile,
    config.claude_original_statusline,
  );
  const removedPiExtension = await removePiExtension(paths.piExtensionFile)
    .catch(() => {
      io.stderr(`Couldn’t remove ${paths.piExtensionFile}. Delete it by hand.`);
      return false;
    });
  await clearSigningKey(paths);
  await rm(paths.configDir, { recursive: true, force: true });
  await rm(paths.dataDir, { recursive: true, force: true });

  io.stdout("QuotaNerf uninstalled cleanly.");
  if (restoredClaude) {
    io.stdout("Restored ~/.claude/settings.json statusLine setting.");
  }
  if (removedPiExtension) {
    io.stdout("Removed the QuotaNerf Pi extension.");
  }
}

function resumeLocal(paths: CliPaths, state: CliState): CliState {
  const { claude_probe: _probe, ...rest } = state;
  const { codex: _codex, claude: _claude, ...last_quota_ms } = state.last_quota_ms ?? {};
  return {
    ...rest, local_since_ms: Date.now(), last_quota_ms,
    cursors: state.cursors.filter(c => c.path === paths.antigravityQuotaFile ||
      ["transcript.jsonl", "transcript_full.jsonl"].includes(path.basename(c.path))),
    claude_watermarks: [], omp_seen: [], omp_floor_ms: 0,
    pending_anchors: state.pending_anchors.filter(q => q.provider === "antigravity"),
    pending_turns: state.pending_turns.filter(t => t.provider === "antigravity"),
    // Local Codex and Claude data starts again after a gap, so their server chains restart.
    v2_streams: (state.v2_streams ?? []).filter(p => p === "antigravity"),
    emitted_bins: (state.emitted_bins ?? []).filter(b => b.provider === "antigravity"),
    ...(state.active_account_tags?.["antigravity"]
      ? { active_account_tags: { antigravity: state.active_account_tags["antigravity"] } }
      : { active_account_tags: {} }),
  };
}

function newerVersion(a: string, b: string) {
  const parse = (v: string) => /^\d+\.\d+\.\d+$/.test(v) ? v.split(".").map(Number) : undefined;
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i]! > y[i]!;
  }
  return false;
}

type HookTarget = "installed_runner" | "npx" | "custom" | null;

/**
 * Which QuotaNerf code runs on this machine, so users can verify an update freeze.
 * Hook targets are kinds, not paths, so status output stays free of local paths.
 */
async function describeInstallation(paths: CliPaths, config: CliConfig) {
  const [launcher, release, claude, agy] = await Promise.all([
    readInstalledLauncher(paths),
    readActiveRelease(paths),
    readClaudeStatusLineHook(paths.claudeSettingsFile),
    readAgyStatusRunner(paths.antigravitySettingsFile),
  ]);
  const updates = config.auto_updates !== false;
  // Mirrors runner/update.go: with updates on, a newer activated signed release runs instead.
  // Older unversioned launchers (0.1.23 and earlier) lack the updates-off freeze and may still launch an active release.
  const runsRelease = updates && release !== undefined && (launcher.version === undefined || newerVersion(release, launcher.version));
  const unversionedWithRelease = !updates && release !== undefined && launcher.version === undefined;
  const samePath = (a: string, b: string) => {
    const left = path.resolve(a);
    const right = path.resolve(b);
    return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  };
  const runner = (target: string | undefined): HookTarget =>
    target !== undefined && samePath(target, launcher.path) ? "installed_runner" : "custom";
  const claudeHook: HookTarget = claude === undefined ? null
    : claude.kind === "local" ? runner(claude.runner)
    : claude.kind === "npx" ? "npx"
    : "custom";
  const agyHook: HookTarget = agy === undefined ? null
    : agy.kind === "local" ? runner(agy.runner)
    : "custom";
  return {
    cli_version: CLI_VERSION,
    auto_updates: updates,
    launcher: { installed: launcher.installed, version: launcher.version ?? null },
    downloaded_release: release ?? null,
    scheduled_collector: !config.scheduler_installed || !launcher.installed ? null
      : runsRelease ? { source: "signed_release", version: release }
      : unversionedWithRelease ? { source: "unknown", version: null }
      : { source: "launcher", version: launcher.version ?? null },
    hooks: { claude: claudeHook, antigravity: agyHook },
  };
}

type Installation = Awaited<ReturnType<typeof describeInstallation>>;

const hookLabels = {
  installed_runner: "installed runner",
  npx: "npx quotanerf (resolved from npm on every refresh)",
  custom: "custom QuotaNerf command",
};

function printInstallation(paths: CliPaths, io: CliIo, info: Installation) {
  const launcher = !info.launcher.installed ? "not installed"
    : `${info.launcher.version ?? "unknown version (installed by QuotaNerf 0.1.23 or earlier)"} at ${launcherPath(paths)}`;
  const collector = info.scheduled_collector === null ? "none"
    : info.scheduled_collector.source === "signed_release" ? `signed release ${info.scheduled_collector.version}`
    : info.scheduled_collector.source === "unknown"
      ? `unknown (older runner may still run downloaded release ${info.downloaded_release} while updates are off)`
    : "installed runner" + (info.downloaded_release && !info.auto_updates
      ? ` (downloaded release ${info.downloaded_release} stays unused while updates are off)` : "");
  const hook = (target: HookTarget) => target === null ? "not installed" : hookLabels[target];
  io.stdout(`This CLI:              QuotaNerf ${info.cli_version}`);
  io.stdout(`Automatic updates:     ${info.auto_updates ? "on" : "off"}`);
  io.stdout(`Installed runner:      ${launcher}`);
  io.stdout(`Scheduled collector:   ${collector}`);
  io.stdout(`Claude Code hook:      ${hook(info.hooks.claude)}`);
  io.stdout(`Antigravity hook:      ${hook(info.hooks.antigravity)}`);
}

function pinnedSetup(config: CliConfig, claudeHook: boolean) {
  const base = `npx -y quotanerf@${CLI_VERSION}`;
  if (config.sharing_enabled) return `${base} share enable --updates off`;
  return `${base} init --no-input` + (config.scheduler_installed ? " --scheduler" : "") + (claudeHook ? " --claude-hook" : "");
}

/**
 * Freeze what runs after `updates off`: point an older npx status line at the installed
 * runner, and say when the runner itself predates the freeze.
 */
async function freezeInstallation(paths: CliPaths, config: CliConfig, io: CliIo) {
  const launcher = await readInstalledLauncher(paths);
  const hook = await readClaudeStatusLineHook(paths.claudeSettingsFile);
  const outdated = launcher.installed && launcher.version === undefined;
  if (hook?.kind === "npx" && launcher.version !== undefined) {
    try {
      const { result } = await installClaudeHook(paths, config, hookInvocation(paths));
      if (result.migrated) io.stdout("Claude Code’s status line now runs the installed runner instead of npx.");
      return;
    } catch {
      io.stderr("Couldn’t update Claude’s settings.json. Check that it is valid and writable.");
    }
  }
  if (hook?.kind === "npx" || outdated) {
    io.stderr(
      (hook?.kind === "npx" ? "Claude Code’s status line still runs npx quotanerf, which npm resolves on every refresh. " : "") +
      (outdated ? "The installed runner predates this setting and can keep running a downloaded release. " : "") +
      `Install a pinned version with: ${pinnedSetup(config, hook?.kind === "npx")}`,
    );
  }
}

function proxyStatus(config: CliConfig, last_error?: string) {
  return config.proxy ? {
    enabled: true, last_error, local_scanning_skipped: ["codex", "claude"],
    retention_seconds: config.proxy.retention_seconds, sync_consumes_usage_queue: true,
    single_claude_fallback: config.plan_tiers.claude ?? null,
  } : { enabled: false };
}

export async function runCli(argv: ReadonlyArray<string>, options?: RunCliOptions): Promise<void> {
  const paths = options?.paths ?? resolveCliPaths();
  const io = options?.io ?? DEFAULT_IO;

  const entryCommand = define({
    name: "quotanerf",
    description: "Privacy-first AI subscription quota and silent-nerf tracker",
    args: {
      "dry-run": { type: "boolean", description: "Print exact numbers-only JSON payload without uploading" },
      inspect: { type: "boolean", description: "Alias for --dry-run" },
      provider: { type: "string", description: "Filter by provider (codex | claude | antigravity)" },
    },
    run: async (ctx) => {
      if (ctx.values["dry-run"] === true || ctx.values.inspect === true) {
        await runDryRunInspect(paths, io, ctx.values.provider);
        return;
      }
      await runStatsCommand(paths, io, false, ctx.values.provider);
    },
  });

  const initCommand = define({
    name: "init",
    description: "Auto-detect local AI CLIs and set up local-only tracking",
    args: {
      "no-input": { type: "boolean", description: "Disable interactive prompts" },
      "claude-hook": { type: "boolean", description: "Install Claude Code statusLine wrapper" },
      scheduler: { type: "boolean", description: "Install 15-minute OS scheduled sync task" },
      "api-url": { type: "string", description: "Override QuotaNerf API base URL" },
    },
    run: async (ctx) => {
      await runInitCommand(paths, io, {
        noInput: ctx.values["no-input"] === true,
        installClaudeHook: ctx.values["claude-hook"] === true,
        installScheduler: ctx.values.scheduler === true,
        apiUrl: ctx.values["api-url"],
      });
    },
  });

  const statsCommand = define({
    name: "stats",
    description: "Show local burn rate and implied $/window offline",
    args: {
      json: { type: "boolean", description: "Output machine-readable JSON" },
      provider: { type: "string", description: "Filter by provider (codex | claude | antigravity)" },
      window: { type: "string", description: "Filter by window (5h | 7d)" },
    },
    run: async (ctx) => {
      await runStatsCommand(paths, io, ctx.values.json === true, ctx.values.provider, ctx.values.window);
    },
  });

  const inspectCommand = define({
    name: "inspect",
    description: "Print the exact numbers-only telemetry JSON payload without uploading",
    args: {
      provider: { type: "string", description: "Filter by provider (codex | claude | antigravity)" },
    },
    run: async (ctx) => {
      await runDryRunInspect(paths, io, ctx.values.provider);
    },
  });

  const syncCommand = define({
    name: "sync",
    description: "Read newly appended log bytes and upload usage reports if sharing is enabled",
    args: {
      "dry-run": { type: "boolean", description: "Do not persist cursors or upload" },
      "no-poll-agy": { type: "boolean", description: "Skip running `agy usage --json` during sync" },
      "no-poll-omp": { type: "boolean", description: "Skip running `omp usage --json` during sync" },
      json: { type: "boolean", description: "Output machine-readable JSON" },
      "replace-runner": { type: "boolean", description: "Allow replacing the installed runner while updates are off" },
    },
    run: async (ctx) => {
      const dryRun = ctx.values["dry-run"] === true;
      const sync = (lock?: SyncLock) => runSyncCommand(paths, io, {
        replaceRunner: ctx.values["replace-runner"] === true,
        lock,
        dryRun,
        // Real scheduled syncs automatically collect Antigravity usage snapshots; dry-run stays non-polling.
        pollAgy: !dryRun && ctx.values["no-poll-agy"] !== true,
        pollOmp: !dryRun && ctx.values["no-poll-omp"] !== true,
        json: ctx.values.json === true,
      });
      if (dryRun) await sync();
      else if (!await withSyncLock(paths, sync)) {
        if (ctx.values.json) io.stdout(JSON.stringify({ skipped: "busy" }));
        else io.stderr("Sync already in progress. Skipped this run.");
      }
    },
  });

  const updatesCommand = define({
    name: "updates",
    description: "Show which QuotaNerf versions run, or turn daily signed collector updates on or off",
    run: async (ctx) => {
      const mode = ctx.positionals[0] === "updates" ? ctx.positionals[1] : ctx.positionals[0];
      if (mode === undefined || mode === "status") {
        printInstallation(paths, io, await describeInstallation(paths, await readConfig(paths)));
        return;
      }
      if (mode !== "on" && mode !== "off") {
        io.stderr("Run npx -y quotanerf updates on, updates off or updates status.");
        process.exitCode = 2;
        return;
      }
      const config = { ...await readConfig(paths), auto_updates: mode === "on" };
      await writeConfig(paths, config);
      io.stdout(`Automatic collector updates are ${mode}.`);
      if (mode === "off") await freezeInstallation(paths, config, io);
      printInstallation(paths, io, await describeInstallation(paths, await readConfig(paths)));
    },
  });

  const proxyCommand = define({
    name: "proxy",
    description: "Manage CLIProxyAPI collection (enable | disable | status). Sync consumes the usage queue.",
    args: {
      url: { type: "string", description: "Management API base URL" },
      "key-file": { type: "string", description: "File containing the management key" },
      "retention-seconds": { type: "string", description: "Maximum poll gap in seconds (900–3600, default 3600)" },
      "replace-runner": { type: "boolean", description: "Allow replacing the installed runner while updates are off" },
    },
    run: async ctx => {
      const action = ctx.positionals[0] === "proxy" ? ctx.positionals[1] : ctx.positionals[0];
      if (!action || action === "status") {
        // Status is read-only. It never replaces the runner or rewrites settings.
        const config = await readConfig(paths);
        io.stdout(JSON.stringify(proxyStatus(config, (await readState(paths)).proxy_error), null, 2));
        if (config.proxy && config.proxy.lock_protocol === undefined) {
          io.stderr("This proxy configuration predates the shared lock. Run quotanerf sync to finish the upgrade.");
        }
        return;
      }
      const changed = await withSyncLock(paths, async lock => {
        const { config, hash } = await loadConfig(paths);
        const { proxy: old, ...base } = config;
        let next: CliConfig = base;
        if (action === "enable") {
          if (!lock) throw new Error("Proxy mode requires the native runner for this platform. Reinstall QuotaNerf.");
          const file = ctx.values["key-file"];
          const retention = Number(ctx.values["retention-seconds"] ?? 3600);
          try {
            if (!file) throw new Error();
            const url = proxyUrl(ctx.values.url ?? "http://127.0.0.1:8317/v8/management", retention);
            const key_file = path.resolve(file);
            await checkProxyKeyFile(key_file);
            next = { ...base, proxy: { url, key_file, lock_protocol: 1, retention_seconds: retention, enabled_at: Date.now() } };
          } catch {
            throw new Error("Specify --key-file, an HTTPS or loopback management URL and retention of 900–3600 seconds.");
          }
          if (!await lock.held()) throw new Error("Sync lock lost. Retry proxy enable.");
          await replaceScheduledRunner(paths, config, lock.source, ctx.values["replace-runner"] === true, "proxy enable");
        } else if (action !== "disable") {
          throw new Error("Use quotanerf proxy enable | disable | status");
        }
        const loaded = await loadState(paths);
        const { proxy: cursor, proxy_error: _error, ...state } = loaded.state;
        if (cursor || old) await writeState(paths, next.proxy ? state : resumeLocal(paths, state), lock, loaded.hash, true);
        await writeConfig(paths, next, { lock, expected: hash });
        io.stdout(JSON.stringify(proxyStatus(next), null, 2));
      });
      if (!changed) {
        process.exitCode = 1;
        io.stderr("Sync in progress. Proxy settings unchanged. Retry the command.");
      }
    },
  });

  const shareCommand = define({
    name: "share",
    description: "Manage opt-in anonymous community sharing (enable | disable | status)",
    args: {
      "api-url": { type: "string", description: "Override API base URL" },
      provider: { type: "string", description: "Provider to assign plan tier" },
      tier: { type: "string", description: "Plan tier enum for --provider" },
      updates: { type: "string", description: "Daily signed collector updates (on or off)" },
      "skip-scheduler": { type: "boolean", description: "Do not install OS scheduled task" },
    },
    run: async (ctx) => {
      // gunshi includes the subcommand token at positionals[0].
      const action = (ctx.positionals[0] === "share" ? ctx.positionals[1] : ctx.positionals[0]) ?? "status";
      await runShareCommand(paths, io, action, {
        apiUrl: ctx.values["api-url"],
        provider: ctx.values.provider,
        tier: ctx.values.tier,
        updates: ctx.values.updates,
        skipScheduler: ctx.values["skip-scheduler"] === true,
      });
    },
  });

  const logCommand = define({
    name: "log",
    description: "Show every telemetry payload ever sent from this machine",
    args: {
      limit: { type: "number", description: "Maximum number of entries to print", default: 50 },
      json: { type: "boolean", description: "Output raw JSON array" },
    },
    run: async (ctx) => {
      const entries = await readSentLog(paths.sentLogFile, ctx.values.limit ?? 50);
      if (ctx.values.json === true) {
        io.stdout(JSON.stringify(entries, null, 2));
        return;
      }
      if (entries.length === 0) {
        io.stdout("No payloads have been uploaded from this machine.");
        return;
      }
      for (const entry of entries) {
        io.stdout(`[${entry.sent_at}] HTTP ${entry.status} -> ${entry.endpoint}`);
        io.stdout(JSON.stringify(entry.payload));
      }
    },
  });

  // New installs run the installed runner's --claude-status mode. Keep this for
  // status lines written by QuotaNerf 0.1.23 and earlier until setup migrates them.
  const hookCommand = define({
    name: "hook",
    description: "Legacy statusLine stdin hook for Claude Code",
    args: {
      chain: { type: "string", description: "Existing statusLine command to forward stdin to" },
    },
    run: async (ctx) => {
      const target =
        (ctx.positionals[0] === "hook" ? ctx.positionals[1] : ctx.positionals[0]) ?? "claude-statusline";
      if (target !== "claude-statusline") {
        io.stderr(`Unknown hook target: ${target}`);
        process.exitCode = 2;
        return;
      }
      await runClaudeHookCommand(paths, io, ctx.values.chain);
    },
  });

  const uninstallCommand = define({
    name: "uninstall",
    description: "Remove scheduler, local state, config, and Claude statusLine hook",
    args: {
      force: { type: "boolean", description: "Skip interactive confirmation" },
      "no-input": { type: "boolean", description: "Disable interactive prompts" },
    },
    run: async (ctx) => {
      await runUninstallCommand(paths, io, {
        force: ctx.values.force === true,
        noInput: ctx.values["no-input"] === true,
      });
    },
  });

  await cli([...argv], entryCommand, {
    name: "quotanerf",
    version: CLI_VERSION,
    description: "Privacy-first AI subscription quota and silent-nerf tracker",
    renderHeader: null,
    subCommands: {
      init: initCommand,
      stats: statsCommand,
      inspect: inspectCommand,
      sync: syncCommand,
      proxy: proxyCommand,
      share: shareCommand,
      updates: updatesCommand,
      log: logCommand,
      hook: hookCommand,
      uninstall: uninstallCommand,
    },
  });
}
