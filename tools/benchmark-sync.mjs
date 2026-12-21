// Run after building the CLI: node tools/benchmark-sync.mjs [path/to/bin.mjs]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const entry = process.argv[2] ? resolve(process.argv[2]) :
  fileURLToPath(new URL("../packages/cli/dist/bin.mjs", import.meta.url));
const python = process.platform === "win32" ? "python" : "python3";
const sampler = fileURLToPath(new URL("./sample-rss.py", import.meta.url));
const { resolveCliPaths, resolveSchedulerInvocation, buildSchedulerArtifacts, writeSchedulerFiles, previewBursts } =
  await import(pathToFileURL(resolve(entry, "..", "index.mjs")).href);

function event(minute, used) {
  return JSON.stringify({
    timestamp: `2026-12-15T14:0${minute}:00Z`,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { last_token_usage: { input_tokens: 10000, output_tokens: 200 } },
      rate_limits: {
        plan_type: "pro",
        primary: { used_percent: used, window_minutes: 300, resets_at: 1797361200 },
      },
    },
  }) + "\n";
}

async function trial(native) {
  const home = await mkdtemp(resolve(tmpdir(), "qn-bench-"));
  const sessions = resolve(home, ".codex/sessions");
  const file = resolve(sessions, "rollout-bench.jsonl");
  const data = resolve(home, "data");
  const config = resolve(home, "config");
  const paths = resolveCliPaths({ homeDir: home, configDir: config, dataDir: data });
  const invocation = resolveSchedulerInvocation(paths, { envPath: home });
  const reports = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { bursts } = JSON.parse(body);
    reports.push(...bursts);
    res.end(JSON.stringify({
      accepted: bursts.length, diagnostics: 0, excluded: 0,
      outcomes: bursts.map((_, index) => ({ index, status: "accepted" })),
    }));
  });
  async function check() {
    const env = {
      HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
      QUOTANERF_CONFIG_DIR: config, QUOTANERF_DATA_DIR: data,
      PATH: native ? process.env.PATH : home,
    };
    const options = { cwd: home, env, timeout: 30000 };
    if (!native) {
      await execute(process.execPath, [entry, "sync", "--no-poll-agy"], options);
      return;
    }
    const { stdout } = await execute(python, [sampler, ...invocation.argv], options);
    return JSON.parse(stdout);
  }

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    await mkdir(config);
    await mkdir(sessions, { recursive: true });
    await writeFile(resolve(config, "config.json"), JSON.stringify({
      version: 1, machine_id: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      api_base_url: `http://127.0.0.1:${server.address().port}`,
      sharing_enabled: true, scheduler_installed: false, auto_updates: false,
      plan_tiers: { claude: "claude_max_200", antigravity: "google_ai_pro_20" },
    }));
    const { privateKey } = generateKeyPairSync("ed25519");
    await writeFile(paths.keyFile, privateKey.export({ format: "der", type: "pkcs8" }).toString("hex"), { mode: 0o600 });
    const claude = resolve(home, ".claude/projects/bench");
    const agy = resolve(home, ".gemini/antigravity-cli/brain/bench");
    for (const dir of [claude, agy, data]) await mkdir(dir, { recursive: true });
    const quota = minute => JSON.stringify({
      ts: `2026-12-15T14:0${minute}:00Z`, resets_at: "2026-12-15T18:00:00Z",
      window_type: "5h", used_percent: minute * 7,
    }) + "\n";
    for (const provider of ["claude", "antigravity"]) {
      await writeFile(resolve(data, `quota-${provider}.jsonl`), quota(1));
    }
    await writeFile(file, '{"type":"turn_context","payload":{"model":"gpt-5.3-codex"}}\n' + event(1, 0.00035));
    if (native) {
      const artifact = buildSchedulerArtifacts(process.platform, paths, invocation);
      await writeSchedulerFiles(paths, invocation, artifact);
    }
    const first = await check();
    const unchanged = await check();
    await appendFile(file, event(2, 5.0003));
    const timestamp = "2026-12-15T14:01:30Z";
    const message = {
      id: "m1", model: "claude-sonnet-4-6", usage: { input_tokens: 300, output_tokens: 80, cache_creation_input_tokens: 400 },
    };
    await writeFile(resolve(claude, "usage.jsonl"), JSON.stringify({ type: "assistant", timestamp, message }) + "\n");
    await writeFile(resolve(agy, "transcript.jsonl"), JSON.stringify({
      type: "PLANNER_RESPONSE", created_at: timestamp, model: "gemini-4-neon", input_tokens: 500,
      cache_read_tokens: 120, output_tokens: 70, thinking_tokens: 20,
    }) + "\n");
    for (const provider of ["claude", "antigravity"]) {
      await appendFile(resolve(data, `quota-${provider}.jsonl`), quota(2));
    }
    const upload = await check();
    const padding = JSON.stringify({ type: "response_item", payload: { content: "x".repeat(4000) } }) + "\n";
    await appendFile(file, padding.repeat(8192) + event(3, 12));
    const largeUpload = await check();
    const state = JSON.parse(await readFile(resolve(data, "state.json"), "utf8"));
    assert.equal(state.cursors.find(row => row.path === file).offset, (await stat(file)).size);
    assert.deepEqual(state.pending_uploads, []);
    assert.deepEqual(state.pending_reports ?? [], []);
    // Each sync with new data sends one v2 report per provider. The server's burst
    // rules turn them into the same four bursts the v1 collectors built.
    assert.equal(reports.length, 7);
    assert.ok(reports.every(r => r.schema_version === 2));
    const bursts = previewBursts(reports.map((payload, i) => ({ key: String(i), payload })));
    assert.equal(bursts.length, 4);
    assert.deepEqual([...new Set(bursts.map(r => r.provider))].sort(), ["antigravity", "claude", "codex"]);
    return { reports, checks: { first, unchanged, upload, largeUpload } };
  } finally {
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}

const reference = await trial(false);
const trials = [];
for (let i = 0; i < 5; i++) {
  const { reports, checks } = await trial(true);
  assert.deepEqual(reports, reference.reports);
  trials.push(checks);
}
console.log(process.platform, process.arch, "mean active resident MB and median ms over five checks");
for (const name of Object.keys(trials[0])) {
  const times = trials.map(t => t[name].ms).sort((a, b) => a - b);
  const mean = trials.reduce((sum, t) => sum + t[name].mb, 0) / trials.length;
  console.log(name, mean.toFixed(2), "MB", times[2].toFixed(1), "ms",
    trials.reduce((sum, t) => sum + t[name].samples, 0), "samples");
}
