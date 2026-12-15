import {
  computeTokenUsd,
  REFERENCE_WORKLOADS,
  resolveTokenPrices,
  totalTokensOf,
  type TokenCountVector,
} from "./pricing.ts";
import type { BetaWeights, Provider } from "./schemas.ts";

export interface QuotaObservation extends TokenCountVector {
  readonly contributor_hash: string;
  readonly delta_pct: number;
  readonly model?: string | undefined;
}

export interface QuantileFitResult {
  readonly quantile: number;
  readonly beta: readonly [number, number, number, number, number];
  readonly impliedWindowUsd: number;
  readonly weights: BetaWeights;
}

export interface WindowValueEstimate {
  readonly q20Usd: number;
  readonly q25Usd: number;
  readonly q30Usd: number;
  readonly q50Usd: number;
  readonly ci95LowUsd: number;
  readonly ci95HighUsd: number;
  readonly iqrP25Usd: number;
  readonly iqrP75Usd: number;
  readonly betaQ25: BetaWeights;
  readonly betaQ50: BetaWeights;
  readonly uniqueContributors: number;
  readonly burstCount: number;
}

export interface EstimatorOptions {
  readonly bootstrapSamples?: number;
  readonly seed?: number;
  readonly ridgeStrength?: number;
}

type BetaTuple = readonly [number, number, number, number, number];

interface PreparedDataset {
  readonly valid: ReadonlyArray<QuotaObservation>;
  readonly features: Float64Array;
  readonly targets: Float64Array;
  readonly ratios: Float64Array;
  readonly refRates: readonly [number, number, number, number, number];
}

const FEATURE_COUNT = 5;
const IRLS_ITERATIONS = 28;
const COORD_SWEEPS = 12;
const HUBER_DELTA = 1e-3;
const MAX_TOKENS_PER_PCT = 1_000_000_000;

function isValidObservation(obs: QuotaObservation): boolean {
  return obs.delta_pct > 0 && totalTokensOf(obs) > 0;
}

