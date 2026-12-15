import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { verifyCanarySignature, canonicalCanaryMessage } from "@quotanerf/shared";
import {
  assertPathNotCredential,
  buildSchedulerArtifacts,
  buildSettledBursts,
  installClaudeStatusLineHook,
  parseAgyUsageOutput,
  recordClaudeStatusLineSnapshot,
  removeClaudeStatusLineHook,
  resolveCliPaths,
  runCanaryBenchmark,
  runCli,
  scanAntigravityLogs,
  scanClaudeLogs,
  scanCodexLogs,
  type CliIo,
} from "../src/index.ts";

const tempDirs: Array<string> = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "quotanerf-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

interface BufferedIo {
  readonly io: CliIo;
  readonly out: Array<string>;
  readonly err: Array<string>;
}

function createBufferedIo(stdinContent = ""): BufferedIo {
  const out: Array<string> = [];
  const err: Array<string> = [];
  return {
    out,
    err,
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      readStdin: async () => stdinContent,
      isTty: false,
    },
  };
}

describe("Privacy guardrails", () => {
  it("blocks every provider credential path structurally", () => {
    expect(() => assertPathNotCredential("/home/dev/.codex/auth.json")).toThrow(/Privacy violation/);
    expect(() => assertPathNotCredential("/home/dev/.claude/.credentials.json")).toThrow(/Privacy violation/);
    expect(() => assertPathNotCredential("/home/dev/.claude.json")).toThrow(/Privacy violation/);
    expect(() => assertPathNotCredential("/home/dev/.gemini/antigravity-cli/antigravity-oauth-token")).toThrow(/Privacy violation/);
    expect(() => assertPathNotCredential("/home/dev/.codex/sessions/2026/12/15/rollout-abc.jsonl")).not.toThrow();
  });
});

describe("Codex CLI incremental rollout parser", () => {
  it("extracts mutually exclusive tokens, identifies 5h/7d by window_minutes, and respects byte offsets", async () => {
    const root = await makeTempWorkspace();
    const paths = resolveCliPaths({ homeDir: root });
    const sessionDir = path.join(paths.codexSessionsDir, "2026", "12", "15");
    await mkdir(sessionDir, { recursive: true });
    const rollout = path.join(sessionDir, "rollout-2026-12-15-test.jsonl");

    // Note: primary is 7d (10080m) and secondary is 5h (300m) - verifies window_minutes detection!
    const initialLines = [
      JSON.stringify({
        timestamp: "2026-12-15T14:00:00Z",
        type: "session_meta",
        payload: { id: "s1", cli_version: "0.173.0", cwd: "/Users/secret/private-repo" },
      }),
      JSON.stringify({
        timestamp: "2026-12-15T14:00:01Z",
        type: "turn_context",
        payload: { model: "gpt-5.3-codex", effort: "high" },
      }),
      JSON.stringify({
        timestamp: "2026-12-15T14:01:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 100_000,
              cached_input_tokens: 80_000,
              output_tokens: 5_000,
              reasoning_output_tokens: 2_000,
              total_tokens: 105_000,
            },
          },
          rate_limits: {
            plan_type: "pro",
            primary: { used_percent: 12.0, window_minutes: 10080, resets_at: 1797960000 },
            secondary: { used_percent: 10.0, window_minutes: 300, resets_at: 1797361200 },
          },
        },
      }),
    ];
    await writeFile(rollout, initialLines.join("\n") + "\n", "utf8");

    const cursors = new Map();
    const scan1 = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors });
    expect(scan1.detectedPlanTier).toBe("pro_200");
    expect(scan1.turns).toHaveLength(1);
    // Mutually exclusive: 100k - 80k = 20k uncached input, 5k - 2k = 3k non-reasoning output
    expect(scan1.turns[0]?.input_tokens).toBe(20_000);
    expect(scan1.turns[0]?.cached_tokens).toBe(80_000);
    expect(scan1.turns[0]?.output_tokens).toBe(3_000);
    expect(scan1.turns[0]?.reasoning_tokens).toBe(2_000);
    expect(scan1.quotas.map((q) => q.window_type).sort()).toEqual(["5h", "7d"]);

    // Second scan without new bytes reads 0 bytes
    const scan2 = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors });
    expect(scan2.bytesRead).toBe(0);
    expect(scan2.turns).toHaveLength(0);

    // Append another turn + settled quota jump (+7% on 5h)
    const appendedLine = JSON.stringify({
      timestamp: "2026-12-15T14:05:00Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: 220_000,
            cached_input_tokens: 170_000,
            output_tokens: 11_000,
            reasoning_output_tokens: 4_000,
          },
        },
        rate_limits: {
          plan_type: "pro",
          primary: { used_percent: 13.0, window_minutes: 10080, resets_at: 1797960000 },
          secondary: { used_percent: 17.0, window_minutes: 300, resets_at: 1797361200 },
        },
      },
    });
    await appendFile(rollout, appendedLine + "\n", "utf8");

    const scan3 = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors });
    expect(scan3.turns).toHaveLength(1);
    expect(scan3.turns[0]?.cli_version).toBe("0.173.0");

    // Full burst build across both snapshots produces a strict numbers-only 5h burst
    const fullScan = await scanCodexLogs({
      sessionsDir: paths.codexSessionsDir,
      cursors: new Map(),
      ignoreCursors: true,
    });
    const bursts = buildSettledBursts({
      provider: "codex",
      planTier: fullScan.detectedPlanTier,
      machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      turns: fullScan.turns,
      quotas: fullScan.quotas,
    });
    expect(bursts).toHaveLength(1);
    expect(bursts[0]?.payload.delta_pct).toBe(7);
    expect(bursts[0]?.payload.delta_input_tokens).toBe(50_000);
    expect(bursts[0]?.payload.delta_cached_tokens).toBe(170_000);
    expect(JSON.stringify(bursts)).not.toContain("private-repo");
  });
});

