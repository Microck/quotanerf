import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  binKey,
  buildBurstsFromStream,
  toStreamBin,
  toStreamReading,
  type BurstInput,
  type PlanTier,
  type Provider,
  type StreamChains,
  type TelemetryPayloadV2,
  type TokenMinuteBin,
} from "@quotanerf/shared";
import { buildSettledBurstsWithCarryover } from "../src/burst-builder.ts";
import { createDefaultConfig, createEmptyState, readState, writeConfig, writeState, type CliState } from "../src/config.ts";
import { resolveCliPaths } from "../src/paths.ts";
import { buildReports, MAX_UNPLANNED_AGE_MS } from "../src/report-builder.ts";
import { previewBursts, scanLocalProviders } from "../src/scanner.ts";
import type { QuotaSnapshotEvent, TokenTurnEvent } from "../src/parsers/types.ts";

const MACHINE = "a1b2c3d4-e5f6-4789-abcd-ef0123456789";
const MINUTE = 60_000;

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

/**
 * Made-up logs: readings at :30 of a minute, turns at :10 of minutes without a reading,
 * plan and reset changes, idle gaps over 3h, rolling decay, saturation and a second model.
 */
function syntheticLogs(provider: Provider, seed: number) {
  const random = rng(seed);
  const start = Date.UTC(2026, 11, 10, 8, 0, 0);
  const turns: Array<TokenTurnEvent> = [];
  const quotas: Array<QuotaSnapshotEvent> = [];
  const plans: ReadonlyArray<PlanTier> = provider === "codex" ? ["pro_100", "pro_200"] : ["claude_max_100", "claude_max_200"];
  let minute = start / MINUTE;
  let used5 = 5;
  let used7 = 10;
  let reset5 = start + 5 * 3_600_000;
  const reset7 = start + 7 * 86_400_000;
  for (let step = 0; step < 220; step++) {
    const gap = random() < 0.04 ? 200 + Math.floor(random() * 60) : 2 + Math.floor(random() * 20);
    for (let m = minute + 1; m < minute + gap; m++) {
      if (random() > 0.35) continue;
      const haiku = random() < 0.2;
      turns.push({
        provider,
        timestamp_ms: m * MINUTE + 10_000,
        timestamp_iso: iso(m * MINUTE + 10_000),
        model: provider === "codex" ? (haiku ? "gpt-5.4-mini" : "gpt-5.3-codex") : (haiku ? "claude-haiku-4-5" : "claude-sonnet-4-6"),
        reasoning_effort: haiku ? "low" : "high",
        cli_version: "2.1.312",
        input_tokens: Math.floor(random() * 50_000),
        cached_tokens: Math.floor(random() * 400_000),
        cache_write_tokens: provider === "claude" ? Math.floor(random() * 20_000) : 0,
        output_tokens: Math.floor(random() * 8_000),
        reasoning_tokens: provider === "codex" ? Math.floor(random() * 3_000) : 0,
        turns: 1 + Math.floor(random() * 3),
      });
    }
    minute += gap;
    const ts = minute * MINUTE + 30_000;
    if (ts > reset5) {
      reset5 += 5 * 3_600_000 * Math.ceil((ts - reset5) / (5 * 3_600_000));
      used5 = Math.floor(random() * 3);
    } else if (random() < 0.08) {
      used5 = Math.max(0, used5 - 1);
    } else {
      used5 = Math.min(100, used5 + Math.floor(random() * 5));
    }
    used7 = Math.min(100, used7 + (random() < 0.5 ? 1 : 0));
    const plan = step === 150 ? undefined : plans[step < 110 ? 0 : 1];
    // Codex sometimes rounds the same reset to the next second.
    const jitter = provider === "codex" && random() < 0.2 ? 1_000 : 0;
    for (const [window_type, used, reset] of [["5h", used5, reset5 + jitter], ["7d", used7, reset7]] as const) {
      quotas.push({
        provider, timestamp_ms: ts, timestamp_iso: iso(ts), window_type, used_percent: used,
        resets_at_iso: iso(reset), detected_plan_tier: plan,
      });
    }
  }
  return { turns, quotas, endMs: minute * MINUTE };
}

