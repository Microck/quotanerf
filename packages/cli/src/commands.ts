import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { text as readStreamText } from "node:stream/consumers";
import { setTimeout as delayMs } from "node:timers/promises";
import * as prompts from "@clack/prompts";
import { Effect, Option, Schema } from "effect";
import { cli, define } from "gunshi";
import {
  CacheState,
  getPlanTiersForProvider,
  PlanTier,
  Provider,
  PROVIDERS,
  ReasoningEffort,
  WindowType,
  type PlanTier as PlanTierType,
  type Provider as ProviderType,
} from "@quotanerf/shared";
import { runCanaryBenchmark } from "./canary.ts";
import {
  pollGitHubDeviceFlow,
  readSentLog,
  startGitHubDeviceFlow,
  uploadBursts,
  uploadCanarySubmission,
} from "./client.ts";
import {
  clearContributorToken,
  readConfig,
  readContributorToken,
  writeConfig,
  writeContributorToken,
} from "./config.ts";
import {
  installClaudeStatusLineHook,
  recordClaudeStatusLineSnapshot,
  removeClaudeStatusLineHook,
} from "./parsers/claude.ts";
import { resolveCliPaths, type CliPaths } from "./paths.ts";
import {
  acknowledgePendingUploads,
  detectInstalledClis,
  scanLocalProviders,
  summarizeLocalStats,
} from "./scanner.ts";
import { installScheduledRunner, uninstallScheduledRunner } from "./scheduler.ts";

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

  const payloads = scan.bursts.map((b) => b.payload);
  io.stdout(
    JSON.stringify(
      {
        dry_run: true,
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
    pollAgy: false,
  });

  const allPayloads = scan.bursts.map((b) => b.payload);
  let stats = summarizeLocalStats(scan.scans, allPayloads);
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
    `$${s.total_api_usd.toFixed(2)}`,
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

async function runInitCommand(
  paths: CliPaths,
  io: CliIo,
  options: { readonly noInput: boolean; readonly installClaudeHook: boolean; readonly installScheduler: boolean; readonly apiUrl?: string | undefined },
): Promise<void> {
  const existing = await readConfig(paths);
  const detected = await detectInstalledClis(paths);
  const nextApiUrl = options.apiUrl ?? existing.api_base_url;

  let claudeOriginal = existing.claude_original_statusline;
  let claudeHookConfigured = false;
  const claudeDetected = detected.some((d) => d.provider === "claude" && d.installed);

  let shouldInstallHook = options.installClaudeHook;
  if (!shouldInstallHook && claudeDetected && !options.noInput && io.isTty) {
    const answer = await prompts.confirm({
      message: "Add QuotaNerf statusLine wrapper to ~/.claude/settings.json (preserves existing statusLine)?",
      initialValue: true,
    });
    shouldInstallHook = answer === true;
  }

  if (shouldInstallHook) {
    const res = await installClaudeStatusLineHook(paths.claudeSettingsFile);
    claudeHookConfigured = res.installed;
    if (res.previousCommand !== undefined && claudeOriginal === undefined) {
      claudeOriginal = res.previousCommand;
    }
  }

  let schedulerInstalled = existing.scheduler_installed;
  if (options.installScheduler) {
    const sched = await installScheduledRunner(paths);
    schedulerInstalled = sched.artifact.files.length > 0;
  }

  const nextConfig =
    claudeOriginal !== undefined
      ? {
          ...existing,
          api_base_url: nextApiUrl,
          claude_original_statusline: claudeOriginal,
          scheduler_installed: schedulerInstalled,
        }
      : {
          ...existing,
          api_base_url: nextApiUrl,
          scheduler_installed: schedulerInstalled,
        };

  await writeConfig(paths, nextConfig);

  io.stdout("QuotaNerf initialized in local-only mode (no telemetry is uploaded until you run `quotanerf share enable`).");
  io.stdout(`Config: ${paths.configFile}`);
  for (const cliInfo of detected) {
    const status = cliInfo.installed ? `found (${cliInfo.version ?? "installed"})` : "not found";
    io.stdout(`  ${cliInfo.provider.padEnd(12)} ${status}`);
  }
  if (claudeHookConfigured) {
    io.stdout("  claude hook  statusLine wrapper configured in ~/.claude/settings.json");
  }
  io.stdout("\nNext steps:");
  io.stdout("  quotanerf stats        View your local burn rate and implied $/window");
  io.stdout("  quotanerf --dry-run    Inspect the exact numbers-only JSON payload");
  io.stdout("  quotanerf share enable Opt in to anonymous community sharing");
}

async function runSyncCommand(
  paths: CliPaths,
  io: CliIo,
  options: { readonly dryRun: boolean; readonly pollAgy: boolean; readonly json: boolean },
): Promise<void> {
  const scan = await scanLocalProviders({
    paths,
    dryRun: options.dryRun,
    pollAgy: options.pollAgy,
  });
  const pendingEntries = options.dryRun
    ? scan.bursts.map((b) => ({ key: b.key, payload: b.payload }))
    : scan.state.pending_uploads;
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
        `Local scan complete (${scan.bursts.length} new, ${payloads.length} queued). Sharing is disabled; nothing uploaded.`,
      );
    }
    return;
  }

  if (pendingEntries.length === 0) {
    if (options.json) {
      io.stdout(JSON.stringify({ uploaded: false, payload_count: 0 }));
    } else {
      io.stdout("No new settled bursts ready to upload.");
    }
    return;
  }

  const token = await readContributorToken(paths);
  if (token === null) {
    io.stderr("Sharing is enabled, but no contributor token is stored. Run `quotanerf share enable`.");
    process.exitCode = 1;
    return;
  }

  const ingest = await Effect.runPromise(
    uploadBursts({
      apiBaseUrl: scan.config.api_base_url,
      contributorToken: token,
      payloads,
      sentLogFile: paths.sentLogFile,
      onChunkUploaded: async (startIndex, count) => {
        const delivered = new Set(
          pendingEntries.slice(startIndex, startIndex + count).map((e) => e.key),
        );
        await acknowledgePendingUploads(paths, delivered);
      },
    }),
  );

  if (options.json) {
    io.stdout(JSON.stringify({ uploaded: true, ...ingest }, null, 2));
  } else {
    io.stdout(
      `Uploaded ${payloads.length} burst(s): ${ingest.accepted} accepted, ${ingest.diagnostics} diagnostic, ${ingest.excluded} excluded.`,
    );
  }
}

