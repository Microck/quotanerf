import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { scanLocalProviders } from "../src/scanner.ts";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "@effect/vitest";
import { vi } from "vitest";
import { runCli } from "../src/commands.ts";
import { createDefaultConfig, createEmptyState, writeState, writeSigningKey, readConfig, readState, writeConfig, type CliConfig } from "../src/config.ts";
import { resolveCliPaths } from "../src/paths.ts";
import { checkProxyKeyFile, pollProxy, proxyUrl, settleProxy } from "../src/proxy.ts";
import fixture from "./proxy.json" with { type: "json" };

// Keep both the CLI and the spawned runner inside the disposable test home.
for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "AGY_HOME", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR", "XDG_DATA_HOME"]) {
  vi.stubEnv(name, undefined);
}

const config: CliConfig = {
  ...createDefaultConfig(), plan_tiers: { claude: "claude_max_100", codex: "pro_500" },
  proxy: { url: "https://example.invalid", key_file: "sample.key", retention_seconds: 900 },
};
const start = Date.parse("2030-01-01T00:00:00Z");
const first = settleProxy(config, undefined, fixture.before, [], start);

it("separates accounts, classifies reversed windows and excludes a reset", () => {
  const next = settleProxy(config, first, fixture.after, fixture.rows, start + 900000);
  expect(next.preview.map(e => e.payload)).toMatchObject([
    { machine_id: config.machine_id, plan_tier: "pro_200", window_type: "7d", delta_pct: 4,
      turns: 2, model: "gpt-5.5", reasoning_effort: "high", delta_input_tokens: 90,
      delta_cached_tokens: 30, delta_output_tokens: 34, delta_reasoning_tokens: 10 },
    { plan_tier: "claude_max_100", window_type: "5h", delta_pct: 3,
      delta_input_tokens: 50, delta_cached_tokens: 9, delta_cache_write_tokens: 7 },
    { plan_tier: "plus_20", window_type: "7d", delta_pct: 6, delta_input_tokens: 63 },
  ]);
  expect(JSON.stringify(next)).not.toContain("sample-");
});

it("keeps usage popped after the quota observation until the next snapshot", () => {
  const early = settleProxy(config, undefined, fixture.before, fixture.rows, start + 900000);
  expect(early.preview).toHaveLength(0);
  const settled = settleProxy(config, early, fixture.after, [], start + 901000);
  expect(settled.preview).toHaveLength(3);
  expect(settleProxy(config, settled, fixture.after, [], start + 902000).preview).toHaveLength(0);
});

it("skips drained, expired, disabled and unknown-plan intervals", () => {
  expect(settleProxy(config, first, fixture.after, [], start + 900000).preview).toEqual([]);
  expect(settleProxy(config, first, fixture.after, fixture.rows, start + 900001).preview).toEqual([]);
  const disabled = fixture.after.map(a => ({ ...a, disabled: a.type === "codex" }));
  expect(settleProxy({ ...config, plan_tiers: {} }, first, disabled, fixture.rows, start + 900000).preview).toEqual([]);
  for (const url of ["http://example.invalid", "http://localhost.example.invalid", "https://a@b", "https://a/?key=x", "https://a/#x"]) {
    expect(() => proxyUrl(url, 900)).toThrow();
  }
  expect(() => proxyUrl("https://example.invalid", 60)).toThrow();
});