describe("Claude Code streaming deduplication and statusLine hook", () => {
  it("deduplicates streaming assistant snapshots by message.id and chains/restores settings.json cleanly", async () => {
    const root = await makeTempWorkspace();
    const paths = resolveCliPaths({ homeDir: root });
    const projDir = path.join(paths.claudeProjectsDir, "proj-secret");
    await mkdir(projDir, { recursive: true });
    await mkdir(paths.claudeConfigDir, { recursive: true });

    // Pre-existing user statusLine
    await writeFile(
      paths.claudeSettingsFile,
      JSON.stringify({ theme: "dark", statusLine: { type: "command", command: "~/.claude/my-status.sh" } }),
      "utf8",
    );

    const installed = await installClaudeStatusLineHook(paths.claudeSettingsFile);
    expect(installed.previousCommand).toBe("~/.claude/my-status.sh");
    const wrappedJson = await readFile(paths.claudeSettingsFile, "utf8");
    expect(wrappedJson).toContain("quotanerf hook claude-statusline --chain");
    expect(wrappedJson).toContain("~/.claude/my-status.sh");

    // Record two settled statusLine readings
    await recordClaudeStatusLineSnapshot(
      JSON.stringify({
        version: "2.1.312",
        model: { id: "claude-sonnet-4-6" },
        rate_limits: {
          five_hour: { used_percentage: 20.0, resets_at: 1797361200 },
          seven_day: { used_percentage: 10.0, resets_at: 1797960000 },
        },
      }),
      paths.claudeQuotaFile,
      new Date("2026-12-15T14:00:00Z"),
    );

    // Streaming writes 3 assistant lines for the SAME message.id! Must only count max output_tokens once.
    const sessionFile = path.join(projDir, "session-1.jsonl");
    const claudeLines = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-15T14:02:00Z",
        version: "2.1.312",
        message: {
          id: "msg_01ABC",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "TOP SECRET PROMPT REPLY" }],
          usage: { input_tokens: 2, output_tokens: 50, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 5_000 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-15T14:02:05Z",
        version: "2.1.312",
        message: {
          id: "msg_01ABC",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 12_000, output_tokens: 3_200, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 15_000 },
        },
      }),
    ];
    await writeFile(sessionFile, claudeLines.join("\n") + "\n", "utf8");

    await recordClaudeStatusLineSnapshot(
      JSON.stringify({
        version: "2.1.312",
        model: { id: "claude-sonnet-4-6" },
        rate_limits: {
          five_hour: { used_percentage: 26.5, resets_at: 1797361200 },
        },
      }),
      paths.claudeQuotaFile,
      new Date("2026-12-15T14:05:00Z"),
    );

    const scan = await scanClaudeLogs({
      projectsDir: paths.claudeProjectsDir,
      quotaFilePath: paths.claudeQuotaFile,
      cursors: new Map(),
      watermarks: new Map(),
    });
    expect(scan.turns).toHaveLength(1);
    expect(scan.turns[0]?.output_tokens).toBe(3_200);
    expect(scan.turns[0]?.cache_write_tokens).toBe(15_000);

    const bursts = buildSettledBursts({
      provider: "claude",
      planTier: "claude_max_100",
      machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      turns: scan.turns,
      quotas: scan.quotas,
    });
    expect(bursts).toHaveLength(1);
    expect(bursts[0]?.payload.delta_pct).toBe(6.5);
    expect(bursts[0]?.payload.delta_cache_write_tokens).toBe(15_000);
    expect(JSON.stringify(bursts)).not.toContain("TOP SECRET");

    // Uninstall restores original statusLine verbatim
    const removed = await removeClaudeStatusLineHook(paths.claudeSettingsFile, installed.previousCommand);
    expect(removed).toBe(true);
    const restored = JSON.parse(await readFile(paths.claudeSettingsFile, "utf8"));
    expect(restored.statusLine.command).toBe("~/.claude/my-status.sh");
    expect(restored.theme).toBe("dark");
  });
});

