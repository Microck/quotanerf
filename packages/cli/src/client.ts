import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Effect, Option, Schema } from "effect";
import {
  decodeStrictReportJson,
  formatUtcIso,
  IngestResponse,
  MAX_INGEST_BATCH_SIZE,
  type IngestBurstOutcome,
  type TelemetryReport,
} from "@quotanerf/shared";
import { assertPathNotCredential } from "./paths.ts";

export class ApiClientError extends Schema.TaggedError<ApiClientError>()(
  "QuotaNerf.ApiClientError",
  {
    operation: Schema.String,
    status: Schema.optionalKey(Schema.Int),
    message: Schema.String,
  },
) {}

export const SentLogEntry = Schema.Struct({
  sent_at: Schema.String,
  endpoint: Schema.String,
  status: Schema.Int,
  payload: Schema.Json,
});
export interface SentLogEntry extends Schema.Schema.Type<typeof SentLogEntry> {}

const ApiErrorJson = Schema.fromJsonString(Schema.Struct({ message: Schema.NonEmptyString }));
const SentLogJson = Schema.fromJsonString(SentLogEntry);
const IngestResponseJson = Schema.fromJsonString(IngestResponse);

export function signReport(keyHex: string, body: string, now = Date.now()): string {
  const key = createPrivateKey({ key: Buffer.from(keyHex, "hex"), format: "der", type: "pkcs8" });
  const pub = createPublicKey(key).export({format: "der", type: "spki"}).subarray(-32);
  const signature = sign(null, Buffer.from(`qn-v1:${now}:${body}`), key);
  return `Ed25519 ${pub.toString("hex")}.${now}.${signature.toString("hex")}`;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

/**
 * Execute an HTTP JSON request while explicitly preserving method + body across
 * HTTP 308 / 307 redirects so future quotanerf.micr.dev -> quotanerf.com redirects
 * work seamlessly without silent POST-to-GET downgrades.
 */
async function postJsonFollowing308(
  url: string,
  bodyJson: string,
  headers: Readonly<Record<string, string>>,
  maxRedirects = 3,
): Promise<Response> {
  let currentUrl = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetch(currentUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...headers,
      },
      body: bodyJson,
      signal: AbortSignal.timeout(30_000),
      redirect: "manual",
    });

    if (res.status === 301 || res.status === 307 || res.status === 308) {
      const location = res.headers.get("location");
      if (location === null) return res;
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return res;
  }
  throw new Error("Exceeded redirect limit");
}

