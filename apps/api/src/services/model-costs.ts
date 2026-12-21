import {
  median,
  normalizePricingModel,
  receivedOnTime,
  reporterWeights,
  type ModelCostDay,
  type PlanTier,
  type Provider,
  type StoredBurst,
  type TokenPriceRates,
} from "@quotanerf/shared";

type Rate = (provider: Provider, model: string) => TokenPriceRates | undefined;
const tokens = ["input", "cached_input", "cache_write", "output", "reasoning"] as const;
type Cell = ModelCostDay["costs"][number];

const DAY = 86400_000;
const HOUR = 3600_000;
export const COST_CLOSE_GRACE_HOURS = 1;
const MIN = 5;

export function costCloseDay(asOf: string) {
  return new Date(Date.parse(asOf) - COST_CLOSE_GRACE_HOURS * HOUR).toISOString().slice(0, 10);
}

function quantile(values: readonly number[], q: number) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const low = Math.floor(pos);
  const high = Math.ceil(pos);
  const base = sorted[low]!;
  return low === high ? base : base + (sorted[high]! - base) * (pos - low);
}

// One equation per quota reading pair. Collapse effort bins before constructing
// the sparse design. Divide both sides by frozen API spend to fit relative burn.
function observation(b: StoredBurst, rate: Rate) {
  const parts = b.models?.length
    ? b.models
    : [
        {
          model: b.model,
          input_tokens: b.delta_input_tokens,
          cached_tokens: b.delta_cached_tokens,
          cache_write_tokens: b.delta_cache_write_tokens,
          output_tokens: b.delta_output_tokens,
          reasoning_tokens: b.delta_reasoning_tokens,
        },
      ];
  const terms = new Map<string, { key: string; model: string; token: Cell["token"]; price: number; x: number }>();
  let total = 0;
  for (const part of parts) {
    if (
      !(
        part.input_tokens +
        part.cached_tokens +
        part.cache_write_tokens +
        part.output_tokens +
        part.reasoning_tokens
      )
    )
      continue;
    const p = rate(b.provider, part.model);
    if (!p) return null;
    const model = normalizePricingModel(part.model);
    const prices = [p.inputPer1M, p.cachedInputPer1M, p.cacheWritePer1M, p.outputPer1M, p.reasoningPer1M];
    const counts = [
      part.input_tokens,
      part.cached_tokens,
      part.cache_write_tokens,
      part.output_tokens,
      part.reasoning_tokens,
    ];
    for (const [i, token] of tokens.entries()) {
      if (!counts[i]) continue;
      const price = prices[i]!;
      const key = model + " / " + token;
      const x = (price * counts[i]!) / 1e6;
      total += x;
      terms.set(key, { key, model, token, price, x: x + (terms.get(key)?.x ?? 0) });
    }
  }
  if (!(total > 0) || b.delta_pct <= 0) return null;
  for (const term of terms.values()) term.x /= total;
  return {
    id: b.contributor_hash,
    plan: b.plan_tier,
    y: b.delta_pct / total,
    delta: b.delta_pct,
    terms: [...terms.values()],
    day: b.bucket_utc.slice(0, 10),
  };
}
type Row = NonNullable<ReturnType<typeof observation>>;

export function group<T, K>(rows: T[], key: (r: T) => K) {
  const groups = new Map<K, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = groups.get(k);
    if (list) list.push(r);
    else groups.set(k, [r]);
  }
  return groups;
}

function predict(r: Row, beta: Map<string, number>) {
  let sum = 0;
  for (const t of r.terms) sum += t.x * (beta.get(t.key) ?? 1);
  return sum;
}

