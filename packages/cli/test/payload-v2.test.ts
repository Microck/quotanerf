import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { splitIngestBatches, validateTelemetryReport } from "../src/client.ts";
import { runCli } from "../src/commands.ts";
import {
  boundPendingQueues,
  createDefaultConfig,
  createEmptyState,
  MAX_PENDING_QUEUE_SIZE,
  readConfig,
  readState,
  writeConfig,
  writeState,
  type CliState,
} from "../src/config.ts";
import { resolveCliPaths } from "../src/paths.ts";
import {
  buildReports,
  CLIENT_MAX_REPORT_BINS,
  CLIENT_MAX_REPORT_READINGS,
  MAX_EMITTED_BIN_AGE_MS,
  MAX_EMITTED_BINS,
  MAX_INGEST_BATCH_BYTES,
  MAX_UNPLANNED_AGE_MS,
} from "../src/report-builder.ts";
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

  it("drops held Antigravity data from before an account switch", async () => {
    const paths = await freshHome();
    const switched = T0 + 5 * MINUTE;
    await mkdir(path.dirname(paths.antigravityQuotaFile), { recursive: true });
    await writeFile(path.join(path.dirname(paths.antigravityQuotaFile), "agy-logins.json"), JSON.stringify({
      standalone: false, managed: true, weekly_reset: "2026-12-24T09:30:00Z", standalone_since_ms: -1, managed_since_ms: switched,
    }));
    const { detected_plan_tier: _plan, ...unplanned } = anchor(T0, 10);
    const reading = { ...unplanned, provider: "antigravity" as const };
    const held = { ...turn(T0 + 2 * MINUTE, 100), provider: "antigravity" as const };
    const next = { ...turn(T0 + 7 * MINUTE, 30), provider: "antigravity" as const };
    const codexTurn = turn(T0 + 2 * MINUTE, 100);
    await writeState(paths, { ...createEmptyState(), pending_anchors: [reading], pending_turns: [held, next, codexTurn] });
    const { state } = await scanLocalProviders({ paths, providers: ["antigravity"], nowMs: T0 + 60 * MINUTE });
    expect(state.pending_anchors).toEqual([]);
    expect(state.pending_turns).toEqual([codexTurn, next]);
  });

  it("emits cumulative minute totals for late turns with bounded carryover", async () => {
    const paths = await freshHome();
    await writeState(paths, {
      ...createEmptyState(),
      pending_anchors: [anchor(T0, 10)],
      pending_turns: [turn(T0 + MINUTE + 5_000, 1_000)],
    });
    const first = await scanLocalProviders({ paths, providers: ["codex"], nowMs: T0 + 10 * MINUTE });
    expect(first.reports).toHaveLength(1);
    const firstBin = first.reports[0]!.payload.schema_version === 2 ? first.reports[0]!.payload.bins[0] : undefined;
    expect(firstBin?.input_tokens).toBe(1_000);
    expect(firstBin?.turns).toBe(1);

    // Late turn arrives for the already-emitted minute; next report must send the cumulative total.
    await writeState(paths, {
      ...(await readState(paths)),
      pending_turns: [turn(T0 + MINUTE + 25_000, 2_500)],
    });
    const second = await scanLocalProviders({ paths, providers: ["codex"], nowMs: T0 + 12 * MINUTE });
    expect(second.reports).toHaveLength(1);
    const secondBin = second.reports[0]!.payload.schema_version === 2 ? second.reports[0]!.payload.bins[0] : undefined;
    expect(secondBin?.input_tokens).toBe(3_500);
    expect(secondBin?.turns).toBe(2);

    // Carryover is bounded by age (4h) and count (500).
    const manyTurns = Array.from({ length: MAX_EMITTED_BINS + 40 }, (_, i) => turn(T0 + i * MINUTE + 1_000, 100));
    const built = buildReports({
      provider: "codex",
      machineId: MACHINE,
      turns: manyTurns,
      quotas: [anchor(T0, 10)],
      nowMs: T0 + (MAX_EMITTED_BINS + 50) * MINUTE,
      streaming: true,
    });
    expect(built.emittedBins.length).toBeLessThanOrEqual(MAX_EMITTED_BINS);
    const aged = buildReports({
      provider: "codex",
      machineId: MACHINE,
      turns: [],
      quotas: [],
      nowMs: T0 + (MAX_EMITTED_BINS + 50) * MINUTE + MAX_EMITTED_BIN_AGE_MS + MINUTE,
      streaming: true,
      priorBins: built.emittedBins,
    });
    expect(aged.emittedBins).toEqual([]);
  });

  it("enforces shared limits (100 readings, 500 bins, 32 entries, 512KiB) and consistent validation", () => {
    const quotas = Array.from({ length: 145 }, (_, i) => anchor(T0 + i * MINUTE, 10 + (i % 50)));
    const turns = Array.from({ length: 560 }, (_, i) => turn(T0 + i * MINUTE + 10_000, 500));
    const built = buildReports({
      provider: "codex",
      machineId: MACHINE,
      turns,
      quotas,
      nowMs: T0 + 700 * MINUTE,
      streaming: false,
    });
    expect(built.reports.length).toBeGreaterThanOrEqual(2);
    for (const entry of built.reports) {
      expect(entry.payload.readings.length).toBeLessThanOrEqual(CLIENT_MAX_REPORT_READINGS);
      expect(entry.payload.bins.length).toBeLessThanOrEqual(CLIENT_MAX_REPORT_BINS);
      expect(validateTelemetryReport(entry.payload)).toBeUndefined();
    }

    // Batch splitting across multiple v2 reports enforces <=100 readings, <=500 bins, <=32 entries, <=512KiB.
    const reportWith60Readings = buildReports({
      provider: "codex",
      machineId: MACHINE,
      turns: [],
      quotas: Array.from({ length: 60 }, (_, i) => anchor(T0 + i * MINUTE, 10 + (i % 40))),
      nowMs: T0 + 200 * MINUTE,
      streaming: true,
    }).reports[0]!.payload;
    const batches = splitIngestBatches([reportWith60Readings, reportWith60Readings]);
    expect(batches).toHaveLength(2);
    for (const batch of batches) {
      const totalReadings = batch.payloads.reduce((sum, p) => sum + (p.schema_version === 2 ? p.readings.length : 0), 0);
      const totalBins = batch.payloads.reduce((sum, p) => sum + (p.schema_version === 2 ? p.bins.length : 0), 0);
      expect(batch.payloads.length).toBeLessThanOrEqual(32);
      expect(totalReadings).toBeLessThanOrEqual(CLIENT_MAX_REPORT_READINGS);
      expect(totalBins).toBeLessThanOrEqual(CLIENT_MAX_REPORT_BINS);
      expect(Buffer.byteLength(batch.bodyJson, "utf8")).toBeLessThanOrEqual(MAX_INGEST_BATCH_BYTES);
    }

    // Validation rejects >100 readings on a single v2 report.
    const oversized: TelemetryPayloadV2 = {
      schema_version: 2,
      provider: "codex",
      machine_id: MACHINE,
      readings: Array.from({ length: 101 }, (_, i) => ({
        ts: iso(T0 + i * MINUTE),
        window_type: "5h",
        used_pct: 10 + (i % 50),
        resets_at: "2026-12-15T18:00:00Z",
        plan_tier: "pro_100",
      })),
      bins: [],
    };
    expect(validateTelemetryReport(oversized)).toBeDefined();
  });

  it("bounds pending queues and restarts server chains when older v2 reports are dropped", () => {
    const reports = Array.from({ length: MAX_PENDING_QUEUE_SIZE + 5 }, (_, i) => ({
      key: `v2:codex:${i}`,
      payload: {
        schema_version: 2 as const,
        provider: "codex" as const,
        machine_id: MACHINE,
        readings: [{ ts: iso(T0 + i * MINUTE), window_type: "5h" as const, used_pct: 10, resets_at: "2026-12-15T18:00:00Z", plan_tier: "pro_100" as const }],
        bins: [],
      },
    }));
    const bounded = boundPendingQueues([v1Burst], reports, ["codex"]);
    expect(bounded.pendingUploads).toHaveLength(0);
    expect(bounded.pendingReports).toHaveLength(MAX_PENDING_QUEUE_SIZE);
    expect(bounded.pendingReports[0]?.payload.restart).toBe(true);
    expect(bounded.v2Streams).toEqual(["codex"]);
  });

  it("never uploads paused v1/v2/late-discovered/proxy activity on resume, restarts chains, keeps offline stats, and prints first-activation notice", async () => {
    const paths = await freshHome();
    const out: Array<string> = [];
    const io = {
      isTty: false,
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => out.push(line),
      readStdin: async () => "",
    };
    const codexDir = path.join(paths.codexSessionsDir, "2026", "12", "15");
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      path.join(codexDir, "rollout-before.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-12-15T14:00:00Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 10_000, cached_input_tokens: 0, output_tokens: 1_000, reasoning_output_tokens: 0 } },
            rate_limits: { plan_type: "pro", primary: { used_percent: 10, window_minutes: 300, resets_at: 1797361200 } },
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-15T14:05:00Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 20_000, cached_input_tokens: 0, output_tokens: 2_000, reasoning_output_tokens: 0 } },
            rate_limits: { plan_type: "pro", primary: { used_percent: 16, window_minutes: 300, resets_at: 1797361200 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // 1. First activation prints notice and preserves existing history for upload.
    await runCli(["share", "enable", "--skip-scheduler"], { paths, io });
    expect(out.join("\n")).toContain("Existing local usage history will be included on the next sync.");
    const firstScan = await scanLocalProviders({ paths, providers: ["codex"] });
    expect(firstScan.reports).toHaveLength(1);
    expect(firstScan.state.v2_streams).toEqual(["codex"]);

    // 2. Explicit share disable clears queues, sets share_paused, and retains offline stats.
    await writeState(paths, { ...(await readState(paths)), pending_uploads: [v1Burst] });
    await writeConfig(paths, {
      ...(await readConfig(paths)),
      proxy: { url: "http://127.0.0.1:8317/v8/management", key_file: "/tmp/key", retention_seconds: 900, enabled_at: 1_000 },
    });
    await runCli(["share", "disable"], { paths, io });
    const pausedConfig = await readConfig(paths);
    const pausedState = await readState(paths);
    expect(pausedConfig.sharing_enabled).toBe(false);
    expect(pausedConfig.share_paused).toBe(true);
    expect(pausedState.pending_uploads).toEqual([]);
    expect(pausedState.pending_reports).toEqual([]);
    expect(pausedState.v2_streams).toEqual([]);
    expect(pausedState.share_since_ms).toBeTypeOf("number");

    // Offline stats still see the full local history while sharing is disabled.
    const statsOut: Array<string> = [];
    await runCli(["stats", "--json", "--provider", "codex"], {
      paths,
      io: { isTty: false, stdout: (s) => statsOut.push(s), stderr: () => {}, readStdin: async () => "" },
    });
    const statsJson = JSON.parse(statsOut.join("\n"));
    expect(statsJson.stats).toHaveLength(1);
    expect(statsJson.stats[0].burst_count).toBe(1);

    // 3. Activity written while paused (even in a log discovered later) must never be uploaded on resume.
    const pausedTs = Date.now() - 1_000;
    const pausedIso = iso(pausedTs);
    await writeFile(
      path.join(codexDir, "rollout-paused-discovered-later.jsonl"),
      JSON.stringify({
        timestamp: pausedIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 99_000, cached_input_tokens: 0, output_tokens: 9_000, reasoning_output_tokens: 0 } },
          rate_limits: { plan_type: "pro", primary: { used_percent: 25, window_minutes: 300, resets_at: Math.floor(pausedTs / 1000) + 18_000 } },
        },
      }) + "\n",
      "utf8",
    );

    // Resume sharing: advances share_since_ms & proxy.enabled_at, clears share_paused.
    await new Promise((r) => setTimeout(r, 10));
    await runCli(["share", "enable", "--skip-scheduler"], { paths, io });
    const resumedConfig = await readConfig(paths);
    expect(resumedConfig.sharing_enabled).toBe(true);
    expect(resumedConfig.share_paused).toBeUndefined();
    expect(resumedConfig.proxy?.enabled_at).toBeGreaterThan(pausedTs);

    // Drop proxy from config to test local codex scan after resume.
    const { proxy: _proxy, ...localOnlyConfig } = resumedConfig;
    await writeConfig(paths, localOnlyConfig);

    // Scanning now must ignore the paused log discovered after resume, and restart chains for new post-resume logs.
    const afterResumeMs = Date.now() + 5 * MINUTE;
    const postTs = Date.now() + 60_000;
    await writeFile(
      path.join(codexDir, "rollout-after-resume.jsonl"),
      JSON.stringify({
        timestamp: iso(postTs),
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 5_000, cached_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 0 } },
          rate_limits: { plan_type: "pro", primary: { used_percent: 30, window_minutes: 300, resets_at: Math.floor(postTs / 1000) + 18_000 } },
        },
      }) + "\n",
      "utf8",
    );

    const resumedScan = await scanLocalProviders({ paths, providers: ["codex"], nowMs: afterResumeMs });
    expect(resumedScan.reports).toHaveLength(1);
    const payload = resumedScan.reports[0]!.payload;
    expect(payload).toMatchObject({ schema_version: 2, provider: "codex", restart: true });
    expect(payload.schema_version === 2 && payload.readings.map(r => r.used_pct)).toEqual([30]);
    expect(payload.schema_version === 2 && payload.bins.map(b => b.input_tokens)).toEqual([5_000]);
  });

  it("places restart on the first reading-bearing chunk past 500 bins, MAX-merges previewBursts, and restarts chains after dropping invalid reports", async () => {
    const start = Date.parse("2026-12-15T00:00:00Z");
    const turns: Array<TokenTurnEvent> = Array.from({ length: CLIENT_MAX_REPORT_BINS + 5 }, (_, i) => ({
      provider: "codex",
      timestamp_ms: start + i * MINUTE,
      timestamp_iso: iso(start + i * MINUTE),
      model: "gpt-5.3-codex",
      reasoning_effort: "medium",
      cli_version: "0.173.0",
      input_tokens: 1_000,
      cached_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 100,
      reasoning_tokens: 0,
      turns: 1,
    }));
    const readingMs = start + (CLIENT_MAX_REPORT_BINS + 10) * MINUTE;
    const quotas: Array<QuotaSnapshotEvent> = [{
      provider: "codex",
      detected_plan_tier: "pro_200",
      timestamp_ms: readingMs,
      timestamp_iso: iso(readingMs),
      window_type: "5h",
      used_percent: 10,
      resets_at_iso: iso(readingMs + 5 * 60 * MINUTE),
      cli_version: "0.173.0",
    }];
    const built = buildReports({
      provider: "codex",
      planTier: "pro_200",
      machineId: MACHINE,
      turns,
      quotas,
      nowMs: readingMs + 10 * MINUTE,
      streaming: false,
    });
    expect(built.reports.length).toBeGreaterThanOrEqual(2);
    expect(built.reports[0]!.payload.readings).toHaveLength(0);
    expect(built.reports[0]!.payload.restart).toBeUndefined();
    expect(built.reports[1]!.payload.readings).toHaveLength(1);
    expect(built.reports[1]!.payload.restart).toBe(true);

    // previewBursts MAX-merges duplicate bins and splits chains on restart: true.
    const resets = "2026-12-15T19:00:00Z";
    const r0 = { ts: "2026-12-15T14:00:00Z", window_type: "5h" as const, used_pct: 10, resets_at: resets, plan_tier: "pro_200" as const };
    const r1 = { ts: "2026-12-15T14:05:00Z", window_type: "5h" as const, used_pct: 15, resets_at: resets, plan_tier: "pro_200" as const };
    const r2 = { ts: "2026-12-15T14:10:00Z", window_type: "5h" as const, used_pct: 22, resets_at: resets, plan_tier: "pro_200" as const };
    const binLow = {
      minute_utc: "2026-12-15T14:03:00Z",
      model: "gpt-5.3-codex",
      reasoning_effort: "high" as const,
      cli_version: "0.173.0",
      input_tokens: 10_000,
      cached_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 1_000,
      reasoning_tokens: 0,
      turns: 1,
    };
    const binHigh = { ...binLow, input_tokens: 25_000, output_tokens: 2_500, turns: 3 };
    const preview = previewBursts([
      { key: "k1", payload: { schema_version: 2, provider: "codex", machine_id: MACHINE, readings: [r0], bins: [binLow] } },
      { key: "k2", payload: { schema_version: 2, provider: "codex", machine_id: MACHINE, readings: [r1], bins: [binHigh] } },
      { key: "k3", payload: { schema_version: 2, provider: "codex", machine_id: MACHINE, restart: true, readings: [r2], bins: [] } },
    ]);
    expect(preview).toHaveLength(1);
    expect(preview[0]).toMatchObject({ delta_pct: 5, delta_input_tokens: 25_000, delta_output_tokens: 2_500, turns: 3 });

    // Dropping an invalid queued v2 report removes the provider from v2_streams when no valid reading report remains.
    const paths = await freshHome();
    await writeConfig(paths, { ...createDefaultConfig(), sharing_enabled: true });
    const badReport = {
      schema_version: 2 as const,
      provider: "codex" as const,
      machine_id: "not-a-uuid",
      readings: [r0],
      bins: [],
    };
    await writeState(paths, {
      ...createEmptyState(),
      v2_streams: ["codex"],
      pending_reports: [{ key: "bad", payload: badReport }],
    });
    const out: Array<string> = [];
    await runCli(["sync", "--no-poll-agy", "--no-poll-omp", "--json"], {
      paths,
      io: { isTty: false, stdout: (s) => out.push(s), stderr: () => {}, readStdin: async () => "" },
    });
    const after = await readState(paths);
    expect(after.pending_reports).toEqual([]);
    expect(after.v2_streams).toEqual([]);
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

describe("Account stream client isolation and tag carryover", () => {
  it("carries Codex account_tag across rate_limits-free turns, keeps non-Codex turns tagged without simultaneous readings, isolates emitted_bins per tag, and keeps v2_streams untagged-only", async () => {
    const paths = await freshHome();
    const tagA = "a".repeat(64);
    const weeklyResetMs = Date.parse("2026-12-22T17:20:00Z");

    // 1. Codex rollout: first line has 7d reset + creator_user_id, resumed line has info only (no rate_limits).
    const codexDir = path.join(paths.codexSessionsDir, "2026", "12", "15");
    await mkdir(codexDir, { recursive: true });
    const rollout = path.join(codexDir, "rollout-carry.jsonl");
    await writeFile(
      rollout,
      [
        JSON.stringify({ timestamp: "2026-12-15T14:00:00Z", type: "session_meta", payload: { cli_version: "0.173.0", creator_user_id: "user-CarryTest0001" } }),
        JSON.stringify({
          timestamp: "2026-12-15T14:01:00Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 1_000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 } },
            rate_limits: {
              plan_type: "pro",
              primary: { used_percent: 10, window_minutes: 300, resets_at: 1797361200 },
              secondary: { used_percent: 3, window_minutes: 10080, resets_at: Math.floor(weeklyResetMs / 1000) },
            },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const s1 = await scanLocalProviders({ paths, providers: ["codex"], nowMs: Date.parse("2026-12-15T14:05:00Z") });
    expect(s1.reports).toHaveLength(1);
    const codexTag = s1.reports[0]!.payload.account_tag;
    expect(codexTag).toMatch(/^[a-f0-9]{64}$/);
    // Tagged-only reports must NOT mark v2_streams (which tracks untagged server chains).
    expect(s1.state.v2_streams).toEqual([]);
    expect(s1.reports[0]!.payload).not.toHaveProperty("restart");
    expect(JSON.stringify(s1.state.cursors)).not.toContain("CarryTest0001");

    // Append a late turn in the SAME minute (14:01:40Z) with rate_limits: null.
    await writeFile(
      rollout,
      await readFile(rollout, "utf8") + JSON.stringify({
        timestamp: "2026-12-15T14:01:40Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 2_500, cached_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0 } },
        },
      }) + "\n",
      "utf8",
    );
    const s2 = await scanLocalProviders({ paths, providers: ["codex"], nowMs: Date.parse("2026-12-15T14:06:00Z") });
    expect(s2.reports).toHaveLength(1);
    const carryPayload = s2.reports[0]!.payload;
    expect(carryPayload.schema_version === 2 && carryPayload.account_tag).toBe(codexTag);
    // Cumulative bin total for the tagged stream (1000 + 2500 = 3500) carried without polluting untagged stream!
    expect(carryPayload.schema_version === 2 && carryPayload.bins[0]?.input_tokens).toBe(3_500);
    expect(s2.state.v2_streams).toEqual([]);

    // First untagged Codex report afterward still gets restart: true and its own isolated bin total.
    await writeState(paths, {
      ...(await readState(paths)),
      pending_anchors: [anchor(Date.parse("2026-12-15T14:01:00Z"), 10)],
      pending_turns: [turn(Date.parse("2026-12-15T14:01:50Z"), 400)],
    });
    const s3 = await scanLocalProviders({ paths, providers: ["codex"], nowMs: Date.parse("2026-12-15T14:07:00Z") });
    expect(s3.reports).toHaveLength(1);
    expect(s3.reports[0]!.payload).toMatchObject({ schema_version: 2, restart: true });
    expect(s3.reports[0]!.payload.account_tag).toBeUndefined();
    expect(s3.reports[0]!.payload.schema_version === 2 && s3.reports[0]!.payload.bins[0]?.input_tokens).toBe(400);
    expect(s3.state.v2_streams).toEqual(["codex"]);

    // 2. Non-Codex (Claude) turns without simultaneous quota readings inherit active_account_tags until an untagged reading arrives.
    const claudeAnchor = {
      provider: "claude" as const,
      timestamp_ms: T0,
      timestamp_iso: iso(T0),
      window_type: "7d" as const,
      used_percent: 12,
      resets_at_iso: "2026-12-22T17:20:00Z",
      detected_plan_tier: "claude_max_200" as const,
      account_tag: tagA,
    };
    const claudeTurn = (ms: number, input: number) => ({
      ...turn(ms, input),
      provider: "claude" as const,
      model: "claude-sonnet-4-6",
    });
    await writeState(paths, {
      ...createEmptyState(),
      pending_anchors: [claudeAnchor],
      pending_turns: [claudeTurn(T0 + MINUTE, 1_000)],
    });
    const c1 = await scanLocalProviders({ paths, providers: ["claude"], nowMs: T0 + 10 * MINUTE });
    expect(c1.reports).toHaveLength(1);
    expect(c1.reports[0]!.payload.account_tag).toBe(tagA);
    expect(c1.state.active_account_tags?.["claude"]).toEqual({ tag: tagA, reset_ms: weeklyResetMs });
    expect(c1.state.v2_streams).toEqual([]);

    // Next sync has ONLY Claude turns (no new quota reading): must still route to tagA!
    await writeState(paths, {
      ...(await readState(paths)),
      pending_turns: [claudeTurn(T0 + 5 * MINUTE, 2_000)],
    });
    const c2 = await scanLocalProviders({ paths, providers: ["claude"], nowMs: T0 + 12 * MINUTE });
    expect(c2.reports).toHaveLength(1);
    expect(c2.reports[0]!.payload.account_tag).toBe(tagA);
    expect(c2.reports[0]!.payload.schema_version === 2 && c2.reports[0]!.payload.bins[0]?.input_tokens).toBe(2_000);
  });
});
