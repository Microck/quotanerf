import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  canonicalCanaryMessage,
  defaultPlanTierForProvider,
  floorToUtcHourIso,
  formatUtcIso,
  REFERENCE_WORKLOADS,
  signCanaryMessage,
  type CacheState,
  type CanarySubmission,
  type PlanTier,
  type Provider,
  type ReasoningEffort,
  type TelemetryPayload,
  type WindowType,
} from "@quotanerf/shared";
import { sumTurns } from "./burst-builder.ts";
import type { ClaudeMessageWatermark, FileCursor } from "./config.ts";
import { latestQuotaForWindow, type QuotaSnapshotEvent, type TokenTurnEvent } from "./parsers/types.ts";
import type { CliPaths } from "./paths.ts";
import { scanSingleProvider } from "./scanner.ts";

const execFileAsync = promisify(execFile);

export const CANARY_PROMPT_ID = "deterministic-ts-refactor-v1";

/**
 * Fixed, deterministic synthetic coding benchmark executed inside a fresh temp directory.
 * Keeping the prompt and fixture identical across days ensures unforgeable ground truth.
 */
export const CANARY_PROMPT_TEXT = [
  "Refactor fixture.ts into a pure function calculateInvoiceTotal(lines) that handles",
  "percentage discounts, tax rounding to 2 decimals, and empty arrays without mutating input.",
  "Write the updated fixture.ts and print DONE when finished.",
].join(" ");

const CANARY_WARMUP_PROMPT_TEXT = [
  "Read fixture.ts and summarize its InvoiceLine fields and current rounding behavior in one sentence.",
  "Do not modify fixture.ts.",
].join(" ");

const CANARY_FIXTURE_SOURCE = `export interface InvoiceLine {
  readonly sku: string;
  readonly unitCents: number;
  readonly quantity: number;
  readonly discountPct?: number;
}

export function calculateInvoiceTotal(lines: InvoiceLine[], taxRate: number): number {
  let sum = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    sum += line.unitCents * line.quantity;
  }
  return Math.round(sum * (1 + taxRate)) / 100;
}
`;

export interface CanaryPromptControls {
  readonly reasoningEffort: ReasoningEffort;
  readonly cacheState: CacheState;
  readonly phase: "warmup" | "measured";
}

export interface CanaryRunParams {
  readonly provider: Provider;
  readonly planTier?: PlanTier | undefined;
  readonly windowType: WindowType;
  readonly cacheState: CacheState;
  readonly reasoningEffort: ReasoningEffort;
  readonly machineId: string;
  readonly signingSecret: string;
  readonly paths: CliPaths;
  readonly force?: boolean;
  readonly executePrompt?: (
    provider: Provider,
    workDir: string,
    prompt: string,
    controls: CanaryPromptControls,
  ) => Promise<void>;
}

export interface CanaryRunResult {
  readonly submission: CanarySubmission;
  readonly beforePct: number;
  readonly afterPct: number;
}

/**
 * Validate that the requested Canary effort control can actually be enforced by the
 * target provider CLI rather than silently signing an unverified label.
 */
interface ProviderCliCommand {
  readonly binary: string;
  readonly args: ReadonlyArray<string>;
}

function buildProviderArgs(
  provider: Provider,
  prompt: string,
  effort: ReasoningEffort,
): ProviderCliCommand {
  if (provider === "codex") {
    const args: Array<string> = ["exec", "--skip-git-repo-check"];
    if (effort !== "unknown") {
      args.push("-c", `model_reasoning_effort="${effort}"`);
    }
    args.push(prompt);
    return { binary: "codex", args };
  }
  if (provider === "claude") {
    if (effort === "none" || effort === "xhigh") {
      throw new Error(
        `Unsupported Claude Code Canary reasoning effort "${effort}". Use low, medium, high, or unknown.`,
      );
    }
    const args: Array<string> = ["-p", prompt, "--output-format", "json"];
    if (effort !== "unknown") {
      args.push("--effort", effort);
    }
    return { binary: "claude", args };
  }
  if (effort !== "unknown") {
    throw new Error(
      `Antigravity CLI does not expose a deterministic --effort flag (requested "${effort}"). Pass --effort unknown.`,
    );
  }
  return { binary: "agy", args: ["-p", prompt, "--output-format", "json"] };
}

async function defaultExecutePrompt(
  provider: Provider,
  workDir: string,
  prompt: string,
  controls: CanaryPromptControls,
): Promise<void> {
  const { binary, args } = buildProviderArgs(provider, prompt, controls.reasoningEffort);
  await execFileAsync(binary, [...args], {
    cwd: workDir,
    timeout: 180_000,
  });
}

interface CanaryPayloadInput {
  readonly params: CanaryRunParams;
  readonly startQuota: QuotaSnapshotEvent;
  readonly endQuota: QuotaSnapshotEvent;
  readonly detectedPlanTier: PlanTier | undefined;
  readonly newTurns: ReadonlyArray<TokenTurnEvent>;
  readonly startTs: string;
  readonly endTs: string;
}