// Conditional information for each coefficient after projecting out the other
// token columns. A tiny diagonal stabilizer keeps singular designs finite but
// is far below the publication threshold. Bound dense work on large catalogs.
function information(list: Row[], byId: Map<string, Row[]>, keys: string[]) {
  const size = keys.length;
  const info = new Map<string, number>();
  if (size > 48) return info;
  const index = new Map(keys.map((key, i) => [key, i]));
  const matrix = keys.map((_, i) => {
    const row = new Float64Array(2 * size);
    row[i] = 1e-8;
    row[size + i] = 1;
    return row;
  });
  for (const r of list) {
    const weight = 1 / byId.get(r.id)!.length;
    for (const a of r.terms) {
      const row = matrix[index.get(a.key)!]!;
      for (const b of r.terms) {
        const j = index.get(b.key)!;
        row[j] = row[j]! + weight * a.x * b.x;
      }
    }
  }
  // Gauss-Jordan on the positive definite weighted Gram matrix.
  for (const [i, pivot] of matrix.entries()) {
    const d = pivot[i]!;
    if (!(d > 0)) return info;
    for (let j = i; j < 2 * size; j++) pivot[j] = pivot[j]! / d;
    for (const row of matrix) {
      if (row === pivot) continue;
      const factor = row[i]!;
      for (let j = i; j < 2 * size; j++) row[j] = row[j]! - factor * pivot[j]!;
    }
  }
  for (const [i, key] of keys.entries()) info.set(key, 1 / matrix[i]![size + i]!);
  return info;
}

function estimates(list: Row[], byId: Map<string, Row[]>, scale: number, beta: Map<string, number>) {
  const cells = new Map<string, { term: Row["terms"][number]; ids: Set<string> }>();
  for (const r of list)
    for (const t of r.terms) {
      const c = cells.get(t.key) ?? { term: t, ids: new Set<string>() };
      c.ids.add(r.id);
      cells.set(t.key, c);
    }
  const info = information(list, byId, [...cells.keys()]);
  // Robust per-contributor scale so a single extreme residual cannot blow up bands.
  const scales: number[] = [];
  for (const rows of byId.values()) {
    const errors = rows.map((r) => {
      const expected = predict(r, beta);
      const residual = r.y / scale - expected;
      const rounding = (0.5 * expected) / r.delta;
      return Math.max(Math.abs(residual), rounding, 0.05 * expected);
    });
    scales.push(median(errors));
  }
  const noise = 1.4826 * median(scales);
  const costs: Cell[] = [];
  for (const [key, c] of cells) {
    if (c.ids.size < MIN) continue;
    const center = scale * c.term.price * beta.get(key)!;
    const support = info.get(key) ?? 0;
    const weak = c.ids.size < 10 || support < 2;
    const width = weak
      ? Math.max(center, scale * c.term.price) * 2
      : (scale * c.term.price * 2.5 * noise) / Math.sqrt(support);
    costs.push({
      model: c.term.model,
      token: c.term.token,
      pct_per_1m: center,
      low: Math.max(0, center - width),
      high: center + width,
      // API dollars of this model and token category that fit in 100% of one quota window.
      implied_window_usd: center > 0 && c.term.price > 0 ? (100 * c.term.price) / center : null,
      weak,
      contributors: c.ids.size,
    });
  }
  return costs;
}

function fitCosts(rows: Row[], onlyCoefficients = false) {
  const plans = group(rows, (r) => r.plan);
  const owners = group(rows, (r) => r.plan + "|" + r.id);
  const contributors = new Map([...plans].map(([plan, list]) => [plan, [...group(list, (r) => r.id).values()]]));
  const scales = new Map<PlanTier, number>();
  const beta = new Map<string, number>();
  const effects = new Map<Row, number>();
  for (const [plan, groups] of contributors) {
    const centers = groups.map((rs) => median(rs.map((r) => r.y)));
    scales.set(plan, quantile(centers, 0.25));
  }
  // Smoothed pinball IRLS with a damped diagonal update in spend-share
  // coordinates. Each row's shares sum to one, bounding the update.
  for (let pass = 0; pass < 20; pass++) {
    const updates = new Map<string, { sum: number; mass: number }>();
    for (const list of owners.values()) {
      const scale = scales.get(list[0]!.plan)!;
      const ratios = list.map((r) => r.y / scale / predict(r, beta));
      const shrink = list.length / (list.length + 6);
      const effect = 1 + shrink * (Math.min(3, Math.max(0.33, quantile(ratios, 0.25))) - 1);
      for (const r of list) {
        effects.set(r, effect);
        const residual = r.y / scale / effect - predict(r, beta);
        const w = (residual < 0 ? 0.75 : 0.25) / Math.max(0.03, Math.abs(residual)) / list.length;
        for (const t of r.terms) {
          const u = updates.get(t.key) ?? { sum: 0, mass: 0 };
          u.sum += w * t.x * residual;
          u.mass += w * t.x;
          updates.set(t.key, u);
        }
      }
    }
    for (const [key, u] of updates) {
      const old = beta.get(key) ?? 1;
      beta.set(key, Math.max(0.001, (old * u.mass + u.sum + 1) / (u.mass + 1)));
    }
    for (const [plan, groups] of contributors) {
      const centers = groups.map((rs) => median(rs.map((r) => r.y / predict(r, beta))));
      scales.set(plan, quantile(centers, 0.25));
    }
  }
  if (onlyCoefficients) return { beta, result: new Map<PlanTier, ModelCostDay>() };
  return summarize(plans, scales, beta, effects);
}

