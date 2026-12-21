import type { Provider } from "./schemas.ts";

/**
 * Frozen public API list prices in USD per 1,000,000 mutually exclusive tokens.
 * Keeping these frozen prevents provider API price cuts or hikes from masquerading
 * as a subscription quota nerf in longitudinal charts.
 */
export interface TokenPriceRates {
  readonly inputPer1M: number;
  readonly cachedInputPer1M: number;
  readonly cacheWritePer1M: number;
  readonly outputPer1M: number;
  readonly reasoningPer1M: number;
}

/**
 * Fixed reference workload per provider (mutually exclusive token counts for one
 * standardized coding burst). Evaluating estimated beta_k on this frozen mix keeps
 * Standardized Implied Window Value ($) invariant to user model or cache-hit shifts.
 */
export interface ReferenceWorkload {
  readonly provider: Provider;
  readonly label: string;
  readonly referenceModel: string;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly frozenUsd: number;
}

interface CatalogRevision {
  readonly version: string;
  readonly additions: readonly (TokenPriceRates & { readonly provider: Provider; readonly model: string })[];
}

// Append reviewed models in a new revision. Never reprice a published reference.
const revisions: readonly CatalogRevision[] = [{
  version: "2026-12-15-frozen-v1",
  additions: [
    { provider: "codex", model: "gpt-5.3-codex", inputPer1M: 2.5, cachedInputPer1M: 0.25, cacheWritePer1M: 2.5, outputPer1M: 15.0, reasoningPer1M: 15.0 },
    { provider: "codex", model: "gpt-5.4-codex", inputPer1M: 2.5, cachedInputPer1M: 0.25, cacheWritePer1M: 2.5, outputPer1M: 15.0, reasoningPer1M: 15.0 },
    { provider: "codex", model: "gpt-5.4-mini", inputPer1M: 0.75, cachedInputPer1M: 0.075, cacheWritePer1M: 0.75, outputPer1M: 4.5, reasoningPer1M: 4.5 },
    { provider: "codex", model: "gpt-5.5", inputPer1M: 3.0, cachedInputPer1M: 0.3, cacheWritePer1M: 3.0, outputPer1M: 18.0, reasoningPer1M: 18.0 },
    { provider: "codex", model: "gpt-5.6-sol", inputPer1M: 3.0, cachedInputPer1M: 0.3, cacheWritePer1M: 3.0, outputPer1M: 18.0, reasoningPer1M: 18.0 },
    { provider: "codex", model: "gpt-5.6-terra", inputPer1M: 5.0, cachedInputPer1M: 0.5, cacheWritePer1M: 5.0, outputPer1M: 25.0, reasoningPer1M: 25.0 },
    { provider: "claude", model: "claude-sonnet-4-5", inputPer1M: 3.0, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15.0, reasoningPer1M: 15.0 },
    { provider: "claude", model: "claude-sonnet-4-6", inputPer1M: 3.0, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15.0, reasoningPer1M: 15.0 },
    { provider: "claude", model: "claude-opus-4-5", inputPer1M: 5.0, cachedInputPer1M: 0.5, cacheWritePer1M: 6.25, outputPer1M: 25.0, reasoningPer1M: 25.0 },
    { provider: "claude", model: "claude-opus-4-6", inputPer1M: 5.0, cachedInputPer1M: 0.5, cacheWritePer1M: 6.25, outputPer1M: 25.0, reasoningPer1M: 25.0 },
    { provider: "claude", model: "claude-haiku-4-5", inputPer1M: 1.0, cachedInputPer1M: 0.1, cacheWritePer1M: 1.25, outputPer1M: 5.0, reasoningPer1M: 5.0 },
    { provider: "antigravity", model: "gemini-3.8-flash", inputPer1M: 0.5, cachedInputPer1M: 0.05, cacheWritePer1M: 0.5, outputPer1M: 3.0, reasoningPer1M: 3.0 },
    { provider: "antigravity", model: "gemini-4-neon", inputPer1M: 2.0, cachedInputPer1M: 0.2, cacheWritePer1M: 2.0, outputPer1M: 12.0, reasoningPer1M: 12.0 },
    { provider: "antigravity", model: "gemini-4-carbon", inputPer1M: 3.5, cachedInputPer1M: 0.35, cacheWritePer1M: 3.5, outputPer1M: 16.0, reasoningPer1M: 16.0 },
    { provider: "antigravity", model: "gemini-4-hydrogen", inputPer1M: 0.6, cachedInputPer1M: 0.06, cacheWritePer1M: 0.6, outputPer1M: 3.5, reasoningPer1M: 3.5 },
  ],
}];

export const PRICING_VERSION = revisions[revisions.length - 1]!.version;
export const PRICING_TABLE = revisions.flatMap(revision => revision.additions);
const byModel = new Map<string, TokenPriceRates>();
for (const row of PRICING_TABLE) {
  const key = `${row.provider}:${row.model}`;
  if (byModel.has(key)) throw new Error(`Duplicate frozen rate for ${key}`);
  byModel.set(key, row);
}

const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)$/;
const DATE_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

export function normalizePricingModel(model: string): string {
  return model.replace(EFFORT_SUFFIX, "").replace(DATE_SUFFIX, "");
}