function buildCanaryPayload(input: CanaryPayloadInput): TelemetryPayload {
  const { params, startQuota, endQuota, detectedPlanTier, newTurns, startTs, endTs } = input;
  const totals = sumTurns(newTurns);
  const deltaPct = Number(Math.max(0, endQuota.used_percent - startQuota.used_percent).toFixed(4));
  const lastTurn = newTurns[newTurns.length - 1];
  const basePayload: TelemetryPayload = {
    schema_version: 1,
    provider: params.provider,
    plan_tier:
      params.planTier ??
      endQuota.detected_plan_tier ??
      detectedPlanTier ??
      defaultPlanTierForProvider(params.provider),
    model: lastTurn?.model ?? endQuota.model ?? REFERENCE_WORKLOADS[params.provider].referenceModel,
    reasoning_effort: params.reasoningEffort,
    cli_version: lastTurn?.cli_version ?? endQuota.cli_version ?? "unknown",
    window_type: params.windowType,
    window_resets_at_bucket: floorToUtcHourIso(new Date(endQuota.resets_at_iso)),
    bucket_utc: floorToUtcHourIso(new Date(endTs)),
    start_ts: startTs,
    end_ts: endTs,
    machine_id: params.machineId,
    delta_pct: deltaPct,
    delta_input_tokens: totals.inputTokens,
    delta_cached_tokens: totals.cachedTokens,
    delta_output_tokens: totals.outputTokens,
    delta_reasoning_tokens: totals.reasoningTokens,
    turns: Math.max(1, totals.turnCount),
  };
  return totals.cacheWriteTokens > 0
    ? { ...basePayload, delta_cache_write_tokens: totals.cacheWriteTokens }
    : basePayload;
}

function captureWithCursors(
  provider: Provider,
  paths: CliPaths,
  cursors: Map<string, FileCursor>,
  watermarks: Map<string, ClaudeMessageWatermark>,
) {
  return scanSingleProvider({
    provider,
    paths,
    cursors,
    watermarks,
    ignoreCursors: false,
    pollAgy: provider === "antigravity",
  });
}

/**
 * Execute one controlled exclusive-window Canary benchmark run and produce an
 * HMAC-SHA256 signed CanarySubmission ready for /api/v1/canary/ingest.
 * Uses in-memory per-file byte cursors before and after execution so only newly
 * recorded benchmark turns are paired with the measured quota delta regardless of
 * transcript filename ordering.
 */
export async function runCanaryBenchmark(params: CanaryRunParams): Promise<CanaryRunResult> {
  // Validate default runner controls upfront before touching local activity or creating temp dirs.
  if (params.executePrompt === undefined) {
    buildProviderArgs(params.provider, CANARY_PROMPT_TEXT, params.reasoningEffort);
  }

  const cursors = new Map<string, FileCursor>();
  const watermarks = new Map<string, ClaudeMessageWatermark>();
  const runner = params.executePrompt ?? defaultExecutePrompt;

  let before = await captureWithCursors(params.provider, params.paths, cursors, watermarks);
  const nowMs = Date.now();

  if (params.force !== true) {
    const latestTurnMs = before.turns.reduce((acc, t) => Math.max(acc, t.timestamp_ms), 0);
    if (latestTurnMs > 0 && nowMs - latestTurnMs < 10 * 60 * 1000) {
      throw new Error(
        "Exclusive-window guard: local activity detected within the last 10 minutes. Wait for idle hours or pass --force.",
      );
    }
  }

  const workDir = await mkdtemp(path.join(tmpdir(), "quotanerf-canary-"));
  let startQuota = latestQuotaForWindow(before.quotas, params.windowType);
  let startTs = formatUtcIso();
  let after: Awaited<ReturnType<typeof captureWithCursors>>;
  let endTs = startTs;

  try {
    await writeFile(path.join(workDir, "fixture.ts"), CANARY_FIXTURE_SOURCE, "utf8");

    // For warm-cache benchmarks, run a priming turn first, then snapshot fresh cursors
    // and baseline quota before executing the measured turn.
    if (params.cacheState === "warm") {
      await runner(params.provider, workDir, CANARY_WARMUP_PROMPT_TEXT, {
        reasoningEffort: params.reasoningEffort,
        cacheState: "warm",
        phase: "warmup",
      });
      before = await captureWithCursors(params.provider, params.paths, cursors, watermarks);
      startQuota = latestQuotaForWindow(before.quotas, params.windowType) ?? startQuota;
    }

    if (startQuota === undefined) {
      throw new Error(
        `No baseline ${params.windowType} quota reading found for ${params.provider}. Run one turn first so a settled baseline exists.`,
      );
    }

    startTs = formatUtcIso();
    await runner(params.provider, workDir, CANARY_PROMPT_TEXT, {
      reasoningEffort: params.reasoningEffort,
      cacheState: params.cacheState,
      phase: "measured",
    });

    // Scanning again with the populated in-memory cursors yields strictly the turns appended during this run.
    after = await captureWithCursors(params.provider, params.paths, cursors, watermarks);
    endTs = formatUtcIso();
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  const endQuota = latestQuotaForWindow(after.quotas, params.windowType);
  if (endQuota === undefined) {
    throw new Error(`No post-run ${params.windowType} quota reading found for ${params.provider}.`);
  }
  if (endQuota.resets_at_iso !== startQuota.resets_at_iso) {
    throw new Error("Canary run crossed a quota reset boundary; discarding measurement.");
  }

  const payload = buildCanaryPayload({
    params,
    startQuota,
    endQuota,
    detectedPlanTier: before.detectedPlanTier,
    newTurns: after.turns,
    startTs,
    endTs,
  });

  const signedAt = endTs;
  const nonce = randomUUID();
  const message = canonicalCanaryMessage(
    signedAt,
    nonce,
    CANARY_PROMPT_ID,
    params.cacheState,
    payload,
  );
  const signature = await signCanaryMessage(params.signingSecret, message);

  return {
    submission: {
      payload,
      prompt_id: CANARY_PROMPT_ID,
      cache_state: params.cacheState,
      signed_at: signedAt,
      nonce,
      signature,
    },
    beforePct: startQuota.used_percent,
    afterPct: endQuota.used_percent,
  };
}
