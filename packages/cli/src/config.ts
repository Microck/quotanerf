import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Option, Schema } from "effect";
import { PlanTier, type Provider } from "@quotanerf/shared";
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

export const CliState = Schema.Struct({
  version: Schema.Literal(1),
  cursors: Schema.Array(FileCursor),
  claude_watermarks: Schema.Array(ClaudeMessageWatermark),
  emitted_burst_keys: Schema.Array(Schema.String),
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
  };
}

export async function readConfig(paths: CliPaths): Promise<CliConfig> {
  assertPathNotCredential(paths.configFile);
  try {
    const raw = await readFile(paths.configFile, "utf8");
    const parsed = Schema.decodeUnknownOption(ConfigJsonCodec)(raw);
    if (Option.isSome(parsed)) return parsed.value;
    return createDefaultConfig();
  } catch {
    return createDefaultConfig();
  }
}

export async function writeConfig(paths: CliPaths, config: CliConfig): Promise<void> {
  assertPathNotCredential(paths.configFile);
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.configFile, JSON.stringify(config, null, 2) + "\n", "utf8");
}

export async function readContributorToken(paths: CliPaths): Promise<string | null> {
  assertPathNotCredential(paths.tokenFile);
  try {
    const raw = (await readFile(paths.tokenFile, "utf8")).trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export async function writeContributorToken(paths: CliPaths, token: string): Promise<void> {
  assertPathNotCredential(paths.tokenFile);
  await mkdir(paths.configDir, { recursive: true });
  await writeFile(paths.tokenFile, token.trim() + "\n", { encoding: "utf8", mode: 0o600 });
  await chmod(paths.tokenFile, 0o600).catch(() => undefined);
}

export async function clearContributorToken(paths: CliPaths): Promise<void> {
  await rm(paths.tokenFile, { force: true });
}

export async function readState(paths: CliPaths): Promise<CliState> {
  assertPathNotCredential(paths.stateFile);
  try {
    const raw = await readFile(paths.stateFile, "utf8");
    const parsed = Schema.decodeUnknownOption(StateJsonCodec)(raw);
    if (Option.isSome(parsed)) return parsed.value;
    return createEmptyState();
  } catch {
    return createEmptyState();
  }
}

export async function writeState(paths: CliPaths, state: CliState): Promise<void> {
  assertPathNotCredential(paths.stateFile);
  await mkdir(path.dirname(paths.stateFile), { recursive: true });
  // Keep emitted_burst_keys and claude_watermarks bounded so state stays small.
  const trimmed: CliState = {
    ...state,
    claude_watermarks: state.claude_watermarks.slice(-500),
    emitted_burst_keys: state.emitted_burst_keys.slice(-2_000),
  };
  await writeFile(paths.stateFile, JSON.stringify(trimmed, null, 2) + "\n", "utf8");
}

export function getConfiguredPlanTier(config: CliConfig, provider: Provider): PlanTier | undefined {
  return config.plan_tiers[provider];
}