/**
 * Deterministic Mulberry32 PRNG so contributor-level bootstrap CIs and local seed
 * generation are reproducible across test runs, Cron executions, and public audits.
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function percentDelta(current: number | null, baseline: number | null): number | null {
  if (current === null || baseline === null || baseline <= 0) return null;
  return Number((((current - baseline) / baseline) * 100).toFixed(2));
}

export function weightedQuantile(
  values: ReadonlyArray<number>,
  weights: ReadonlyArray<number>,
  q: number,
): number {
  if (values.length === 0) return 0;
  const pairs: Array<{ readonly value: number; readonly weight: number }> = [];
  let totalWeight = 0;
  for (let i = 0; i < values.length; i++) {
    const value = values[i] ?? 0;
    const weight = weights[i] ?? 0;
    if (weight > 0 && Number.isFinite(value)) {
      pairs.push({ value, weight });
      totalWeight += weight;
    }
  }
  if (pairs.length === 0 || totalWeight <= 0) return 0;
  pairs.sort((a, b) => a.value - b.value);

  const target = Math.min(1, Math.max(0, q)) * totalWeight;
  let cumulative = 0;
  for (const pair of pairs) {
    cumulative += pair.weight;
    if (cumulative >= target) return pair.value;
  }
  return pairs[pairs.length - 1]?.value ?? 0;
}

function sortedQuantile(sorted: ReadonlyArray<number>, q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

export function median(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

export function equalContributorWeights(
  observations: ReadonlyArray<QuotaObservation>,
): ReadonlyArray<number> {
  const counts = new Map<string, number>();
  for (const obs of observations) {
    counts.set(obs.contributor_hash, (counts.get(obs.contributor_hash) ?? 0) + 1);
  }
  const uniqueCount = Math.max(1, counts.size);
  return observations.map((obs) => {
    const count = counts.get(obs.contributor_hash) ?? 1;
    return 1 / (count * uniqueCount);
  });
}

function prepareDataset(
  observations: ReadonlyArray<QuotaObservation>,
  provider: Provider,
): PreparedDataset {
  const valid = observations.filter(isValidObservation);
  const n = valid.length;
  const features = new Float64Array(n * FEATURE_COUNT);
  const targets = new Float64Array(n);
  const ratios = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const obs = valid[i];
    if (obs === undefined) continue;
    const base = i * FEATURE_COUNT;
    features[base] = obs.delta_input_tokens / 1_000_000;
    features[base + 1] = obs.delta_cached_tokens / 1_000_000;
    features[base + 2] = (obs.delta_cache_write_tokens ?? 0) / 1_000_000;
    features[base + 3] = obs.delta_output_tokens / 1_000_000;
    features[base + 4] = obs.delta_reasoning_tokens / 1_000_000;
    targets[i] = obs.delta_pct;
    const usd = computeTokenUsd(obs, resolveTokenPrices(provider, obs.model));
    ratios[i] = usd > 1e-6 ? obs.delta_pct / usd : 0;
  }

  const ref = resolveTokenPrices(provider, REFERENCE_WORKLOADS[provider].referenceModel);
  return {
    valid,
    features,
    targets,
    ratios,
    refRates: [
      ref.inputPer1M,
      ref.cachedInputPer1M,
      ref.cacheWritePer1M,
      ref.outputPer1M,
      ref.reasoningPer1M,
    ],
  };
}

function priorFromRatios(
  ratios: Float64Array,
  weights: ReadonlyArray<number>,
  refRates: BetaTuple,
  quantile: number,
): BetaTuple {
  const validRatios: Array<number> = [];
  const validWeights: Array<number> = [];
  for (let i = 0; i < ratios.length; i++) {
    const ratio = ratios[i] ?? 0;
    if (ratio > 0) {
      validRatios.push(ratio);
      validWeights.push(weights[i] ?? 0);
    }
  }
  const pctPerUsd = Math.max(1e-4, weightedQuantile(validRatios, validWeights, quantile));
  return [
    pctPerUsd * refRates[0],
    pctPerUsd * refRates[1],
    pctPerUsd * refRates[2],
    pctPerUsd * refRates[3],
    pctPerUsd * refRates[4],
  ];
}

function solveNonNegGram(
  gram: Float64Array,
  rhs: Float64Array,
  beta: Float64Array,
): void {
  for (let sweep = 0; sweep < COORD_SWEEPS; sweep++) {
    for (let k = 0; k < FEATURE_COUNT; k++) {
      const base = k * FEATURE_COUNT;
      const diag = gram[base + k] ?? 0;
      if (diag <= 0) continue;
      let offDiag = 0;
      for (let j = 0; j < FEATURE_COUNT; j++) {
        if (j !== k) offDiag += (gram[base + j] ?? 0) * (beta[j] ?? 0);
      }
      beta[k] = Math.max(0, ((rhs[k] ?? 0) - offDiag) / diag);
    }
  }
}

function accumulateRowIntoGram(
  features: Float64Array,
  fBase: number,
  yi: number,
  w: number,
  gram: Float64Array,
  rhs: Float64Array,
): void {
  for (let k = 0; k < FEATURE_COUNT; k++) {
    const xk = features[fBase + k] ?? 0;
    if (xk === 0) continue;
    const wxk = w * xk;
    rhs[k] = (rhs[k] ?? 0) + wxk * yi;
    const gBase = k * FEATURE_COUNT;
    for (let j = k; j < FEATURE_COUNT; j++) {
      const xj = features[fBase + j] ?? 0;
      if (xj === 0) continue;
      const next = (gram[gBase + j] ?? 0) + wxk * xj;
      gram[gBase + j] = next;
      if (j !== k) gram[j * FEATURE_COUNT + k] = next;
    }
  }
}

function predictRow(features: Float64Array, fBase: number, beta: Float64Array): number {
  let pred = 0;
  for (let k = 0; k < FEATURE_COUNT; k++) {
    pred += (features[fBase + k] ?? 0) * (beta[k] ?? 0);
  }
  return pred;
}

/**
 * Single-pass fused IRLS weight calculation + 5x5 weighted normal equation accumulation
 * reusing pre-allocated buffers so bootstrap iterations avoid per-iteration allocations.
 */
