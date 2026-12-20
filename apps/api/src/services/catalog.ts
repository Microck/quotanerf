import { Effect, Option, Schema } from "effect";
import {
  blendTokenPrices, MethodologyPricingRow, normalizePricingModel, PRICING_TABLE, PRICING_VERSION, PROVIDERS,
  type Provider, type StoredBurst, type TokenPriceRates,
} from "@quotanerf/shared";
import { BurstStore, StorageError } from "./storage.ts";

export const sources = {
  codex: "https://developers.openai.com/api/docs/pricing",
  claude: "https://platform.claude.com/docs/en/about-claude/pricing",
  antigravity: "https://aistudio.google.com/docs/pricing.md",
  index: "https://models.dev/api.json",
};
const vendors = { codex: "openai", claude: "anthropic", antigravity: "google" } as const;
type Price = typeof MethodologyPricingRow.Type;
const Revision = Schema.fromJsonString(Schema.Array(MethodologyPricingRow));
const key = (row: Pick<Price, "model" | "provider">) => row.provider + ":" + row.model;

export const loadCatalog = Effect.fn("Pricing.load")(function* () {
  const store = yield* BurstStore;
  const frozen = new Map(PRICING_TABLE.map(row => [key(row), row]));
  const latest = new Map<string, Price>();
  let version = PRICING_VERSION;
  for (const revision of yield* store.priceRevisions()) {
    const prices = yield* Schema.decodeUnknownEffect(Revision)(revision.rates).pipe(
      Effect.mapError(() => new StorageError({ operation: "pricing.load", message: "Invalid pricing revision" })),
    );
    for (const row of prices) {
      latest.set(key(row), row);
      if (!frozen.has(key(row))) {
        frozen.set(key(row), row);
        version = PRICING_VERSION + "+" + revision.day;
      }
    }
  }
  function rate(provider: Provider, model: string): TokenPriceRates | undefined {
    return frozen.get(key({ provider, model })) ?? frozen.get(provider + ":" + normalizePricingModel(model));
  }
  // Bursts built from v2 data carry tokens per model, so several models are priced
  // each at its own rate. v1 bursts have one model, or `mixed`, which has no rate.
  function priced(bursts: readonly StoredBurst[]) {
    return bursts.flatMap(burst => {
      const rates = burst.models !== undefined && burst.models.length > 0
        ? blendTokenPrices(burst.models, model => rate(burst.provider, model))
        : rate(burst.provider, burst.model);
      return rates ? [{ ...burst, rates }] : [];
    });
  }
  return { version, frozen, latest, priced, rate };
});

function rows(table: string) {
  return Array.from(table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi), row =>
    Array.from(row[1]!.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi), cell =>
      cell[1]!.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()));
}

function amount(cell = "") {
  const match = /^\$(\d+(?:\.\d+)?)(?: \/ MTok)?$/.exec(cell);
  return match ? Number(match[1]) : NaN;
}

