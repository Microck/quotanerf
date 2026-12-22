import { createDefaultConfig, readConfig } from "../src/config.ts";
import { claudeAccountTag, claudeIdentifierFromStatus, claudePlanFromStatus, detectClaudePlan, detectClaudeTeam } from "../src/parsers/claude.ts";
import accountTagFixture from "./account-tag.json" with { type: "json" };
import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import { copyFile, appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { configureAgyStatus, managedBrain, managedUsageHome, resolveAgyCommand } from "../src/parsers/antigravity.ts";
import { scanSingleProvider } from "../src/scanner.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { Provider, TelemetryBatchRequest } from "@quotanerf/shared";
import {
  accountTag,
  assertPathNotCredential,
  buildSchedulerArtifacts,
  buildSettledBursts,
  claudeStatusLineCommand,
  CLI_VERSION,
  detectInstalledClis,
  hookInvocation,
  installClaudeStatusLineHook,
  installPiExtension,
  OMP_SEEN_LIMIT,
  OmpSeenStore,
  parseAgyUsageOutput,
  parseClaudeStatusLineHook,
  parseOmpUsageOutput,
  pollAgyUsageCli,
  previewBursts,
  readState,
  readInstalledLauncher,
  readStoredQuotaFile,
  recordClaudeStatusLineSnapshot,
  refreshScheduledRunner,
  removeClaudeStatusLineHook,
  resolveCliPaths,
  resolveSchedulerInvocation,
  runCli,
  scanAntigravityLogs,
  scanAppendedLines,
  scanClaudeLogs,
  scanCodexLogs,
  scanLocalProviders,
  scanOmpLogs,
  STREAM_CHUNK_BYTES,
  writeConfig,
  writeSigningKey,
  writeSchedulerFiles,
  writeState,
  type CliIo,
  type FileCursor,
} from "../src/index.ts";

const tempDirs: Array<string> = [];
const activeServers: Array<Server> = [];

function testPaths(homeDir: string) {
  return resolveCliPaths({
    homeDir,
    configDir: path.join(homeDir, ".config", "quotanerf"),
    dataDir: path.join(homeDir, ".local", "share", "quotanerf"),
    codexHome: path.join(homeDir, ".codex"),
    claudeConfigDir: path.join(homeDir, ".claude"),
    antigravityHome: path.join(homeDir, ".gemini", "antigravity-cli"),
    piAgentDir: path.join(homeDir, ".pi", "agent"),
  });
}

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "quotanerf-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv !== undefined) await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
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

/** Install a stand-in scheduled runner the way setup does, with its version manifest. */
async function installFakeRunner(paths: ReturnType<typeof testPaths>, content = "#!/bin/sh\n") {
  const source = path.join(paths.homeDir, "fake-runner-" + Math.random().toString(36).slice(2));
  await writeFile(source, content, { mode: 0o700 });
  await refreshScheduledRunner(paths, resolveSchedulerInvocation(paths, { source }));
  return hookInvocation(paths);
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
    for (const name of ["agent.db", "agent.db-wal", "agent.db-shm"]) {
      expect(() => assertPathNotCredential(`/home/dev/.omp/agent/${name}`)).toThrow(/Privacy violation/);
    }
    expect(() => assertPathNotCredential("/home/dev/.omp/agent/sessions/--x--/s1.jsonl")).not.toThrow();
  });
});

/** The slice of Pi 0.73's extension API that the QuotaNerf Pi extension uses. */
interface PiProviderResponse {
  readonly type: "after_provider_response";
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
}
type PiResponseHandler = (event: PiProviderResponse, ctx: { readonly model: { readonly provider: string } }) => void;
interface PiExtensionModule {
  readonly default: (pi: { readonly on: (name: string, handler: PiResponseHandler) => void }) => void;
}

describe("OMP openai-codex sessions", () => {
  const codexTurn = JSON.stringify({ type: "message", id: "a1b2c3d4", parentId: null, timestamp: "2026-12-15T14:00:00.000Z", message: { role: "assistant", api: "openai-codex-responses", provider: "openai-codex", model: "gpt-5.3-codex", usage: { input: 1000, output: 500, cacheRead: 3000, cacheWrite: 0, reasoningTokens: 200, totalTokens: 4500 } } }) + "\n";
  const byok = (id: string, provider: string) => JSON.stringify({ type: "message", id, parentId: null, timestamp: "2026-12-15T14:02:00.000Z", message: { role: "assistant", provider, model: "gpt-5.3-codex", usage: { input: 900, output: 90 } } }) + "\n";
  const lines = JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-15T13:59:00.000Z", cwd: "/x" }) + "\n" +
    codexTurn +
    JSON.stringify({ type: "model_usage", id: "b1b2c3d4", parentId: "a1b2c3d4", timestamp: "2026-12-15T14:01:00.000Z", purpose: "title", api: "openai-codex-responses", provider: "openai-codex", model: "gpt-5.3-codex-mini", usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0 } }) + "\n" +
    byok("c1", "openai") + byok("c2", "anthropic") + byok("c3", "antigravity-cli") +
    // Imported Codex sessions: zero usage plus OMP's foreign_session_import marker.
    JSON.stringify({ type: "message", id: "c4", parentId: null, timestamp: "2026-12-15T14:02:00.000Z", message: { role: "assistant", provider: "openai-codex", model: "gpt-5.3-codex", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } } }) + "\n" +
    JSON.stringify({ type: "message", id: "c5", parentId: null, timestamp: "2026-12-15T14:02:00.000Z", message: { role: "toolResult", toolName: "task", provider: "openai-codex", details: { usage: { input: 900, output: 90 } } } }) + "\n" +
    JSON.stringify({ type: "custom", customType: "foreign_session_import", id: "c6", parentId: null, timestamp: "2026-12-15T14:02:00.000Z", data: { source: "codex" } }) + "\n";

  it("counts only openai-codex turns, splits reasoning out of output, and survives forks and rewrites", async () => {
    const home = await makeTempWorkspace();
    const sessions = path.join(home, ".omp", "agent", "sessions");
    const main = path.join(sessions, "--x--", "2026-12-15T13-59-00-000Z_s1.jsonl");
    await mkdir(path.join(sessions, "--x--", "2026-12-15T13-59-00-000Z_s1"), { recursive: true });
    await writeFile(main, lines);
    await writeFile(path.join(sessions, "--x--", "2026-12-15T13-59-00-000Z_s1", "0-task.jsonl"),
      JSON.stringify({ type: "message", id: "d1", parentId: null, timestamp: "2026-12-15T14:03:00.000Z", message: { role: "assistant", provider: "openai-codex", model: "gpt-5.3-codex", usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 0 } } }) + "\n");
    await writeFile(path.join(sessions, "--x--", "2026-12-15T14-10-00-000Z_s2.jsonl"), codexTurn);

    const cursors = new Map();
    const seen = new OmpSeenStore([], 0);
    const first = await scanOmpLogs({ sessionDirs: [sessions], cursors, seen });
    expect(first.turns).toHaveLength(3);
    expect(first.turns.every((t) => t.provider === "codex")).toBe(true);
    expect(first.turns.find((t) => t.timestamp_iso === "2026-12-15T14:00:00Z")).toMatchObject({
      model: "gpt-5.3-codex", input_tokens: 1000, cached_tokens: 3000, output_tokens: 300, reasoning_tokens: 200, turns: 1,
    });

    // OMP rewrites files in place (here a longer first line shifts every offset).
    await writeFile(main, JSON.stringify({ type: "title", v: 1, title: "a much longer title than before", pad: "          " }) + "\n" + lines +
      JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "2026-12-15T14:20:00.000Z", message: { role: "assistant", provider: "openai-codex", model: "gpt-5.3-codex", usage: { input: 7, output: 0 } } }) + "\n");
    const second = await scanOmpLogs({ sessionDirs: [sessions], cursors, seen });
    expect(second.turns.map((t) => t.input_tokens)).toEqual([7]);
    expect((await scanOmpLogs({ sessionDirs: [sessions], cursors, seen })).turns).toHaveLength(0);
  });

  it("bounds the seen set and skips entries at or below the floor", () => {
    const seen = new OmpSeenStore([], 0);
    for (let i = 0; i < OMP_SEEN_LIMIT + 10; i++) seen.add({ id: String(i), ts: OMP_SEEN_LIMIT + 10 - i });
    seen.trim();
    expect(seen.items).toHaveLength(OMP_SEEN_LIMIT);
    expect(seen.floorMs).toBe(10);
    expect(seen.add({ id: "old", ts: 10 })).toBe(false);
    expect(seen.add({ id: "0", ts: OMP_SEEN_LIMIT + 10 })).toBe(false);
    expect(seen.add({ id: "new", ts: 11 })).toBe(true);
  });

  it("parses omp usage --json plan windows for a single Codex account only", () => {
    const sample = JSON.stringify({
      generatedAt: 1797350400000,
      reports: [
        {
          provider: "openai-codex", fetchedAt: 1797350400000,
          limits: [
            { id: "openai-codex:primary", label: "5 hours", scope: { provider: "openai-codex", windowId: "5h", shared: true }, window: { id: "5h", label: "5 hours", durationMs: 18000000, resetsAt: 1797361200000 }, amount: { used: 42, limit: 100, usedFraction: 0.42, unit: "percent" }, status: "ok" },
            { id: "openai-codex:secondary", label: "7 days", scope: { provider: "openai-codex", windowId: "7d", shared: true }, window: { id: "7d", label: "7 days", durationMs: 604800000, resetsAt: 1797800000000 }, amount: { used: 13.5, limit: 100, usedFraction: 0.135, unit: "percent" } },
            { id: "openai-codex:spark:primary", label: "5 hours (Spark)", scope: { provider: "openai-codex", windowId: "5h", tier: "spark" }, window: { id: "5h", durationMs: 18000000, resetsAt: 1797361200000 }, amount: { usedFraction: 0.9, unit: "percent" } },
            { id: "openai-codex:spend-cap", label: "Spend cap", scope: { provider: "openai-codex", windowId: "spend-cap" }, window: { id: "spend-cap", label: "Spend cap" }, amount: { usedFraction: 0.5, unit: "credits" } },
          ],
          metadata: { planType: "pro", email: "x@example.com", accountId: "acct" },
        },
        { provider: "anthropic", fetchedAt: 1797350400000, limits: [], metadata: {} },
      ],
      accountsWithoutUsage: [], disabledCredentials: [], capacity: {},
    });
    expect(parseOmpUsageOutput(sample)).toEqual([
      { provider: "codex", timestamp_ms: 1797350400000, timestamp_iso: "2026-12-15T16:00:00Z", window_type: "5h", used_percent: 42, resets_at_iso: "2026-12-15T19:00:00Z", detected_plan_tier: "pro_200" },
      { provider: "codex", timestamp_ms: 1797350400000, timestamp_iso: "2026-12-15T16:00:00Z", window_type: "7d", used_percent: 13.5, resets_at_iso: "2026-12-20T20:53:20Z", detected_plan_tier: "pro_200" },
    ]);
    expect(parseOmpUsageOutput(sample.replace('"provider":"anthropic"', '"provider":"openai-codex"'))).toEqual([]);
  });

  it("uses an absolute PI_CONFIG_DIR as is and adds the Pi and default XDG session roots", async () => {
    const home = await makeTempWorkspace();
    const custom = path.join(await makeTempWorkspace(), "omp-config");
    await mkdir(path.join(custom, "profiles", "work", "agent", "sessions"), { recursive: true });
    const saved = { PI_CONFIG_DIR: process.env["PI_CONFIG_DIR"], PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"], XDG_DATA_HOME: process.env["XDG_DATA_HOME"] };
    try {
      process.env["PI_CONFIG_DIR"] = custom;
      delete process.env["PI_CODING_AGENT_DIR"];
      delete process.env["XDG_DATA_HOME"];
      const dirs = testPaths(home).agentSessionDirs;
      expect(dirs).toEqual(expect.arrayContaining([
        path.join(custom, "agent", "sessions"),
        path.join(custom, "profiles", "work", "agent", "sessions"),
        path.join(home, ".pi", "agent", "sessions"),
      ]));
      expect(dirs.includes(path.join(home, ".local", "share", "omp", "sessions"))).toBe(process.platform !== "win32");
      expect(dirs.some((dir) => dir.startsWith(path.join(home, custom)))).toBe(false);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("counts only openai-codex Pi turns", async () => {
    const sessions = path.join(await makeTempWorkspace(), ".pi", "agent", "sessions");
    await mkdir(path.join(sessions, "--x--"), { recursive: true });
    // Pi 0.73 Usage has no reasoningTokens, so output stays whole.
    await writeFile(path.join(sessions, "--x--", "2026-12-15T13-59-00-000Z_s1.jsonl"),
      JSON.stringify({ type: "message", id: "p1", parentId: null, timestamp: "2026-12-15T14:00:00.000Z", message: { role: "assistant", api: "openai-codex-responses", provider: "openai-codex", model: "gpt-5.3-codex", usage: { input: 800, output: 120, cacheRead: 2000, cacheWrite: 0, totalTokens: 2920 } } }) + "\n" +
      byok("p2", "openai") + byok("p3", "anthropic"));
    const { turns } = await scanOmpLogs({ sessionDirs: [sessions], cursors: new Map(), seen: new OmpSeenStore([], 0) });
    expect(turns).toEqual([expect.objectContaining({
      provider: "codex", input_tokens: 800, cached_tokens: 2000, output_tokens: 120, reasoning_tokens: 0,
    })]);
  });

  it("installs a Pi extension that logs only Codex rate-limit headers, and uninstall removes only it", async () => {
    const paths = testPaths(await makeTempWorkspace());
    await installPiExtension(paths.piExtensionFile, paths.piQuotaFile);
    const other = path.join(path.dirname(paths.piExtensionFile), "other.js");
    await writeFile(other, "export default () => {};\n");

    // Load the extension as Pi does and fire after_provider_response.
    const handlers: Array<PiResponseHandler> = [];
    // SAFETY: piExtensionSource always emits `export default function quotanerf(pi)`.
    const extension = await import(pathToFileURL(paths.piExtensionFile).href) as PiExtensionModule;
    extension.default({ on: (name, handler) => name === "after_provider_response" && handlers.push(handler) });
    const headers = {
      "X-Codex-Primary-Used-Percent": "12.5", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": "1797361200",
      "x-codex-secondary-used-percent": "40", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": "1797800000",
      authorization: "Bearer must-not-be-logged",
    };
    for (const handler of handlers) {
      handler({ type: "after_provider_response", status: 200, headers }, { model: { provider: "anthropic" } });
      handler({ type: "after_provider_response", status: 200, headers }, { model: { provider: "openai-codex" } });
    }
    const logged = await readFile(paths.piQuotaFile, "utf8");
    expect(logged).not.toContain("must-not-be-logged");
    expect(await readStoredQuotaFile("codex", paths.piQuotaFile)).toEqual([
      expect.objectContaining({ provider: "codex", window_type: "5h", used_percent: 12.5, resets_at_iso: "2026-12-15T19:00:00Z" }),
      expect.objectContaining({ provider: "codex", window_type: "7d", used_percent: 40, resets_at_iso: "2026-12-20T20:53:20Z" }),
    ]);

    const { io, out } = createBufferedIo();
    await runCli(["uninstall", "--force"], { paths, io });
    expect(out).toContain("Removed the QuotaNerf Pi extension.");
    await expect(readFile(paths.piExtensionFile, "utf8")).rejects.toThrow();
    expect(await readFile(other, "utf8")).toContain("export default");
  });
});

describe("Subscription accounting", () => {
  it("uses the event model and keeps cached and reasoning counts within their totals", async () => {
    const sessionsDir = await makeTempWorkspace();
    const event = {
      timestamp: "2026-12-15T12:00:00Z", type: "event_msg",
      payload: { type: "token_count", info: {
        model: null, model_name: "gpt-6.3-astra",
        last_token_usage: { input_tokens: 80, cache_read_input_tokens: 50, output_tokens: 8, reasoning_output_tokens: 12 },
      } },
    };
    await writeFile(path.join(sessionsDir, "rollout-test.jsonl"), JSON.stringify(event) + "\n");
    const scan = await scanCodexLogs({ sessionsDir, cursors: new Map() });
    expect(scan.turns).toMatchObject([{
      model: "gpt-6.3-astra", input_tokens: 30, cached_tokens: 50, output_tokens: 0, reasoning_tokens: 8,
    }]);
  });

  it("counts distinct Claude requests while excluding Vertex and incomplete estimates", async () => {
    const projectsDir = await makeTempWorkspace();
    const row = (requestId: string, output: number, model = "claude-sonnet-4-6") => JSON.stringify({
      type: "assistant", timestamp: "2026-12-15T12:00:00Z", requestId,
      message: { id: "shared", model, stop_reason: null, usage: { input_tokens: 12, output_tokens: output } },
    });
    const rows = [row("a", 1), row("a", 3), row("b", 4), row("req_vrtx_x", 7), row("c", 8, "claude-sonnet-4@20250514"), row("d", 0)];
    await writeFile(path.join(projectsDir, "log.jsonl"), rows.join("\n") + "\n");
    const scan = await scanClaudeLogs({
      projectsDir, quotaFilePath: path.join(projectsDir, "missing"), cursors: new Map(), watermarks: new Map(),
    });
    expect(scan.turns.map(t => t.output_tokens)).toEqual([3, 4]);
  });

  it("skips inactive pools and accepts camel-case Antigravity buckets", () => {
    const buckets = [
      { id: "3p-5h", remaining_fraction: 1, resetTime: null },
      { id: "gemini-weekly", remainingFraction: 0.75, resetTime: "2026-12-21T12:00:00Z" },
    ];
    const usage = JSON.stringify({ command: { data: { groups: [{ buckets }] } } });
    expect(parseAgyUsageOutput(usage, "2026-12-15T12:00:00Z")).toMatchObject([{ window_type: "7d", used_percent: 25 }]);
  });
});

describe("Codex CLI incremental rollout parser", () => {
  it("extracts mutually exclusive tokens, identifies 5h/7d by window_minutes, and respects byte offsets", async () => {
    const root = await makeTempWorkspace();
    const paths = testPaths(root);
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
          primary: { used_percent: 14.0, window_minutes: 10080, resets_at: 1797960000 },
          secondary: { used_percent: 17.0, window_minutes: 300, resets_at: 1797361200 },
        },
      },
    });
    await appendFile(rollout, appendedLine + "\n", "utf8");

    const scan3 = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors });
    expect(scan3.turns).toHaveLength(1);
    expect(scan3.turns[0]?.cli_version).toBe("0.173.0");

    // A single turn can measure both quota windows independently.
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
    expect(bursts).toHaveLength(2);
    for (const { payload } of bursts) {
      expect(payload.delta_pct).toBe(payload.window_type === "5h" ? 7 : 2);
      expect(payload.delta_input_tokens).toBe(50_000);
      expect(payload.delta_cached_tokens).toBe(170_000);
    }
    expect(new Set(bursts.map(b => b.payload.window_type))).toEqual(new Set(["5h", "7d"]));
    expect(JSON.stringify(bursts)).not.toContain("private-repo");
    const mixed = buildSettledBursts({
      provider: "codex",
      machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      turns: [...fullScan.turns, { ...scan3.turns[0]!, model: "gpt-new", input_tokens: 1 }],
      quotas: fullScan.quotas,
    });
    expect(mixed[0]?.payload.model).toBe("mixed");
    await appendFile(rollout, appendedLine.replace('"pro"', '"prolite"') + "\n");
    const lite = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors });
    expect(lite.detectedPlanTier).toBe("pro_100");
  });
});