it("sync consumes the queue, dry-run previews without popping, and the key stays private", async () => {
  const homeDir = await mkdtemp(path.join(tmpdir(), "proxy-"));
  const paths = resolveCliPaths({ homeDir, configDir: homeDir, dataDir: homeDir, antigravityHome: homeDir });
  const file = path.join(homeDir, "management");
  const key = "synthetic-management-example";
  const output: string[] = [];
  const io = { isTty: false, stdout: (s: string) => output.push(s), stderr: (s: string) => output.push(s), readStdin: async () => "" };
  const run = (...args: string[]) => runCli(args, { paths, io });
  let pops = 0;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer " + key) return res.writeHead(401).end();
    if (req.url === "/v8/management/config/observability/usage") return res.end(JSON.stringify(fixture.usage));
    if (req.url === "/v8/management/credentials") {
      const files = (pops ? fixture.after : fixture.before).map(a =>
        a.provider === "claude" ? { ...a, organization_type: "claude_pro" } : a);
      return res.end(JSON.stringify({ files }));
    }
    if (req.url === "/v8/management/observability/usage/queue?count=10000") return res.end(pops === 2 ? "[" : JSON.stringify(pops++ ? fixture.rows : []));
    return res.writeHead(404).end();
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!(address instanceof Object)) throw new Error("No listener");
    const url = "http://127.0.0.1:" + address.port;
    await writeFile(file, key);
    for (const name of ["reporter.key", "auth.json"]) {
      const forbidden = path.join(homeDir, name);
      await writeFile(forbidden, "private");
      await expect(checkProxyKeyFile(forbidden)).rejects.toThrow();
    }
    await mkdir(paths.codexSessionsDir, { recursive: true });
    await writeFile(path.join(paths.codexSessionsDir, "rollout-sample.jsonl"), "{}\n");
    await mkdir(paths.claudeProjectsDir, { recursive: true });
    await writeFile(path.join(paths.claudeProjectsDir, "sample.jsonl"), "{}\n");
    await writeConfig(paths, { ...createDefaultConfig(), plan_tiers: config.plan_tiers });
    await run("proxy", "enable", "--url", url, "--key-file", file);
    const enabledAt = (await readConfig(paths)).proxy?.enabled_at;
    expect(enabledAt).toBeTypeOf("number");
    await run("proxy", "status");
    expect(output.at(-1)).toContain("local_scanning_skipped");
    await run("sync");
    await run("sync");
    await run("--dry-run");
    expect(pops).toBe(2);
    const state = await readState(paths);
    expect(state.cursors.some(c => c.path.endsWith("sample.jsonl"))).toBe(false);
    expect(state.pending_uploads).toHaveLength(3);
    expect(state.pending_uploads[1]?.payload.plan_tier).toBe("claude_pro_20");
    expect(JSON.parse(output.at(-1) ?? "{}").payloads).toEqual(state.pending_uploads.map(e => e.payload));
    expect(output.join("") + await readFile(paths.configFile, "utf8") + JSON.stringify(state)).not.toContain(key);
    await run("sync");
    expect((await readState(paths)).proxy).toBeUndefined();
    await run("proxy", "enable", "--url", url, "--key-file", file);
    expect((await readConfig(paths)).proxy?.enabled_at).toBeGreaterThan(enabledAt ?? 0);
    expect((await readState(paths)).pending_uploads).toHaveLength(3);
    await run("proxy", "disable");
    expect((await readConfig(paths)).proxy).toBeUndefined();
    expect((await readState(paths)).pending_uploads).toEqual(state.pending_uploads);
    expect((await readState(paths)).proxy).toBeUndefined();
  } finally {
    server.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

for (const test of fixture.cases) {
  it("proxy " + test.name, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "proxy-case-"));
    const key_file = path.join(dir, "management");
    const files = fixture.after.map(a => test.models && a.provider === "claude" ? { ...a, model_quotas: test.models } : a);
    const server = createServer((req, res) => {
      if (req.url === "/v8/management/credentials") return res.writeHead(404).end();
      if (req.url === "/v0/management/config") return res.end(JSON.stringify(fixture.usage));
      if (req.url === "/v0/management/auth-files") return res.end(JSON.stringify({ files: [...files, ...(test.files ?? [])] }));
      if (req.url !== "/v0/management/usage-queue?count=10000") return res.writeHead(404).end();
      res.end(test.name === "brokenBody" ? "[" : JSON.stringify([...fixture.rows, ...test.rows]));
    });
    try {
      await writeFile(key_file, "synthetic-management-example");
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!(address instanceof Object)) throw new Error("No listener");
      const proxy = { url: "http://127.0.0.1:" + address.port, key_file, retention_seconds: 900, enabled_at: test.enabled_at ?? 0 };
      const current = { ...config, proxy };
      const previous = settleProxy(config, undefined, fixture.before, test.prior ?? [], Date.now());
      const result = await pollProxy(current, previous, false, async () => {});
      const cursor = result?.cursor;
      if (!test.snapshots) {
        expect(cursor).toBeUndefined();
        return;
      }
      if (!cursor) throw new Error("Missing proxy cursor");
      expect(Object.keys(cursor.snapshots)).toHaveLength(test.snapshots);
      expect(cursor.preview).toHaveLength(test.bursts);
      expect(Object.values(cursor.trailing).flat()).toHaveLength(test.trailing ?? 0);
      expect(cursor.dropped_rows).toBe(test.dropped ?? 0);
      if (test.plusInput) expect(cursor.preview.at(-1)?.payload.delta_input_tokens).toBe(test.plusInput);
      if (test.models) expect(cursor.preview[1]?.payload.delta_pct).toBe(3);
      if (test.enabled_at) expect(Object.keys(settleProxy(current, undefined, fixture.before, [], start).snapshots)).toHaveLength(0);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

it("detects each Claude tier and requires explicit Team seats", () => {
  const files = fixture.plans.map((plan, i) => ({ ...fixture.after[1]!, ...plan, auth_index: "account-" + i }));
  const tiers = (cursor: typeof first) => Object.values(cursor.snapshots).map(q => q.detected_plan_tier);
  expect(tiers(settleProxy(config, undefined, files, [], start))).toEqual(fixture.plans.map(p => p.expected).filter(Boolean));
  const team = files[4]!;
  expect(tiers(settleProxy(config, undefined, [team], [], start))).toEqual([]);
  const hash = createHash("sha256").update("claude:" + team.auth_index).digest("hex");
  for (const seat of ["claude_team_standard", "claude_team_premium"] as const) {
    const mapped = { ...config, proxy: { ...config.proxy!, claude_plans: { [hash]: seat } } };
    expect(tiers(settleProxy(mapped, undefined, files, [], start)).at(-1)).toBe(seat);
    expect(tiers(settleProxy({ ...config, plan_tiers: { claude: seat } }, undefined, [team], [], start))).toEqual([seat]);
  }
});

for (const test of fixture.counters) {
  it("checks successes and advances the baseline on " + test.name, () => {
    const account = { ...fixture.after[0]!, success: test.success };
    const rows = [...fixture.rows.slice(0, 3), { ...fixture.rows[1], failed: true }];
    const next = settleProxy(config, first, [account], rows, start + 900000);
    expect(next.preview).toHaveLength(test.reports);
    expect(Object.values(next.success)).toEqual([test.success]);
    expect(Object.keys(next.snapshots)).toHaveLength(2);
    expect(Object.values(next.snapshots).every(q => q.timestamp_ms === start + 900000)).toBe(true);
    expect(JSON.stringify(next)).not.toContain("sample-a");
  });
}

it("rejects unsafe settings and redirects before popping and keeps aliases private", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "proxy-settings-"));
  const key_file = path.join(dir, "management");
  const key = "test-management-secret";
  let redirected = false;
  let settings = fixture.rejected[0];
  const server = createServer((req, res) => {
    if (req.url === "/v8/management/credentials") {
      if (!settings) return res.writeHead(302, { Location: "/private" }).end();
      return res.end(JSON.stringify({ files: fixture.after }));
    }
    if (req.url === "/v8/management/config/observability/usage") return res.end(JSON.stringify(settings));
    redirected = true;
    res.end(key);
  });
  try {
    await writeFile(key_file, key);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!(address instanceof Object)) throw new Error("No listener");
    const proxy = { url: "http://127.0.0.1:" + address.port + "/v0/management/", key_file, retention_seconds: 900 };
    const poll = () => pollProxy({ ...config, proxy }, first, false, async () => { throw new Error("unexpected pop"); });
    for (settings of fixture.rejected) await expect(poll()).rejects.toThrow("900 seconds");
    settings = undefined;
    await expect(poll()).rejects.toThrow("CLIProxyAPI collection failed");
    expect(redirected).toBe(false);
    const rows = fixture.rows.map(row => ({ ...row, model: "private-account-id" }));
    const cursor = settleProxy(config, first, fixture.after, rows, start + 900000);
    expect(cursor.preview[0]?.payload.model).toBe("unknown");
    expect(JSON.stringify(cursor)).not.toContain("private-account-id");
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps the baseline and later turns on invalid latest readings", () => {
  const prior = settleProxy(config, first, fixture.after, fixture.rows, start + 900000);
  for (const account of [fixture.invalidLatest, fixture.before[1]!]) {
    const skipped = settleProxy(config, prior, [account], [fixture.laterRow], start + 1200000);
    const next = settleProxy(config, skipped, [fixture.later], [], start + 1800000);
    expect(next.preview.map(e => e.payload.delta_pct)).toEqual([6]);
  }
  expect(settleProxy(config, undefined, [fixture.invalidLatest], [], start).snapshots).toEqual({});
});