function geminiPrices(page: string) {
  const prices: Price[] = [];
  const provider = "antigravity";
  for (const section of page.split(/^## /m)) {
    const model = section.match(/^.*\{#(gemini-[a-z0-9.-]+)\}/)?.[1];
    const table = section.match(/^Standard\s+<table\b[^>]*>([\s\S]*?)<\/table>/m)?.[1];
    if (!model || !table || !section.includes("`" + model + "`")) continue;
    const cells = rows(table);
    if (cells[0]?.[2] !== "Paid Tier, per 1M tokens in USD") continue;
    const value = (label: string) => cells.find(c => c[0] === label)?.[2];
    const input = amount(value("Input price"));
    const output = amount(value("Output price (including thinking tokens)"));
    const cache = value("Context caching price")?.split(" Implicit caching only")[0];
    prices.push({ provider, model, inputPer1M: input, outputPer1M: output, reasoningPer1M: output,
      cachedInputPer1M: amount(cache), cacheWritePer1M: input });
  }
  return prices;
}

function standardPrices(provider: Provider, page: string): Price[] {
  if (provider === "antigravity") return geminiPrices(page);
  const prices: Price[] = [];
  const claude = provider === "claude";
  const block = claude ? page : page.split(/data-value="standard"><div class="hidden">Standard<\/div>/)[1]?.split("data-value=")[0];
  const table = block?.match(/<table\b[^>]*>([\s\S]*?)<\/table>/)?.[1];
  if (!table) return [];
  // Anthropic places marketing copy in the same cell as the model name.
  const cells = rows(table.replace(/<span class="text-caption text-secondary">[^<]*<\/span>/g, ""));
  const header = claude ? "Name|Input|Output|5m writes|1h writes|Hits and refreshes"
    : "Model|Input|Output|Cached input|30m write|12h write";
  if (!cells.some(c => c.join("|") === header)) return [];
  for (const [label, input, output, fourth, fifth, sixth] of cells) {
    const model = claude
      ? label?.match(/^Claude [A-Za-z]+ \d+\.\d+$/)?.[0].toLowerCase().replace(/[ .]/g, "-")
      : label?.match(/^gpt-[a-z0-9.-]+$/)?.[0];
    if (!model) continue;
    prices.push({ provider, model, inputPer1M: amount(input), outputPer1M: amount(output),
      reasoningPer1M: amount(output), cachedInputPer1M: amount(claude ? sixth : fourth),
      cacheWritePer1M: amount(claude ? fourth : fifth) });
  }
  return prices;
}

const Index = Schema.Record(Schema.String, Schema.Struct({ models: Schema.Record(Schema.String, Schema.Unknown) }));
const Model = Schema.Struct({ id: Schema.String, cost: Schema.Struct({
  input: Schema.Finite, output: Schema.Finite,
  cache_read: Schema.optionalKey(Schema.Finite),
  cache_write: Schema.optionalKey(Schema.Finite),
  reasoning: Schema.optionalKey(Schema.Finite),
}) });

function roundRate(value: number): number {
  return Math.round(value * 10000) / 10000;
}

async function read(url: string) {
  const response = await fetch(url, { headers: { "Accept-Language": "en-US" }, redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error("Price source unavailable");
  return response;
}

function positiveRate(rate: number | undefined, fallback: number) {
  return rate !== undefined && rate > 0 ? rate : fallback;
}

export async function verifiedPrices(urls: typeof sources = sources) {
  const index = Schema.decodeUnknownSync(Index)(await (await read(urls.index)).json());
  return Promise.allSettled(PROVIDERS.map(async provider => {
    const vendorModels = index[vendors[provider]]?.models ?? {};
    // Try scraping the official vendor pricing page to cross-check flagship models,
    // but do not drop older/non-flagship models that only appear in models.dev.
    const pageCandidates = await read(urls[provider])
      .then(res => res.text())
      .then(page => standardPrices(provider, page))
      .catch(() => []);
    const pageByModel = new Map<string, Price>();
    const pageCounts = new Map<string, number>();
    for (const row of pageCandidates) {
      pageCounts.set(row.model, (pageCounts.get(row.model) ?? 0) + 1);
      pageByModel.set(row.model, row);
    }

    const verified: Price[] = [];
    for (const [modelId, raw] of Object.entries(vendorModels)) {
      const match = Schema.decodeUnknownOption(Model)(raw);
      if (Option.isNone(match) || match.value.id !== modelId) continue;
      const cost = match.value.cost;
      if (!(cost.input > 0 && cost.output > 0)) continue;
      const row: Price = {
        provider,
        model: modelId,
        inputPer1M: cost.input,
        outputPer1M: cost.output,
        cachedInputPer1M: positiveRate(cost.cache_read, roundRate(cost.input * 0.1)),
        cacheWritePer1M: positiveRate(cost.cache_write, cost.input),
        reasoningPer1M: positiveRate(cost.reasoning, cost.output),
      };

      // If the official vendor page also lists this model cleanly, require input/output agreement
      // so transient index/page discrepancies don't overwrite frozen rates prematurely.
      if (pageCounts.get(modelId) === 1) {
        const official = pageByModel.get(modelId)!;
        if (official.inputPer1M > 0 && official.outputPer1M > 0) {
          if (official.inputPer1M !== row.inputPer1M || official.outputPer1M !== row.outputPer1M) {
            continue;
          }
        }
      }
      verified.push(row);
    }
    if (!verified.length) throw new Error("No matching standard rates");
    return verified;
  }));
}

export const bootstrapPrices = Effect.fn("Pricing.bootstrap")(function* (nowIso: string, urls = sources) {
  const catalog = yield* loadCatalog();
  if (catalog.latest.size) return catalog;
  const issues = yield* refreshPrices(nowIso, urls, catalog.latest);
  for (const message of issues.values()) yield* Effect.logWarning(message);
  return yield* loadCatalog();
});

export const refreshPrices = Effect.fn("Pricing.refresh")(function* (
  verifiedAt: string, urls: typeof sources = sources, known?: ReadonlyMap<string, Price>,
) {
  const store = yield* BurstStore;
  const latest = known ?? (yield* loadCatalog()).latest;
  const checks = yield* Effect.promise(() => verifiedPrices(urls).catch(() => null));
  const issues = new Map<string, string>();
  if (!checks) {
    issues.set("index", "Couldn’t read Models.dev. Existing rates remain in use.");
    return issues;
  }
  const changes: Price[] = [];
  for (const [i, check] of checks.entries()) {
    if (check.status === "rejected") {
      issues.set(PROVIDERS[i]!, PROVIDERS[i] + " · Couldn’t verify standard prices. Retrying tomorrow.");
      continue;
    }
    for (const row of check.value) {
      const prior = latest.get(key(row));
      if (!prior || prior.inputPer1M !== row.inputPer1M || prior.outputPer1M !== row.outputPer1M ||
          prior.cachedInputPer1M !== row.cachedInputPer1M || prior.cacheWritePer1M !== row.cacheWritePer1M) {
        changes.push(row);
      }
    }
  }
  if (changes.length) yield* store.addPriceRevision(verifiedAt, JSON.stringify(changes));
  return issues;
});