function summarize(
  plans: Map<PlanTier, Row[]>,
  scales: Map<PlanTier, number>,
  beta: Map<string, number>,
  effects: Map<Row, number>,
) {
  const result = new Map<PlanTier, ModelCostDay>();
  for (const [plan, list] of plans) {
    const byId = group(list, (r) => r.id);
    if (byId.size < MIN) continue;
    const scale = scales.get(plan)!;
    const costs = estimates(list, byId, scale, beta);
    const multipliers = [...byId.values()].map((rs) => effects.get(rs[0]!)!);
    result.set(plan, {
      day: list[0]!.day,
      plan_tier: plan,
      plan_multiplier: scale,
      effect_iqr_pct: 100 * (quantile(multipliers, 0.75) - quantile(multipliers, 0.25)),
      costs,
      changes: null,
      shadow_alerts: [],
    });
  }
  return { result, beta };
}

function changes(before: Row[], after: Row[], beta: Map<string, number>) {
  const prior = new Map<string, number>();
  for (const [id, list] of group(before, (r) => r.id)) {
    prior.set(
      id,
      quantile(
        list.map((r) => r.y / predict(r, beta)),
        0.25,
      ),
    );
  }
  const values: number[] = [];
  for (const [id, list] of group(
    after.filter((r) => r.terms.every((t) => beta.has(t.key))),
    (r) => r.id,
  )) {
    const base = prior.get(id);
    if (base)
      values.push(
        100 *
          (quantile(
            list.map((r) => r.y / predict(r, beta)),
            0.25,
          ) /
            base -
            1),
      );
  }
  return values;
}

const shifted = (v: number) => v >= 20;

function rises(plan: PlanTier, base: ReturnType<typeof fitCosts>, current: ReturnType<typeof fitCosts>) {
  const alerts: ModelCostDay["shadow_alerts"][number][] = [];
  const previous = base.result.get(plan)?.costs;
  for (const cell of current.result.get(plan)?.costs ?? []) {
    const old = previous?.find((c) => c.model === cell.model && c.token === cell.token);
    if (!old || old.weak || cell.weak || cell.low <= old.high) continue;
    const rise = 100 * (cell.pct_per_1m / old.pct_per_1m - 1);
    if (rise >= 20) alerts.push({ kind: "rise", cell: cell.model + " / " + cell.token, rise_pct: rise });
  }
  return alerts;
}

function signals(
  point: ModelCostDay,
  base: ReturnType<typeof fitCosts>,
  current: ReturnType<typeof fitCosts>,
  before: Row[],
  after: Row[],
  history: number[],
) {
  const alerts = rises(point.plan_tier, base, current);
  const values = changes(before, after, base.beta);
  if (values.length < 10) return { ...point, shadow_alerts: alerts };
  const moved = values.filter(shifted);
  const fraction = moved.length / values.length;
  const usual = history.length >= 5 ? quantile(history, 0.9) : null;
  const rise = moved.length >= 3 ? median(moved) : null;
  // Lower Wilson bound against the upper tail of historical daily shares.
  const n = values.length;
  const lower = (fraction + 2 / n - 2 * Math.sqrt((fraction * (1 - fraction)) / n + 1 / (n * n))) / (1 + 4 / n);
  if (usual !== null && rise !== null && fraction < 0.5 && lower > usual + 0.05) {
    alerts.push({ kind: "partial", cell: null, rise_pct: rise });
  }
  const histogram = [0, 0, 0, 0, 0];
  for (const v of values) {
    const i = v < -20 ? 0 : v < 0 ? 1 : v < 20 ? 2 : v < 50 ? 3 : 4;
    histogram[i] = histogram[i]! + 1;
  }
  return {
    ...point,
    changes: { histogram, shifted_share: fraction, background_share: usual, median_rise_pct: rise },
    shadow_alerts: alerts,
  };
}