describe("Harness detection", () => {
  it("preserves Antigravity settings, including a replacement status line", async () => {
    const home = await makeTempWorkspace();
    const file = path.join(home, "settings.json");
    const runner = path.join(home, "data space", "quotanerf-sync.exe");
    await writeFile(file, JSON.stringify({ model: "gemini" }));
    expect(await configureAgyStatus(file, runner, true)).toBe(true);
    expect(await configureAgyStatus(file, runner, true)).toBe(true);
    expect(await configureAgyStatus(file, runner, false)).toBe(true);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ model: "gemini" });
    const custom = JSON.stringify({ statusLine: { command: "my-custom-status" } });
    await writeFile(file, custom);
    expect(await configureAgyStatus(file, runner, true)).toBe(false);
    expect(await configureAgyStatus(file, runner, false)).toBe(false);
    expect(await readFile(file, "utf8")).toBe(custom);
  });

  it.skipIf(process.platform === "win32")("distinguishes a broken Claude command from a usable npm launcher", async () => {
    const homeDir = await makeTempWorkspace();
    const paths = resolveCliPaths({
      homeDir, configDir: path.join(homeDir, "config"), dataDir: path.join(homeDir, "data"),
      claudeConfigDir: path.join(homeDir, "claude-data"),
    });
    const root = path.join(homeDir, "node_modules/@anthropic-ai/claude-code");
    await mkdir(path.join(root, "bin"), { recursive: true });
    const stub = path.join(root, "bin/claude.exe");
    await writeFile(stub, "#!/bin/sh\necho 'Error: claude native binary not installed.' >&2\nexit 126\n", { mode: 0o755 });
    await symlink(stub, path.join(homeDir, "claude"));
    const previousPath = process.env["PATH"];
    try {
      process.env["PATH"] = homeDir;
      const status = async () => {
        const channel = createBufferedIo();
        await runCli(["share", "status"], { paths, io: channel.io });
        return JSON.parse(channel.out.join(""));
      };
      const broken = await status();
      expect(broken.harnesses.claude).toBe("broken");
      expect(broken.harness_notices.claude).toContain("claude --version");
      await writeFile(path.join(root, "cli-wrapper.cjs"), `
        console.log(process.argv[2] === "--version" ? "2.1.348" : JSON.stringify({loggedIn:true,subscriptionType:"team"}));
      `);
      const recovered = await status();
      expect(recovered.harnesses.claude).toBe("cli");
      expect(recovered.harness_notices.claude).toContain("npm launcher");
      expect(await detectClaudePlan()).toBeUndefined();
      expect(await detectClaudeTeam()).toBe(true);
    } finally {
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
    }
  });

  it("reports all providers, including data-only and missing harnesses, and rechecks status", async () => {
    const homeDir = await makeTempWorkspace();
    const paths = resolveCliPaths({
      homeDir,
      configDir: path.join(homeDir, "config"),
      dataDir: path.join(homeDir, "data"),
      codexHome: path.join(homeDir, "codex"),
      claudeConfigDir: path.join(homeDir, "claude"),
      antigravityHome: path.join(homeDir, "agy"),
    });
    const previousPath = process.env["PATH"];
    try {
      process.env["PATH"] = homeDir;
      await mkdir(paths.codexSessionsDir, { recursive: true });
      const setup = createBufferedIo();
      await runCli(["share", "enable", "--skip-scheduler"], { paths, io: setup.io });
      expect(setup.out.slice(0, 4)).toEqual([
        "Existing local usage history will be included on the next sync.",
        "  Codex         Local data only",
        "  Claude Code   Not detected",
        "  Antigravity   Not detected",
      ]);

      await mkdir(paths.antigravityBrainDir, { recursive: true });
      const status = createBufferedIo();
      await runCli(["share", "status"], { paths, io: status.io });
      expect(JSON.parse(status.out.join("")).harnesses).toEqual({
        codex: "data_only", claude: "not_detected", antigravity: "data_only",
      });
      expect(status.out.join("")).not.toContain(homeDir);
      expect(JSON.parse(status.out.join("")).collection.providers.codex).toMatchObject({
        status: "Waiting for a quota reading.", last_upload_at: null, queued: 0,
      });

      const root = path.join(homeDir, ".t3", "tools", "antigravity-acp", process.platform + "-" + process.arch);
      const release = "a".repeat(64);
      const dir = path.join(root, "versions", release);
      await mkdir(dir, { recursive: true });
      await copyFile(process.execPath, path.join(dir, process.platform === "win32" ? "agy.exe" : "agy"));
      for (const [releaseId, expected] of [[release, "cli"], ["../outside", "data_only"], ["b".repeat(64), "data_only"]]) {
        await writeFile(path.join(root, "active.json"), JSON.stringify({ releaseId }));
        const next = createBufferedIo();
        await runCli(["share", "status"], { paths, io: next.io });
        expect(JSON.parse(next.out.join("")).harnesses.antigravity).toBe(expected);
      }
    } finally {
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
    }
  });

  it("detects T3-managed antigravity binaries, rejects invalid manifests, and treats managedBrain as data_only", async () => {
    const homeDir = await makeTempWorkspace();
    const paths = resolveCliPaths({
      homeDir,
      configDir: path.join(homeDir, "config"),
      dataDir: path.join(homeDir, "data"),
      codexHome: path.join(homeDir, "codex"),
      claudeConfigDir: path.join(homeDir, "claude"),
      antigravityHome: path.join(homeDir, "agy"),
    });
    const previousPath = process.env["PATH"];
    try {
      process.env["PATH"] = homeDir;

      const agyStatus = async () =>
        (await detectInstalledClis(paths)).find((entry) => entry.provider === "antigravity");

      expect((await agyStatus())?.source).toBe("not_detected");

      // T3 managedBrain counts as local data even when ~/.gemini/antigravity-cli/brain is absent.
      const profile1 = path.join(homeDir, ".t3", "userdata", "providers", "antigravity", "1".repeat(64));
      const brain1 = path.join(profile1, "antigravity-acp", "brain");
      await mkdir(brain1, { recursive: true });
      expect(await managedBrain(homeDir)).toBe(brain1);
      expect((await agyStatus())?.source).toBe("data_only");

      // Multiple managed profiles must not be combined.
      const profile2 = path.join(homeDir, ".t3", "userdata", "providers", "antigravity", "2".repeat(64));
      await mkdir(path.join(profile2, "antigravity-acp", "brain"), { recursive: true });
      expect(await managedBrain(homeDir)).toBeUndefined();
      expect((await agyStatus())?.source).toBe("not_detected");
      await rm(profile2, { recursive: true, force: true });
      expect((await agyStatus())?.source).toBe("data_only");

      // T3 binary named `antigravity` works without .install-complete.json and with it.
      const root = path.join(homeDir, ".t3", "tools", "antigravity-acp", process.platform + "-" + process.arch);
      const release = "c".repeat(64);
      const dir = path.join(root, "versions", release);
      const exeName = process.platform === "win32" ? "antigravity.exe" : "antigravity";
      await mkdir(dir, { recursive: true });
      await copyFile(process.execPath, path.join(dir, exeName));
      await writeFile(path.join(root, "active.json"), JSON.stringify({ releaseId: release }));

      const withoutManifest = await agyStatus();
      expect(withoutManifest?.source).toBe("cli");
      expect(withoutManifest?.binary).toBe(exeName);

      await writeFile(
        path.join(dir, ".install-complete.json"),
        JSON.stringify({ releaseId: release, version: "1.6.1", executable: { name: "antigravity" } }),
      );
      expect((await agyStatus())?.source).toBe("cli");

      // Path traversal or invalid executable names in .install-complete.json must be rejected.
      for (const badName of ["../outside", "sub/antigravity", "..\\evil.exe", "..", ""]) {
        await writeFile(
          path.join(dir, ".install-complete.json"),
          JSON.stringify({ releaseId: release, executable: { name: badName } }),
        );
        expect((await agyStatus())?.source).toBe("data_only");
      }

      // Restore valid manifest, then check invalid releaseId rejection.
      await writeFile(
        path.join(dir, ".install-complete.json"),
        JSON.stringify({ releaseId: release, executable: { name: "antigravity" } }),
      );
      await writeFile(path.join(root, "active.json"), JSON.stringify({ releaseId: "../outside" }));
      expect((await agyStatus())?.source).toBe("data_only");
      await writeFile(path.join(root, "active.json"), JSON.stringify({ releaseId: release }));

      // Symlinked release directory escaping the managed tool root must be rejected.
      if (process.platform !== "win32") {
        const escapedDir = await makeTempWorkspace();
        await copyFile(process.execPath, path.join(escapedDir, exeName));
        const symlinkRelease = "f".repeat(64);
        await symlink(escapedDir, path.join(root, "versions", symlinkRelease));
        await writeFile(path.join(root, "active.json"), JSON.stringify({ releaseId: symlinkRelease }));
        expect(await resolveAgyCommand(homeDir)).toBeUndefined();
        expect((await agyStatus())?.source).toBe("data_only");

        // Broken managed binary surfaces its actual path instead of telling users to run a missing PATH command.
        const brokenRelease = "b".repeat(64);
        const brokenDir = path.join(root, "versions", brokenRelease);
        await mkdir(brokenDir, { recursive: true });
        await writeFile(path.join(brokenDir, "antigravity"), ["#!/bin/sh", "echo broken >&2", "exit 1", ""].join("\n"), { mode: 0o755 });
        await writeFile(path.join(root, "active.json"), JSON.stringify({ releaseId: brokenRelease }));
        const brokenStatus = await agyStatus();
        expect(brokenStatus?.source).toBe("broken");
        expect(brokenStatus?.notice).toContain(path.join(brokenDir, "antigravity"));
        expect(brokenStatus?.notice).not.toContain("Run antigravity --version");

        await writeFile(path.join(root, "active.json"), JSON.stringify({ releaseId: release }));
      }

      // Standalone `agy` on PATH takes precedence over the T3-managed binary.
      const standaloneAgy = path.join(homeDir, process.platform === "win32" ? "agy.exe" : "agy");
      await copyFile(process.execPath, standaloneAgy);
      expect(await resolveAgyCommand(homeDir)).toEqual({ binary: "agy", managed: false });
    } finally {
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
    }
  });

  it("keeps Antigravity quota and tokens on one account when two logins differ", async () => {
    if (process.platform === "win32") return;
    const homeDir = await makeTempWorkspace();
    const paths = testPaths(homeDir);
    const profileDir = path.join(homeDir, ".t3", "userdata", "providers", "antigravity", "d".repeat(64));
    const usageHome = path.join(profileDir, "usage-home");
    await mkdir(usageHome, { recursive: true });

    const usage = (remaining: number, weekly: string) => JSON.stringify({
      command: { data: { plan: "Google AI Pro", groups: [{ buckets: [
        { id: "gemini-weekly", remaining_fraction: remaining, reset_time: weekly },
      ] }] } },
    });
    const setLogins = (standalone: string, managed: string) => writeFile(path.join(homeDir, "agy"), [
      "#!/bin/sh",
      `out='${standalone}'`,
      `[ "$HOME" = '${usageHome}' ] && out='${managed}'`,
      `[ "$1" = usage ] && [ -n "$out" ] && printf '%s' "$out" && exit 0`,
      "exit 1",
      "",
    ].join("\n"), { mode: 0o755 });
    for (const [brain, tokens] of [
      [paths.antigravityBrainDir, 100],
      [path.join(profileDir, "antigravity-acp", "brain"), 7000],
    ] as const) {
      await mkdir(path.join(brain, "conv"), { recursive: true });
      await writeFile(path.join(brain, "conv", "transcript_full.jsonl"), JSON.stringify({
        type: "PLANNER_RESPONSE", created_at: "2026-12-19T12:00:00Z", model: "gemini-4-neon", input_tokens: tokens,
      }) + "\n");
    }

    const cursors = new Map<string, FileCursor>();
    const scan = async (options: { readonly pollAgy: boolean; readonly ignoreCursors?: boolean }) => {
      const result = await scanSingleProvider({
        provider: "antigravity", paths, cursors, watermarks: new Map(), ompSeen: new OmpSeenStore([], 0),
        ignoreCursors: options.ignoreCursors === true, pollAgy: options.pollAgy, pollOmp: false,
      });
      return { tokens: result.turns.map((t) => t.input_tokens), used: result.quotas.map((q) => q.used_percent) };
    };
    const resetA = "2026-12-26T00:00:00Z";
    const resetB = "2026-12-24T09:30:00Z";
    const prevPath = process.env["PATH"];
    try {
      process.env["PATH"] = homeDir;
      // Nobody answers: leave both transcripts for a later sync.
      await setLogins("", "");
      expect(await scan({ pollAgy: true })).toEqual({ tokens: [], used: [] });
      // Different accounts: only the standalone login is read, also by later unpolled scans.
      await setLogins(usage(0.75, resetA), usage(0.5, resetB));
      expect(await scan({ pollAgy: true })).toEqual({ tokens: [100], used: [25] });
      expect((await scan({ pollAgy: false, ignoreCursors: true })).tokens).toEqual([100]);
      // Standalone signs out: the T3 backlog predates its first reading, so skip it.
      await setLogins("", usage(0.5, resetB));
      expect(await scan({ pollAgy: true })).toEqual({ tokens: [], used: [50] });
      const addTurn = async (brain: string, tokens: number) => {
        await mkdir(path.join(brain, "later"), { recursive: true });
        await writeFile(path.join(brain, "later", "transcript_full.jsonl"), JSON.stringify({
          type: "PLANNER_RESPONSE", created_at: new Date(Date.now() + 3_600_000).toISOString(),
          model: "gemini-4-neon", input_tokens: tokens,
        }) + "\n");
      };
      await addTurn(path.join(profileDir, "antigravity-acp", "brain"), 30);
      expect((await scan({ pollAgy: true })).tokens).toEqual([30]);
      expect(await scan({ pollAgy: false, ignoreCursors: true })).toEqual({ tokens: [30], used: [50, 50] });
      // Same weekly reset means one account, so new turns from both count.
      await setLogins(usage(0.5, resetB), usage(0.5, resetB));
      await scan({ pollAgy: true });
      await addTurn(paths.antigravityBrainDir, 4);
      expect((await scan({ pollAgy: false, ignoreCursors: true })).tokens.toSorted((a, b) => a - b)).toEqual([4, 30]);
      // A new week starts while the T3 login fails to answer: stop counting it, but keep its date.
      const nextWeek = "2026-12-31T09:30:00Z";
      const poll = async (now: string) =>
        (await pollAgyUsageCli(paths.antigravityQuotaFile, new Date(now), homeDir)).logins;
      const before = await poll("2026-12-23T10:00:00Z");
      expect(before).toMatchObject({ standalone: true, managed: true });
      await setLogins(usage(0.9, nextWeek), "");
      expect(await poll("2026-12-24T10:00:00Z")).toEqual({ ...before, managed: false, weekly_reset: nextWeek });
      // It comes back on the same account, so its unread turns still count.
      await setLogins(usage(0.9, nextWeek), usage(0.9, nextWeek));
      expect(await poll("2026-12-24T10:15:00Z")).toEqual({ ...before, weekly_reset: nextWeek });
      // It comes back on another account, so they never will.
      await setLogins(usage(0.9, nextWeek), usage(0.9, resetA));
      expect(await poll("2026-12-24T10:30:00Z")).toMatchObject({ managed: false, managed_since_ms: -1 });
      // Never confirmed: a first match after a failed first poll admits no backlog.
      const fresh = path.join(homeDir, "fresh", "quota-antigravity.jsonl");
      await setLogins(usage(0.9, nextWeek), "");
      await pollAgyUsageCli(fresh, new Date("2026-12-24T10:00:00Z"), homeDir);
      await setLogins(usage(0.9, nextWeek), usage(0.9, nextWeek));
      const matched = new Date("2026-12-24T10:15:00Z");
      expect((await pollAgyUsageCli(fresh, matched, homeDir)).logins).toMatchObject({
        standalone: true, managed: true, standalone_since_ms: 0, managed_since_ms: matched.getTime(),
      });
      // A new week that begins between the two answers does not split one account.
      const weekAfter = "2027-01-07T09:30:00Z";
      await setLogins(usage(0.9, nextWeek), usage(1, weekAfter));
      expect((await pollAgyUsageCli(fresh, new Date("2026-12-31T09:29:45Z"), homeDir)).logins).toMatchObject({
        standalone: true, managed: true, standalone_since_ms: 0, managed_since_ms: matched.getTime(),
      });
      // A poll that starts just before the reset and answers just after it is a normal new week.
      await setLogins(usage(1, weekAfter), usage(1, weekAfter));
      expect((await pollAgyUsageCli(fresh, new Date("2026-12-31T09:29:50Z"), homeDir)).logins).toMatchObject({
        standalone: true, managed: true, standalone_since_ms: 0, managed_since_ms: matched.getTime(),
      });
      // Just after a new week, another account's reset can be almost one week earlier.
      const early = path.join(homeDir, "early", "quota-antigravity.jsonl");
      await pollAgyUsageCli(early, new Date("2026-12-31T09:30:05Z"), homeDir);
      const earlySwitch = new Date("2026-12-31T09:30:10Z");
      await setLogins(usage(0.9, "2026-12-31T09:32:00Z"), usage(1, weekAfter));
      expect((await pollAgyUsageCli(early, earlySwitch, homeDir)).logins).toMatchObject({
        standalone: true, managed: false, standalone_since_ms: earlySwitch.getTime(), managed_since_ms: -1,
      });
      // Resets one week apart with no reset near the poll are two accounts.
      const apart = path.join(homeDir, "apart", "quota-antigravity.jsonl");
      await setLogins(usage(0.9, nextWeek), usage(0.9, nextWeek));
      await pollAgyUsageCli(apart, new Date("2026-12-25T10:00:00Z"), homeDir);
      await setLogins(usage(0.9, nextWeek), usage(0.9, resetB));
      expect((await pollAgyUsageCli(apart, new Date("2026-12-25T10:15:00Z"), homeDir)).logins).toMatchObject({
        standalone: true, managed: false, standalone_since_ms: 0, managed_since_ms: -1,
      });
      // A new week never moves the reset back.
      const back = new Date("2026-12-25T10:30:00Z");
      await setLogins(usage(0.9, resetB), usage(0.9, resetB));
      expect((await pollAgyUsageCli(apart, back, homeDir)).logins).toMatchObject({
        standalone: true, managed: true, standalone_since_ms: back.getTime(), managed_since_ms: back.getTime(),
      });
      // An account switch just before the reset is still a switch.
      const lateSwitch = new Date("2027-01-07T09:28:00Z");
      await setLogins(usage(0.9, "2027-01-10T00:00:00Z"), usage(0.2, weekAfter));
      expect((await pollAgyUsageCli(fresh, lateSwitch, homeDir)).logins).toMatchObject({
        standalone: true, managed: false, standalone_since_ms: lateSwitch.getTime(), managed_since_ms: -1,
      });
      // The T3 login's reset moves before it is due: it signed in to another account.
      await setLogins("", usage(0.5, resetB));
      const moved = new Date("2026-12-24T09:00:00Z");
      expect((await pollAgyUsageCli(fresh, moved, homeDir)).logins).toEqual({
        standalone: false, managed: true, weekly_reset: resetB, standalone_since_ms: -1, managed_since_ms: moved.getTime(),
      });
      // A decision that cannot be saved must not leave the new account's readings behind.
      const loginsFile = path.join(path.dirname(fresh), "agy-logins.json");
      await rm(loginsFile);
      await mkdir(path.join(loginsFile, "blocker"), { recursive: true });
      const recorded = await readFile(fresh, "utf8");
      await expect(pollAgyUsageCli(fresh, moved, homeDir)).rejects.toThrow();
      expect(await readFile(fresh, "utf8")).toBe(recorded);
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
    }
  });

  it("polls T3-managed and standalone Antigravity via T3 usage-home with isolated env", async () => {
    if (process.platform === "win32") return;
    const homeDir = await makeTempWorkspace();
    const paths = testPaths(homeDir);
    const profileDir = path.join(homeDir, ".t3", "userdata", "providers", "antigravity", "d".repeat(64));
    const usageHome = path.join(profileDir, "usage-home");
    await mkdir(path.join(usageHome, ".gemini", "antigravity-cli"), { recursive: true });
    expect(await managedUsageHome(homeDir)).toBe(usageHome);

    const sampleUsage = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          plan: "Google AI Pro",
          groups: [
            {
              buckets: [
                { id: "gemini-5h", remaining_fraction: 0.75, reset_time: "2026-12-19T17:00:00Z" },
                { id: "gemini-weekly", remaining_fraction: 0.6, reset_time: "2026-12-26T00:00:00Z" },
              ],
            },
          ],
        },
      },
    });
    const fakeCliScript = [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo "1.6.1"; exit 0; fi',
      'if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then',
      `  if [ "$HOME" = "${usageHome}" ] && [ -z "$GEMINI_HOME" ] && [ -z "$ANTIGRAVITY_APP_DATA_DIR" ]; then`,
      `    printf '%s\\n' '${sampleUsage}'`,
      "    exit 0",
      "  fi",
      '  echo "Error: Please sign in to view account usage." >&2',
      "  exit 1",
      "fi",
      "exit 1",
      "",
    ].join("\n");

    const root = path.join(homeDir, ".t3", "tools", "antigravity-acp", process.platform + "-" + process.arch);
    const release = "e".repeat(64);
    const releaseDir = path.join(root, "versions", release);
    await mkdir(releaseDir, { recursive: true });
    await writeFile(path.join(releaseDir, "antigravity"), fakeCliScript, { mode: 0o755 });
    await writeFile(
      path.join(releaseDir, ".install-complete.json"),
      JSON.stringify({ releaseId: release, version: "1.6.1", executable: { name: "antigravity" } }),
    );
    await writeFile(path.join(root, "active.json"), JSON.stringify({ releaseId: release }));

    const prevPath = process.env["PATH"];
    const prevGeminiHome = process.env["GEMINI_HOME"];
    const prevAppData = process.env["ANTIGRAVITY_APP_DATA_DIR"];
    try {
      process.env["PATH"] = homeDir;
      process.env["GEMINI_HOME"] = "/stale/gemini-home";
      process.env["ANTIGRAVITY_APP_DATA_DIR"] = "/stale/app-data";

      // 1. T3-managed `antigravity` succeeds via usage-home with GEMINI_HOME & ANTIGRAVITY_APP_DATA_DIR unset.
      const { readings: managedReadings } = await pollAgyUsageCli(
        paths.antigravityQuotaFile,
        new Date("2026-12-19T12:00:00Z"),
        homeDir,
      );
      expect(managedReadings).toHaveLength(2);
      expect(managedReadings[0]).toMatchObject({
        provider: "antigravity",
        window_type: "5h",
        used_percent: 25,
        cli_version: "1.6.1",
        detected_plan_tier: "google_ai_pro_20",
      });
      expect(managedReadings[1]).toMatchObject({
        window_type: "7d",
        used_percent: 40,
      });

      // 2. Standalone `agy` on PATH whose default HOME is signed out falls back to usage-home.
      await writeFile(path.join(homeDir, "agy"), fakeCliScript, { mode: 0o755 });
      const standaloneQuotaFile = path.join(paths.dataDir, "quota-antigravity-standalone.jsonl");
      const { readings: fallbackReadings } = await pollAgyUsageCli(
        standaloneQuotaFile,
        new Date("2026-12-19T12:05:00Z"),
        homeDir,
      );
      expect(fallbackReadings).toHaveLength(2);
      expect(fallbackReadings[0]?.used_percent).toBe(25);
      const written = await readFile(standaloneQuotaFile, "utf8");
      expect(written.trim().split("\n")).toHaveLength(2);

      // 3. Fallback to `-p /usage --output-format json` when `usage --json` fails.
      const fallbackOnlyScript = [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "1.6.1"; exit 0; fi',
        'if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then exit 1; fi',
        'if [ "$1" = "-p" ] && [ "$2" = "/usage" ] && [ "$3" = "--output-format" ] && [ "$4" = "json" ]; then',
        `  if [ "$HOME" = "${usageHome}" ]; then printf '%s\\n' '${sampleUsage}'; exit 0; fi`,
        "fi",
        "exit 1",
        "",
      ].join("\n");
      await writeFile(path.join(homeDir, "agy"), fallbackOnlyScript, { mode: 0o755 });
      const slashQuotaFile = path.join(paths.dataDir, "quota-antigravity-slash.jsonl");
      const { readings: slashReadings } = await pollAgyUsageCli(slashQuotaFile, new Date("2026-12-19T12:10:00Z"), homeDir);
      expect(slashReadings).toHaveLength(2);
      expect(slashReadings[0]?.used_percent).toBe(25);

      // 4. scanAntigravityLogs falls back to T3 managed settings.json when standalone settings are absent.
      const managedAcpDir = path.join(profileDir, "antigravity-acp");
      const convDir = path.join(managedAcpDir, "brain", "conv-1");
      await mkdir(convDir, { recursive: true });
      await writeFile(path.join(managedAcpDir, "settings.json"), JSON.stringify({ model: "gemini-3.1-pro-high" }));
      await writeFile(
        path.join(convDir, "transcript_full.jsonl"),
        JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-19T12:00:00Z", input_tokens: 1000, output_tokens: 200 }) + "\n",
      );
      const scanned = await scanAntigravityLogs({
        homeDir,
        brainDir: paths.antigravityBrainDir,
        settingsFilePath: paths.antigravitySettingsFile,
        quotaFilePath: paths.antigravityQuotaFile,
        cursors: new Map(),
      });
      expect(scanned.turns).toHaveLength(1);
      expect(scanned.turns[0]?.model).toBe("gemini-3.1-pro-high");

      // 5. Symlinked usage-home must be rejected.
      const externalDir = await makeTempWorkspace();
      await rm(usageHome, { recursive: true, force: true });
      await symlink(externalDir, usageHome);
      expect(await managedUsageHome(homeDir)).toBeUndefined();
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      if (prevGeminiHome === undefined) delete process.env["GEMINI_HOME"];
      else process.env["GEMINI_HOME"] = prevGeminiHome;
      if (prevAppData === undefined) delete process.env["ANTIGRAVITY_APP_DATA_DIR"];
      else process.env["ANTIGRAVITY_APP_DATA_DIR"] = prevAppData;
    }
  });
});