/** Mirrors the server: bins replace by key, restart drops the chain, chains continue per upload. */
function serverReplay(provider: Provider, reports: ReadonlyArray<TelemetryPayloadV2>) {
  const bins = new Map<string, TokenMinuteBin>();
  let chains: StreamChains | undefined;
  const bursts: Array<BurstInput> = [];
  for (const report of reports) {
    if (report.restart === true) chains = undefined;
    for (const bin of report.bins) bins.set(binKey(bin), bin);
    const built = buildBurstsFromStream({
      provider, machineId: MACHINE, readings: report.readings.map(toStreamReading), bins: [...bins.values()].map(toStreamBin), chains,
    });
    chains = built.chains;
    bursts.push(...built.bursts.map(b => b.payload));
  }
  return bursts;
}

/** The v1 fields that make a burst, with v1's optional cache write count normalized. */
function comparable(bursts: ReadonlyArray<BurstInput>) {
  return bursts.map(({ machine_id: _machine, schema_version: _version, ...b }: BurstInput & { schema_version?: number }) => ({ ...b, delta_cache_write_tokens: b.delta_cache_write_tokens ?? 0 }))
    .sort((a, b) => (a.window_type + a.start_ts + a.end_ts).localeCompare(b.window_type + b.start_ts + b.end_ts));
}

function v1Incremental(provider: Provider, turns: ReadonlyArray<TokenTurnEvent>, quotas: ReadonlyArray<QuotaSnapshotEvent>, syncs: ReadonlyArray<number>) {
  let anchors: ReadonlyArray<QuotaSnapshotEvent> = [];
  let pending: ReadonlyArray<TokenTurnEvent> = [];
  const emitted = new Set<string>();
  const bursts: Array<BurstInput> = [];
  let previous = 0;
  for (const sync of syncs) {
    const result = buildSettledBurstsWithCarryover({
      provider, machineId: MACHINE, emittedKeys: emitted,
      turns: [...pending, ...turns.filter(t => t.timestamp_ms > previous && t.timestamp_ms <= sync)],
      quotas: [...anchors, ...quotas.filter(q => q.timestamp_ms > previous && q.timestamp_ms <= sync)],
    });
    for (const b of result.bursts) {
      emitted.add(b.key);
      bursts.push(b.payload);
    }
    anchors = result.nextAnchors;
    pending = result.remainingTurns;
    previous = sync;
  }
  return { bursts, anchors, pending, previous };
}

function v2Incremental(
  provider: Provider,
  turns: ReadonlyArray<TokenTurnEvent>,
  quotas: ReadonlyArray<QuotaSnapshotEvent>,
  syncs: ReadonlyArray<number>,
  carry: { anchors: ReadonlyArray<QuotaSnapshotEvent>; pending: ReadonlyArray<TokenTurnEvent>; previous: number },
) {
  let heldQuotas = carry.anchors;
  let heldTurns = carry.pending;
  let previous = carry.previous;
  let streaming = false;
  const reports: Array<TelemetryPayloadV2> = [];
  for (const sync of syncs) {
    const built = buildReports({
      provider, machineId: MACHINE, nowMs: sync, streaming,
      turns: [...heldTurns, ...turns.filter(t => t.timestamp_ms > previous && t.timestamp_ms <= sync)],
      quotas: [...heldQuotas, ...quotas.filter(q => q.timestamp_ms > previous && q.timestamp_ms <= sync)],
    });
    streaming ||= built.reports.length > 0;
    reports.push(...built.reports.map(r => r.payload));
    heldQuotas = built.heldQuotas;
    heldTurns = built.heldTurns;
    previous = sync;
  }
  return reports;
}