describe("Antigravity parser, CLI commands, scheduler, and Canary runner", () => {
  it("parses agy usage --json, deduplicates transcript_full over transcript, and executes CLI commands", async () => {
    const root = await makeTempWorkspace();
    const paths = resolveCliPaths({ homeDir: root });

    const agyUsageSample = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              buckets: [
                { id: "gemini-5h", remaining_fraction: 0.88, reset_time: "2026-12-15T19:00:00Z" },
                { id: "gemini-weekly", remaining_fraction: 0.74, reset_time: "2026-12-22T07:00:00Z" },
                { id: "3p-5h", remaining_fraction: 1.0, reset_time: "1970-01-01T00:00:00Z" },
              ],
            },
          ],
        },
      },
    });
    const parsedQuotas = parseAgyUsageOutput(agyUsageSample, "2026-12-15T14:00:00Z", "1.5.29");
    expect(parsedQuotas).toHaveLength(2);
    expect(parsedQuotas.find((q) => q.window_type === "5h")?.used_percent).toBe(12);
    expect(parsedQuotas.find((q) => q.window_type === "7d")?.used_percent).toBe(26);

    // Both transcript.jsonl and transcript_full.jsonl exist -> must only count transcript_full.jsonl once
    const logsDir = path.join(paths.antigravityBrainDir, "conv-1", ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    await mkdir(paths.antigravityHomeDir, { recursive: true });
    await writeFile(paths.antigravitySettingsFile, JSON.stringify({ model: "gemini-4-neon" }), "utf8");
    const stepLine = JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-15T14:03:00Z",
      input_tokens: 18_000,
      cache_read_tokens: 120_000,
      output_tokens: 4_500,
      thinking_tokens: 1_500,
      content: "SECRET AGENT THOUGHTS",
    });
    await writeFile(path.join(logsDir, "transcript_full.jsonl"), stepLine + "\n", "utf8");
    await writeFile(path.join(logsDir, "transcript.jsonl"), stepLine + "\n", "utf8");

    await mkdir(paths.dataDir, { recursive: true });
    await writeFile(
      paths.antigravityQuotaFile,
      [
        JSON.stringify({ ts: "2026-12-15T14:00:00Z", window_type: "5h", used_percent: 12, resets_at: "2026-12-15T19:00:00Z" }),
        JSON.stringify({ ts: "2026-12-15T14:06:00Z", window_type: "5h", used_percent: 18, resets_at: "2026-12-15T19:00:00Z" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const agyScan = await scanAntigravityLogs({
      brainDir: paths.antigravityBrainDir,
      settingsFilePath: paths.antigravitySettingsFile,
      quotaFilePath: paths.antigravityQuotaFile,
      cursors: new Map(),
    });
    expect(agyScan.turns).toHaveLength(1);
    expect(agyScan.turns[0]?.output_tokens).toBe(3_000);
    expect(agyScan.turns[0]?.reasoning_tokens).toBe(1_500);

    // Exercise real CLI commands: init, --dry-run, stats --json, uninstall --force
    const initBuf = createBufferedIo();
    await runCli(["init", "--no-input"], { paths, io: initBuf.io });
    expect(initBuf.out.join("\n")).toContain("local-only mode");

    const dryBuf = createBufferedIo();
    await runCli(["--dry-run"], { paths, io: dryBuf.io });
    const dryJson = JSON.parse(dryBuf.out.join("\n"));
    expect(dryJson.dry_run).toBe(true);
    expect(dryJson.payload_count).toBe(1);
    expect(dryJson.payloads[0].provider).toBe("antigravity");
    expect(dryBuf.out.join("\n")).not.toContain("SECRET AGENT");

    const statsBuf = createBufferedIo();
    await runCli(["stats", "--json"], { paths, io: statsBuf.io });
    const statsJson = JSON.parse(statsBuf.out.join("\n"));
    expect(statsJson.stats).toHaveLength(1);
    expect(statsJson.stats[0].implied_window_q25_usd).toBeGreaterThan(0);

    // Verify subcommand positional handling for share status/disable and hook claude-statusline
    const shareStatusBuf = createBufferedIo();
    await runCli(["share", "status"], { paths, io: shareStatusBuf.io });
    const shareStatusJson = JSON.parse(shareStatusBuf.out.join("\n"));
    expect(shareStatusJson.sharing_enabled).toBe(false);

    const shareDisableBuf = createBufferedIo();
    await runCli(["share", "disable"], { paths, io: shareDisableBuf.io });
    expect(shareDisableBuf.out.join("\n")).toContain("Community sharing disabled");

    const hookPayload = JSON.stringify({
      version: "2.1.312",
      model: { id: "claude-sonnet-4-6" },
      rate_limits: { five_hour: { used_percentage: 14.5, resets_at: 1797361200 } },
    });
    const hookErr: Array<string> = [];
    await runCli(["hook", "claude-statusline"], {
      paths,
      io: {
        stdout: () => undefined,
        stderr: (l) => hookErr.push(l),
        readStdin: async () => hookPayload,
        isTty: false,
      },
    });
    expect(hookErr).toHaveLength(0);
    expect(await readFile(paths.claudeQuotaFile, "utf8")).toContain('"used_percent":14.5');

    // Verify cross-platform zero-idle scheduler artifacts
    expect(buildSchedulerArtifacts("darwin", paths).files[0]?.content).toContain("<integer>900</integer>");
    expect(buildSchedulerArtifacts("linux", paths).files[1]?.content).toContain("OnUnitActiveSec=15min");
    expect(buildSchedulerArtifacts("win32", paths).enableCommand).toContain("schtasks");

    // Verify signed Canary benchmark runner with injectable executor
    const canaryRes = await runCanaryBenchmark({
      provider: "antigravity",
      planTier: "google_ai_pro_20",
      windowType: "5h",
      cacheState: "cold",
      reasoningEffort: "high",
      machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      signingSecret: "super-secret-canary-key",
      paths,
      force: true,
      executePrompt: async () => {
        await appendFile(
          path.join(logsDir, "transcript_full.jsonl"),
          JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            created_at: new Date().toISOString(),
            input_tokens: 9_000,
            cache_read_tokens: 0,
            output_tokens: 1_200,
          }) + "\n",
          "utf8",
        );
        await appendFile(
          paths.antigravityQuotaFile,
          JSON.stringify({
            ts: new Date().toISOString(),
            window_type: "5h",
            used_percent: 21.5,
            resets_at: "2026-12-15T19:00:00Z",
          }) + "\n",
          "utf8",
        );
      },
    });
    expect(canaryRes.submission.payload.delta_pct).toBe(3.5);
    const verifyMsg = canonicalCanaryMessage(
      canaryRes.submission.signed_at,
      canaryRes.submission.nonce,
      canaryRes.submission.prompt_id,
      canaryRes.submission.cache_state,
      JSON.stringify(canaryRes.submission.payload),
    );
    expect(
      await verifyCanarySignature("super-secret-canary-key", verifyMsg, canaryRes.submission.signature),
    ).toBe(true);

    const uninstallBuf = createBufferedIo();
    await runCli(["uninstall", "--force", "--no-input"], { paths, io: uninstallBuf.io });
    expect(uninstallBuf.out.join("\n")).toContain("uninstalled cleanly");
  });
});
