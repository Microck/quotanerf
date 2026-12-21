import { Effect, Schema } from "effect";
import {
  binKey,
  intervalsOverlap,
  toStreamBin,
  type Provider,
  type StreamBin,
  type StreamReading,
  buildBurstsFromStream,
  MAX_CLOCK_SKEW_MS,
  classifyIncomingBurst,
  decodeStrictBatchJson,
  floorToMinuteMs,
  floorToUtcHourIso,
  formatUtcIso,
  isPlanTierForProvider,
  isReportV2,
  overlappingAccountBursts,
  reportV2Problem,
  sha256Hex,
  serializeCanonicalTelemetryPayload,
  toStreamReading,
  totalTokensOf,
  type BurstInput,
  type BurstModelUsage,
  type ExistingBurstInterval,
  type IngestBurstOutcome,
  StoredBurst,
  type TelemetryPayloadV2,
} from "@quotanerf/shared";
import { accountTagExpiryMs, accountOwners } from "./account-tags.ts";
import { AuthError, BurstStore, StorageError, type AccountInput, type ReportStream } from "./storage.ts";

const SYBIL_CAP_REASON =
  "Sybil cap: at most 1 accepted vote per installation or account per (provider, plan_tier, window_type, hour)";
const ACCOUNT_OVERLAP_REASON =
  "overlaps a report from another installation on the same account, so neither has all the tokens";
const MAX_BIN_QUERY_ROWS = 5_000;
const MAX_ACCOUNT_INPUTS = 5_000;
const MAX_REPLAY_ATTEMPTS = 3;
const validTotals = Schema.is(Schema.Struct({
  delta_input_tokens: StoredBurst.fields.delta_input_tokens,
  delta_cached_tokens: StoredBurst.fields.delta_cached_tokens,
  delta_cache_write_tokens: StoredBurst.fields.delta_cache_write_tokens,
  delta_output_tokens: StoredBurst.fields.delta_output_tokens,
  delta_reasoning_tokens: StoredBurst.fields.delta_reasoning_tokens,
  turns: StoredBurst.fields.turns,
}));

interface BurstOrigin {
  readonly id: string;
  readonly schemaVersion: 1 | 2;
  readonly models?: ReadonlyArray<BurstModelUsage> | undefined;
}

function toStoredBurst(
  origin: BurstOrigin,
  contributorHash: string,
  status: StoredBurst["status"],
  receivedAt: string,
  canonicalBucketUtc: string,
  canonicalResetsBucket: string,
  payload: BurstInput,
): StoredBurst {
  const stored: StoredBurst = {
    id: origin.id,
    contributor_hash: contributorHash,
    status,
    received_at: receivedAt,
    schema_version: origin.schemaVersion,
    provider: payload.provider,
    plan_tier: payload.plan_tier,
    model: payload.model,
    reasoning_effort: payload.reasoning_effort,
    cli_version: payload.cli_version,
    window_type: payload.window_type,
    window_resets_at_bucket: canonicalResetsBucket,
    bucket_utc: canonicalBucketUtc,
    start_ts: payload.start_ts,
    end_ts: payload.end_ts,
    machine_id: payload.machine_id,
    delta_pct: payload.delta_pct,
    delta_input_tokens: payload.delta_input_tokens,
    delta_cached_tokens: payload.delta_cached_tokens,
    delta_cache_write_tokens: payload.delta_cache_write_tokens ?? 0,
    delta_output_tokens: payload.delta_output_tokens,
    delta_reasoning_tokens: payload.delta_reasoning_tokens,
    turns: payload.turns,
  };
  const tagged = payload.account_tag ? { ...stored, account_tag: payload.account_tag } : stored;
  return origin.models === undefined ? tagged : { ...tagged, models: origin.models };
}

interface CombinedAccountInputs {
  readonly readings: Map<string, StreamReading>;
  readonly readingReceivedAt: Map<string, string>;
  readonly bins: Map<string, StreamBin>;
  readonly binReceivedAt: Map<string, string>;
  readonly revision: number;
  readonly receivedAt: string;
}

