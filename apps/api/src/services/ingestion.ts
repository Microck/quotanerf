import { Effect } from "effect";
import {
  buildBurstsFromStream,
  classifyIncomingBurst,
  decodeStrictBatchJson,
  earliestBinMinuteMs,
  floorToMinuteMs,
  floorToUtcHourIso,
  formatUtcIso,
  isPlanTierForProvider,
  isReportV2,
  reportV2Problem,
  sha256Hex,
  serializeCanonicalTelemetryPayload,
  toStreamReading,
  type BurstInput,
  type BurstModelUsage,
  overlappingAccountBursts,
  totalTokensOf,
  type ExistingBurstInterval,
  type IngestBurstOutcome,
  type StoredBurst,
  type TelemetryPayloadV2,
} from "@quotanerf/shared";
import { AuthError, BurstStore, type ReportStream } from "./storage.ts";

const SIGNATURE_MAX_SKEW_MS = 10 * 60 * 1000;
const SYBIL_CAP_REASON =
  "Sybil cap: at most 1 accepted vote per installation or account per (provider, plan_tier, window_type, hour)";
const ACCOUNT_OVERLAP_REASON =
  "overlaps a report from another installation on the same account, so neither has all the tokens";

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
    ...(payload.account_tag ? { account_tag: payload.account_tag } : {}),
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
  return origin.models === undefined ? stored : { ...stored, models: origin.models };
}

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
  if (!match || Math.abs(Date.now() - Number(match[2])) > SIGNATURE_MAX_SKEW_MS) return yield* Effect.fail(invalid);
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

    const intervalKey = `${payload.provider}:${payload.window_type}`;
    let recentIntervals = intervalsCache.get(intervalKey);
    if (recentIntervals === undefined) {
      recentIntervals = [
        ...(yield* store.findRecentIntervalsForContributor({
          contributorHash: contributorHash,
          provider: payload.provider,
          windowType: payload.window_type,
          sinceIso: lookbackIso,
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

  // Store a v2 report's readings and bins, then continue its stream's burst chain.
  const ingestReport = (report: TelemetryPayloadV2) => Effect.gen(function* () {
    const stream: ReportStream = { contributorHash, machineId: report.machine_id, provider: report.provider };
    const restart = report.restart && (yield* Effect.promise(() => sha256Hex(contributorHash + JSON.stringify(report))));
    if (restart) {
      if (yield* store.hasRestart(restart)) return 0;
      yield* store.resetChains(stream);
    }
    yield* store.insertReadings(stream, report.readings, receivedAt);
    yield* store.upsertBins(stream, report.bins, receivedAt);
    const chains = yield* store.loadChains(stream);
    const readings = report.readings.map(toStreamReading);
    const from = earliestBinMinuteMs(readings, chains);
    if (from === undefined) {
      if (restart) yield* store.rememberRestart(restart, receivedAt);
      return 0;
    }
    const to = floorToMinuteMs(Math.max(...readings.map(r => r.ts_ms)));
    const built = buildBurstsFromStream({
      provider: report.provider,
      machineId: report.machine_id,
      readings,
      bins: yield* store.queryBins(stream, from, to),
      chains,
    });
    for (const burst of built.bursts) {
      // Keyed by interval, so rebuilding an interval never stores it twice.
      const id = `s_${yield* Effect.promise(() => sha256Hex(`${contributorHash}:${report.machine_id}:${burst.key}`))}`;
      yield* recordBurst(burst.payload, { id, schemaVersion: 2, models: burst.models });
    }
    yield* store.saveChains(stream, built.chains, receivedAt);
    if (restart) yield* store.rememberRestart(restart, receivedAt);
    return built.bursts.length;
  });

  for (let i = 0; i < batch.bursts.length; i++) {
    const payload = batch.bursts[i];
    if (payload === undefined) continue;

    if (isReportV2(payload)) {
      const problem = reportV2Problem(payload);
      if (problem !== undefined) {
        excluded += 1;
        outcomes.push({ index: i, status: "monotonicity_rejected", reason: problem });
        continue;
      }
      const built = yield* ingestReport(payload);
      outcomes.push({
        index: i,
        status: "accepted",
        reason: `stored ${payload.readings.length} readings and ${payload.bins.length} bins, built ${built} bursts`,
      });
      continue;
    }

    if (!isPlanTierForProvider(payload.provider, payload.plan_tier)) {
      excluded += 1;
      outcomes.push({
        index: i,
        status: "monotonicity_rejected",
        reason: `plan_tier ${payload.plan_tier} does not belong to ${payload.provider}`,
      });
      continue;
    }

    // The row is also the retry receipt, scoped to this contributor for its retention period.
    const receipt = yield* Effect.promise(() =>
      sha256Hex(`${contributorHash}:${serializeCanonicalTelemetryPayload(payload)}`),
    );
    const result = yield* recordBurst(payload, { id: `b_${receipt}`, schemaVersion: 1 });
    outcomes.push({ index: i, ...result });
  }

  return { accepted, diagnostics, excluded, outcomes };
});