describe("Claude Code streaming deduplication and statusLine hook", () => {
  it("only attributes known Claude subscriptions from signed-in status", () => {
    const plan = (subscriptionType: string, planTier = "other", loggedIn = true) =>
      claudePlanFromStatus(JSON.stringify({ loggedIn, subscriptionType, planTier }));
    expect(plan("team")).toBeUndefined();
    expect(plan("Team", "other")).toBeUndefined();
    expect(plan("pro")).toBe("claude_pro_20");
    expect(plan("max", "max_5x")).toBe("claude_max_100");
    expect(plan("max", "max_20x")).toBe("claude_max_200");
    expect(plan("max")).toBeUndefined();
    expect(plan("team", "other", false)).toBeUndefined();
    expect(claudePlanFromStatus("invalid")).toBeUndefined();
  });

  it("asks Team accounts for an explicit seat instead of guessing one", async () => {
    const homeDir = await makeTempWorkspace();
    const paths = testPaths(homeDir);
    await mkdir(paths.claudeProjectsDir, { recursive: true });
    // A fake `claude` on PATH that reports a signed-in Team seat. Windows can't execFile a
    // .cmd, so there it goes through the npm launcher beside claude.cmd, as real installs do.
    const status = JSON.stringify({ loggedIn: true, subscriptionType: "team", planTier: "other" });
    if (process.platform === "win32") {
      const root = path.join(homeDir, "node_modules", "@anthropic-ai", "claude-code");
      await mkdir(root, { recursive: true });
      await writeFile(path.join(homeDir, "claude.cmd"), "@exit /b 1\r\n");
      await writeFile(path.join(root, "cli-wrapper.cjs"),
        `console.log(process.argv[2] === "--version" ? "2.1.348" : ${JSON.stringify(status)});`);
    } else {
      await writeFile(path.join(homeDir, "claude"),
        `#!/bin/sh\n[ "$1" = --version ] && echo 2.1.348 || echo '${status}'\n`, { mode: 0o755 });
    }
    await installFakeRunner(paths);
    const previousPath = process.env["PATH"];
    try {
      process.env["PATH"] = homeDir;
      expect(await detectClaudeTeam()).toBe(true);
      expect(await detectClaudePlan()).toBeUndefined();

      const unset = createBufferedIo();
      await runCli(["share", "enable", "--skip-scheduler"], { paths, io: unset.io });
      expect(unset.out).toContain(
        `  npx -y quotanerf@${CLI_VERSION} share enable --provider claude --tier claude_team_standard  (or claude_team_premium)`,
      );
      expect(JSON.parse(await readFile(paths.configFile, "utf8")).plan_tiers.claude).toBeUndefined();

      const chosen = createBufferedIo();
      await runCli(["share", "enable", "--provider", "claude", "--tier", "claude_team_premium", "--skip-scheduler"], { paths, io: chosen.io });
      expect(chosen.err).toEqual([]);
      expect(JSON.parse(await readFile(paths.configFile, "utf8")).plan_tiers.claude).toBe("claude_team_premium");

      // Once a seat is set, setup stops asking.
      const again = createBufferedIo();
      await runCli(["share", "enable", "--skip-scheduler"], { paths, io: again.io });
      expect(again.out.join("\n")).not.toContain("Team seat");
    } finally {
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
    }
  });

  it("enables sharing without prompting, keeps the status line and restores it on uninstall", async () => {
    const paths = testPaths(await makeTempWorkspace());
    await mkdir(paths.claudeProjectsDir, { recursive: true });
    const settings = { theme: "dark", statusLine: { type: "command", command: "my-status", padding: 3, refreshInterval: 10 } };
    await writeFile(paths.claudeSettingsFile, JSON.stringify(settings));
    const runner = await installFakeRunner(paths);
    const { io } = createBufferedIo();
    const enable = () => runCli(["share", "enable", "--skip-scheduler"], { paths, io });
    await enable();
    const wrapped = JSON.parse(await readFile(paths.claudeSettingsFile, "utf8"));
    expect(wrapped.statusLine.command).toBe(claudeStatusLineCommand(runner, "my-status"));
    expect(wrapped.statusLine.padding).toBe(3);
    await enable();
    expect(JSON.parse(await readFile(paths.claudeSettingsFile, "utf8"))).toEqual(wrapped);
    await runCli(["uninstall", "--force"], { paths, io });
    expect(JSON.parse(await readFile(paths.claudeSettingsFile, "utf8"))).toEqual(settings);
  });

  it("leaves invalid Claude settings untouched while enabling other providers", async () => {
    const paths = testPaths(await makeTempWorkspace());
    await mkdir(paths.claudeProjectsDir, { recursive: true });
    await writeFile(paths.claudeSettingsFile, "{");
    const { io, err } = createBufferedIo();
    await runCli(["share", "enable", "--skip-scheduler"], { paths, io });
    expect(err.join("")).toContain("Claude Code tracking was skipped");
    expect(await readFile(paths.claudeSettingsFile, "utf8")).toBe("{");
    expect(JSON.parse(await readFile(paths.configFile, "utf8")).sharing_enabled).toBe(true);
  });

  it("handles a status line that exits without reading Claude input", async () => {
    const paths = testPaths(await makeTempWorkspace());
    const { io, err } = createBufferedIo(JSON.stringify({ ignored: "x".repeat(1024 * 1024) }));
    await runCli(["hook", "claude-statusline", "--chain", 'node -e "process.exit(0)"'], { paths, io });
    expect(err).toEqual([]);
  });

  it("deduplicates streaming assistant snapshots by message.id and chains/restores settings.json cleanly", async () => {
    const root = await makeTempWorkspace();
    const paths = testPaths(root);
    const projDir = path.join(paths.claudeProjectsDir, "proj-secret");
    await mkdir(projDir, { recursive: true });
    await mkdir(paths.claudeConfigDir, { recursive: true });

    // Pre-existing user statusLine
    await writeFile(
      paths.claudeSettingsFile,
      JSON.stringify({ theme: "dark", statusLine: { type: "command", command: "~/.claude/my-status.sh" } }),
      "utf8",
    );

    const installed = await installClaudeStatusLineHook(paths.claudeSettingsFile, ["/opt/quotanerf-sync", "/conf", "/data"]);
    expect(installed.previousCommand).toBe("~/.claude/my-status.sh");
    const wrappedJson = await readFile(paths.claudeSettingsFile, "utf8");
    expect(wrappedJson).toContain("'/opt/quotanerf-sync' --claude-status '/conf' '/data' --chain");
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

describe("Update freeze", () => {
  it("records status line quota readings exactly like the Go runner", async () => {
    // runner/claude_status_test.go checks the same fixture.
    const fixture = JSON.parse(await readFile(new URL("./claude-status.json", import.meta.url), "utf8"));
    for (const row of fixture.cases) {
      const file = path.join(await makeTempWorkspace(), "data", "quota-claude.jsonl");
      let asked = 0;
      const written = await recordClaudeStatusLineSnapshot(JSON.stringify(row.input), file, new Date(fixture.now), async () => {
        asked++;
        return row.plan;
      });
      const lines = (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
      expect({ name: row.name, written, lines }).toEqual({ name: row.name, written: row.lines.length, lines: row.lines });
      expect(asked).toBe(row.lines.length === 0 ? 0 : 1);
    }
  });

  it("builds and recognizes status line commands without the network", () => {
    const argv = ["/home/o'brien/Quota Nerf/quotanerf-sync", "/home/o'brien/.config/quotanerf", "/data"];
    const chain = `bash -c 'echo "$(pwd)"' | tee /tmp/it's.log`;
    const command = claudeStatusLineCommand(argv, chain);
    expect(command).not.toContain("npx");
    expect(parseClaudeStatusLineHook(command)).toEqual({ kind: "local", runner: argv[0], chain });
    expect(parseClaudeStatusLineHook(claudeStatusLineCommand(argv))).toEqual({ kind: "local", runner: argv[0] });
    expect(parseClaudeStatusLineHook(claudeStatusLineCommand(argv, ""))).toEqual({ kind: "local", runner: argv[0], chain: "" });
    expect(parseClaudeStatusLineHook(String.raw`npx --yes quotanerf hook claude-statusline --chain 'my '\''status'\'''`))
      .toEqual({ kind: "npx", chain: "my 'status'" });
    expect(parseClaudeStatusLineHook("npx --yes quotanerf hook claude-statusline")).toEqual({ kind: "npx" });
    expect(parseClaudeStatusLineHook("npx -y quotanerf@0.1.20 hook claude-statusline")).toBeUndefined();
    expect(parseClaudeStatusLineHook("my-status --claude-status")).toBeUndefined();

    const winArgv = [
      "C:\\Users\\O'Brien\\App Data\\quotanerf-sync.exe",
      "C:\\Users\\O'Brien\\AppData\\Roaming\\quotanerf",
      "C:\\Users\\O'Brien\\AppData\\Local\\quotanerf\\",
    ];
    const winChain = String.raw`"C:\Program Files\status.exe" --label "a \"b\""`;
    const winCmd = claudeStatusLineCommand(winArgv, winChain);
    expect(parseClaudeStatusLineHook(winCmd)).toEqual({ kind: "local", runner: winArgv[0], chain: winChain });
    expect(parseClaudeStatusLineHook(claudeStatusLineCommand(winArgv))).toEqual({
      kind: "local", runner: winArgv[0],
    });
  });

  it("migrates an npx status line to the installed runner and restores the original on uninstall", async () => {
    const paths = testPaths(await makeTempWorkspace());
    await mkdir(paths.claudeProjectsDir, { recursive: true });
    const original = "~/.claude/it's-mine.sh --compact";
    const legacy = `npx --yes quotanerf hook claude-statusline --chain '${original.replace(/'/g, "'\\''")}'`;
    await writeFile(paths.claudeSettingsFile, JSON.stringify({ theme: "dark", statusLine: { type: "command", command: legacy, padding: 2 } }));
    // Configs from older setups may not have saved the original command.
    await writeConfig(paths, { ...createDefaultConfig(), scheduler_installed: false });
    const runner = await installFakeRunner(paths);
    const launcher = await readFile(runner[0]!);

    const { io, err } = createBufferedIo();
    await runCli(["share", "enable", "--skip-scheduler", "--updates", "off"], { paths, io });
    expect(err).toEqual([]);
    const settings = JSON.parse(await readFile(paths.claudeSettingsFile, "utf8"));
    expect(settings.statusLine).toEqual({ type: "command", command: claudeStatusLineCommand(runner, original), padding: 2 });
    expect(JSON.parse(await readFile(paths.configFile, "utf8")).claude_original_statusline).toBe(original);
    // Setup keeps a runner that already supports the status line.
    expect(await readFile(runner[0]!)).toEqual(launcher);

    await runCli(["uninstall", "--force"], { paths, io });
    expect(JSON.parse(await readFile(paths.claudeSettingsFile, "utf8"))).toEqual({
      theme: "dark", statusLine: { type: "command", command: original, padding: 2 },
    });
  });

  it("keeps a customized QuotaNerf status line without double wrapping", async () => {
    for (const customCmd of [
      "npx -y quotanerf@0.1.20 hook claude-statusline",
      "FOO=1 '/opt/quotanerf-sync' --claude-status '/conf' '/data' --chain 'my-status'",
      String.raw`C:\custom\quotanerf-sync.exe --claude-status C:\conf C:\data`,
    ]) {
      const paths = testPaths(await makeTempWorkspace());
      await mkdir(paths.claudeProjectsDir, { recursive: true });
      const custom = JSON.stringify({ statusLine: { type: "command", command: customCmd } });
      await writeFile(paths.claudeSettingsFile, custom);
      await installFakeRunner(paths);
      const { io, err } = createBufferedIo();
      await runCli(["share", "enable", "--skip-scheduler"], { paths, io });
      expect(err.join("\n")).toContain("Kept your customized QuotaNerf Claude status line");
      expect(await removeClaudeStatusLineHook(paths.claudeSettingsFile)).toBe(false);
      expect(await readFile(paths.claudeSettingsFile, "utf8")).toBe(custom);

      const status = createBufferedIo();
      await runCli(["share", "status"], { paths, io: status.io });
      expect(JSON.parse(status.out.join("")).installation.hooks.claude).toBe("custom");
    }
  });

  it("validates Claude settings before replacing an unversioned launcher", async () => {
    const paths = testPaths(await makeTempWorkspace());
    await mkdir(paths.claudeProjectsDir, { recursive: true });
    await writeFile(paths.claudeSettingsFile, "{not valid json");
    await mkdir(paths.dataDir, { recursive: true });
    const launcher = resolveSchedulerInvocation(paths).argv[0]!;
    await writeFile(launcher, "old runner");

    const { io, err } = createBufferedIo();
    await runCli(["init", "--no-input", "--claude-hook"], { paths, io });
    expect(err.join("\n")).toContain("Check that Claude’s settings.json is valid and writable");
    expect(await readFile(launcher, "utf8")).toBe("old runner");
    expect((await readInstalledLauncher(paths)).version).toBeUndefined();
  });

  it("updates off freezes the status line and reports which versions run", async () => {
    const paths = testPaths(await makeTempWorkspace());
    await mkdir(paths.claudeConfigDir, { recursive: true });
    await writeFile(paths.claudeSettingsFile, JSON.stringify({ statusLine: { type: "command", command: "npx --yes quotanerf hook claude-statusline" } }));
    await writeConfig(paths, { ...createDefaultConfig(), sharing_enabled: true, scheduler_installed: true });
    const runner = await installFakeRunner(paths);
    await writeFile(path.join(paths.dataDir, "updates.json"), JSON.stringify({
      Checked: "2026-12-01T00:00:00Z", Active: { Version: "99.0.0", SHA256: "ab".repeat(32), Signature: "" }, Previous: {}, Highest: "99.0.0",
    }));

    const before = createBufferedIo();
    await runCli(["share", "status"], { paths, io: before.io });
    expect(JSON.parse(before.out.join("")).installation).toEqual({
      cli_version: CLI_VERSION,
      auto_updates: true,
      launcher: { installed: true, version: CLI_VERSION },
      downloaded_release: "99.0.0",
      scheduled_collector: { source: "signed_release", version: "99.0.0" },
      hooks: { claude: "npx", antigravity: null },
    });

    const off = createBufferedIo();
    await runCli(["updates", "off"], { paths, io: off.io });
    expect(off.err).toEqual([]);
    const text = off.out.join("\n");
    expect(text).toContain("Automatic collector updates are off.");
    expect(text).toContain("now runs the installed runner instead of npx");
    expect(text).toContain(`Installed runner:      ${CLI_VERSION} at ${runner[0]}`);
    expect(text).toContain("downloaded release 99.0.0 stays unused while updates are off");
    expect(text).toContain("Claude Code hook:      installed runner");
    expect(JSON.parse(await readFile(paths.claudeSettingsFile, "utf8")).statusLine.command).toBe(claudeStatusLineCommand(runner));

    const after = createBufferedIo();
    await runCli(["share", "status"], { paths, io: after.io });
    expect(JSON.parse(after.out.join("")).installation).toMatchObject({
      auto_updates: false,
      scheduled_collector: { source: "launcher", version: CLI_VERSION },
      hooks: { claude: "installed_runner" },
    });
    // The selection stays on disk so `updates on` resumes the same signed release.
    expect(JSON.parse(await readFile(path.join(paths.dataDir, "updates.json"), "utf8")).Active.Version).toBe("99.0.0");
  });

  it("updates off explains how to replace an older runner without replacing it", async () => {
    const paths = testPaths(await makeTempWorkspace());
    await mkdir(paths.claudeConfigDir, { recursive: true });
    const legacy = JSON.stringify({ statusLine: { type: "command", command: "npx --yes quotanerf hook claude-statusline" } });
    await writeFile(paths.claudeSettingsFile, legacy);
    await writeConfig(paths, { ...createDefaultConfig(), sharing_enabled: true, scheduler_installed: true });
    // Setups from 0.1.23 and earlier copied the runner without a version manifest.
    await mkdir(paths.dataDir, { recursive: true });
    const launcher = resolveSchedulerInvocation(paths).argv[0]!;
    await writeFile(launcher, "old runner");
    await writeFile(path.join(paths.dataDir, "updates.json"), JSON.stringify({
      Checked: "2026-12-01T00:00:00Z", Active: { Version: "99.0.0", SHA256: "ab".repeat(32), Signature: "" }, Previous: {}, Highest: "99.0.0",
    }));

    const { io, err, out } = createBufferedIo();
    await runCli(["updates", "off"], { paths, io });
    expect(err.join("\n")).toContain("still runs npx quotanerf");
    expect(err.join("\n")).toContain("predates this setting");
    expect(err.join("\n")).toContain(`npx -y quotanerf@${CLI_VERSION} share enable --updates off`);
    expect(out.join("\n")).toContain("unknown version");
    expect(out.join("\n")).toContain("older runner may still run downloaded release 99.0.0 while updates are off");
    expect(out.join("\n")).not.toContain("stays unused while updates are off");
    expect(await readFile(launcher, "utf8")).toBe("old runner");
    expect(await readFile(paths.claudeSettingsFile, "utf8")).toBe(legacy);
    expect((await readInstalledLauncher(paths)).version).toBeUndefined();

    const status = createBufferedIo();
    await runCli(["share", "status"], { paths, io: status.io });
    expect(JSON.parse(status.out.join("")).installation).toMatchObject({
      auto_updates: false,
      launcher: { installed: true, version: null },
      downloaded_release: "99.0.0",
      scheduled_collector: { source: "unknown", version: null },
    });
  });

  it("reports null scheduled_collector without a scheduler, recognizes custom Antigravity hooks, and preserves a frozen runner on share enable", async () => {
    const paths = testPaths(await makeTempWorkspace());
    await mkdir(path.dirname(paths.antigravitySettingsFile), { recursive: true });
    await writeFile(
      paths.antigravitySettingsFile,
      JSON.stringify({ statusLine: { type: "command", command: "FOO=1 '/opt/quotanerf-sync' --agy-status" } }),
    );
    await installFakeRunner(paths, "#!/bin/sh\necho frozen\n");
    await writeConfig(paths, { ...createDefaultConfig(), sharing_enabled: false, auto_updates: false, scheduler_installed: false });

    const before = createBufferedIo();
    await runCli(["share", "status"], { paths, io: before.io });
    expect(JSON.parse(before.out.join("")).installation).toMatchObject({
      auto_updates: false,
      launcher: { installed: true, version: CLI_VERSION },
      scheduled_collector: null,
      hooks: { antigravity: "custom" },
    });

    // Re-enabling sharing or updating a tier with updates already off must not overwrite the frozen runner.
    const enable = createBufferedIo();
    await runCli(["share", "enable", "--provider", "codex", "--tier", "plus_20"], { paths, io: enable.io });
    expect(await readFile(resolveSchedulerInvocation(paths).argv[0]!, "utf8")).toBe("#!/bin/sh\necho frozen\n");
    expect((await readConfig(paths)).plan_tiers.codex).toBe("plus_20");
  });

  it("proxy status never replaces the runner and sync asks before replacing it with updates off", async () => {
    const paths = testPaths(await makeTempWorkspace());
    const key_file = path.join(paths.homeDir, "management");
    await writeFile(key_file, "example-management");
    const legacy = { url: "http://127.0.0.1:9", key_file, retention_seconds: 900 };
    await writeConfig(paths, { ...createDefaultConfig(), auto_updates: false, proxy: legacy });
    await mkdir(paths.dataDir, { recursive: true });
    const launcher = resolveSchedulerInvocation(paths).argv[0]!;
    await writeFile(launcher, "old runner");

    const status = createBufferedIo();
    await runCli(["proxy", "status"], { paths, io: status.io });
    expect(JSON.parse(status.out.join(""))).toMatchObject({ enabled: true });
    expect(status.err.join("")).toContain("predates the shared lock");
    expect(await readFile(launcher, "utf8")).toBe("old runner");
    expect((await readConfig(paths)).proxy).toEqual(legacy);

    const sync = ["sync", "--no-poll-agy", "--no-poll-omp", "--json"];
    await expect(runCli(sync, { paths, io: createBufferedIo().io })).rejects.toThrow("Rerun with --replace-runner");
    expect(await readFile(launcher, "utf8")).toBe("old runner");
    expect((await readConfig(paths)).proxy).toEqual(legacy);

    await runCli([...sync, "--replace-runner"], { paths, io: createBufferedIo().io });
    expect(await readFile(launcher, "utf8")).not.toBe("old runner");
    expect((await readInstalledLauncher(paths)).version).toBe(CLI_VERSION);
    expect((await readConfig(paths)).proxy?.lock_protocol).toBe(1);
  }, 60_000);
});

describe("Antigravity parser, CLI commands, and scheduler", () => {
  it("builds 15-minute scheduler jobs and runs an isolated local sync", async () => {
    const root = await makeTempWorkspace();
    const paths = testPaths(root);
    const darwinSched = buildSchedulerArtifacts("darwin", paths);
    expect(darwinSched.files[0]?.content).toContain("<integer>900</integer>");
    expect(darwinSched.files[0]?.content).toContain("quotanerf-sync");
    expect(darwinSched.files[0]?.content).toContain("<key>PATH</key>");
    const linuxSched = buildSchedulerArtifacts("linux", paths, {
      argv: ["/opt/Node runtime/bin/node", "/opt/Quota Nerf/bin.mjs", "sync"],
      envPath: "/opt/Node runtime/bin:/usr/bin",
    });
    expect(linuxSched.files[0]?.content).toContain('ExecStart="/opt/Node runtime/bin/node" "/opt/Quota Nerf/bin.mjs" sync');
    expect(linuxSched.files[0]?.content).toContain('Environment="PATH=');
    expect(linuxSched.files[1]?.content).toContain("OnActiveSec=1s");
    expect(linuxSched.files[1]?.content).toContain("OnUnitActiveSec=15min");
    expect(darwinSched.files[0]?.content).toContain("<key>RunAtLoad</key>");
    const winSched = buildSchedulerArtifacts("win32", paths);
    expect(winSched.enableCommand).toContain("schtasks");
    expect(winSched.startCommand).toEqual(["schtasks", "/Run", "/TN", "QuotaNerfSync"]);
    const invocation = {
      argv: ["C:/User Files/QuotaNerf/quotanerf-sync.exe"],
      envPath: "C:/Program Files/agy;C:/Windows",
    };
    const spaced = buildSchedulerArtifacts("win32", paths, invocation);
    expect(spaced.enableCommand[spaced.enableCommand.indexOf("/TR") + 1]).toBe(
      '"C:/User Files/QuotaNerf/quotanerf-sync.exe"',
    );
    expect(spaced.files).toEqual([
      {
        path: path.join(paths.dataDir, "quotanerf-sync.json"),
        content: JSON.stringify({ configDir: paths.configDir, envPath: invocation.envPath }),
      },
    ]);

    const missing = resolveSchedulerInvocation(paths, { source: path.join(root, "missing") });
    await expect(writeSchedulerFiles(paths, missing, darwinSched)).rejects.toThrow("no native runner");
    const { io, out } = createBufferedIo();
    await runCli(["sync", "--no-poll-agy", "--json"], { paths, io });
    expect(JSON.parse(out.join(""))).toMatchObject({ uploaded: false, sharing_enabled: false, payload_count: 0 });
  });

  it("parses agy usage --json, deduplicates transcript_full over transcript, and executes CLI commands", async () => {
    const root = await makeTempWorkspace();
    const paths = testPaths(root);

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
                { id: "3p-weekly", remaining_fraction: 1.0 },
                { id: "3p-5h", remaining_fraction: 1.0, reset_time: "1970-01-01T00:00:00Z" },
              ],
            },
          ],
        },
      },
    });
    const parsedQuotas = parseAgyUsageOutput(agyUsageSample, "2026-12-15T14:00:00Z", "1.5.29");
    expect(parsedQuotas).toHaveLength(2);
    expect(parsedQuotas[0]?.detected_plan_tier).toBeUndefined();
    const reset = parsedQuotas.find(q => q.window_type === "7d")!.resets_at_iso;
    const cached = { tier: "google_ai_ultra_100", reset } as const;
    const auto = parseAgyUsageOutput(agyUsageSample, "2026-12-15T14:00:00Z", "1.5.29", cached);
    expect(auto.map(q => q.detected_plan_tier)).toEqual(["google_ai_ultra_100", "google_ai_ultra_100"]);
    expect(parseAgyUsageOutput(agyUsageSample, "2026-12-15T14:00:00Z", "1.5.29",
      { ...cached, reset: "2026-12-30T00:00:00Z" })).toEqual(parsedQuotas);
    const labeled = JSON.parse(agyUsageSample);
    labeled.command.data.plan = "Google AI Ultra";
    expect(parseAgyUsageOutput(JSON.stringify(labeled), "2026-12-15T14:00:00Z", "1.5.29", cached)).toEqual(parsedQuotas);
    labeled.command.data.plan = "Free";
    expect(parseAgyUsageOutput(JSON.stringify(labeled), "2026-12-15T14:00:00Z", "1.5.29")).toEqual(parsedQuotas);
    labeled.command.data.plan = "Google AI Pro";
    const readings = parseAgyUsageOutput(JSON.stringify(labeled), "2026-12-15T14:00:00Z", "1.5.29");
    expect(readings.map(q => q.detected_plan_tier)).toEqual(["google_ai_pro_20", "google_ai_pro_20"]);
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

    const unknown = createBufferedIo();
    await runCli(["--dry-run"], { paths, io: unknown.io });
    expect(JSON.parse(unknown.out.join("\n")).payload_count).toBe(0);
    const setPlan = async (tier: string) => runCli(
      ["share", "enable", "--skip-scheduler", "--provider", "antigravity", "--tier", tier],
      { paths, io: createBufferedIo().io },
    );
    await setPlan("google_ai_pro_20");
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

    await setPlan("auto");
    await runCli(["share", "disable"], { paths, io: createBufferedIo().io });
    // Verify subcommand positional handling for share status/disable and hook claude-statusline
    const shareStatusBuf = createBufferedIo();
    await runCli(["share", "status"], { paths, io: shareStatusBuf.io });
    const shareStatusJson = JSON.parse(shareStatusBuf.out.join("\n"));
    expect(shareStatusJson.sharing_enabled).toBe(false);
    expect(shareStatusJson.plan_tiers).toEqual({});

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

    const uninstallBuf = createBufferedIo();
    await runCli(["uninstall", "--force", "--no-input"], { paths, io: uninstallBuf.io });
    expect(uninstallBuf.out.join("\n")).toContain("uninstalled cleanly");
  });

  it("blocks symlinked credential paths, tracks Codex total_token_usage watermarks, and carries unfinished intervals across incremental syncs with retryable chunked uploads", async () => {
    const root = await makeTempWorkspace();
    const paths = testPaths(root);

    // 1. Symlink to a credential filename must be rejected even under a benign alias
    const credTarget = path.join(root, ".credentials.json");
    await writeFile(credTarget, "{}", "utf8");
    const benignLink = path.join(root, "session-alias.jsonl");
    await symlink(credTarget, benignLink);
    expect(() => assertPathNotCredential(benignLink)).toThrow(/Privacy violation/);

    // 2. Codex mixed last_token_usage + total_token_usage must not double-count on fallback
    const codexDir = path.join(paths.codexSessionsDir, "2026", "12", "15");
    await mkdir(codexDir, { recursive: true });
    const mixedRollout = path.join(codexDir, "rollout-mixed.jsonl");
    await writeFile(
      mixedRollout,
      [
        JSON.stringify({
          timestamp: "2026-12-15T14:00:00Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 100_000, cached_input_tokens: 60_000, output_tokens: 4_000, reasoning_output_tokens: 1_000 },
              total_token_usage: { input_tokens: 100_000, cached_input_tokens: 60_000, output_tokens: 4_000, reasoning_output_tokens: 1_000 },
            },
            rate_limits: { plan_type: "pro", primary: { used_percent: 10.0, window_minutes: 300, resets_at: 1797361200 } },
          },
        }),
        // Duplicate unchanged total_token_usage (no last_token_usage) should emit 0 turns
        JSON.stringify({
          timestamp: "2026-12-15T14:02:00Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 100_000, cached_input_tokens: 60_000, output_tokens: 4_000, reasoning_output_tokens: 1_000 },
            },
            rate_limits: { plan_type: "pro", primary: { used_percent: 11.0, window_minutes: 300, resets_at: 1797361201 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    await writeConfig(paths, createDefaultConfig());
    // Wakeup 1: both readings and the first turn go out as one v2 report. The +1% change is
    // below the 2% threshold, so the server's chain keeps the 10% anchor and builds nothing.
    const firstWake = await scanLocalProviders({ paths, providers: ["codex"] });
    expect(firstWake.scans[0]?.turns).toHaveLength(1);
    expect(firstWake.reports).toHaveLength(1);
    const firstReport = firstWake.reports[0]?.payload;
    expect(firstReport).toMatchObject({ schema_version: 2, provider: "codex", restart: true });
    expect(firstReport?.schema_version === 2 && firstReport.readings.map(r => r.used_pct)).toEqual([10, 11]);
    expect(previewBursts(firstWake.reports)).toHaveLength(0);
    expect(firstWake.state.pending_anchors).toEqual([]);
    expect(firstWake.state.v2_streams).toEqual(["codex"]);

    // Wakeup 2: append total_token_usage-only line bringing cumulative input to 150k and quota to 16% (+6% from anchor 10%)
    await appendFile(
      mixedRollout,
      JSON.stringify({
        timestamp: "2026-12-15T14:06:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 150_000, cached_input_tokens: 90_000, output_tokens: 7_000, reasoning_output_tokens: 2_000 },
          },
          rate_limits: { plan_type: "pro", primary: { used_percent: 16.0, window_minutes: 300, resets_at: 1797361200 } },
        },
      }) + "\n",
      "utf8",
    );

    const secondWake = await scanLocalProviders({ paths, providers: ["codex"] });
    expect(secondWake.scans[0]?.turns).toHaveLength(1);
    // Delta from 100k -> 150k total (60k -> 90k cached) = 20k uncached input, 30k cached
    expect(secondWake.scans[0]?.turns[0]?.input_tokens).toBe(20_000);
    expect(secondWake.scans[0]?.turns[0]?.cached_tokens).toBe(30_000);
    expect(secondWake.reports).toHaveLength(1);
    expect(secondWake.reports[0]?.payload).not.toHaveProperty("restart");
    // The server continues the chain across uploads: 10% -> 16% with only the later turn.
    const serverBursts = previewBursts([...firstWake.reports, ...secondWake.reports]);
    expect(serverBursts).toHaveLength(1);
    expect(serverBursts[0]).toMatchObject({ delta_pct: 6, delta_input_tokens: 20_000, start_ts: "2026-12-15T14:00:00Z" });
    expect(secondWake.state.pending_reports).toHaveLength(2);

    // 3. Durable pending queues retry on HTTP 500 + chunking >32 entries on HTTP 200
    let failSecondChunk = false;
    let failIngest = true;
    let incompleteAck = false;
    const receivedBatchSizes: Array<number> = [];
    const received: Array<number> = [];
    const srv = createServer(async (req, res) => {
      const chunks: Array<Buffer> = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
      if (failIngest || (failSecondChunk && receivedBatchSizes.length === 1)) {
        failSecondChunk = false;
        res.statusCode = 500;
        res.end("temporary outage");
        return;
      }
      const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(TelemetryBatchRequest))(
        Buffer.concat(chunks).toString("utf8"),
      );
      if (incompleteAck) {
        res.end(JSON.stringify({ accepted: 0, diagnostics: 0, excluded: 0, outcomes: [] }));
        return;
      }
      receivedBatchSizes.push(decoded.bursts.length);
      received.push(...decoded.bursts.map(b => b.schema_version));
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          accepted: decoded.bursts.length,
          diagnostics: 0,
          excluded: 0,
          outcomes: decoded.bursts.map((_burst, index) => ({ index, status: "accepted" })),
        }),
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    activeServers.push(srv);
    const parsedAddr = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Int }))(srv.address());
    const port = Option.isSome(parsedAddr) ? parsedAddr.value.port : 0;

    await writeConfig(paths, {
      ...secondWake.config,
      sharing_enabled: true,
      api_base_url: "http://127.0.0.1:" + String(port),
    });
    await writeSigningKey(paths, generateKeyPairSync("ed25519").privateKey.export({format:"der",type:"pkcs8"}).toString("hex"));

    // Failed sync must keep the queue intact
    await expect(
      runCli(["sync", "--no-poll-agy"], { paths, io: createBufferedIo().io }),
    ).rejects.toThrow();
    expect((await readState(paths)).pending_reports).toHaveLength(2);

    failIngest = false;
    incompleteAck = true;
    const queued = (await readState(paths)).pending_reports;
    await expect(runCli(["sync", "--no-poll-agy"], { paths, io: createBufferedIo().io }))
      .rejects.toThrow(/acknowledge/);
    expect((await readState(paths)).pending_reports).toEqual(queued);
    incompleteAck = false;

    // v1 bursts queued before the upgrade still go out, first, next to the v2 reports.
    // 38 v1 + 2 v2 = 40 entries > MAX_INGEST_BATCH_SIZE 32, so two batches (32 + 8).
    // Fail the second batch with HTTP 500 first to verify partial ack + idempotent retry.
    const legacy = Array.from({ length: 38 }, (_, i) => ({
      key: "codex:5h:legacy-" + String(i),
      payload: {
        schema_version: 1 as const,
        provider: "codex" as const,
        plan_tier: "pro_200" as const,
        model: "gpt-5.3-codex",
        reasoning_effort: "high" as const,
        cli_version: "0.173.0",
        window_type: "5h" as const,
        window_resets_at_bucket: "2026-12-15T19:00:00Z",
        bucket_utc: "2026-12-15T13:00:00Z",
        start_ts: "2026-12-15T13:05:00Z",
        end_ts: "2026-12-15T13:15:00Z",
        machine_id: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
        delta_pct: 2 + i,
        delta_input_tokens: 50_000,
        delta_cached_tokens: 100_000,
        delta_output_tokens: 2_000,
        delta_reasoning_tokens: 1_000,
        turns: 2,
      },
    }));
    await writeState(paths, { ...(await readState(paths)), pending_uploads: legacy });

    failSecondChunk = true;
    await expect(
      runCli(["sync", "--no-poll-agy", "--json"], { paths, io: createBufferedIo().io }),
    ).rejects.toThrow();
    expect(receivedBatchSizes).toEqual([32]);
    expect((await readState(paths)).pending_uploads).toHaveLength(6);
    expect((await readState(paths)).pending_reports).toHaveLength(2);

    const syncBuf = createBufferedIo();
    await runCli(["sync", "--no-poll-agy", "--json"], { paths, io: syncBuf.io });
    expect(receivedBatchSizes).toEqual([32, 8]);
    expect(received).toEqual([...Array(38).fill(1), 2, 2]);
    expect((await readState(paths)).pending_uploads).toHaveLength(0);
    expect((await readState(paths)).pending_reports).toHaveLength(0);
  });

  it("preserves large pending queues without truncation, retains identical-timestamp turns across sessions, and skips ephemeral npx executables in scheduler resolution", async () => {
    const root = await makeTempWorkspace();
    const paths = testPaths(root);

    // 1. Live pending_turns (>2,000) and pending_uploads (>500) must survive writeState/readState intact
    const pendingTurns = Array.from({ length: 2_050 }, (_, i) => ({
      provider: "codex" as const,
      timestamp_ms: 1797340000000 + i * 1000,
      timestamp_iso: "2026-12-15T14:00:00Z",
      model: "gpt-5.3-codex",
      reasoning_effort: "high" as const,
      cli_version: "0.173.0",
      input_tokens: 1_000,
      cached_tokens: 500,
      cache_write_tokens: 0,
      output_tokens: 200,
      reasoning_tokens: 100,
      turns: 1,
    }));
    const pendingUploads = Array.from({ length: 520 }, (_, i) => ({
      key: "codex:5h:burst-" + String(i),
      payload: {
        schema_version: 1 as const,
        provider: "codex" as const,
        plan_tier: "pro_200" as const,
        model: "gpt-5.3-codex",
        reasoning_effort: "high" as const,
        cli_version: "0.173.0",
        window_type: "5h" as const,
        window_resets_at_bucket: "2026-12-15T19:00:00Z",
        bucket_utc: "2026-12-15T14:00:00Z",
        start_ts: "2026-12-15T14:05:00Z",
        end_ts: "2026-12-15T14:15:00Z",
        machine_id: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
        delta_pct: 6.0,
        delta_input_tokens: 50_000,
        delta_cached_tokens: 100_000,
        delta_output_tokens: 2_000,
        delta_reasoning_tokens: 1_000,
        turns: 2,
      },
    }));

    await writeState(paths, {
      version: 1,
      cursors: [],
      claude_watermarks: [],
      emitted_burst_keys: pendingUploads.map((u) => u.key),
      pending_anchors: [],
      pending_turns: pendingTurns,
      pending_uploads: pendingUploads,
      last_sync_at: "2026-12-15T14:30:00Z",
    });
    const reloaded = await readState(paths);
    expect(reloaded.pending_turns).toHaveLength(2_050);
    expect(reloaded.pending_uploads).toHaveLength(520);

    // 2. Two independent Claude sessions emitting identical timestamp & token counts must both be counted
    const multiRoot = await makeTempWorkspace();
    const multiPaths = testPaths(multiRoot);
    await writeConfig(multiPaths, { ...createDefaultConfig(), plan_tiers: { claude: "claude_max_100" } });
    const projA = path.join(multiPaths.claudeProjectsDir, "proj-a");
    const projB = path.join(multiPaths.claudeProjectsDir, "proj-b");
    await mkdir(projA, { recursive: true });
    await mkdir(projB, { recursive: true });
    await recordClaudeStatusLineSnapshot(
      JSON.stringify({
        version: "2.1.312",
        model: { id: "claude-sonnet-4-6" },
        rate_limits: { five_hour: { used_percentage: 10.0, resets_at: 1797361200 } },
      }),
      multiPaths.claudeQuotaFile,
      new Date("2026-12-15T14:00:00Z"),
    );
    await writeFile(
      path.join(projA, "s1.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-15T14:02:00Z",
        version: "2.1.312",
        message: {
          id: "msg_session_a",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 10_000, output_tokens: 2_500, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 0 },
        },
      }) + "\n",
      "utf8",
    );
    await writeFile(
      path.join(projB, "s2.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-15T14:02:00Z",
        version: "2.1.312",
        message: {
          id: "msg_session_b",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 10_000, output_tokens: 2_500, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 0 },
        },
      }) + "\n",
      "utf8",
    );
    await recordClaudeStatusLineSnapshot(
      JSON.stringify({
        version: "2.1.312",
        model: { id: "claude-sonnet-4-6" },
        rate_limits: { five_hour: { used_percentage: 17.0, resets_at: 1797361200 } },
      }),
      multiPaths.claudeQuotaFile,
      new Date("2026-12-15T14:05:00Z"),
    );

    const multiScan = await scanLocalProviders({ paths: multiPaths, providers: ["claude"] });
    const multiBursts = previewBursts(multiScan.reports);
    expect(multiBursts).toHaveLength(1);
    expect(multiBursts[0]?.delta_input_tokens).toBe(20_000);
    expect(multiBursts[0]?.delta_output_tokens).toBe(5_000);
    expect(multiBursts[0]?.turns).toBe(2);

    // 3. Scheduler invocation skips ephemeral _npx binaries on PATH and runs the local copy directly
    const npxCacheBinDir = path.join(root, ".npm", "_npx", "deadbeef", "node_modules", ".bin");
    const stableBinDir = path.join(root, "usr-local-bin");
    await mkdir(npxCacheBinDir, { recursive: true });
    await mkdir(stableBinDir, { recursive: true });
    const ephemeralEntry = path.join(npxCacheBinDir, "quotanerf");
    await writeFile(ephemeralEntry, "#!/bin/sh\n", "utf8");

    const sep = process.platform === "win32" ? ";" : ":";
    const resolved = resolveSchedulerInvocation(paths, {
      source: ephemeralEntry,
      envPath: npxCacheBinDir + sep + stableBinDir,
    });
    const destination = path.join(paths.dataDir, process.platform === "win32" ? "quotanerf-sync.exe" : "quotanerf-sync");
    expect(resolved.bundle).toEqual({ source: ephemeralEntry, destination });
    expect(resolved.argv).toEqual(process.platform === "win32" ? [destination] : [destination, paths.configDir, paths.dataDir]);
    expect(resolved.envPath).not.toContain("_npx");
    const artifact = buildSchedulerArtifacts("linux", paths, resolved);
    await writeSchedulerFiles(paths, resolved, artifact);
    await rm(ephemeralEntry);
    expect(await readFile(destination, "utf8")).toBe("#!/bin/sh\n");
    expect(artifact.files[0]?.content).not.toContain("_npx");
  });
});