export function resolveTokenPrices(provider: Provider, model: string) {
  return byModel.get(`${provider}:${model}`) ?? byModel.get(`${provider}:${normalizePricingModel(model)}`);
}

export interface TokenCountVector {
  readonly delta_input_tokens: number;
  readonly delta_cached_tokens: number;
  readonly delta_cache_write_tokens?: number | undefined;
  readonly delta_output_tokens: number;
  readonly delta_reasoning_tokens: number;
}

export function computeTokenUsd(tokens: TokenCountVector, rates: TokenPriceRates): number {
  const cacheWrite = tokens.delta_cache_write_tokens ?? 0;
  return (
    (tokens.delta_input_tokens / 1_000_000) * rates.inputPer1M +
    (tokens.delta_cached_tokens / 1_000_000) * rates.cachedInputPer1M +
    (cacheWrite / 1_000_000) * rates.cacheWritePer1M +
    (tokens.delta_output_tokens / 1_000_000) * rates.outputPer1M +
    (tokens.delta_reasoning_tokens / 1_000_000) * rates.reasoningPer1M
  );
}

function makeReferenceWorkload(
  provider: Provider,
  label: string,
  referenceModel: string,
  counts: {
    readonly inputTokens: number;
    readonly cachedTokens: number;
    readonly cacheWriteTokens: number;
    readonly outputTokens: number;
    readonly reasoningTokens: number;
  },
): ReferenceWorkload {
  const rates = resolveTokenPrices(provider, referenceModel);
  if (!rates) throw new Error(`Missing reference price for ${referenceModel}`);
  const frozenUsd = computeTokenUsd(
    {
      delta_input_tokens: counts.inputTokens,
      delta_cached_tokens: counts.cachedTokens,
      delta_cache_write_tokens: counts.cacheWriteTokens,
      delta_output_tokens: counts.outputTokens,
      delta_reasoning_tokens: counts.reasoningTokens,
    },
    rates,
  );
  return {
    provider,
    label,
    referenceModel,
    ...counts,
    frozenUsd: Number(frozenUsd.toFixed(6)),
  };
}

export const REFERENCE_WORKLOADS = {
  codex: makeReferenceWorkload("codex", "Standard 12-turn Codex coding burst", "gpt-5.3-codex", {
    inputTokens: 120_000,
    cachedTokens: 980_000,
    cacheWriteTokens: 0,
    outputTokens: 14_000,
    reasoningTokens: 9_000,
  }),
  claude: makeReferenceWorkload("claude", "Standard 12-turn Claude Code coding burst", "claude-sonnet-4-6", {
    inputTokens: 80_000,
    cachedTokens: 900_000,
    cacheWriteTokens: 60_000,
    outputTokens: 18_000,
    reasoningTokens: 6_000,
  }),
  antigravity: makeReferenceWorkload("antigravity", "Standard 12-turn Antigravity coding burst", "gemini-4-neon", {
    inputTokens: 130_000,
    cachedTokens: 850_000,
    cacheWriteTokens: 0,
    outputTokens: 16_000,
    reasoningTokens: 8_000,
  }),
} as const satisfies Record<Provider, ReferenceWorkload>;

export interface ModelTokenUsage {
  readonly model: string;
  readonly input_tokens: number;
  readonly cached_tokens: number;
  readonly cache_write_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
}

/**
 * Price a burst that used several models. Returns one rate per token type, each the
 * token-weighted average of the models' rates, so that
 * computeTokenUsd(burst totals, blended) equals the sum of each model's own cost and
 * the estimator's reference-price scaling stays exact per model.
 * Returns undefined when any model with tokens has no known rate.
 */
export function blendTokenPrices(
  usages: ReadonlyArray<ModelTokenUsage>,
  resolve: (model: string) => TokenPriceRates | undefined,
): TokenPriceRates | undefined {
  const keys = ["inputPer1M", "cachedInputPer1M", "cacheWritePer1M", "outputPer1M", "reasoningPer1M"] as const;
  const fields = ["input_tokens", "cached_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens"] as const;
  const cost = [0, 0, 0, 0, 0];
  const tokens = [0, 0, 0, 0, 0];
  let fallback: TokenPriceRates | undefined;
  for (const usage of usages) {
    const used = fields.reduce((sum, field) => sum + usage[field], 0);
    if (used === 0) continue;
    const rates = resolve(usage.model);
    if (rates === undefined) return undefined;
    fallback ??= rates;
    fields.forEach((field, i) => {
      cost[i]! += usage[field] * rates[keys[i]!];
      tokens[i]! += usage[field];
    });
  }
  if (fallback === undefined) return undefined;
  const blended = (i: number) => (tokens[i]! > 0 ? cost[i]! / tokens[i]! : fallback[keys[i]!]);
  return {
    inputPer1M: blended(0),
    cachedInputPer1M: blended(1),
    cacheWritePer1M: blended(2),
    outputPer1M: blended(3),
    reasoningPer1M: blended(4),
  };
}

export function totalTokensOf(tokens: TokenCountVector): number {
  return (
    tokens.delta_input_tokens +
    tokens.delta_cached_tokens +
    (tokens.delta_cache_write_tokens ?? 0) +
    tokens.delta_output_tokens +
    tokens.delta_reasoning_tokens
  );
}
