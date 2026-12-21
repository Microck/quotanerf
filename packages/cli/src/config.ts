import type { SyncLock } from "./sync-lock.ts";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import {
  PlanTier,
  Provider,
  ReasoningEffort,
  TelemetryPayload,
  TelemetryPayloadV2,
  TokenMinuteBin,
  WindowType,
  type Provider as ProviderType,
} from "@quotanerf/shared";
import { assertPathNotCredential, type CliPaths } from "./paths.ts";

export const DEFAULT_API_BASE_URL = "https://quotanerf.micr.dev";

export const ProviderTierMap = Schema.Struct({
  codex: Schema.optionalKey(PlanTier),
  claude: Schema.optionalKey(PlanTier),
  antigravity: Schema.optionalKey(PlanTier),
});
export interface ProviderTierMap extends Schema.Schema.Type<typeof ProviderTierMap> {}

export const CliConfig = Schema.Struct({
  version: Schema.Literal(1),
  machine_id: Schema.NonEmptyString,
  api_base_url: Schema.NonEmptyString,
  sharing_enabled: Schema.Boolean,
  share_paused: Schema.optionalKey(Schema.Boolean),
  proxy: Schema.optionalKey(Schema.Struct({
    url: Schema.NonEmptyString,
    key_file: Schema.NonEmptyString,
    retention_seconds: Schema.Int,
    claude_plans: Schema.optionalKey(Schema.Record(Schema.String, PlanTier)),
    lock_protocol: Schema.optionalKey(Schema.Unknown),
    enabled_at: Schema.optionalKey(Schema.Int),
  })),
  auto_updates: Schema.optionalKey(Schema.Boolean),
  plan_tiers: ProviderTierMap,
  claude_original_statusline: Schema.optionalKey(Schema.String),
  scheduler_installed: Schema.Boolean,
});
export interface CliConfig extends Schema.Schema.Type<typeof CliConfig> {}

export const FileCursor = Schema.Struct({
  path: Schema.NonEmptyString,
  offset: Schema.Int,
  inode_size: Schema.Int,
  cli_version: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  reasoning_effort: Schema.optionalKey(Schema.String),
  last_total_input: Schema.optionalKey(Schema.Int),
  last_total_cached: Schema.optionalKey(Schema.Int),
  last_total_output: Schema.optionalKey(Schema.Int),
  last_total_reasoning: Schema.optionalKey(Schema.Int),
  account_tag: Schema.optionalKey(Schema.String),
  account_tag_reset_ms: Schema.optionalKey(Schema.Finite),
});
export interface FileCursor extends Schema.Schema.Type<typeof FileCursor> {}

export const ClaudeMessageWatermark = Schema.Struct({
  message_id: Schema.NonEmptyString,
  input_tokens: Schema.Int,
  cached_tokens: Schema.Int,
  cache_write_tokens: Schema.Int,
  output_tokens: Schema.Int,
});
export interface ClaudeMessageWatermark extends Schema.Schema.Type<typeof ClaudeMessageWatermark> {}

/** One counted OMP session entry; see OmpSeenStore in parsers/omp.ts. */
export const OmpMark = Schema.Struct({
  id: Schema.NonEmptyString,
  ts: Schema.Finite,
});
export interface OmpMark extends Schema.Schema.Type<typeof OmpMark> {}

export const StoredQuotaAnchor = Schema.Struct({
  provider: Provider,
  timestamp_ms: Schema.Finite,
  timestamp_iso: Schema.String,
  window_type: WindowType,
  used_percent: Schema.Finite,
  resets_at_iso: Schema.String,
  detected_plan_tier: Schema.optionalKey(PlanTier),
  model: Schema.optionalKey(Schema.String),
  cli_version: Schema.optionalKey(Schema.String),
  account_tag: Schema.optionalKey(Schema.String),
});
export interface StoredQuotaAnchor extends Schema.Schema.Type<typeof StoredQuotaAnchor> {}