describe("Bounded chunked JSONL parser streaming", () => {
  it("streams multi-chunk Codex, Claude, and Antigravity logs across 64KB boundaries with UTF-8, partial trailing lines, and truncation", async () => {
    const root = await makeTempWorkspace();
    const paths = testPaths(root);
    const codexDir = path.join(paths.codexSessionsDir, "2026", "12", "15");
    const claudeDir = path.join(paths.claudeProjectsDir, "proj-stream");
    const agyDir = path.join(paths.antigravityBrainDir, "conv-stream", ".system_generated", "logs");
    await mkdir(codexDir, { recursive: true });
    await mkdir(claudeDir, { recursive: true });
    await mkdir(agyDir, { recursive: true });
    await mkdir(paths.antigravityHomeDir, { recursive: true });
    await writeFile(paths.antigravitySettingsFile, JSON.stringify({ model: "gemini-4-neon" }), "utf8");

    // The last incomplete token count must remain unread until the next scan.
    const rollout = path.join(codexDir, "rollout-chunked.jsonl");
    const filler = "a".repeat(8_000);
    const noiseBlock = Array.from({ length: 20 }, () =>
      JSON.stringify({ timestamp: "2026-12-15T14:00:02Z", type: "response_item", payload: { output: filler } }),
    ).join("\n");
    const tokenLine = JSON.stringify({
      timestamp: "2026-12-15T14:01:00Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 50_000, cached_input_tokens: 30_000, output_tokens: 2_000, reasoning_output_tokens: 500 },
        },
        rate_limits: { plan_type: "pro", primary: { used_percent: 15.0, window_minutes: 300, resets_at: 1797361200 } },
      },
    });
    const halfLinePrefix = tokenLine.slice(0, 48);
    const halfLineSuffix = tokenLine.slice(48);

    await writeFile(
      rollout,
      [
        JSON.stringify({ timestamp: "2026-12-15T14:00:00Z", type: "session_meta", payload: { cli_version: "0.173.0" } }),
        JSON.stringify({ timestamp: "2026-12-15T14:00:01Z", type: "turn_context", payload: { model: "gpt-5.3-codex", effort: "high" } }),
        noiseBlock,
        tokenLine,
      ].join("\n") + "\n" + halfLinePrefix,
      "utf8",
    );

    const codexCursors = new Map();
    const codexFirst = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors: codexCursors });
    expect(codexFirst.turns).toHaveLength(1);
    expect(codexFirst.turns[0]?.input_tokens).toBe(20_000);
    expect(codexFirst.turns[0]?.output_tokens).toBe(1_500);
    expect(codexFirst.turns[0]?.cli_version).toBe("0.173.0");

    // Re-scanning before the partial trailing line completes reads 0 bytes and emits 0 turns.
    const codexStillPartial = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors: codexCursors });
    expect(codexStillPartial.bytesRead).toBe(0);
    expect(codexStillPartial.turns).toHaveLength(0);

    // Completing the trailing line emits the second turn cleanly.
    await appendFile(rollout, halfLineSuffix + "\n", "utf8");
    const codexCompleted = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors: codexCursors });
    expect(codexCompleted.turns).toHaveLength(1);
    expect(codexCompleted.turns[0]?.model).toBe("gpt-5.3-codex");

    // Truncating the file resets the cursor to 0 and parses the new content.
    await writeFile(rollout, tokenLine + "\n", "utf8");
    const codexTruncated = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors: codexCursors });
    expect(codexTruncated.turns).toHaveLength(1);

    // 2. Claude: single assistant line > 2x STREAM_CHUNK_BYTES with multibyte UTF-8 crossing chunk boundaries
    const claudeFile = path.join(claudeDir, "session-large-line.jsonl");
    const multibytePad = "🚀日本語".repeat(Math.ceil((STREAM_CHUNK_BYTES * 2) / 13));
    const hugeClaudeLine = JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-15T14:02:00Z",
      version: "2.1.312",
      message: {
        id: "msg_huge_1",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: multibytePad }],
        usage: { input_tokens: 9_000, output_tokens: 1_800, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2_000 },
      },
    });
    expect(Buffer.byteLength(hugeClaudeLine, "utf8")).toBeGreaterThan(STREAM_CHUNK_BYTES * 2);
    await writeFile(claudeFile, "\uFEFF" + hugeClaudeLine + "\r\n", "utf8");

    await recordClaudeStatusLineSnapshot(
      JSON.stringify({
        version: "2.1.312",
        model: { id: "claude-sonnet-4-6" },
        rate_limits: { five_hour: { used_percentage: 10.0, resets_at: 1797361200 } },
      }),
      paths.claudeQuotaFile,
      new Date("2026-12-15T14:00:00Z"),
    );

    const claudeCursors = new Map();
    const claudeWatermarks = new Map();
    const claudeScan1 = await scanClaudeLogs({
      projectsDir: paths.claudeProjectsDir,
      quotaFilePath: paths.claudeQuotaFile,
      cursors: claudeCursors,
      watermarks: claudeWatermarks,
    });
    expect(claudeScan1.turns).toHaveLength(1);
    expect(claudeScan1.turns[0]?.output_tokens).toBe(1_800);
    expect(claudeScan1.turns[0]?.cache_write_tokens).toBe(2_000);
    expect(claudeScan1.quotas).toHaveLength(1);

    // Incremental quota cursor reads only newly appended quota samples; ignoreCursors reads all.
    await recordClaudeStatusLineSnapshot(
      JSON.stringify({
        version: "2.1.312",
        model: { id: "claude-sonnet-4-6" },
        rate_limits: { five_hour: { used_percentage: 16.5, resets_at: 1797361200 } },
      }),
      paths.claudeQuotaFile,
      new Date("2026-12-15T14:05:00Z"),
    );
    const claudeScan2 = await scanClaudeLogs({
      projectsDir: paths.claudeProjectsDir,
      quotaFilePath: paths.claudeQuotaFile,
      cursors: claudeCursors,
      watermarks: claudeWatermarks,
    });
    expect(claudeScan2.turns).toHaveLength(0);
    expect(claudeScan2.quotas).toHaveLength(1);
    expect(claudeScan2.quotas[0]?.used_percent).toBe(16.5);

    const claudeFull = await scanClaudeLogs({
      projectsDir: paths.claudeProjectsDir,
      quotaFilePath: paths.claudeQuotaFile,
      cursors: claudeCursors,
      watermarks: claudeWatermarks,
      ignoreCursors: true,
    });
    expect(claudeFull.quotas).toHaveLength(2);

    // 3. Antigravity: multi-chunk transcript with fallback settings model + fast absent-PATH poll
    const agyFile = path.join(agyDir, "transcript_full.jsonl");
    const agyNoise = Array.from({ length: 15 }, () =>
      JSON.stringify({ source: "USER", type: "TOOL_OUTPUT", content: filler }),
    ).join("\n");
    const agyStep = JSON.stringify({
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-15T14:03:00Z",
      input_tokens: 12_000,
      cache_read_tokens: 60_000,
      output_tokens: 3_000,
      thinking_tokens: 1_000,
      content: multibytePad,
    });
    await writeFile(agyFile, `${agyNoise}\n${agyStep}\n`, "utf8");

    const agyCursors = new Map();
    const agyScan = await scanAntigravityLogs({
      brainDir: paths.antigravityBrainDir,
      settingsFilePath: paths.antigravitySettingsFile,
      quotaFilePath: paths.antigravityQuotaFile,
      cursors: agyCursors,
    });
    expect(agyScan.turns).toHaveLength(1);
    expect(agyScan.turns[0]?.model).toBe("gemini-4-neon");
    expect(agyScan.turns[0]?.output_tokens).toBe(2_000);
    expect(agyScan.turns[0]?.reasoning_tokens).toBe(1_000);

    // Privacy guardrail still blocks credential paths in scanAppendedLines.
    const credPath = path.join(root, ".credentials.json");
    await writeFile(credPath, "{}\n", "utf8");
    await expect(
      scanAppendedLines({ filePath: credPath, previousOffset: 0, onLine: () => undefined }),
    ).rejects.toThrow(/Privacy violation/);

    // An absent provider CLI should leave the quota log alone.
    const prevPath = process.env["PATH"];
    process.env["PATH"] = "";
    try {
      expect((await pollAgyUsageCli(paths.antigravityQuotaFile)).readings).toEqual([]);
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
    }
  });
});