it("remembers rejected rows through the next settlement", () => {
  for (const row of fixture.rejections) {
    const early = settleProxy(config, undefined, fixture.after, [row], start + 1000000);
    const same = settleProxy(config, early, fixture.after, [], start + 1100000);
    const next = settleProxy(config, same, [fixture.later], [fixture.laterRow], start + 1800000);
    expect(next.preview).toEqual([]);
    expect(Object.keys(next.incomplete ?? {})).toHaveLength(1); // 7d has no baseline
  }
});

const quiet = { isTty: false, stdout: () => {}, stderr: () => {}, readStdin: async () => "" };

it("disable excludes proxy-era local quotas", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cutover-"));
  const paths = resolveCliPaths({ homeDir: dir, configDir: dir, dataDir: dir });
  try {
    await writeConfig(paths, config);
    await runCli(["proxy", "disable"], { paths, io: quiet });
    for (const file of [paths.claudeQuotaFile, paths.piQuotaFile]) {
      await writeFile(file, JSON.stringify(fixture.localQuota) + "\n");
    }
    const scan = await scanLocalProviders({ paths, providers: ["codex", "claude"] });
    expect(scan.scans.flatMap(s => s.quotas)).toEqual([]);
    const ts = new Date(Date.now() + 1000).toISOString();
    await writeFile(paths.claudeQuotaFile, JSON.stringify({ ...fixture.localQuota, ts }) + "\n", { flag: "a" });
    const resumed = await scanLocalProviders({ paths, providers: ["claude"] });
    expect(resumed.scans[0]?.quotas).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("checkpoints and delivers despite proxy 401", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "access-"));
  const paths = resolveCliPaths({ homeDir: dir, configDir: dir, dataDir: dir });
  const requests: string[] = [];
  const uploaded: Array<{ schema_version: number; provider: string }> = [];
  const server = createServer(async (req, res) => {
    requests.push(req.url ?? "");
    if (req.url === "/api/v1/ingest") {
      let body = "";
      for await (const chunk of req) body += chunk;
      // SAFETY: this test server receives only the CLI-generated batch under test.
      const { bursts } = JSON.parse(body) as { bursts: Array<{ schema_version: number; provider: string }> };
      uploaded.push(...bursts);
      return res.end(JSON.stringify({
        accepted: bursts.length, diagnostics: 0, excluded: 0,
        outcomes: bursts.map((_, index) => ({ index, status: "accepted" })),
      }));
    }
    res.writeHead(req.url?.endsWith("/credentials") ? 404 : 401).end();
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!(address instanceof Object)) throw new Error("No listener");
    const url = "http://127.0.0.1:" + address.port;
    const key_file = path.join(dir, "management");
    await writeFile(key_file, "example-management");
    await writeConfig(paths, { ...config, sharing_enabled: true, api_base_url: url, proxy: { url, key_file, retention_seconds: 900 } });
    await writeSigningKey(paths, "302e020100300506032b657004220420" + "01".repeat(32));
    const pending_uploads = settleProxy(config, first, fixture.after, fixture.rows, start + 900000).preview.slice(0, 1);
    await writeState(paths, { ...createEmptyState(), proxy: first, pending_uploads });
    await writeFile(paths.antigravityQuotaFile, JSON.stringify(fixture.localQuota) + "\n");
    const output: string[] = [];
    const io = { ...quiet, stdout: (s: string) => output.push(s) };
    await runCli(["sync", "--no-poll-agy"], { paths, io });
    await runCli(["proxy", "status"], { paths, io });
    expect(requests).toEqual(["/v8/management/credentials", "/v0/management/auth-files", "/api/v1/ingest"]);
    expect(await readState(paths)).toMatchObject({
      proxy: first, pending_uploads: [], pending_reports: [], cursors: [{ path: paths.antigravityQuotaFile }],
    });
    // The queued proxy burst stays v1. The local Antigravity reading has no recognized
    // plan, so like v1 it stays local.
    expect(uploaded.map(r => [r.schema_version, r.provider])).toEqual([[1, "codex"]]);
    expect(output.at(-1)).toContain("CLIProxyAPI collection failed");
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("manual sync excludes the runner and source switches during a pop", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "overlap-"));
  const paths = resolveCliPaths({ homeDir: dir, configDir: dir, dataDir: dir });
  const runner = path.join(dir, process.platform === "win32" ? "runner.exe" : "runner");
  let pops = 0;
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/credentials")) return res.end(JSON.stringify({ files: fixture.before }));
    if (req.url?.endsWith("/usage")) return res.end(JSON.stringify(fixture.usage));
    if (++pops > 1) return res.end("[]");
    void overlap().then(() => res.end("[]"), error => res.destroy(error));
  });
  let failure: Error | undefined;
  async function overlap() {
    try {
      await promisify(execFile)(runner, ["--collect", dir, dir], {
        env: { ...process.env, HOME: dir, PATH: dir, AGY_HOME: dir },
      });
      await runCli(["sync", "--no-poll-agy"], { paths, io: quiet });
      await runCli(["proxy", "disable"], { paths, io: quiet });
    } catch (error) {
      failure = error instanceof Error ? error : new Error("Overlap failed");
    }
  }
  try {
    await promisify(execFile)("go", ["build", "-o", runner, "."], { cwd: new URL("../runner/", import.meta.url) });
    await writeFile(path.join(dir, "quotanerf-sync.json"), JSON.stringify({ configDir: dir, envPath: dir }));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!(address instanceof Object)) throw new Error("No listener");
    const url = "http://127.0.0.1:" + address.port;
    const key_file = path.join(dir, "management");
    await writeFile(key_file, "example-management");
    await writeConfig(paths, { ...config, proxy: { url, key_file, retention_seconds: 900 } });
    await runCli(["sync", "--no-poll-agy"], { paths, io: quiet });
    expect(failure).toBeUndefined();
    expect(pops).toBe(1);
    expect((await readConfig(paths)).proxy).toBeDefined();
    expect((await readState(paths)).proxy).toBeDefined();
    await runCli(["proxy", "disable"], { paths, io: quiet });
    expect((await readConfig(paths)).proxy).toBeUndefined();
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const row of fixture.beforeBaseline) {
  it("rejects incomplete first interval for " + row.timestamp, () => {
    const early = settleProxy(config, undefined, [fixture.invalidLatest], [row], start + 1200000);
    const baseline = settleProxy(config, early, fixture.after, [], start + 1300000);
    const next = settleProxy(config, baseline, [fixture.later], [fixture.laterRow], start + 1800000);
    expect(next.preview).toEqual([]);
    expect(Object.keys(next.incomplete ?? {})).toHaveLength(1); // 7d still has no baseline
  });
}