describe("Schema v2 equivalence with v1 client bursts", () => {
  for (const provider of ["claude", "codex"] as const) {
    it(`server-built bursts match v1 client bursts for the same ${provider} logs`, () => {
      const { turns, quotas, endMs } = syntheticLogs(provider, provider === "claude" ? 11 : 29);
      const v1 = buildSettledBurstsWithCarryover({ provider, machineId: MACHINE, turns, quotas }).bursts.map(b => b.payload);
      expect(v1.length).toBeGreaterThan(40);
      expect(v1.some(b => b.model === "mixed")).toBe(true);
      expect(new Set(v1.map(b => b.plan_tier)).size).toBe(2);

      const flush = endMs + 10 * MINUTE;
      const oneShot = buildReports({ provider, machineId: MACHINE, turns, quotas, nowMs: flush, streaming: false });
      expect(oneShot.heldTurns).toEqual([]);
      expect(comparable(serverReplay(provider, oneShot.reports.map(r => r.payload)))).toEqual(comparable(v1));

      // 15-minute syncs. Hold-back delays recent minutes but never changes the result.
      const syncs = Array.from({ length: Math.ceil((flush - quotas[0]!.timestamp_ms) / (15 * MINUTE)) },
        (_, i) => quotas[0]!.timestamp_ms - MINUTE + i * 15 * MINUTE).concat(flush);
      const incremental = v2Incremental(provider, turns, quotas, syncs, { anchors: [], pending: [], previous: 0 });
      expect(incremental.filter(r => r.restart === true)).toHaveLength(1);
      expect(comparable(serverReplay(provider, incremental))).toEqual(comparable(v1));
      expect(comparable(v1Incremental(provider, turns, quotas, syncs).bursts)).toEqual(comparable(v1));

      // Switch from v1 to v2 halfway: v2 continues from v1's carryover without gaps or double counting.
      const half = syncs[Math.floor(syncs.length / 2)]!;
      const before = v1Incremental(provider, turns, quotas, syncs.filter(s => s <= half));
      const after = v2Incremental(provider, turns, quotas, syncs.filter(s => s > half), before);
      expect(after[0]?.restart).toBe(true);
      expect(comparable([...before.bursts, ...serverReplay(provider, after)])).toEqual(comparable(v1));
    });
  }
});

const tempDirs: Array<string> = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function freshHome() {
  const homeDir = await mkdtemp(path.join(tmpdir(), "quotanerf-v2-test-"));
  tempDirs.push(homeDir);
  const paths = resolveCliPaths({
    homeDir,
    configDir: path.join(homeDir, ".config", "quotanerf"),
    dataDir: path.join(homeDir, ".local", "share", "quotanerf"),
    codexHome: path.join(homeDir, ".codex"),
    claudeConfigDir: path.join(homeDir, ".claude"),
    antigravityHome: path.join(homeDir, ".gemini", "antigravity-cli"),
    piAgentDir: path.join(homeDir, ".pi", "agent"),
  });
  await writeConfig(paths, { ...createDefaultConfig("http://127.0.0.1:9"), machine_id: MACHINE });
  return paths;
}

const T0 = Date.UTC(2026, 11, 15, 14, 0, 30);
const anchor = (ms: number, used: number) => ({
  provider: "codex" as const, timestamp_ms: ms, timestamp_iso: iso(ms), window_type: "5h" as const, used_percent: used,
  resets_at_iso: "2026-12-15T18:00:00Z", detected_plan_tier: "pro_100" as const, model: "gpt-5.3-codex", cli_version: "0.130.0",
});
const turn = (ms: number, input: number) => ({
  provider: "codex" as const, timestamp_ms: ms, timestamp_iso: iso(ms), model: "gpt-5.3-codex", reasoning_effort: "high" as const,
  cli_version: "0.130.0", input_tokens: input, cached_tokens: 0, cache_write_tokens: 0, output_tokens: 100, reasoning_tokens: 0, turns: 1,
});
const v1Burst = {
  key: "codex:5h:legacy", payload: {
    bucket_utc: "2026-12-15T13:00:00Z",
    schema_version: 1 as const, provider: "codex" as const, machine_id: MACHINE, plan_tier: "pro_100" as const, model: "gpt-5.3-codex",
    reasoning_effort: "high" as const, cli_version: "0.130.0", window_type: "5h" as const, start_ts: "2026-12-15T13:00:30Z", end_ts: "2026-12-15T13:30:30Z",
    delta_pct: 4, delta_input_tokens: 1000, delta_cached_tokens: 0, delta_cache_write_tokens: 0, delta_output_tokens: 10, delta_reasoning_tokens: 0,
    turns: 2, window_resets_at_bucket: "2026-12-15T18:00:00Z",
  },
};