type Filter = (rows: readonly StoredBurst[], now: string) => StoredBurst[];

// Input spans one provider/window. Keep the two populations independent even
// during duplicate detection. Only the latest complete day emits shadow signals.
export function costSeries(slices: readonly StoredBurst[][], asOf: string, rate: Rate, eligible: Filter) {
  const grace = COST_CLOSE_GRACE_HOURS * HOUR;
  const end = Date.parse(costCloseDay(asOf) + "T00:00:00Z");
  const cutoffAt = (ago: number) => new Date(end - ago * DAY + grace).toISOString();
  const day = (ago: number) => new Date(end - ago * DAY).toISOString().slice(0, 10);
  const firstDay = day(29);
  const today = day(0);
  const closeIso = cutoffAt(0);
  const closeMs = Date.parse(closeIso);
  const chart: Row[] = [];
  const trusted: Row[] = [];
  const backgrounds = new Map<PlanTier, number[]>();
  const convert = (rows: StoredBurst[]) => rows.map((b) => observation(b, rate)).filter((r) => r !== null);
  for (const slice of slices) {
    const rows = slice.filter(
      (b) =>
        b.status === "accepted" &&
        Date.parse(b.received_at) <= closeMs &&
        b.bucket_utc.slice(0, 10) < today &&
        b.bucket_utc.slice(0, 10) >= firstDay,
    );
    if (!rows.length) continue;
    const visible = eligible(rows, closeIso);
    const timely = rows.filter((b) => receivedOnTime(b) && Date.parse(b.received_at) >= Date.parse(b.end_ts));
    const weights = reporterWeights(timely, closeIso);
    const established = timely.filter((b) => weights.get(b.contributor_hash) === 1);
    const qualified = eligible(established, closeIso);
    // A copy from a fresh key must not remove the entire established
    // cohort and with it the chart point that carries the shadow decision.
    const visibleIds = new Set(visible.map((r) => r.id));
    const clean = convert(qualified);
    chart.push(...convert(visible), ...convert(qualified.filter((r) => !visibleIds.has(r.id))));
    trusted.push(...clean);
    const shares: number[] = [];
    backgrounds.set(rows[0]!.plan_tier, shares);
    // Compare each historical day to its own preceding week, using only
    // receipts and tenure available at that cutoff.
    if (new Set(clean.filter((r) => r.day === day(1)).map((r) => r.id)).size < 10) continue;
    for (let ago = 2; ago <= 22 && shares.length < 10; ago++) {
      const cutoff = cutoffAt(ago - 1);
      const cutoffMs = Date.parse(cutoff);
      const known = timely.filter((b) => Date.parse(b.received_at) <= cutoffMs);
      const then = reporterWeights(known, cutoff);
      if (then.size < 10) continue;
      const pool = known.filter((b) => then.get(b.contributor_hash) === 1);
      const start = day(ago + 7);
      const target = day(ago);
      const sample = convert(eligible(pool, cutoff).filter((b) => b.bucket_utc.slice(0, 10) >= start));
      const before = sample.filter((r) => r.day < target);
      const after = sample.filter((r) => r.day === target);
      if (after.length < 10) continue;
      const values = changes(before, after, fitCosts(before, true).beta);
      if (values.length >= 10) shares.push(values.filter(shifted).length / values.length);
    }
  }
  const recent = day(1);
  const before = trusted.filter((r) => r.day >= day(8) && r.day < recent);
  const after = trusted.filter((r) => r.day === recent);
  const base = fitCosts(before);
  const current = fitCosts(after);
  const points: ModelCostDay[] = [];
  for (const [d, list] of group(chart, (r) => r.day)) {
    for (const [plan, point] of fitCosts(list).result) {
      points.push(
        d === recent
          ? signals(
              point,
              base,
              current,
              before.filter((r) => r.plan === plan),
              after.filter((r) => r.plan === plan),
              backgrounds.get(plan) ?? [],
            )
          : point,
      );
    }
  }
  return points.sort((a, b) => a.day.localeCompare(b.day));
}