function postJsonDecoded<T>(params: {
  readonly url: string;
  readonly bodyJson: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly codec: Schema.Codec<T, string, never, never>;
  readonly postOp: string;
  readonly readOp: string;
  readonly decodeOp: string;
}): Effect.Effect<{ readonly status: number; readonly data: T }, ApiClientError> {
  return Effect.gen(function* () {
    const res = yield* Effect.tryPromise({
      try: () => postJsonFollowing308(params.url, params.bodyJson, params.headers),
      catch: (cause) =>
        new ApiClientError({
          operation: params.postOp,
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    const text = yield* Effect.tryPromise({
      try: () => res.text(),
      catch: (cause) =>
        new ApiClientError({
          operation: params.readOp,
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    if (!res.ok) {
      const error = Schema.decodeUnknownOption(ApiErrorJson)(text);
      const message = Option.isSome(error) ? error.value.message : `Request failed (HTTP ${res.status}). Try again later.`;
      return yield* Effect.fail(
        new ApiClientError({ operation: params.postOp, status: res.status, message }),
      );
    }
    const data = yield* Schema.decodeUnknownEffect(params.codec)(text).pipe(
      Effect.mapError((err) => new ApiClientError({ operation: params.decodeOp, message: err.message })),
    );
    return { status: res.status, data };
  });
}

function appendSentLog(params: {
  readonly sentLogFile: string;
  readonly endpoint: string;
  readonly status: number;
  readonly payloads: ReadonlyArray<unknown>;
  readonly operation: string;
}): Effect.Effect<void, ApiClientError> {
  const nowIso = formatUtcIso();
  return Effect.tryPromise({
    try: async () => {
      assertPathNotCredential(params.sentLogFile);
      await mkdir(path.dirname(params.sentLogFile), { recursive: true });
      const lines = params.payloads.map((payload) =>
        JSON.stringify({
          sent_at: nowIso,
          endpoint: params.endpoint,
          status: params.status,
          payload,
        }),
      );
      await appendFile(params.sentLogFile, lines.join("\n") + "\n", "utf8");
    },
    catch: (cause) =>
      new ApiClientError({
        operation: params.operation,
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });
}

/**
 * Re-validate every payload against the strict numbers-and-enums allowlist, chunk
 * into protocol-sized batches (<= MAX_INGEST_BATCH_SIZE = 32), audit each delivered
 * chunk to sent-log.jsonl, and invoke onChunkUploaded after each confirmed delivery.
 */
export function uploadBursts(params: {
  readonly apiBaseUrl: string;
  readonly signingKey: string;
  readonly payloads: ReadonlyArray<TelemetryReport>;
  readonly sentLogFile: string;
  readonly onChunkUploaded?: (startIndex: number, count: number) => Promise<void>;
}): Effect.Effect<IngestResponse, ApiClientError> {
  return Effect.gen(function* () {
    const validated: Array<TelemetryReport> = [];
    for (const p of params.payloads) {
      const checked = yield* decodeStrictReportJson(JSON.stringify(p)).pipe(
        Effect.mapError((err) => new ApiClientError({ operation: "ingest.validate", message: err.message })),
      );
      validated.push(checked);
    }

    const url = `${normalizeBaseUrl(params.apiBaseUrl)}/api/v1/ingest`;
    let totalAccepted = 0;
    let totalDiagnostics = 0;
    let totalExcluded = 0;
    const allOutcomes: Array<IngestBurstOutcome> = [];

    for (let offset = 0; offset < validated.length; offset += MAX_INGEST_BATCH_SIZE) {
      const chunk = validated.slice(offset, offset + MAX_INGEST_BATCH_SIZE);
      const bodyJson = JSON.stringify({ bursts: chunk });
      const { status, data } = yield* postJsonDecoded({
        url,
        bodyJson,
        headers: { authorization: signReport(params.signingKey, bodyJson) },
        codec: IngestResponseJson,
        postOp: "ingest.post",
        readOp: "ingest.read",
        decodeOp: "ingest.decode",
      });

      if (data.outcomes.length !== chunk.length || data.outcomes.some((row, i) => row.index !== i)) {
        return yield* Effect.fail(new ApiClientError({
          operation: "ingest.acknowledge",
          message: "The server didn’t acknowledge every report. QuotaNerf kept this batch for the next sync.",
        }));
      }
      yield* appendSentLog({
        sentLogFile: params.sentLogFile,
        endpoint: url,
        status,
        payloads: chunk,
        operation: "ingest.auditLog",
      });

      if (params.onChunkUploaded !== undefined) {
        const ackFn = params.onChunkUploaded;
        yield* Effect.tryPromise({
          try: () => ackFn(offset, chunk.length),
          catch: (cause) =>
            new ApiClientError({
              operation: "ingest.acknowledge",
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        });
      }

      totalAccepted += data.accepted;
      totalDiagnostics += data.diagnostics;
      totalExcluded += data.excluded;
      for (const outcome of data.outcomes) {
        allOutcomes.push({ ...outcome, index: offset + outcome.index });
      }
    }

    return {
      accepted: totalAccepted,
      diagnostics: totalDiagnostics,
      excluded: totalExcluded,
      outcomes: allOutcomes,
    };
  });
}

export async function readSentLog(sentLogFile: string, limit = 50): Promise<ReadonlyArray<SentLogEntry>> {
  assertPathNotCredential(sentLogFile);
  let raw: string;
  try {
    raw = await readFile(sentLogFile, "utf8");
  } catch {
    return [];
  }
  const maxItems = Math.max(1, limit);
  const lines = raw.split("\n");
  const tail: Array<SentLogEntry> = [];
  for (let i = lines.length - 1; i >= 0 && tail.length < maxItems; i--) {
    const line = (lines[i] ?? "").trim();
    if (line.length === 0) continue;
    const decoded = Schema.decodeUnknownOption(SentLogJson)(line);
    if (Option.isSome(decoded)) tail.push(decoded.value);
  }
  tail.reverse();
  return tail;
}