function burstReceivedAt(
  windowType: StoredBurst["window_type"],
  startTs: string,
  endTs: string,
  combined: CombinedAccountInputs,
): string {
  const startMs = Date.parse(startTs);
  const endMs = Date.parse(endTs);
  const openMinute = floorToMinuteMs(startMs);
  const closeMinute = floorToMinuteMs(endMs);
  let latest = "";
  const consider = (ts: string | undefined) => {
    if (ts !== undefined && ts > latest) latest = ts;
  };
  consider(combined.readingReceivedAt.get(`${windowType}:${startMs}`));
  consider(combined.readingReceivedAt.get(`${windowType}:${endMs}`));
  for (const [key, bin] of combined.bins) {
    if (bin.minute_ms > openMinute && bin.minute_ms <= closeMinute) {
      consider(combined.binReceivedAt.get(key));
    }
  }
  return latest || combined.receivedAt;
}

/** Replay one open account week from immutable, installation-scoped inputs.
 * No cursor or restart from one machine can rewind another machine's readings.
 */
interface AccountReplayOutcome {
  readonly rows: ReadonlyArray<StoredBurst>;
  readonly invalid: number;
}

const EMPTY_REPLAY: AccountReplayOutcome = { rows: [], invalid: 0 };

const replayAccount = Effect.fn("Ingestion.replayAccount")(function* (tag: string, provider: Provider) {
  const store = yield* BurstStore;
  for (let attempt = 0; attempt < MAX_REPLAY_ATTEMPTS; attempt++) {
    const inputs = yield* store.accountInputs(tag, provider, MAX_ACCOUNT_INPUTS);
    if (!inputs.length) return EMPTY_REPLAY;
    const previous = yield* store.queryBursts({ accountTag: tag, provider });
    const legacy = previous.filter(row => row.schema_version === 1);
    const existing = new Map(previous.filter(row => row.schema_version === 2)
      .map(row => [`${provider}:${row.window_type}:${row.start_ts}:${row.end_ts}`, row]));
    const owner = accountOwners(yield* store.accountTagMembers(tag, provider)).get(tag);
    if (!owner) return EMPTY_REPLAY;
    const machineId = inputs.find(i => i.contributor_hash === owner)?.report.machine_id
      ?? legacy.find(b => b.contributor_hash === owner)?.machine_id;
    if (!machineId) return EMPTY_REPLAY;

    const combined = combineInputs(inputs);
    const built = buildBurstsFromStream({
      provider,
      machineId,
      readings: [...combined.readings.values()],
      bins: [...combined.bins.values()],
    });
    const rows = [...legacy];
    let invalid = 0;
    for (const burst of built.bursts) {
      if (!validTotals(burst.payload)) {
        invalid += 1;
        continue;
      }
      const payload = { ...burst.payload, account_tag: tag };
      const prior = existing.get(burst.key);
      const id = prior?.id ?? `s_${crypto.randomUUID()}`;
      const rowReceivedAt = prior?.received_at ?? burstReceivedAt(payload.window_type, payload.start_ts, payload.end_ts, combined);
      rows.push(toStoredBurst({ id, schemaVersion: 2, models: burst.models }, owner, "accepted",
        rowReceivedAt, payload.bucket_utc, payload.window_resets_at_bucket, payload));
    }
    const result = classifyReplay(rows, legacy);
    const changed = changedBursts(previous, result);
    if (!changed.length) return { rows: legacy, invalid };
    const published = yield* store.publishAccount(tag, provider, combined.revision, legacy.length, result, changed);
    if (!published) continue;
    // Count only new or corrected bursts in the upload response. SQL may have
    // excluded a vote that collided with another stream on this installation.
    const latest = yield* store.queryBursts({ accountTag: tag, provider });
    return {
      invalid,
      rows: latest.filter(row => {
        if (row.schema_version === 1) return true;
        const prior = existing.get(`${provider}:${row.window_type}:${row.start_ts}:${row.end_ts}`);
        return !prior || JSON.stringify(prior) !== JSON.stringify(row);
      }),
    };
  }
  return yield* Effect.fail(new StorageError({
    operation: "ingestion.replayAccount",
    message: "Concurrent stream update. Retry shortly.",
  }));
});

// Stored rows and freshly built rows have different property orders.
function changedBursts(previous: readonly StoredBurst[], next: readonly StoredBurst[]) {
  const prior = new Map(previous.map(row => [row.id, row]));
  const changed: string[] = [];
  for (const row of next) {
    const old = prior.get(row.id);
    const fields = new Map(Object.entries(old ?? {}));
    if (!old || Object.entries(row).some(([key, value]) =>
      JSON.stringify(value) !== JSON.stringify(fields.get(key)))) changed.push(row.id);
    prior.delete(row.id);
  }
  return [...changed, ...prior.keys()];
}

