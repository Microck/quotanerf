import type { Provider } from "./schemas.ts";

export const PRICING_VERSION = "2026-12-15-frozen-v1";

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

export const MODEL_PRICING: ReadonlyMap<string, TokenPriceRates> = new Map([
  // OpenAI Codex models (Dec 2026 frozen reference rates)
  ["gpt-5.3-codex", { inputPer1M: 2.5, cachedInputPer1M: 0.25, cacheWritePer1M: 2.5, outputPer1M: 15.0, reasoningPer1M: 15.0 }],
  ["gpt-5.4-codex", { inputPer1M: 2.5, cachedInputPer1M: 0.25, cacheWritePer1M: 2.5, outputPer1M: 15.0, reasoningPer1M: 15.0 }],
  ["gpt-5.4-mini", { inputPer1M: 0.75, cachedInputPer1M: 0.075, cacheWritePer1M: 0.75, outputPer1M: 4.5, reasoningPer1M: 4.5 }],
  ["gpt-5.5", { inputPer1M: 3.0, cachedInputPer1M: 0.3, cacheWritePer1M: 3.0, outputPer1M: 18.0, reasoningPer1M: 18.0 }],
  ["gpt-5.6-sol", { inputPer1M: 3.0, cachedInputPer1M: 0.3, cacheWritePer1M: 3.0, outputPer1M: 18.0, reasoningPer1M: 18.0 }],
  ["gpt-5.6-terra", { inputPer1M: 5.0, cachedInputPer1M: 0.5, cacheWritePer1M: 5.0, outputPer1M: 25.0, reasoningPer1M: 25.0 }],
  // Anthropic Claude Code models (Dec 2026 frozen reference rates)
  ["claude-sonnet-4-5", { inputPer1M: 3.0, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15.0, reasoningPer1M: 15.0 }],
  ["claude-sonnet-4-6", { inputPer1M: 3.0, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15.0, reasoningPer1M: 15.0 }],
  ["claude-opus-4-5", { inputPer1M: 5.0, cachedInputPer1M: 0.5, cacheWritePer1M: 6.25, outputPer1M: 25.0, reasoningPer1M: 25.0 }],
  ["claude-opus-4-6", { inputPer1M: 5.0, cachedInputPer1M: 0.5, cacheWritePer1M: 6.25, outputPer1M: 25.0, reasoningPer1M: 25.0 }],
  ["claude-haiku-4-5", { inputPer1M: 1.0, cachedInputPer1M: 0.1, cacheWritePer1M: 1.25, outputPer1M: 5.0, reasoningPer1M: 5.0 }],
  // Google Antigravity / Gemini models (Dec 2026 frozen reference rates)
  ["gemini-3.8-flash", { inputPer1M: 0.5, cachedInputPer1M: 0.05, cacheWritePer1M: 0.5, outputPer1M: 3.0, reasoningPer1M: 3.0 }],
  ["gemini-4-neon", { inputPer1M: 2.0, cachedInputPer1M: 0.2, cacheWritePer1M: 2.0, outputPer1M: 12.0, reasoningPer1M: 12.0 }],
  ["gemini-4-carbon", { inputPer1M: 3.5, cachedInputPer1M: 0.35, cacheWritePer1M: 3.5, outputPer1M: 16.0, reasoningPer1M: 16.0 }],
  ["gemini-4-hydrogen", { inputPer1M: 0.6, cachedInputPer1M: 0.06, cacheWritePer1M: 0.6, outputPer1M: 3.5, reasoningPer1M: 3.5 }],
]);

const DEFAULT_PROVIDER_PRICING = {
  codex: { inputPer1M: 2.5, cachedInputPer1M: 0.25, cacheWritePer1M: 2.5, outputPer1M: 15.0, reasoningPer1M: 15.0 },
  claude: { inputPer1M: 3.0, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15.0, reasoningPer1M: 15.0 },
  antigravity: { inputPer1M: 2.0, cachedInputPer1M: 0.2, cacheWritePer1M: 2.0, outputPer1M: 12.0, reasoningPer1M: 12.0 },
} as const satisfies Record<Provider, TokenPriceRates>;

export function resolveTokenPrices(provider: Provider, model?: string): TokenPriceRates {
  if (model !== undefined) {
    const exact = MODEL_PRICING.get(model);
    if (exact !== undefined) return exact;
    for (const [prefix, rates] of MODEL_PRICING.entries()) {
      if (model.startsWith(prefix)) return rates;
    }
  }
  return DEFAULT_PROVIDER_PRICING[provider];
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

export function totalTokensOf(tokens: TokenCountVector): number {
  return (
    tokens.delta_input_tokens +
    tokens.delta_cached_tokens +
    (tokens.delta_cache_write_tokens ?? 0) +
    tokens.delta_output_tokens +
    tokens.delta_reasoning_tokens
  );
}