function runFusedIrlsStep(
  features: Float64Array,
  targets: Float64Array,
  sampleWeights: ReadonlyArray<number>,
  rowIndices: ReadonlyArray<number> | null,
  beta: Float64Array,
  prior: BetaTuple,
  quantile: number,
  lambda: number,
  gram: Float64Array,
  rhs: Float64Array,
): void {
  gram.fill(0);
  for (let k = 0; k < FEATURE_COUNT; k++) {
    gram[k * FEATURE_COUNT + k] = lambda;
    rhs[k] = lambda * (prior[k] ?? 0);
  }

  const count = rowIndices !== null ? rowIndices.length : targets.length;
  for (let pos = 0; pos < count; pos++) {
    const idx = rowIndices !== null ? (rowIndices[pos] ?? 0) : pos;
    const baseWeight = sampleWeights[pos] ?? 0;
    if (baseWeight <= 0) continue;

    const fBase = idx * FEATURE_COUNT;
    const yi = targets[idx] ?? 0;
    const residual = yi - predictRow(features, fBase, beta);
    const w =
      (baseWeight * (residual >= 0 ? quantile : 1 - quantile)) /
      Math.max(Math.abs(residual), HUBER_DELTA);
    if (w > 0) {
      accumulateRowIntoGram(features, fBase, yi, w, gram, rhs);
    }
  }

  solveNonNegGram(gram, rhs, beta);
}

function fitPreparedQuantile(
  dataset: PreparedDataset,
  sampleWeights: ReadonlyArray<number>,
  rowIndices: ReadonlyArray<number> | null,
  quantile: number,
  baseRidge: number,
  gram: Float64Array,
  rhs: Float64Array,
): BetaTuple {
  const count = rowIndices !== null ? rowIndices.length : dataset.valid.length;
  if (count === 0) return [0, 0, 0, 0, 0];

  const subsetRatios =
    rowIndices !== null
      ? Float64Array.from(rowIndices, (idx) => dataset.ratios[idx] ?? 0)
      : dataset.ratios;
  const prior = priorFromRatios(subsetRatios, sampleWeights, dataset.refRates, quantile);
  const lambda = baseRidge / Math.max(1, count);
  const beta = Float64Array.from(prior);

  for (let iter = 0; iter < IRLS_ITERATIONS; iter++) {
    const prev0 = beta[0] ?? 0;
    const prev3 = beta[3] ?? 0;
    runFusedIrlsStep(
      dataset.features,
      dataset.targets,
      sampleWeights,
      rowIndices,
      beta,
      prior,
      quantile,
      lambda,
      gram,
      rhs,
    );
    const delta = Math.abs((beta[0] ?? 0) - prev0) + Math.abs((beta[3] ?? 0) - prev3);
    if (iter > 6 && delta < 1e-4) break;
  }

  return [beta[0] ?? 0, beta[1] ?? 0, beta[2] ?? 0, beta[3] ?? 0, beta[4] ?? 0];
}

export function betaTupleToWeights(beta: BetaTuple): BetaWeights {
  const [bIn, bCached, bWrite, bOut, bReason] = beta;
  const safeTokensPerPct = (pctPer1M: number): number =>
    pctPer1M > 1e-6 ? Math.min(MAX_TOKENS_PER_PCT, Math.round(1_000_000 / pctPer1M)) : 0;

  return {
    pct_per_1m_input: Number(bIn.toFixed(4)),
    pct_per_1m_cached: Number(bCached.toFixed(4)),
    pct_per_1m_cache_write: Number(bWrite.toFixed(4)),
    pct_per_1m_output: Number(bOut.toFixed(4)),
    pct_per_1m_reasoning: Number(bReason.toFixed(4)),
    tokens_per_1pct_input: safeTokensPerPct(bIn),
    tokens_per_1pct_cached: safeTokensPerPct(bCached),
    tokens_per_1pct_cache_write: safeTokensPerPct(bWrite),
    tokens_per_1pct_output: safeTokensPerPct(bOut),
    tokens_per_1pct_reasoning: safeTokensPerPct(bReason),
    cache_discount_ratio: bIn > 1e-6 ? Number((bCached / bIn).toFixed(4)) : 0,
    reasoning_multiplier: bOut > 1e-6 ? Number((bReason / bOut).toFixed(4)) : 1,
  };
}

export function evaluateImpliedWindowUsd(beta: BetaTuple, provider: Provider): number {
  const ref = REFERENCE_WORKLOADS[provider];
  const refQuotaPct =
    beta[0] * (ref.inputTokens / 1_000_000) +
    beta[1] * (ref.cachedTokens / 1_000_000) +
    beta[2] * (ref.cacheWriteTokens / 1_000_000) +
    beta[3] * (ref.outputTokens / 1_000_000) +
    beta[4] * (ref.reasoningTokens / 1_000_000);
  if (refQuotaPct <= 1e-6) return 0;
  return Number(((100 / refQuotaPct) * ref.frozenUsd).toFixed(2));
}

