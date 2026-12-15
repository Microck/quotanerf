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

export function canonicalCanaryMessage(
  signedAt: string,
  nonce: string,
  promptId: string,
  cacheState: string,
  payloadJson: string,
): string {
  return `v1:${signedAt}:${nonce}:${promptId}:${cacheState}:${payloadJson}`;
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