function mergeStreamBin(prior: StreamBin, next: StreamBin) {
  const bin: StreamBin = {
    ...prior,
    input_tokens: Math.max(prior.input_tokens, next.input_tokens),
    cached_tokens: Math.max(prior.cached_tokens, next.cached_tokens),
    cache_write_tokens: Math.max(prior.cache_write_tokens, next.cache_write_tokens),
    output_tokens: Math.max(prior.output_tokens, next.output_tokens),
    reasoning_tokens: Math.max(prior.reasoning_tokens, next.reasoning_tokens),
    turns: Math.max(prior.turns, next.turns),
  };
  const grew =
    bin.input_tokens !== prior.input_tokens ||
    bin.cached_tokens !== prior.cached_tokens ||
    bin.cache_write_tokens !== prior.cache_write_tokens ||
    bin.output_tokens !== prior.output_tokens ||
    bin.reasoning_tokens !== prior.reasoning_tokens ||
    bin.turns !== prior.turns;
  return { bin, grew };
}

function readingWins(prior: StreamReading | undefined, next: StreamReading): "replace" | "equal" | "keep" {
  if (!prior) return "replace";
  if ((prior.plan_tier === null && next.plan_tier !== null) ||
    ((prior.plan_tier === null) === (next.plan_tier === null) && next.used_pct > prior.used_pct)) {
    return "replace";
  }
  if (prior.plan_tier === next.plan_tier && prior.used_pct === next.used_pct) return "equal";
  return "keep";
}

function combineInputs(inputs: readonly AccountInput[]): CombinedAccountInputs {
  const readings = new Map<string, StreamReading>();
  const readingReceivedAt = new Map<string, string>();
  const bins = new Map<string, StreamBin>();
  const binReceivedAt = new Map<string, string>();
  let revision = 0;
  let receivedAt = "";
  for (const input of inputs) {
    revision = Math.max(revision, input.revision);
    if (input.received_at > receivedAt) receivedAt = input.received_at;
    for (const r of input.report.readings) {
      // A simultaneous sample describes one quota level. Resolve disagreement
      // deterministically, preferring a known plan then the higher observation.
      const reading = toStreamReading(r);
      const key = `${r.window_type}:${reading.ts_ms}`;
      const outcome = readingWins(readings.get(key), reading);
      if (outcome === "replace") {
        readings.set(key, reading);
        readingReceivedAt.set(key, input.received_at);
      } else if (outcome === "equal") {
        const seenAt = readingReceivedAt.get(key);
        if (seenAt === undefined || input.received_at < seenAt) readingReceivedAt.set(key, input.received_at);
      }
    }
    for (const b of input.report.bins) {
      const key = `${input.contributor_hash}:${input.report.machine_id}:${binKey(b)}`;
      const next = toStreamBin(b);
      const prior = bins.get(key);
      // Bins are cumulative totals, never increments. Per-column MAX ensures
      // retries or out-of-order reports never shrink any token or turn counter.
      if (!prior) {
        bins.set(key, next);
        binReceivedAt.set(key, input.received_at);
      } else {
        const merged = mergeStreamBin(prior, next);
        if (merged.grew) {
          bins.set(key, merged.bin);
          const seenAt = binReceivedAt.get(key);
          if (seenAt === undefined || input.received_at > seenAt) binReceivedAt.set(key, input.received_at);
        }
      }
    }
  }
  return { readings, readingReceivedAt, bins, binReceivedAt, revision, receivedAt };
}