/**
 * Fit non-negative equal-contributor-weighted quantile regression:
 *   delta_q_i = sum_k beta_k * T_ik + eps_i
 * using smoothed pinball-loss IRLS with weak shrinkage toward the API-price-proportional
 * prior so unobserved token categories remain identifiable without biasing active features.
 */
export function fitWeightedQuantileRegression(
  observations: ReadonlyArray<QuotaObservation>,
  provider: Provider,
  quantile: number,
  options?: EstimatorOptions,
): QuantileFitResult {
  const dataset = prepareDataset(observations, provider);
  if (dataset.valid.length === 0) {
    const zeros: BetaTuple = [0, 0, 0, 0, 0];
    return {
      quantile,
      beta: zeros,
      impliedWindowUsd: 0,
      weights: betaTupleToWeights(zeros),
    };
  }

  const weights = equalContributorWeights(dataset.valid);
  const gram = new Float64Array(FEATURE_COUNT * FEATURE_COUNT);
  const rhs = new Float64Array(FEATURE_COUNT);
  const tuple = fitPreparedQuantile(
    dataset,
    weights,
    null,
    quantile,
    options?.ridgeStrength ?? 0.02,
    gram,
    rhs,
  );
  return {
    quantile,
    beta: tuple,
    impliedWindowUsd: evaluateImpliedWindowUsd(tuple, provider),
    weights: betaTupleToWeights(tuple),
  };
}

export function estimateBurstImpliedUsd(obs: QuotaObservation, provider: Provider): number {
  const rates = resolveTokenPrices(provider, obs.model);
  const usd = computeTokenUsd(obs, rates);
  if (obs.delta_pct <= 0 || usd <= 0) return 0;
  return Number(((usd / obs.delta_pct) * 100).toFixed(2));
}

export function groupImpliedUsdByContributor(
  observations: ReadonlyArray<QuotaObservation>,
  provider: Provider,
): Map<string, Array<number>> {
  const byContrib = new Map<string, Array<number>>();
  for (const obs of observations) {
    const usd = estimateBurstImpliedUsd(obs, provider);
    if (usd <= 0) continue;
    const existing = byContrib.get(obs.contributor_hash);
    if (existing !== undefined) existing.push(usd);
    else byContrib.set(obs.contributor_hash, [usd]);
  }
  return byContrib;
}

function groupIndicesByContributor(
  valid: ReadonlyArray<QuotaObservation>,
): ReadonlyArray<ReadonlyArray<number>> {
  const groups = new Map<string, Array<number>>();
  for (let i = 0; i < valid.length; i++) {
    const obs = valid[i];
    if (obs === undefined) continue;
    const existing = groups.get(obs.contributor_hash);
    if (existing !== undefined) existing.push(i);
    else groups.set(obs.contributor_hash, [i]);
  }
  return [...groups.values()];
}

function computeContributorIqr(
  groups: ReadonlyArray<ReadonlyArray<number>>,
  valid: ReadonlyArray<QuotaObservation>,
  provider: Provider,
): readonly [number, number] {
  const perContributor: Array<number> = [];
  for (const group of groups) {
    const values: Array<number> = [];
    for (const idx of group) {
      const obs = valid[idx];
      if (obs === undefined) continue;
      const usd = estimateBurstImpliedUsd(obs, provider);
      if (usd > 0) values.push(usd);
    }
    if (values.length > 0) perContributor.push(median(values));
  }
  if (perContributor.length === 0) return [0, 0];
  perContributor.sort((a, b) => a - b);
  return [
    Number(sortedQuantile(perContributor, 0.25).toFixed(2)),
    Number(sortedQuantile(perContributor, 0.75).toFixed(2)),
  ];
}

function runBlockBootstrapCi(
  dataset: PreparedDataset,
  groups: ReadonlyArray<ReadonlyArray<number>>,
  provider: Provider,
  samples: number,
  seed: number,
  baseRidge: number,
  gram: Float64Array,
  rhs: Float64Array,
  fallbackUsd: number,
): readonly [number, number] {
  if (groups.length < 2 || samples <= 0) return [fallbackUsd, fallbackUsd];
  const rng = createSeededRng(seed);
  const bootEstimates: Array<number> = [];

  for (let b = 0; b < samples; b++) {
    const rowIndices: Array<number> = [];
    const bootWeights: Array<number> = [];
    const uniqueScale = 1 / groups.length;
    for (let g = 0; g < groups.length; g++) {
      const picked = groups[Math.floor(rng() * groups.length)];
      if (picked === undefined || picked.length === 0) continue;
      const perRowWeight = uniqueScale / picked.length;
      for (const idx of picked) {
        rowIndices.push(idx);
        bootWeights.push(perRowWeight);
      }
    }
    const tuple = fitPreparedQuantile(dataset, bootWeights, rowIndices, 0.25, baseRidge, gram, rhs);
    const usd = evaluateImpliedWindowUsd(tuple, provider);
    if (usd > 0) bootEstimates.push(usd);
  }

  if (bootEstimates.length < 5) return [fallbackUsd, fallbackUsd];
  bootEstimates.sort((a, b) => a - b);
  return [
    Number(sortedQuantile(bootEstimates, 0.025).toFixed(2)),
    Number(sortedQuantile(bootEstimates, 0.975).toFixed(2)),
  ];
}

