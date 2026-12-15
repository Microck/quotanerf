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
import { latestQuotaForWindow } from "./parsers/types.ts";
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
  readonly executePrompt?: (provider: Provider, workDir: string, prompt: string) => Promise<void>;
}

export interface CanaryRunResult {
  readonly submission: CanarySubmission;
  readonly beforePct: number;
  readonly afterPct: number;
}

async function defaultExecutePrompt(
  provider: Provider,
  workDir: string,
  prompt: string,
): Promise<void> {
  if (provider === "codex") {
    await execFileAsync("codex", ["exec", "--skip-git-repo-check", prompt], {
      cwd: workDir,
      timeout: 180_000,
    });
    return;
  }
  if (provider === "claude") {
    await execFileAsync("claude", ["-p", prompt, "--output-format", "json"], {
      cwd: workDir,
      timeout: 180_000,
    });
    return;
  }
  await execFileAsync("agy", ["-p", prompt, "--output-format", "json"], {
    cwd: workDir,
    timeout: 180_000,
  });
}

function captureProviderState(provider: Provider, paths: CliPaths) {
  return scanSingleProvider({
    provider,
    paths,
    cursors: new Map(),
    watermarks: new Map(),
    ignoreCursors: true,
    pollAgy: provider === "antigravity",
  });
}

/**
 * Execute one controlled exclusive-window Canary benchmark run and produce an
 * HMAC-SHA256 signed CanarySubmission ready for /api/v1/canary/ingest.
 */
export async function runCanaryBenchmark(params: CanaryRunParams): Promise<CanaryRunResult> {
  const before = await captureProviderState(params.provider, params.paths);
  const nowMs = Date.now();

  if (params.force !== true) {
    const latestTurnMs = before.turns.reduce((acc, t) => Math.max(acc, t.timestamp_ms), 0);
    if (latestTurnMs > 0 && nowMs - latestTurnMs < 10 * 60 * 1000) {
      throw new Error(
        "Exclusive-window guard: local activity detected within the last 10 minutes. Wait for idle hours or pass --force.",
      );
    }
  }

  const startQuota = latestQuotaForWindow(before.quotas, params.windowType);
  if (startQuota === undefined) {
    throw new Error(
      `No baseline ${params.windowType} quota reading found for ${params.provider}. Run one turn first so a settled baseline exists.`,
    );
  }

  const startTs = formatUtcIso();
  const startTurnCount = before.turns.length;

  const workDir = await mkdtemp(path.join(tmpdir(), "quotanerf-canary-"));
  try {
    await writeFile(path.join(workDir, "fixture.ts"), CANARY_FIXTURE_SOURCE, "utf8");
    const runner = params.executePrompt ?? defaultExecutePrompt;
    await runner(params.provider, workDir, CANARY_PROMPT_TEXT);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  const after = await captureProviderState(params.provider, params.paths);
  const endTs = formatUtcIso();

  const endQuota = latestQuotaForWindow(after.quotas, params.windowType);
  if (endQuota === undefined) {
    throw new Error(`No post-run ${params.windowType} quota reading found for ${params.provider}.`);
  }
  if (endQuota.resets_at_iso !== startQuota.resets_at_iso) {
    throw new Error("Canary run crossed a quota reset boundary; discarding measurement.");
  }

  const newTurns = after.turns.slice(startTurnCount);
  const totals = sumTurns(newTurns);
  const deltaPct = Number(Math.max(0, endQuota.used_percent - startQuota.used_percent).toFixed(4));
  const lastTurn = newTurns[newTurns.length - 1];
  const basePayload: TelemetryPayload = {
    schema_version: 1,
    provider: params.provider,
    plan_tier:
      params.planTier ??
      endQuota.detected_plan_tier ??
      before.detectedPlanTier ??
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
  const payload: TelemetryPayload =
    totals.cacheWriteTokens > 0
      ? { ...basePayload, delta_cache_write_tokens: totals.cacheWriteTokens }
      : basePayload;

  const signedAt = endTs;
  const nonce = randomUUID();
  const message = canonicalCanaryMessage(
    signedAt,
    nonce,
    CANARY_PROMPT_ID,
    params.cacheState,
    JSON.stringify(payload),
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