function classifyReplay(rows: StoredBurst[], legacy: readonly StoredBurst[]) {
  rows.sort((a, b) => Date.parse(a.end_ts) - Date.parse(b.end_ts) || a.id.localeCompare(b.id));
  const votes = new Set<string>();
  const result: StoredBurst[] = [];
  for (const row of rows) {
    const sameWindow = (b: StoredBurst) => b.window_type === row.window_type;
    const activeOverlap = (b: StoredBurst) =>
      sameWindow(b) && b.status !== "monotonicity_rejected" && totalTokensOf(b) > 0 &&
      intervalsOverlap(row.start_ts, row.end_ts, b.start_ts, b.end_ts);
    const vote = `${row.plan_tier}:${row.window_type}:${row.bucket_utc}`;
    let status = row.schema_version === 1 && row.status === "monotonicity_rejected"
      ? row.status : classifyIncomingBurst(row, result.filter(sameWindow)).status;
    if (status === "accepted") {
      // A combined row's owner may also have sent the legacy report.
      if (rows.some(b => b.schema_version !== row.schema_version && activeOverlap(b)) ||
        (row.schema_version === 1 && legacy.some(b => b.contributor_hash !== row.contributor_hash && activeOverlap(b)))) {
        status = "overlap_excluded";
      } else if (votes.has(vote)) status = "outlier_excluded";
      else votes.add(vote);
    }
    result.push({ ...row, status });
  }
  return result;
}

const checkAccountTagActive = Effect.fn("Ingestion.checkAccountTagActive")(function* (
  tag: string | undefined,
  firstStartTs: string,
  weeklyReset: string | null,
  receivedAt: string,
) {
  if (!tag) return undefined;
  const nowMs = Date.parse(receivedAt);
  if (accountTagExpiryMs({ account_tag: tag, first_start_ts: firstStartTs, weekly_reset: weeklyReset }) <= nowMs) {
    return "account upload grace period has ended";
  }
  const store = yield* BurstStore;
  if (yield* store.isRetiredAccountTag(tag)) {
    return "account upload grace period has ended";
  }
  const existing = (yield* store.accountTagWindows(tag))[0];
  if (!existing) return undefined;
  const combined = {
    account_tag: tag,
    first_start_ts: existing.first_start_ts < firstStartTs ? existing.first_start_ts : firstStartTs,
    weekly_reset: existing.weekly_reset && weeklyReset
      ? (existing.weekly_reset < weeklyReset ? existing.weekly_reset : weeklyReset)
      : (existing.weekly_reset ?? weeklyReset),
  };
  return accountTagExpiryMs(combined) <= nowMs ? "account upload grace period has ended" : undefined;
});

function reportTagWindow(report: TelemetryPayloadV2) {
  const firstStartTs = [...report.readings.map(r => r.ts), ...report.bins.map(b => b.minute_utc)].sort()[0]!;
  const weekly = report.readings.filter(r => r.window_type === "7d").map(r => r.resets_at).sort()[0];
  const weeklyMs = weekly ? Date.parse(weekly) : Number.NaN;
  return {
    firstStartTs,
    weeklyReset: Number.isNaN(weeklyMs) ? null : floorToUtcHourIso(new Date(weeklyMs)),
  };
}

const checkReportV2Problem = Effect.fn("Ingestion.checkReportV2Problem")(function* (
  payload: TelemetryPayloadV2,
  receivedAt: string,
) {
  const baseProblem = reportV2Problem(payload, receivedAt);
  if (baseProblem !== undefined || !payload.account_tag) return baseProblem;
  const tagWindow = reportTagWindow(payload);
  return yield* checkAccountTagActive(payload.account_tag, tagWindow.firstStartTs, tagWindow.weeklyReset, receivedAt);
});

const checkBurstV1Problem = Effect.fn("Ingestion.checkBurstV1Problem")(function* (
  payload: BurstInput,
  receivedAt: string,
) {
  if (Date.parse(payload.end_ts) > Date.parse(receivedAt) + MAX_CLOCK_SKEW_MS) {
    return "burst ends in the future";
  }
  if (!isPlanTierForProvider(payload.provider, payload.plan_tier)) {
    return `plan_tier ${payload.plan_tier} does not belong to ${payload.provider}`;
  }
  if (!payload.account_tag) return undefined;
  const resetsMs = payload.window_type === "7d" ? Date.parse(payload.window_resets_at_bucket) : Number.NaN;
  const weeklyReset = Number.isNaN(resetsMs) ? null : floorToUtcHourIso(new Date(resetsMs));
  return yield* checkAccountTagActive(payload.account_tag, payload.start_ts, weeklyReset, receivedAt);
});

const secondFloorIso = (ms: number) => formatUtcIso(new Date(Math.floor(ms / 1000) * 1000));

