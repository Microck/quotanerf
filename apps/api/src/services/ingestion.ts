import { Effect } from "effect";
import {
  canonicalCanaryMessage,
  classifyIncomingBurst,
  decodeStrictBatchJson,
  decodeStrictCanaryJson,
  formatUtcIso,
  isPlanTierForProvider,
  sha256Hex,
  verifyCanarySignature,
  type ExistingBurstInterval,
  type IngestBurstOutcome,
  type StoredBurst,
  type TelemetryPayload,
} from "@quotanerf/shared";
import { ApiSecrets, AuthError, BurstStore } from "./storage.ts";

const CANARY_MAX_SKEW_MS = 10 * 60 * 1000;

function makeBurstId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

function toStoredBurst(
  id: string,
  contributorHash: string,
  isCanary: boolean,
  status: StoredBurst["status"],
  receivedAt: string,
  payload: TelemetryPayload,
): StoredBurst {
  return {
    id,
    contributor_hash: contributorHash,
    is_canary: isCanary,
    status,
    received_at: receivedAt,
    schema_version: payload.schema_version,
    provider: payload.provider,
    plan_tier: payload.plan_tier,
    model: payload.model,
    reasoning_effort: payload.reasoning_effort,
    cli_version: payload.cli_version,
    window_type: payload.window_type,
    window_resets_at_bucket: payload.window_resets_at_bucket,
    bucket_utc: payload.bucket_utc,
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
}

/**
 * Ingest a community telemetry batch with strict allowlist validation,
 * Sybil 1-vote-per-hour-per-slice enforcement, and Layer-3 physics/overlap checks.
 */
export const ingestCommunityBatch = Effect.fn("Ingestion.ingestCommunityBatch")(function* (
  rawBearerToken: string | null,
  rawBodyText: string,
) {
  if (rawBearerToken === null || rawBearerToken.trim().length === 0) {
    return yield* Effect.fail(
      new AuthError({ code: "unauthorized", message: "Missing contributor Bearer token." }),
    );
  }

  const store = yield* BurstStore;
  const tokenHash = yield* Effect.promise(() => sha256Hex(rawBearerToken.trim()));
  const contributor = yield* store.findContributorByTokenHash(tokenHash);
  if (contributor === null) {
    return yield* Effect.fail(
      new AuthError({ code: "unauthorized", message: "Invalid contributor token." }),
    );
  }

  const batch = yield* decodeStrictBatchJson(rawBodyText);
  const receivedAt = formatUtcIso();
  const lookbackIso = formatUtcIso(new Date(Date.now() - 48 * 60 * 60 * 1000));

  // Batch-local caches eliminate repeated D1 lookups across bursts in the same upload.
  const intervalsCache = new Map<string, Array<ExistingBurstInterval>>();
  const hourVoteCache = new Map<string, boolean>();

  let accepted = 0;
  let diagnostics = 0;
  let excluded = 0;
  const outcomes: Array<IngestBurstOutcome> = [];

  for (let i = 0; i < batch.bursts.length; i++) {
    const payload = batch.bursts[i];
    if (payload === undefined) continue;

    if (!isPlanTierForProvider(payload.provider, payload.plan_tier)) {
      excluded += 1;
      outcomes.push({
        index: i,
        status: "monotonicity_rejected",
        reason: `plan_tier ${payload.plan_tier} does not belong to ${payload.provider}`,
      });
      continue;
    }

    const intervalKey = `${payload.provider}:${payload.window_type}`;
    let recentIntervals = intervalsCache.get(intervalKey);
    if (recentIntervals === undefined) {
      recentIntervals = [
        ...(yield* store.findRecentIntervalsForContributor({
          contributorHash: contributor.contributor_hash,
          provider: payload.provider,
          windowType: payload.window_type,
          sinceIso: lookbackIso,
        })),
      ];
      intervalsCache.set(intervalKey, recentIntervals);
    }

    const classified = classifyIncomingBurst(payload, recentIntervals, { isCanary: false });
    let finalStatus = classified.status;
    let finalReason = classified.reason;

    const voteKey = `${payload.provider}:${payload.plan_tier}:${payload.window_type}:${payload.bucket_utc}`;
    if (finalStatus === "accepted") {
      let alreadyVoted = hourVoteCache.get(voteKey);
      if (alreadyVoted === undefined) {
        alreadyVoted = yield* store.hasAcceptedVoteInHour({
          contributorHash: contributor.contributor_hash,
          provider: payload.provider,
          planTier: payload.plan_tier,
          windowType: payload.window_type,
          bucketUtc: payload.bucket_utc,
        });
        hourVoteCache.set(voteKey, alreadyVoted);
      }
      if (alreadyVoted) {
        finalStatus = "outlier_excluded";
        finalReason =
          "Sybil cap: at most 1 accepted vote per contributor per (provider, plan_tier, window_type, hour)";
      }
    }

    const stored = toStoredBurst(
      makeBurstId("b"),
      contributor.contributor_hash,
      false,
      finalStatus,
      receivedAt,
      payload,
    );
    yield* store.insertBurst(stored);

    if (payload.end_ts >= lookbackIso) {
      recentIntervals.push({
        machine_id: payload.machine_id,
        window_resets_at_bucket: payload.window_resets_at_bucket,
        start_ts: payload.start_ts,
        end_ts: payload.end_ts,
        delta_pct: payload.delta_pct,
        status: finalStatus,
      });
    }
    if (finalStatus === "accepted") {
      hourVoteCache.set(voteKey, true);
      accepted += 1;
    } else if (finalStatus === "web_bleed_diagnostic") {
      diagnostics += 1;
    } else {
      excluded += 1;
    }

    outcomes.push(
      finalReason !== undefined
        ? { index: i, status: finalStatus, reason: finalReason }
        : { index: i, status: finalStatus },
    );
  }

  return { accepted, diagnostics, excluded, outcomes };
});

/**
 * Ingest an HMAC-SHA256 signed Canary benchmark submission (Layer-1 ground truth).
 */
export const ingestCanarySubmission = Effect.fn("Ingestion.ingestCanarySubmission")(function* (
  rawBodyText: string,
  nowMs?: number,
) {
  const submission = yield* decodeStrictCanaryJson(rawBodyText);
  const secrets = yield* ApiSecrets;
  const store = yield* BurstStore;

  const currentMs = nowMs ?? Date.now();
  const signedMs = Date.parse(submission.signed_at);
  if (Number.isNaN(signedMs) || Math.abs(currentMs - signedMs) > CANARY_MAX_SKEW_MS) {
    return yield* Effect.fail(
      new AuthError({
        code: "forbidden",
        message: "Canary signature timestamp outside allowed 10-minute window.",
      }),
    );
  }

  const message = canonicalCanaryMessage(
    submission.signed_at,
    submission.nonce,
    submission.prompt_id,
    submission.cache_state,
    JSON.stringify(submission.payload),
  );
  const valid = yield* Effect.promise(() =>
    verifyCanarySignature(secrets.canarySigningSecret, message, submission.signature),
  );
  if (!valid) {
    return yield* Effect.fail(
      new AuthError({ code: "forbidden", message: "Invalid Canary HMAC-SHA256 signature." }),
    );
  }

  const receivedAt = formatUtcIso(new Date(currentMs));
  const canaryHash = yield* Effect.promise(() => sha256Hex(`canary:${submission.payload.machine_id}`));
  const classified = classifyIncomingBurst(submission.payload, [], { isCanary: true });

  const stored = toStoredBurst(
    makeBurstId("c"),
    canaryHash,
    true,
    classified.status,
    receivedAt,
    submission.payload,
  );
  yield* store.insertBurst(stored);

  return {
    accepted: classified.status === "accepted" ? 1 : 0,
    diagnostics: classified.status === "web_bleed_diagnostic" ? 1 : 0,
    excluded: classified.status !== "accepted" && classified.status !== "web_bleed_diagnostic" ? 1 : 0,
    outcomes: [
      classified.reason !== undefined
        ? { index: 0, status: classified.status, reason: classified.reason }
        : { index: 0, status: classified.status },
    ],
  };
});