/**
 * Run full direct quota-consumption estimation (Q20, Q25, Q30, Q50) plus
 * contributor-level block bootstrap 95% confidence intervals and IQR (P25-P75).
 */
export function estimateWindowValue(
  observations: ReadonlyArray<QuotaObservation>,
  provider: Provider,
  options?: EstimatorOptions,
): WindowValueEstimate | null {
  const dataset = prepareDataset(observations, provider);
  if (dataset.valid.length === 0) return null;

  const baseRidge = options?.ridgeStrength ?? 0.02;
  const weights = equalContributorWeights(dataset.valid);
  const gram = new Float64Array(FEATURE_COUNT * FEATURE_COUNT);
  const rhs = new Float64Array(FEATURE_COUNT);

  const beta20 = fitPreparedQuantile(dataset, weights, null, 0.2, baseRidge, gram, rhs);
  const beta25 = fitPreparedQuantile(dataset, weights, null, 0.25, baseRidge, gram, rhs);
  const beta30 = fitPreparedQuantile(dataset, weights, null, 0.3, baseRidge, gram, rhs);
  const beta50 = fitPreparedQuantile(dataset, weights, null, 0.5, baseRidge, gram, rhs);

  const q25Usd = evaluateImpliedWindowUsd(beta25, provider);
  const groups = groupIndicesByContributor(dataset.valid);
  const [iqrP25Usd, iqrP75Usd] = computeContributorIqr(groups, dataset.valid, provider);
  const [ci95LowUsd, ci95HighUsd] = runBlockBootstrapCi(
    dataset,
    groups,
    provider,
    options?.bootstrapSamples ?? 120,
    options?.seed ?? (dataset.valid.length * 2654435761) >>> 0,
    baseRidge,
    gram,
    rhs,
    q25Usd,
  );

  return {
    q20Usd: evaluateImpliedWindowUsd(beta20, provider),
    q25Usd,
    q30Usd: evaluateImpliedWindowUsd(beta30, provider),
    q50Usd: evaluateImpliedWindowUsd(beta50, provider),
    ci95LowUsd,
    ci95HighUsd,
    iqrP25Usd,
    iqrP75Usd,
    betaQ25: betaTupleToWeights(beta25),
    betaQ50: betaTupleToWeights(beta50),
    uniqueContributors: groups.length,
    burstCount: dataset.valid.length,
  };
}

/**
 * Longitudinal matched-contributor comparison between a baseline and recent window.
 * Restricting to contributors active in both periods prevents user churn from
 * creating spurious shifts in the aggregate curve.
 */
export interface MatchedContributorDelta {
  readonly matchedCount: number;
  readonly deltaPct: number | null;
}

export function computeMatchedContributorDelta(
  baselineObs: ReadonlyArray<QuotaObservation>,
  recentObs: ReadonlyArray<QuotaObservation>,
  provider: Provider,
): MatchedContributorDelta {
  const baseMap = groupImpliedUsdByContributor(baselineObs, provider);
  const recentMap = groupImpliedUsdByContributor(recentObs, provider);

  const pairedDeltas: Array<number> = [];
  for (const [contributor, recentVals] of recentMap.entries()) {
    const baseVals = baseMap.get(contributor);
    if (baseVals === undefined) continue;
    const baseMed = median(baseVals);
    const recentMed = median(recentVals);
    if (baseMed > 0) {
      pairedDeltas.push(((recentMed - baseMed) / baseMed) * 100);
    }
  }

  if (pairedDeltas.length === 0) {
    return { matchedCount: 0, deltaPct: null };
  }
  return {
    matchedCount: pairedDeltas.length,
    deltaPct: Number(median(pairedDeltas).toFixed(2)),
  };
}