/**
 * Exclude both sides when another installation of the same account was busy during this
 * report: each one paired the account-wide quota change with only its own tokens. This runs
 * after the insert, so of two concurrent uploads the later query always sees the other row.
 * Returns true when the incoming report now counts as overlap_excluded.
 */
const excludeAccountOverlaps = Effect.fn("Ingestion.excludeAccountOverlaps")(function* (
  stored: StoredBurst,
  voteConflict: boolean,
) {
  if (stored.account_tag === undefined) return false;
  const store = yield* BurstStore;
  const startMs = Date.parse(stored.start_ts);
  const endMs = Date.parse(stored.end_ts);
  // Whole-second bounds widened by 1s keep the string comparison in SQL safe; the exact
  // check happens in overlappingAccountBursts.
  const sameAccount = yield* store.findAccountBursts({
    accountTag: stored.account_tag,
    provider: stored.provider,
    excludeContributor: stored.contributor_hash,
    sinceIso: secondFloorIso(startMs - 1000),
    untilIso: secondFloorIso(endMs + 2000),
  });
  const overlaps = overlappingAccountBursts({ ...stored, local_tokens: totalTokensOf(stored) }, sameAccount);
  if (overlaps.length === 0) return false;
  yield* store.excludeAccountOverlaps([stored.id, ...overlaps.map((b) => b.id)], voteConflict ? stored.id : null);
  return stored.status === "accepted" || voteConflict;
});

/**
 * Insert one classified report. SQL partial unique indexes atomically enforce at most 1
 * accepted community vote per installation, and per account tag, per hour/slice. A retry
 * returns the stored status; a new tagged report then gets the same-account overlap check.
 */
const insertWithAccountChecks = Effect.fn("Ingestion.insert")(function* (
  stored: StoredBurst,
  reason: string | undefined,
) {
  const store = yield* BurstStore;
  const insertOutcome = yield* store.insertBurst(stored);
  if (insertOutcome.kind === "replayed") {
    return { status: insertOutcome.previousStatus, reason: undefined, replayed: true };
  }
  const voteConflict = insertOutcome.kind === "hourly_vote_conflict";
  const status = voteConflict ? "outlier_excluded" : stored.status;
  if (yield* excludeAccountOverlaps({ ...stored, status }, voteConflict)) {
    return { status: "overlap_excluded" as const, reason: ACCOUNT_OVERLAP_REASON, replayed: false };
  }
  return { status, reason: voteConflict ? SYBIL_CAP_REASON : reason, replayed: false };
});

/**
 * Ingest a community telemetry batch with strict allowlist validation,
 * server-derived canonical UTC hour bucketing, atomic Sybil 1-vote/hour/slice
 * enforcement, and Layer-3 physics/overlap checks.
 */
