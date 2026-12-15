import type { TelemetryPayload } from "./schemas.ts";

const encoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const parsed = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(parsed)) return null;
    out[i] = parsed;
  }
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Deterministic key-ordered JSON serializer for TelemetryPayload so HMAC-SHA256
 * canary signatures remain identical before and after Effect Schema decoding
 * (regardless of JS property insertion order for optional fields such as delta_cache_write_tokens).
 */
export function serializeCanonicalTelemetryPayload(payload: TelemetryPayload): string {
  const base: TelemetryPayload = {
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
    delta_output_tokens: payload.delta_output_tokens,
    delta_reasoning_tokens: payload.delta_reasoning_tokens,
    turns: payload.turns,
  };
  const canonical: TelemetryPayload =
    payload.delta_cache_write_tokens !== undefined
      ? { ...base, delta_cache_write_tokens: payload.delta_cache_write_tokens }
      : base;
  return JSON.stringify(canonical);
}

export function canonicalCanaryMessage(
  signedAt: string,
  nonce: string,
  promptId: string,
  cacheState: string,
  payload: TelemetryPayload,
): string {
  return `v1:${signedAt}:${nonce}:${promptId}:${cacheState}:${serializeCanonicalTelemetryPayload(payload)}`;
}

export async function signCanaryMessage(
  secret: string,
  message: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return bytesToHex(new Uint8Array(sig));
}

export async function verifyCanarySignature(
  secret: string,
  message: string,
  signatureHex: string,
): Promise<boolean> {
  const expectedHex = await signCanaryMessage(secret, message);
  const expectedBytes = hexToBytes(expectedHex);
  const actualBytes = hexToBytes(signatureHex.toLowerCase());
  if (expectedBytes === null || actualBytes === null) return false;
  return constantTimeEqual(expectedBytes, actualBytes);
}
