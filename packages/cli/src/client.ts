import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Effect, Option, Schema } from "effect";
import {
  CanarySubmission,
  decodeStrictTelemetryJson,
  formatUtcIso,
  GitHubDevicePollResponse,
  GitHubDeviceStartResponse,
  IngestResponse,
  MAX_INGEST_BATCH_SIZE,
  type IngestBurstOutcome,
  type TelemetryPayload,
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

const SentLogJson = Schema.fromJsonString(SentLogEntry);
const DeviceStartJson = Schema.fromJsonString(GitHubDeviceStartResponse);
const DevicePollJson = Schema.fromJsonString(GitHubDevicePollResponse);
const IngestResponseJson = Schema.fromJsonString(IngestResponse);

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
      return yield* Effect.fail(
        new ApiClientError({ operation: params.postOp, status: res.status, message: text }),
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

export function startGitHubDeviceFlow(
  apiBaseUrl: string,
): Effect.Effect<GitHubDeviceStartResponse, ApiClientError> {
  return postJsonDecoded({
    url: `${normalizeBaseUrl(apiBaseUrl)}/api/v1/auth/github/device`,
    bodyJson: "{}",
    headers: {},
    codec: DeviceStartJson,
    postOp: "auth.device",
    readOp: "auth.device.read",
    decodeOp: "auth.device.decode",
  }).pipe(Effect.map((r) => r.data));
}

export function pollGitHubDeviceFlow(
  apiBaseUrl: string,
  deviceCode: string,
): Effect.Effect<GitHubDevicePollResponse, ApiClientError> {
  return postJsonDecoded({
    url: `${normalizeBaseUrl(apiBaseUrl)}/api/v1/auth/github/poll`,
    bodyJson: JSON.stringify({ device_code: deviceCode }),
    headers: {},
    codec: DevicePollJson,
    postOp: "auth.poll",
    readOp: "auth.poll.read",
    decodeOp: "auth.poll.decode",
  }).pipe(Effect.map((r) => r.data));
}

/**
 * Re-validate every payload against the strict numbers-and-enums allowlist, chunk
 * into protocol-sized batches (<= MAX_INGEST_BATCH_SIZE = 32), audit each delivered
 * chunk to sent-log.jsonl, and invoke onChunkUploaded after each confirmed delivery.
 */
export function uploadBursts(params: {
  readonly apiBaseUrl: string;
  readonly contributorToken: string;
  readonly payloads: ReadonlyArray<TelemetryPayload>;
  readonly sentLogFile: string;
  readonly onChunkUploaded?: (startIndex: number, count: number) => Promise<void>;
}): Effect.Effect<IngestResponse, ApiClientError> {
  return Effect.gen(function* () {
    const validated: Array<TelemetryPayload> = [];
    for (const p of params.payloads) {
      const checked = yield* decodeStrictTelemetryJson(JSON.stringify(p)).pipe(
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
      const { status, data } = yield* postJsonDecoded({
        url,
        bodyJson: JSON.stringify({ bursts: chunk }),
        headers: { authorization: `Bearer ${params.contributorToken}` },
        codec: IngestResponseJson,
        postOp: "ingest.post",
        readOp: "ingest.read",
        decodeOp: "ingest.decode",
      });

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

export function uploadCanarySubmission(params: {
  readonly apiBaseUrl: string;
  readonly submission: CanarySubmission;
  readonly sentLogFile: string;
}): Effect.Effect<IngestResponse, ApiClientError> {
  return Effect.gen(function* () {
    const validated = yield* Schema.decodeUnknownEffect(CanarySubmission, {
      onExcessProperty: "error",
    })(params.submission).pipe(
      Effect.mapError((err) => new ApiClientError({ operation: "canary.validate", message: err.message })),
    );
    const url = `${normalizeBaseUrl(params.apiBaseUrl)}/api/v1/canary/ingest`;
    const { status, data } = yield* postJsonDecoded({
      url,
      bodyJson: JSON.stringify(validated),
      headers: {},
      codec: IngestResponseJson,
      postOp: "canary.post",
      readOp: "canary.read",
      decodeOp: "canary.decode",
    });

    yield* appendSentLog({
      sentLogFile: params.sentLogFile,
      endpoint: url,
      status,
      payloads: [validated],
      operation: "canary.auditLog",
    });

    return data;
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