describe("Collector state migration to schema v2", () => {
  it("continues a v1 collector's anchors and unconsumed turns without loss or double counting", async () => {
    const paths = await freshHome();
    // State written by a v1 collector: an anchor at 10%, two unconsumed turns, one queued burst.
    const v1State: CliState = {
      ...createEmptyState(),
      emitted_burst_keys: ["codex:5h:legacy"],
      pending_anchors: [anchor(T0, 10)],
      pending_turns: [turn(T0 + 5 * MINUTE, 3000), turn(T0 + 9 * MINUTE, 2000)],
      pending_uploads: [v1Burst],
    };
    await writeState(paths, v1State);

    const preview = await scanLocalProviders({ paths, providers: ["codex"], dryRun: true, nowMs: T0 + 60 * MINUTE });
    expect(await readState(paths)).toEqual(v1State);
    const first = await scanLocalProviders({ paths, providers: ["codex"], nowMs: T0 + 60 * MINUTE });
    expect(preview.state.pending_uploads).toEqual([v1Burst]);
    expect(preview.state.pending_reports).toEqual(first.state.pending_reports);
    expect(first.reports).toHaveLength(1);
    const report = first.reports[0]!.payload;
    expect(report).toMatchObject({ schema_version: 2, provider: "codex", machine_id: MACHINE, restart: true });
    expect(report.schema_version === 2 && report.readings).toEqual([
      { ts: "2026-12-15T14:00:30Z", window_type: "5h", used_pct: 10, resets_at: "2026-12-15T18:00:00Z", plan_tier: "pro_100" },
    ]);
    expect(report.schema_version === 2 && report.bins.map(b => [b.minute_utc, b.input_tokens])).toEqual([
      ["2026-12-15T14:05:00Z", 3000], ["2026-12-15T14:09:00Z", 2000],
    ]);
    const state = await readState(paths);
    expect(state.pending_anchors).toEqual([]);
    expect(state.pending_turns).toEqual([]);
    expect(state.pending_uploads).toEqual([v1Burst]);
    expect(state.emitted_burst_keys).toEqual(["codex:5h:legacy"]);
    expect(state.pending_reports?.map(r => r.key)).toEqual([first.reports[0]!.key]);
    expect(state.v2_streams).toEqual(["codex"]);

    // The next reading closes the interval that the v1 anchor opened, with both v1 turns.
    await writeState(paths, { ...state, pending_anchors: [anchor(T0 + 12 * MINUTE, 15)] });
    const second = await scanLocalProviders({ paths, providers: ["codex"], nowMs: T0 + 60 * MINUTE });
    expect(second.reports[0]?.payload).not.toHaveProperty("restart");
    const bursts = previewBursts([...first.reports, ...second.reports]);
    expect(bursts).toHaveLength(1);
    expect(bursts[0]).toMatchObject({ delta_pct: 5, delta_input_tokens: 5000, turns: 2, start_ts: "2026-12-15T14:00:30Z", end_ts: "2026-12-15T14:12:30Z" });

    // A rescan with nothing new adds nothing, so nothing is counted twice.
    const third = await scanLocalProviders({ paths, providers: ["codex"], nowMs: T0 + 60 * MINUTE });
    expect(third.reports).toEqual([]);
  });

  it("restarts the server chain after an older collector dropped the v2 fields", async () => {
    const paths = await freshHome();
    await writeState(paths, { ...createEmptyState(), pending_anchors: [anchor(T0, 10)] });
    await scanLocalProviders({ paths, providers: ["codex"], nowMs: T0 + 60 * MINUTE });
    const { pending_reports: _reports, v2_streams: _streams, ...downgraded } = await readState(paths);
    await writeState(paths, { ...downgraded, pending_anchors: [anchor(T0 + 12 * MINUTE, 15)] });
    const after = await scanLocalProviders({ paths, providers: ["codex"], nowMs: T0 + 60 * MINUTE });
    expect(after.reports[0]?.payload).toMatchObject({ restart: true });
  });

  it("holds back the latest minute, and unplanned data until a plan is known", async () => {
    const paths = await freshHome();
    const { detected_plan_tier: _plan, ...unplanned } = anchor(T0, 10);
    await writeState(paths, { ...createEmptyState(), pending_anchors: [unplanned], pending_turns: [turn(T0 + 2 * MINUTE, 100)] });
    const gated = await scanLocalProviders({ paths, providers: ["codex"], nowMs: T0 + 60 * MINUTE });
    expect(gated.reports).toEqual([]);
    expect(gated.state.pending_anchors).toHaveLength(1);
    expect(gated.state.pending_turns).toHaveLength(1);

    // A planned reading in the current minute is still held back; it goes out a minute later.
    await writeState(paths, { ...gated.state, pending_anchors: [...gated.state.pending_anchors, anchor(T0 + 30 * MINUTE, 12)] });
    const held = await scanLocalProviders({ paths, providers: ["codex"], nowMs: T0 + 30 * MINUTE + 10_000 });
    expect(held.reports).toEqual([]);
    const sent = await scanLocalProviders({ paths, providers: ["codex"], nowMs: T0 + 32 * MINUTE });
    expect(sent.reports).toHaveLength(1);
    const payload = sent.reports[0]!.payload;
    expect(payload.schema_version === 2 && payload.readings.map(r => [r.used_pct, r.plan_tier])).toEqual([[10, null], [12, "pro_100"]]);
    expect(sent.state.pending_anchors).toEqual([]);
    expect(sent.state.pending_turns).toEqual([]);
  });

  it("keeps at most 48 hours of unplanned data", async () => {
    const paths = await freshHome();
    const { detected_plan_tier: _plan, ...unplanned } = anchor(T0, 10);
    const late = turn(T0 + MAX_UNPLANNED_AGE_MS + MINUTE, 100);
    await writeState(paths, { ...createEmptyState(), pending_anchors: [unplanned], pending_turns: [turn(T0 + MINUTE, 100), late] });
    const result = await scanLocalProviders({ paths, providers: ["codex"], nowMs: T0 + MAX_UNPLANNED_AGE_MS + 10 * MINUTE });
    expect(result.reports).toEqual([]);
    expect(result.state.pending_anchors).toEqual([]);
    expect(result.state.pending_turns).toEqual([late]);
  });
});

it("partitions simultaneous readings and identical bins before deduplication", () => {
  const { turns, quotas, endMs } = syntheticLogs("codex", 4);
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const { reports } = buildReports({
    provider: "codex", machineId: MACHINE, streaming: true, nowMs: endMs,
    turns: [{ ...turns[0]!, account_tag: a }, { ...turns[0]!, account_tag: b }, turns[0]!],
    quotas: [{ ...quotas[0]!, account_tag: a }, { ...quotas[0]!, account_tag: b }, quotas[0]!],
  });
  expect(reports.map(r => r.payload.account_tag)).toEqual([undefined, a, b]);
  for (const { payload } of reports) {
    expect(payload.readings).toHaveLength(1);
    expect(payload.bins).toHaveLength(1);
    expect(payload.bins[0]?.input_tokens).toBe(turns[0]?.input_tokens);
  }
  expect(previewBursts(reports)).toEqual([]);
});