interface ShareCommandOptions {
  readonly noInput: boolean;
  readonly apiUrl?: string | undefined;
  readonly token?: string | undefined;
  readonly tier?: string | undefined;
  readonly provider?: string | undefined;
  readonly skipScheduler?: boolean | undefined;
}

interface MutablePlanTiers {
  codex?: PlanTierType;
  claude?: PlanTierType;
  antigravity?: PlanTierType;
}

async function authorizeViaGitHubDeviceFlow(
  apiBaseUrl: string,
  io: CliIo,
): Promise<string | null> {
  const start = await Effect.runPromise(startGitHubDeviceFlow(apiBaseUrl));
  io.stdout(`Open ${start.verification_uri} and enter code: ${start.user_code}`);
  io.stdout("Waiting for GitHub authorization (verifies account age >= 30 days; server stores only a salted hash)...");

  const deadline = Date.now() + start.expires_in * 1000;
  let pollIntervalMs = Math.max(1000, start.interval * 1000);
  while (Date.now() < deadline) {
    await delayMs(pollIntervalMs);
    const poll = await Effect.runPromise(pollGitHubDeviceFlow(apiBaseUrl, start.device_code));
    if (poll.status === "authorized" && poll.contributor_token !== undefined) {
      return poll.contributor_token;
    }
    if (poll.status === "slow_down") {
      pollIntervalMs += 5000;
      continue;
    }
    if (poll.status === "expired" || poll.status === "denied") {
      io.stderr(poll.message ?? `GitHub authorization ${poll.status}.`);
      return null;
    }
  }
  io.stderr("Timed out waiting for GitHub authorization.");
  return null;
}

async function resolveUpdatedPlanTiers(
  current: MutablePlanTiers,
  options: ShareCommandOptions,
  io: CliIo,
): Promise<MutablePlanTiers> {
  const nextTiers: MutablePlanTiers = { ...current };
  if (options.provider !== undefined && options.tier !== undefined) {
    const parsedProvider = Schema.decodeUnknownOption(Provider)(options.provider);
    const parsedTier = Schema.decodeUnknownOption(PlanTier)(options.tier);
    if (Option.isSome(parsedProvider) && Option.isSome(parsedTier)) {
      nextTiers[parsedProvider.value] = parsedTier.value;
    }
    return nextTiers;
  }
  if (options.noInput || !io.isTty) return nextTiers;

  for (const provider of PROVIDERS) {
    if (nextTiers[provider] !== undefined) continue;
    const tierOptions = getPlanTiersForProvider(provider);
    const picked = await prompts.select({
      message: `Confirm your ${provider} subscription tier (press Escape to skip):`,
      options: tierOptions.map((t) => ({ value: t.tier, label: t.label })),
    });
    if (!prompts.isCancel(picked)) {
      const parsed = Schema.decodeUnknownOption(PlanTier)(String(picked));
      if (Option.isSome(parsed)) nextTiers[provider] = parsed.value;
    }
  }
  return nextTiers;
}