export const StoredTurnEvent = Schema.Struct({
  account_tag: Schema.optionalKey(Schema.String),
  provider: Provider,
  timestamp_ms: Schema.Finite,
  timestamp_iso: Schema.String,
  model: Schema.String,
  reasoning_effort: ReasoningEffort,
  cli_version: Schema.String,
  input_tokens: Schema.Int,
  cached_tokens: Schema.Int,
  cache_write_tokens: Schema.Int,
  output_tokens: Schema.Int,
  reasoning_tokens: Schema.Int,
  turns: Schema.Int,
});
export interface StoredTurnEvent extends Schema.Schema.Type<typeof StoredTurnEvent> {}

export const PendingUploadEntry = Schema.Struct({
  key: Schema.NonEmptyString,
  payload: TelemetryPayload,
});
export interface PendingUploadEntry extends Schema.Schema.Type<typeof PendingUploadEntry> {}

export const PendingReportEntry = Schema.Struct({
  key: Schema.NonEmptyString,
  payload: TelemetryPayloadV2,
});
export interface PendingReportEntry extends Schema.Schema.Type<typeof PendingReportEntry> {}

export const ProxyCursor = Schema.Struct({
  incomplete: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.Finite))),
  checked_ms: Schema.Finite,
  success: Schema.Record(Schema.String, Schema.Int),
  dropped_rows: Schema.optionalKey(Schema.Int),
  snapshots: Schema.Record(Schema.String, StoredQuotaAnchor),
  trailing: Schema.Record(Schema.String, Schema.Array(StoredTurnEvent)),
  preview: Schema.Array(PendingUploadEntry),
});
export interface ProxyCursor extends Schema.Schema.Type<typeof ProxyCursor> {}

export const EmittedMinuteBin = Schema.Struct({
  provider: Provider,
  account_tag: Schema.optionalKey(Schema.String),
  bin: TokenMinuteBin,
});
export interface EmittedMinuteBin extends Schema.Schema.Type<typeof EmittedMinuteBin> {}

export const ActiveAccountTag = Schema.Struct({
  tag: Schema.String,
  reset_ms: Schema.Finite,
});
export interface ActiveAccountTag extends Schema.Schema.Type<typeof ActiveAccountTag> {}

export const MAX_PENDING_QUEUE_SIZE = 1_000;

export const CliState = Schema.Struct({
  proxy: Schema.optionalKey(ProxyCursor),
  proxy_error: Schema.optionalKey(Schema.String),
  local_since_ms: Schema.optionalKey(Schema.Finite),
  share_since_ms: Schema.optionalKey(Schema.Finite),
  claude_probe: Schema.optionalKey(Schema.Struct({ checked_ms: Schema.Finite, outcome: Schema.String })),
  last_quota_ms: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
  version: Schema.Literal(1),
  cursors: Schema.Array(FileCursor),
  claude_watermarks: Schema.Array(ClaudeMessageWatermark),
  omp_seen: Schema.optionalKey(Schema.Array(OmpMark)),
  omp_floor_ms: Schema.optionalKey(Schema.Finite),
  emitted_burst_keys: Schema.Array(Schema.String),
  // Readings and turns not uploaded yet. Collectors before schema v2 used the same
  // fields for burst anchors and unconsumed turns, which are also not uploaded yet.
  pending_anchors: Schema.Array(StoredQuotaAnchor),
  pending_turns: Schema.Array(StoredTurnEvent),
  // v1 bursts: CLIProxyAPI reports and reports queued before schema v2.
  pending_uploads: Schema.Array(PendingUploadEntry),
  // v2 reports waiting for upload. Older collectors ignore and drop both fields below,
  // and the next v2 report then restarts the server's burst chain.
  pending_reports: Schema.optionalKey(Schema.Array(PendingReportEntry)),
  // Providers whose server-side burst chain continues from the last uploaded report.
  v2_streams: Schema.optionalKey(Schema.Array(Provider)),
  // Recently emitted minute bins so late turns send cumulative minute totals.
  emitted_bins: Schema.optionalKey(Schema.Array(EmittedMinuteBin)),
  // Last recognized weekly account tag per provider for turns without a simultaneous reading.
  active_account_tags: Schema.optionalKey(Schema.Record(Schema.String, ActiveAccountTag)),
  last_sync_at: Schema.optionalKey(Schema.String),
});
export interface CliState extends Schema.Schema.Type<typeof CliState> {}