describe("Account tag", () => {
  it("matches the fixture shared with the Go runner", () => {
    for (const c of accountTagFixture.tags) {
      expect(accountTag(Schema.decodeUnknownSync(Provider)(c.provider), c.weekly_reset, c.identifier) ?? "", c.name).toBe(c.tag);
    }
    for (const c of accountTagFixture.claude) {
      expect(claudeAccountTag(JSON.stringify(c.status), c.weekly_reset) ?? "", c.name).toBe(c.tag);
    }
  });

  it("keeps Claude Team members apart while individual plans ignore the email", () => {
    const status = (subscriptionType: string, email: string) =>
      JSON.stringify({ loggedIn: true, subscriptionType, orgId: "00000000-0000-4000-8000-0000000007ea", email });
    const reset = "2026-12-22T09:00:00Z";
    const a = claudeAccountTag(status("team", "a@example.com"), reset);
    const b = claudeAccountTag(status("team", "b@example.com"), reset);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(a).not.toBe(b);
    expect(claudeAccountTag(status("max", "a@example.com"), reset)).toBe(claudeAccountTag(status("max", "b@example.com"), reset));
    expect(claudeAccountTag(status("team", "a@example.com"), "2026-12-29T09:00:00Z")).not.toBe(a);
  });

  it("tags Codex readings from session_meta on resumed scans without storing the user ID", async () => {
    const root = await makeTempWorkspace();
    const paths = testPaths(root);
    const sessionDir = path.join(paths.codexSessionsDir, "2026", "12", "15");
    await mkdir(sessionDir, { recursive: true });
    const event = (minute: number, used: number) => JSON.stringify({
      timestamp: `2026-12-15T14:${String(minute).padStart(2, "0")}:00Z`,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: 1_000, output_tokens: 10 } },
        rate_limits: {
          plan_type: "plus",
          primary: { used_percent: used, window_minutes: 300, resets_at: 1797361200 },
          secondary: { used_percent: 3, window_minutes: 10080, resets_at: 1797960000 },
        },
      },
    }) + "\n";
    const meta = (payload: Record<string, string>) => JSON.stringify({ timestamp: "2026-12-15T14:00:00Z", type: "session_meta", payload }) + "\n";
    await writeFile(path.join(sessionDir, "rollout-a.jsonl"),
      meta({ cli_version: "0.173.0", creator_user_id: "user-Sample0000Example" }) + event(1, 10));
    await writeFile(path.join(sessionDir, "rollout-b.jsonl"),
      meta({ cli_version: "0.173.0", creator_user_id: "user-Other0000Example" }) + event(1, 10));
    await writeFile(path.join(sessionDir, "rollout-c.jsonl"), meta({ cli_version: "0.173.0" }) + event(1, 10));

    // Both windows use the weekly reset, matching runner/account_tag_test.go.
    const weekly = accountTag("codex", "2026-12-22T17:20:00Z", ["user-Sample0000Example"]);
    const cursors = new Map<string, FileCursor>();
    const first = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors });
    expect(first.quotas.map(q => q.account_tag)).toEqual([weekly, weekly, expect.any(String), expect.any(String), undefined, undefined]);
    expect(first.quotas[2]?.account_tag).not.toBe(weekly);

    await appendFile(path.join(sessionDir, "rollout-a.jsonl"), event(9, 14));
    const resumed = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors });
    expect(resumed.quotas.map(q => q.account_tag)).toEqual([weekly, weekly]);
    expect(JSON.stringify([...cursors.values()])).not.toContain("0000Example");

    const bursts = buildSettledBursts({
      provider: "codex",
      machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      turns: [...first.turns, ...resumed.turns],
      quotas: [first.quotas[0]!, resumed.quotas[0]!],
    });
    expect(bursts).toHaveLength(1);
    expect(bursts[0]?.payload.account_tag).toBe(weekly);
  });

  it("sends no tag when two readings of one report disagree", () => {
    const reading = (tag: string | undefined, minute: number, used: number) => ({
      provider: "codex" as const, timestamp_ms: Date.parse(`2026-12-15T14:${minute}:00Z`), timestamp_iso: `2026-12-15T14:${minute}:00Z`,
      window_type: "5h" as const, used_percent: used, resets_at_iso: "2026-12-15T19:00:00Z", detected_plan_tier: "plus_20" as const, account_tag: tag,
    });
    const build = (a?: string, b?: string) => buildSettledBursts({
      provider: "codex", machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789", turns: [], quotas: [reading(a, 10, 10), reading(b, 20, 14)],
    })[0]?.payload.account_tag;
    expect(build("a".repeat(64), "b".repeat(64))).toBeUndefined();
    expect(build(undefined, "b".repeat(64))).toBe("b".repeat(64));
    expect(build("a".repeat(64), undefined)).toBe("a".repeat(64));
  });

  it("records only the tag from the Claude status line and reads it back", async () => {
    const root = await makeTempWorkspace();
    const paths = testPaths(root);
    const status = JSON.stringify({ loggedIn: true, subscriptionType: "team", orgId: "00000000-0000-4000-8000-0000000007ea", email: "dev@example.com" });
    const input = JSON.stringify({
      version: "2.1.312",
      model: { id: "claude-sonnet-4-6" },
      rate_limits: {
        five_hour: { used_percentage: 20, resets_at: 1797361200 },
        seven_day: { used_percentage: 10, resets_at: 1797960000 },
      },
    });
    await recordClaudeStatusLineSnapshot(input, paths.claudeQuotaFile, new Date("2026-12-15T14:00:00Z"),
      async () => "claude_team_standard", async () => claudeIdentifierFromStatus(status));
    const raw = await readFile(paths.claudeQuotaFile, "utf8");
    expect(raw).not.toContain("example.com");
    expect(raw).not.toContain("07ea");
    const quotas = await readStoredQuotaFile("claude", paths.claudeQuotaFile);
    const tag = claudeAccountTag(status, "2026-12-22T17:20:00Z");
    expect(tag).toBeDefined();
    expect(quotas.map(q => q.account_tag)).toEqual([tag, tag]);

    // Signed out, or a hand-edited value that is not a tag: no tag.
    await writeFile(paths.claudeQuotaFile, raw.replaceAll(tag!, "dev@example.com"));
    expect((await readStoredQuotaFile("claude", paths.claudeQuotaFile)).map(q => q.account_tag)).toEqual([undefined, undefined]);
    expect(claudeIdentifierFromStatus(JSON.stringify({ loggedIn: false, orgId: "x" }))).toBeUndefined();
  });

  it("applies Antigravity status-line plan only while the weekly reset matches without emitting an email-derived tag", () => {
    const usage = (reset: string) => JSON.stringify({ command: { data: { groups: [{ buckets: [
      { id: "gemini-weekly", remaining_fraction: 0.5, reset_time: reset },
      { id: "gemini-5h", remaining_fraction: 0.9, reset_time: "2027-01-01T03:00:00Z" },
    ] }] } } });
    const cached = { tier: "google_ai_pro_20" as const, reset: "2027-01-02T00:00:00Z" };
    const matched = parseAgyUsageOutput(usage("2027-01-02T00:00:00.000Z"), "2027-01-01T00:00:00Z", "1.5.32", cached);
    expect(matched.map(q => q.detected_plan_tier)).toEqual(["google_ai_pro_20", "google_ai_pro_20"]);
    expect(matched.map(q => q.account_tag)).toEqual([undefined, undefined]);
    const mismatched = parseAgyUsageOutput(usage("2027-01-03T00:00:00Z"), "2027-01-01T00:00:00Z", "1.5.32", cached);
    expect(mismatched.map(q => q.detected_plan_tier)).toEqual([undefined, undefined]);
    expect(mismatched.map(q => q.account_tag)).toEqual([undefined, undefined]);
  });

  it("shows the uploaded tag in quotanerf log", async () => {
    const root = await makeTempWorkspace();
    const paths = testPaths(root);
    const tag = "c".repeat(64);
    await mkdir(path.dirname(paths.sentLogFile), { recursive: true });
    await writeFile(paths.sentLogFile, JSON.stringify({
      sent_at: "2026-12-15T15:00:00Z", endpoint: "https://quotanerf.micr.dev/api/v1/ingest", status: 200,
      payload: { provider: "codex", account_tag: tag },
    }) + "\n");
    const out = createBufferedIo();
    await runCli(["log"], { paths, io: out.io });
    expect(out.out.join("\n")).toContain(`"account_tag":"${tag}"`);
  });
});
