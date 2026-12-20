import type { StoredBurst } from "@quotanerf/shared";
export const end = "2026-12-01T01:00:00Z";
const dayEnd = Date.parse("2026-12-01T00:00:00Z");
export function burst(day: number, id: number, delta = 10): StoredBurst {
  const at = (seconds: number) => new Date(dayEnd - day * 86400000 + seconds * 1000).toISOString();
  return {
    schema_version: 1,
    provider: "codex",
    plan_tier: "plus_20",
    window_type: "5h",
    model: "gpt-5.3-codex",
    reasoning_effort: "high",
    cli_version: "0.1.0",
    window_resets_at_bucket: at(86400),
    bucket_utc: at(18 * 3600),
    start_ts: at(18 * 3600 + id),
    end_ts: at(18 * 3600 + 600 + id),
    received_at: at(18 * 3600 + 600 + id * 60),
    machine_id: "11111111-1111-4111-8111-111111111111",
    id: day + "-" + id,
    contributor_hash: "private-" + id,
    status: "accepted",
    delta_pct: delta,
    delta_input_tokens: 1000000,
    delta_cached_tokens: 0,
    delta_cache_write_tokens: 0,
    delta_output_tokens: 0,
    delta_reasoning_tokens: 0,
    turns: 10,
  };
}
export function history(changed: number, background = 0) {
  return Array.from({ length: 20 }, (_, i) =>
    Array.from({ length: 20 }, (_, id) =>
      burst(i + 1, id, 10 + (id < (i === 0 ? changed : background) && (i === 0 || i % 2 === 0) ? 4 : 0)),
    ),
  ).flat();
}