async function runShareCommand(
  paths: CliPaths,
  io: CliIo,
  action: string,
  options: ShareCommandOptions,
): Promise<void> {
  const config = await readConfig(paths);
  const apiBaseUrl = options.apiUrl ?? config.api_base_url;

  if (action === "disable") {
    await writeConfig(paths, { ...config, sharing_enabled: false });
    io.stdout("Community sharing disabled. Local `quotanerf stats` continues working offline.");
    return;
  }

  if (action === "status") {
    const hasToken = (await readContributorToken(paths)) !== null;
    io.stdout(
      JSON.stringify(
        {
          sharing_enabled: config.sharing_enabled,
          api_base_url: config.api_base_url,
          has_contributor_token: hasToken,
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

  const token = options.token ?? (await readContributorToken(paths)) ?? (await authorizeViaGitHubDeviceFlow(apiBaseUrl, io));
  if (token === null) {
    process.exitCode = 1;
    return;
  }

  await writeContributorToken(paths, token);
  const nextTiers = await resolveUpdatedPlanTiers({ ...config.plan_tiers }, options, io);

  let schedulerInstalled = config.scheduler_installed;
  if (options.skipScheduler !== true) {
    const sched = await installScheduledRunner(paths);
    schedulerInstalled = sched.artifact.files.length > 0;
  }

  await writeConfig(paths, {
    ...config,
    api_base_url: apiBaseUrl,
    sharing_enabled: true,
    plan_tiers: nextTiers,
    scheduler_installed: schedulerInstalled,
  });

  io.stdout("Community sharing enabled. Scheduled 15-minute sync is ready (0 MB idle RAM).");
  io.stdout("Inspect uploads anytime with `quotanerf log`, or pause with `quotanerf share disable`.");
}

async function runClaudeHookCommand(paths: CliPaths, io: CliIo, chainCmd?: string): Promise<void> {
  const stdinText = await io.readStdin();
  await recordClaudeStatusLineSnapshot(stdinText, paths.claudeQuotaFile).catch(() => 0);

  if (chainCmd !== undefined && chainCmd.trim().length > 0) {
    await new Promise<void>((resolve) => {
      const child = spawn(chainCmd, { shell: true, stdio: ["pipe", "inherit", "inherit"] });
      child.stdin.write(stdinText);
      child.stdin.end();
      child.on("close", () => resolve());
      child.on("error", () => resolve());
    });
  }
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
      message: "Remove QuotaNerf scheduler, local state, config, and Claude statusLine hook?",
      initialValue: false,
    });
    if (confirmed !== true) {
      io.stdout("Uninstall cancelled.");
      return;
    }
  }

  const config = await readConfig(paths);
  await uninstallScheduledRunner(paths);
  const restoredClaude = await removeClaudeStatusLineHook(
    paths.claudeSettingsFile,
    config.claude_original_statusline,
  );
  await clearContributorToken(paths);
  await rm(paths.configDir, { recursive: true, force: true });
  await rm(paths.dataDir, { recursive: true, force: true });

  io.stdout("QuotaNerf uninstalled cleanly.");
  if (restoredClaude) {
    io.stdout("Restored ~/.claude/settings.json statusLine setting.");
  }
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
    description: "Read newly appended log bytes and upload settled bursts if sharing is enabled",
    args: {
      "dry-run": { type: "boolean", description: "Do not persist cursors or upload" },
      "no-poll-agy": { type: "boolean", description: "Skip running `agy usage --json` during sync" },
      json: { type: "boolean", description: "Output machine-readable JSON" },
    },
    run: async (ctx) => {
      const dryRun = ctx.values["dry-run"] === true;
      await runSyncCommand(paths, io, {
        dryRun,
        // Real scheduled syncs automatically collect Antigravity usage snapshots; dry-run stays non-polling.
        pollAgy: !dryRun && ctx.values["no-poll-agy"] !== true,
        json: ctx.values.json === true,
      });
    },
  });

  const shareCommand = define({
    name: "share",
    description: "Manage opt-in anonymous community sharing (enable | disable | status)",
    args: {
      "no-input": { type: "boolean", description: "Disable interactive prompts" },
      "api-url": { type: "string", description: "Override API base URL" },
      token: { type: "string", description: "Use an existing contributor token" },
      provider: { type: "string", description: "Provider to assign plan tier" },
      tier: { type: "string", description: "Plan tier enum for --provider" },
      "skip-scheduler": { type: "boolean", description: "Do not install OS scheduled task" },
    },
    run: async (ctx) => {
      // gunshi includes the subcommand token at positionals[0].
      const action = (ctx.positionals[0] === "share" ? ctx.positionals[1] : ctx.positionals[0]) ?? "status";
      await runShareCommand(paths, io, action, {
        noInput: ctx.values["no-input"] === true,
        apiUrl: ctx.values["api-url"],
        token: ctx.values.token,
        provider: ctx.values.provider,
        tier: ctx.values.tier,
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

  const hookCommand = define({
    name: "hook",
    description: "Internal statusLine stdin hook for Claude Code",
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

  const canaryCommand = define({
    name: "canary",
    description: "Run a deterministic signed Canary benchmark",
    args: {
      provider: { type: "string", description: "Provider (codex | claude | antigravity)", default: "codex" },
      tier: { type: "string", description: "Override plan tier" },
      window: { type: "string", description: "Window type (5h | 7d)", default: "5h" },
      "cache-state": { type: "string", description: "Cache state (cold | warm)", default: "cold" },
      effort: { type: "string", description: "Reasoning effort", default: "high" },
      "dry-run": { type: "boolean", description: "Sign and print Canary JSON without uploading" },
      force: { type: "boolean", description: "Bypass 10-minute exclusive-window idle guard" },
      "api-url": { type: "string", description: "Override API base URL" },
    },
    run: async (ctx) => {
      const config = await readConfig(paths);
      const signingSecret = process.env["QUOTANERF_CANARY_SECRET"];
      if (signingSecret === undefined || signingSecret.trim().length < 8) {
        io.stderr("Set QUOTANERF_CANARY_SECRET (>= 8 chars) before running a canary benchmark.");
        process.exitCode = 1;
        return;
      }

      const parsedProvider = Schema.decodeUnknownOption(Provider)(ctx.values.provider ?? "codex");
      const parsedWindow = Schema.decodeUnknownOption(WindowType)(ctx.values.window ?? "5h");
      const parsedCache = Schema.decodeUnknownOption(CacheState)(ctx.values["cache-state"] ?? "cold");
      const parsedEffort = Schema.decodeUnknownOption(ReasoningEffort)(ctx.values.effort ?? "high");
      const parsedTier =
        ctx.values.tier !== undefined ? Schema.decodeUnknownOption(PlanTier)(ctx.values.tier) : Option.none();

      if (
        Option.isNone(parsedProvider) ||
        Option.isNone(parsedWindow) ||
        Option.isNone(parsedCache) ||
        Option.isNone(parsedEffort)
      ) {
        io.stderr("Invalid canary flag value. Check --provider, --window, --cache-state, and --effort.");
        process.exitCode = 2;
        return;
      }

      const result = await runCanaryBenchmark({
        provider: parsedProvider.value,
        planTier: Option.isSome(parsedTier) ? parsedTier.value : undefined,
        windowType: parsedWindow.value,
        cacheState: parsedCache.value,
        reasoningEffort: parsedEffort.value,
        machineId: config.machine_id,
        signingSecret,
        paths,
        force: ctx.values.force === true,
      });

      if (ctx.values["dry-run"] === true) {
        io.stdout(JSON.stringify(result, null, 2));
        return;
      }

      const ingest = await Effect.runPromise(
        uploadCanarySubmission({
          apiBaseUrl: ctx.values["api-url"] ?? config.api_base_url,
          submission: result.submission,
          sentLogFile: paths.sentLogFile,
        }),
      );
      io.stdout(JSON.stringify({ canary: result.submission.prompt_id, ingest }, null, 2));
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
    version: "0.1.0",
    description: "Privacy-first AI subscription quota and silent-nerf tracker",
    renderHeader: null,
    subCommands: {
      init: initCommand,
      stats: statsCommand,
      inspect: inspectCommand,
      sync: syncCommand,
      share: shareCommand,
      log: logCommand,
      hook: hookCommand,
      canary: canaryCommand,
      uninstall: uninstallCommand,
    },
  });
}
