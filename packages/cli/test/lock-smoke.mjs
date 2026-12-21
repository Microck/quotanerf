// Run after building the CLI on Linux or macOS.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import fixture from "./proxy.json" with { type: "json" };

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const name = `sync-${process.platform}-${process.arch}`;
const sync = ["sync", "--no-poll-agy", "--no-poll-omp", "--json"];
const disable = ["proxy", "disable"];

async function setup(t, mode) {
  const dir = await mkdtemp(join(dist, "smoke-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin.mjs");
  const helper = join(dir, name);
  const state = join(dir, "state.json");
  const config = join(dir, "config.json");
  const key = join(dir, "management");
  const scheduled = join(dir, "quotanerf-sync");
  await copyFile(join(dist, "bin.mjs"), bin);
  await writeFile(key, "synthetic-example");
  const run = args => new Promise(resolve => {
    execFile(process.execPath, [bin, ...args], {
      timeout: 13000, cwd: dir, env: { HOME: dir, PATH: dir, QUOTANERF_DATA_DIR: dir, QUOTANERF_CONFIG_DIR: dir },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
  let pops = 0;
  const server = createServer(async (req, res) => {
    if (req.url.endsWith("/credentials")) return res.end(JSON.stringify({ files: fixture.before }));
    const settings = req.url.endsWith("/usage");
    if (!settings) pops++;
    if (mode === "before" && settings || !settings && ["after", "conflict"].includes(mode)) {
      process.kill(Number(await readFile(join(dir, "pid"))), "SIGKILL");
      if (mode === "conflict") await writeFile(state, '{"other":true}');
    }
    res.end(JSON.stringify(settings ? fixture.usage : []));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  const enable = ["proxy", "enable", "--url", url, "--key-file", key];
  await writeFile(config, JSON.stringify({ version: 1, machine_id: "0123456789abcdef", plan_tiers: {},
    sharing_enabled: false, scheduler_installed: true, auto_updates: false, api_base_url: url,
    proxy: { url, key_file: key, retention_seconds: 900, lock_protocol: 1 } }));
  const script = async body => writeFile(helper, "#!/bin/sh\necho $$ > pid\n" + body, { mode: 0o700 });
  return { dir, helper, run, script, state, config, scheduled, enable, pops: () => pops };
}

for (const mode of ["missing", "non-executable"]) {
  test(mode + " helper", async t => {
    const s = await setup(t);
    if (mode === "non-executable") {
      await writeFile(s.helper, "");
      await chmod(s.helper, 0o600);
    }
    await writeFile(join(s.dir, "quota-antigravity.jsonl"), JSON.stringify(fixture.localQuota) + "\n");
    const result = await s.run(sync);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /native runner/i);
    assert.match(await readFile(s.state, "utf8"), /quota-antigravity/);
    assert.equal(s.pops(), 0);
    const refused = await s.run(s.enable);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /native runner/i);
    assert.equal((await s.run(disable)).code, 0);
    assert.equal(JSON.parse(await readFile(s.config)).proxy, undefined);
  });
}

test("replace scheduled runner with updates off only when asked", async t => {
  const s = await setup(t);
  await copyFile(join(dist, name), s.helper);
  await writeFile(s.scheduled, "old");
  const refused = await s.run(s.enable);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /--replace-runner/);
  assert.equal(await readFile(s.scheduled, "utf8"), "old");
  assert.equal((await s.run([...s.enable, "--replace-runner"])).code, 0);
  const refreshed = (await readFile(s.scheduled)).equals(await readFile(s.helper));
  assert.deepEqual({ refreshed, protocol: JSON.parse(await readFile(s.config)).proxy.lock_protocol },
    { refreshed: true, protocol: 1 });
});

for (const mode of ["before", "after", "conflict"]) {
  test("helper death " + mode, async t => {
    const s = await setup(t, mode);
    await writeFile(s.state, JSON.stringify({ version: 1, cursors: [], claude_watermarks: [], emitted_burst_keys: [],
      pending_anchors: [], pending_turns: [], pending_uploads: [],
      proxy: { checked_ms: Date.now(), success: {}, snapshots: {}, trailing: {}, preview: [] } }));
    await s.script('exec "' + join(dist, name) + '" "$@"');
    const result = await s.run(sync);
    assert.equal(s.pops(), mode === "before" ? 0 : 1);
    if (mode === "conflict") {
      assert.deepEqual(JSON.parse(await readFile(s.state)), { other: true });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /state.*changed/i);
    } else {
      assert.equal(result.code, 0, result.stderr);
      if (mode === "after") assert.ok(JSON.parse(await readFile(s.state)).proxy);
      else assert.match(result.stderr, /lock/i);
    }
  });
}

test("busy switches fail", async t => {
  const s = await setup(t);
  await s.script("printf 0");
  assert.deepEqual([(await s.run(s.enable)).code, (await s.run(disable)).code], [1, 1]);
});

test("stalled helper times out as busy", async t => {
  const s = await setup(t);
  await s.script("exec /bin/sleep 30");
  const start = Date.now();
  const result = await s.run(sync);
  assert.ok(Date.now() - start < 12000);
  assert.equal(JSON.parse(result.stdout).skipped, "busy");
  const pid = Number(await readFile(join(s.dir, "pid")));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("silent lock owner prevents drain", async t => {
  const s = await setup(t);
  await s.script("printf 1; while read -r line; do :; done");
  const result = await s.run(sync);
  assert.equal(s.pops(), 0);
  assert.match(result.stderr, /lock/i);
});

for (const action of ["disable", "enable", "upgrade"]) {
  for (const file of action === "upgrade" ? ["config"] : ["state", "config"]) {
    test(action + " preserves competing " + file, async t => {
      const s = await setup(t);
      if (action === "upgrade") {
        const config = JSON.parse(await readFile(s.config));
        delete config.proxy.lock_protocol;
        await writeFile(s.config, JSON.stringify(config));
      }
      // Enable and upgrade ping before copying. Switches also ping for state.
      const earlier = Number(action !== "disable") + Number(file === "config" && action !== "upgrade");
      await s.script(`printf 1
        ${"read -r line && printf 1\n".repeat(earlier)}
        read -r line && echo '{"other":true}' > ${file}.json
        ${action === "disable" ? "exit" : "printf 1; while read -r line; do printf 1; done"}`);
      const result = await s.run(action === "disable" ? disable : action === "enable" ? s.enable : sync);
      assert.equal(result.code, 1);
      assert.deepEqual(JSON.parse(await readFile(s[file])), { other: true });
      assert.match(result.stderr, /changed/i);
      assert.equal(s.pops(), 0);
    });
  }
}

for (const args of [sync, ["proxy", "status"], [...sync, "--replace-runner"]]) {
  test(args.join(" ") + " with a legacy runner and updates off", async t => {
    const s = await setup(t);
    await copyFile(join(dist, name), s.helper);
    await writeFile(s.scheduled, "old");
    const config = JSON.parse(await readFile(s.config));
    delete config.proxy.lock_protocol;
    await writeFile(s.config, JSON.stringify(config));
    const result = await s.run(args);
    const upgraded = args.includes("--replace-runner");
    // Status is read-only. Sync replaces the runner only when asked while updates are off.
    assert.equal(result.code, args === sync ? 1 : 0, result.stderr);
    if (args === sync) assert.match(result.stderr, /--replace-runner/);
    assert.equal(JSON.parse(await readFile(s.config)).proxy.lock_protocol, upgraded ? 1 : undefined);
    assert.equal((await readFile(s.scheduled)).equals(await readFile(s.helper)), upgraded);
    assert.equal(s.pops(), upgraded ? 1 : 0);
  });
}

for (const row of fixture.protocols) {
  test("CLI protocol " + JSON.stringify(row.config), async t => {
    const s = await setup(t);
    await copyFile(join(dist, name), s.helper);
    const config = JSON.parse(await readFile(s.config));
    delete config.proxy.lock_protocol;
    Object.assign(config.proxy, row.config);
    await writeFile(s.config, JSON.stringify(config));
    const result = await s.run(sync);
    assert.equal(s.pops(), row.supported ? 1 : 0);
    if (!row.supported) assert.match(result.stderr, /unsupported proxy lock protocol/i);
  });
}