const ConfigJsonCodec = Schema.fromJsonString(CliConfig);
const StateJsonCodec = Schema.fromJsonString(CliState);

export function createDefaultConfig(apiBaseUrl?: string): CliConfig {
  return {
    version: 1,
    machine_id: randomUUID(),
    api_base_url: apiBaseUrl ?? process.env["QUOTANERF_API_URL"] ?? DEFAULT_API_BASE_URL,
    sharing_enabled: false,
    plan_tiers: {},
    scheduler_installed: false,
  };
}

export function createEmptyState(): CliState {
  return {
    version: 1,
    cursors: [],
    claude_watermarks: [],
    emitted_burst_keys: [],
    pending_anchors: [],
    pending_turns: [],
    pending_uploads: [],
  };
}

async function snapshot(file: string) {
  assertPathNotCredential(file);
  const raw = await readFile(file, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  return { raw, hash: raw === undefined ? null : contentHash(raw) };
}

export async function loadConfig(paths: CliPaths) {
  const { raw, hash } = await snapshot(paths.configFile);
  const parsed = Schema.decodeUnknownOption(ConfigJsonCodec)(raw);
  return { config: Option.isSome(parsed) ? parsed.value : createDefaultConfig(), hash };
}

export async function readConfig(paths: CliPaths): Promise<CliConfig> {
  assertPathNotCredential(paths.configFile);
  try {
    return (await loadConfig(paths)).config;
  } catch {
    return createDefaultConfig();
  }
}

interface CommitGuard {
  lock: SyncLock | undefined;
  expected: string | null;
}

async function checkCommit(file: string, guard: CommitGuard, switching: boolean) {
  const held = await guard.lock?.held();
  // A sync may need to save a drained queue after losing the helper.
  // Source switches always compare the loaded bytes, even with a live lock.
  if ((switching || !held) && (await snapshot(file)).hash !== guard.expected) {
    throw new Error(`${path.basename(file)} changed. Aborting without overwriting it.`);
  }
  if (switching && guard.lock && !held) throw new Error("Sync lock lost. Retry the command.");
}

export async function writeConfig(paths: CliPaths, config: CliConfig, guard?: CommitGuard): Promise<void> {
  assertPathNotCredential(paths.configFile);
  await mkdir(paths.configDir, { recursive: true });
  const raw = JSON.stringify(config, null, 2) + "\n";
  if (guard) await checkCommit(paths.configFile, guard, true);
  await writeFile(paths.configFile, raw, "utf8");
}

export async function readSigningKey(paths: CliPaths): Promise<string | null> {
  assertPathNotCredential(paths.keyFile);
  try {
    const raw = (await readFile(paths.keyFile, "utf8")).trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export async function writeSigningKey(paths: CliPaths, token: string): Promise<void> {
  assertPathNotCredential(paths.keyFile);
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.keyFile, token.trim() + "\n", { encoding: "utf8", mode: 0o600 });
  await chmod(paths.keyFile, 0o600).catch(() => undefined);
}

export async function clearSigningKey(paths: CliPaths): Promise<void> {
  await rm(paths.keyFile, { force: true });
}

export async function readState(paths: CliPaths): Promise<CliState> {
  return (await loadState(paths)).state;
}

function contentHash(raw: string) {
  return createHash("sha256").update(raw).digest("hex");
}

export async function loadState(paths: CliPaths) {
  const { raw, hash } = await snapshot(paths.stateFile);
  const parsed = Schema.decodeUnknownOption(StateJsonCodec)(raw);
  return {
    state: Option.isSome(parsed) ? parsed.value : createEmptyState(),
    hash,
  };
}

export function boundPendingQueues(
  pendingUploads: ReadonlyArray<PendingUploadEntry>,
  pendingReports: ReadonlyArray<PendingReportEntry>,
  v2Streams: ReadonlyArray<ProviderType>,
  maxEntries = MAX_PENDING_QUEUE_SIZE,
) {
  const total = pendingUploads.length + pendingReports.length;
  if (total <= maxEntries) {
    return { pendingUploads, pendingReports, v2Streams };
  }
  const excess = total - maxEntries;
  const dropUploads = Math.min(excess, pendingUploads.length);
  const nextUploads = pendingUploads.slice(dropUploads);
  const dropReports = excess - dropUploads;
  if (dropReports === 0) {
    return { pendingUploads: nextUploads, pendingReports, v2Streams };
  }
  const dropped = pendingReports.slice(0, dropReports);
  const droppedProviders = new Set<ProviderType>(
    dropped.filter(entry => !entry.payload.account_tag).map(entry => entry.payload.provider),
  );
  const { pendingReports: nextReports, v2Streams: nextStreams } = applyDroppedReportRestarts(
    pendingReports.slice(dropReports),
    v2Streams,
    droppedProviders,
  );
  return { pendingUploads: nextUploads, pendingReports: nextReports, v2Streams: nextStreams };
}

export function applyDroppedReportRestarts(
  pendingReports: ReadonlyArray<PendingReportEntry>,
  v2Streams: ReadonlyArray<ProviderType>,
  droppedProviders: ReadonlySet<ProviderType>,
) {
  if (droppedProviders.size === 0) {
    return { pendingReports: [...pendingReports], v2Streams: [...v2Streams] };
  }
  const nextReports = [...pendingReports];
  const restarted = new Set<ProviderType>();
  for (let i = 0; i < nextReports.length; i++) {
    const entry = nextReports[i]!;
    const provider = entry.payload.provider;
    if (entry.payload.account_tag || !droppedProviders.has(provider) || restarted.has(provider) || entry.payload.readings.length === 0) continue;
    restarted.add(provider);
    if (entry.payload.restart !== true) {
      const payload: TelemetryPayloadV2 = { ...entry.payload, restart: true };
      const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32);
      nextReports[i] = { key: `v2:${provider}:${hash}`, payload };
    }
  }
  const nextStreams = v2Streams.filter(p => !droppedProviders.has(p) || restarted.has(p));
  return { pendingReports: nextReports, v2Streams: nextStreams };
}

export async function writeState(paths: CliPaths, state: CliState, lock?: SyncLock, expected?: string | null, switching = false): Promise<string> {
  assertPathNotCredential(paths.stateFile);
  await mkdir(path.dirname(paths.stateFile), { recursive: true });
  const bounded = boundPendingQueues(
    state.pending_uploads,
    state.pending_reports ?? [],
    state.v2_streams ?? [],
  );
  const emittedKeys = new Set<string>(state.emitted_burst_keys.slice(-2_000));
  for (const pending of bounded.pendingUploads) {
    emittedKeys.add(pending.key);
  }
  const persisted: CliState = {
    ...state,
    claude_watermarks: state.claude_watermarks.slice(-500),
    emitted_burst_keys: [...emittedKeys],
    pending_turns: state.pending_turns,
    pending_uploads: [...bounded.pendingUploads],
    ...(state.pending_reports && { pending_reports: bounded.pendingReports }),
    ...(state.v2_streams && { v2_streams: bounded.v2Streams }),
  };
  const raw = JSON.stringify(persisted, null, 2) + "\n";
  if (expected !== undefined) await checkCommit(paths.stateFile, { lock, expected }, switching);
  await writeFile(paths.stateFile, raw, "utf8");
  return contentHash(raw);
}

export function getConfiguredPlanTier(config: CliConfig, provider: ProviderType): PlanTier | undefined {
  return config.plan_tiers[provider];
}