export const ingestCommunityBatch = Effect.fn("Ingestion.ingestCommunityBatch")(function* (
  authorization: string | null,
  rawBodyText: string,
  allowRegistration: () => boolean,
) {
  const match = /^Ed25519 ([a-f0-9]{64})\.([0-9]{13})\.([a-f0-9]{128})$/.exec(authorization ?? "");
  const invalid = new AuthError({ code: "unauthorized", message: "Invalid or expired report signature. Check your system clock." });
  if (!match || Math.abs(Date.now() - Number(match[2])) > MAX_CLOCK_SKEW_MS) return yield* Effect.fail(invalid);
  const [, publicKey, timestamp, signature] = match;
  const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));
  const verified = yield* Effect.tryPromise({
    try: async () => {
      const key = await crypto.subtle.importKey("raw", bytes(publicKey!), "Ed25519", false, ["verify"]);
      return crypto.subtle.verify("Ed25519", key, bytes(signature!), new TextEncoder().encode(`qn-v1:${timestamp}:${rawBodyText}`));
    },
    catch: () => invalid,
  });
  if (!verified) return yield* Effect.fail(invalid);
  const store = yield* BurstStore;
  const contributorHash = yield* Effect.promise(() => sha256Hex(publicKey!));
  const batch = yield* decodeStrictBatchJson(rawBodyText);
  if (!(yield* store.hasReporter(contributorHash)) && !allowRegistration()) {
    return yield* Effect.fail(new AuthError({code: "rate_limited", message: "Too many new installations. Try again later."}));
  }
  const receivedAt = formatUtcIso();
  const lookbackIso = formatUtcIso(new Date(Date.now() - 48 * 60 * 60 * 1000));

  const intervalsCache = new Map<string, Array<ExistingBurstInterval>>();
  let accepted = 0;
  let diagnostics = 0;
  let excluded = 0;
  const outcomes: Array<IngestBurstOutcome> = [];

  // Classify and store one burst, whether a v1 client or this server built it.
  const recordBurst = (payload: BurstInput, origin: BurstOrigin) => Effect.gen(function* () {
    const endMs = Date.parse(payload.end_ts);
    const resetsMs = Date.parse(payload.window_resets_at_bucket);
    const canonicalBucketUtc = Number.isNaN(endMs) ? payload.bucket_utc : floorToUtcHourIso(new Date(endMs));
    const canonicalResetsBucket = Number.isNaN(resetsMs)
      ? payload.window_resets_at_bucket
      : floorToUtcHourIso(new Date(resetsMs));

    const intervalKey = `${payload.provider}:${payload.window_type}:${payload.account_tag ?? ""}`;
    let recentIntervals = intervalsCache.get(intervalKey);
    if (recentIntervals === undefined) {
      recentIntervals = [
        ...(yield* store.findRecentIntervalsForContributor({
          contributorHash: contributorHash,
          provider: payload.provider,
          windowType: payload.window_type,
          sinceIso: lookbackIso,
          accountTag: payload.account_tag,
        })),
      ];
      intervalsCache.set(intervalKey, recentIntervals);
    }

    const classified = classifyIncomingBurst(payload, recentIntervals);
    let finalStatus = classified.status;
    let finalReason = classified.reason;
    const stored = toStoredBurst(
      origin,
      contributorHash,
      finalStatus,
      receivedAt,
      canonicalBucketUtc,
      canonicalResetsBucket,
      payload,
    );

    const saved = yield* insertWithAccountChecks(stored, finalReason);
    finalStatus = saved.status;
    finalReason = saved.reason;

    if (!saved.replayed && payload.end_ts >= lookbackIso) {
      recentIntervals.push({
        machine_id: payload.machine_id,
        window_resets_at_bucket: canonicalResetsBucket,
        start_ts: payload.start_ts,
        end_ts: payload.end_ts,
        delta_pct: payload.delta_pct,
        status: finalStatus,
      });
    }

    if (finalStatus === "accepted") accepted += 1;
    else if (finalStatus === "web_bleed_diagnostic") diagnostics += 1;
    else excluded += 1;
    return finalReason === undefined ? { status: finalStatus } : { status: finalStatus, reason: finalReason };
  });

  // Persist the deterministic burst IDs before the cursor. A failed write can be
  // retried from the old anchor, even when some intervals were already inserted.
  const writeReport = (stream: ReportStream, report: TelemetryPayloadV2) => Effect.gen(function* () {
    const readings = report.readings.map(toStreamReading);
    const restart = report.restart && (yield* Effect.promise(() => sha256Hex(contributorHash + JSON.stringify(report))));
    if (restart && (yield* store.hasRestart(restart))) return 0;
    yield* store.insertReadings(stream, report.readings, receivedAt);
    yield* store.upsertBins(stream, report.bins, receivedAt);
    if (restart) {
      const times = readings.length > 0
        ? readings.map(r => r.ts_ms)
        : report.bins.map(b => Date.parse(b.minute_utc));
      if (times.length > 0) {
        yield* store.resetChains(stream, Math.min(...times));
      }
    }
    const chains = yield* store.loadChains(stream);
    const inputs = { provider: report.provider, machineId: report.machine_id, readings, chains };
    // Probe only intervals that can close. A sparse backfill may span months.
    const plan = buildBurstsFromStream({ ...inputs, bins: [] });
    const ranges = plan.bursts.map(({ payload }) => [
      floorToMinuteMs(Date.parse(payload.start_ts)), floorToMinuteMs(Date.parse(payload.end_ts)),
    ] as const);
    const bins = ranges.length ? yield* store.queryBins(stream, ranges, MAX_BIN_QUERY_ROWS + 1) : [];
    const built = bins.length ? buildBurstsFromStream({ ...inputs, bins }) : plan;
    let count = 0;
    for (const burst of built.bursts) {
      if (!validTotals(burst.payload) || (bins.length > MAX_BIN_QUERY_ROWS &&
        floorToMinuteMs(Date.parse(burst.payload.end_ts)) >= bins[MAX_BIN_QUERY_ROWS]!.minute_ms)) {
        excluded++;
        continue;
      }
      const id = `s_${yield* Effect.promise(() => sha256Hex(`${contributorHash}:${report.machine_id}:${burst.key}`))}`;
      yield* recordBurst(burst.payload, { id, schemaVersion: 2, models: burst.models });
      count++;
    }
    for (const chain of Object.values(built.chains)) {
      const prior = chains[chain.anchor.window_type];
      if (chain === prior) continue;
      if (!(yield* store.advanceChain(stream, chain, prior?.last_ts_ms ?? null, receivedAt))) {
        return yield* Effect.fail(busy());
      }
    }
    if (restart) yield* store.rememberRestart(restart, receivedAt);
    return count;
  });

  const busy = () => new StorageError({ operation: "ingestion.write", message: "Concurrent stream update. Retry shortly." });
  const ingestReport = (report: TelemetryPayloadV2) => {
    if (report.account_tag) {
      return Effect.gen(function* () {
        const receipt = yield* Effect.promise(() => sha256Hex(contributorHash + JSON.stringify(report)));
        const appended = yield* store.appendAccountInput(contributorHash, report, receipt, receivedAt, MAX_ACCOUNT_INPUTS);
        if (appended === "limit_exceeded") return { kind: "limit_exceeded" as const };
        const replay = yield* replayAccount(report.account_tag!, report.provider);
        excluded += replay.invalid;
        const derived = replay.rows.filter(row => row.schema_version === 2);
        for (const row of derived) {
          if (row.status === "accepted") accepted++;
          else if (row.status === "web_bleed_diagnostic") diagnostics++;
          else excluded++;
        }
        return { kind: "ok" as const, built: derived.length };
      });
    }
    const stream = { contributorHash, machineId: report.machine_id, provider: report.provider };
    const owner = crypto.randomUUID();
    return Effect.acquireUseRelease(
      store.beginWrite(stream, owner),
      acquired => acquired ? writeReport(stream, report).pipe(Effect.map(built => ({ kind: "ok" as const, built }))) : Effect.fail(busy()),
      acquired => acquired ? store.endWrite(stream, owner).pipe(Effect.ignore) : Effect.void,
    );
  };

  for (let i = 0; i < batch.bursts.length; i++) {
    const payload = batch.bursts[i];
    if (payload === undefined) continue;

    if (isReportV2(payload)) {
      const problem = yield* checkReportV2Problem(payload, receivedAt);
      if (problem !== undefined) {
        excluded += 1;
        outcomes.push({ index: i, status: "monotonicity_rejected", reason: problem });
        continue;
      }
      const ingested = yield* ingestReport(payload);
      if (ingested.kind === "limit_exceeded") {
        excluded += 1;
        outcomes.push({ index: i, status: "monotonicity_rejected", reason: "account input limit reached for this weekly window" });
        continue;
      }
      outcomes.push({
        index: i,
        status: "accepted",
        reason: `stored ${payload.readings.length} readings and ${payload.bins.length} bins, built ${ingested.built} bursts`,
      });
      continue;
    }

    const v1Problem = yield* checkBurstV1Problem(payload, receivedAt);
    if (v1Problem !== undefined) {
      excluded += 1;
      outcomes.push({ index: i, status: "monotonicity_rejected", reason: v1Problem });
      continue;
    }

    // The row is also the retry receipt, scoped to this contributor for its retention period.
    const receipt = yield* Effect.promise(() =>
      sha256Hex(`${contributorHash}:${serializeCanonicalTelemetryPayload(payload)}`),
    );
    const result = yield* recordBurst(payload, { id: `b_${receipt}`, schemaVersion: 1 });
    if (payload.account_tag) {
      const replay = yield* replayAccount(payload.account_tag, payload.provider);
      const current = replay.rows.find(row => row.id === `b_${receipt}`);
      if (current?.status === "overlap_excluded" && result.status !== current.status) {
        if (result.status === "accepted") { accepted--; excluded++; }
        outcomes.push({ index: i, status: current.status, reason: ACCOUNT_OVERLAP_REASON });
        continue;
      }
    }
    outcomes.push({ index: i, ...result });
  }

  return { accepted, diagnostics, excluded, outcomes };
});
