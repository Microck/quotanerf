import { generateKeyPairSync } from "node:crypto";
import { signReport } from "../../../packages/cli/src/client.ts";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option, Schema } from "effect";
import {
  DashboardSummaryResponse,
  HeatmapResponse,
  IngestResponse,
  MethodologyResponse,
  reporterWeights,
  SnapshotMetadata,
  TimeseriesResponse,
  type StoredBurst,
  type TelemetryPayload,
} from "@quotanerf/shared";
import {
  BurstStore,
  buildMethodologyDocument,
  InMemoryRateLimiter,
  createSqliteBurstStore,
  eligibleReports,
  getTimeseries,
  handleApiRequest,
  httpAlertWebhookLayer,
  memoryCacheLayer,
  memorySnapshotLayer,
  runHourlyAggregation,
  runNightlySnapshotExport,
  seedLocalDatabase,
} from "../src/index.ts";
import { bootstrapPrices, loadCatalog } from "../src/services/catalog.ts";
import { buildProviderTierSummary, withinSliceBounds } from "../src/services/aggregator.ts";
import { accountOwners, accountTagExpiryMs, countAccountsOnce, runAccountTagRetention } from "../src/services/account-tags.ts";
import { runMaintenance } from "../src/services/maintenance.ts";

const activeServers: Array<Server> = [];
const tempDirs: Array<string> = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv !== undefined) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

function extractPort(server: Server): number {
  const parsed = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Int }))(server.address());
  return Option.isSome(parsed) ? parsed.value.port : 0;
}

async function decodeResponse<S extends Schema.Top & { readonly DecodingServices: never }>(
  res: Response,
  schema: S,
): Promise<S["Type"]> {
  const text = await res.text();
  return Schema.decodeUnknownSync(Schema.fromJsonString(schema))(text);
}

function makeBurstPayload(overrides?: Partial<TelemetryPayload>): TelemetryPayload {
  return {
    schema_version: 1,
    provider: "codex",
    plan_tier: "pro_200",
    model: "gpt-5.3-codex",
    reasoning_effort: "high",
    cli_version: "0.173.0",
    window_type: "5h",
    window_resets_at_bucket: "2026-12-15T19:00:00Z",
    bucket_utc: "2026-12-15T14:00:00Z",
    start_ts: "2026-12-15T14:05:00Z",
    end_ts: "2026-12-15T14:25:00Z",
    machine_id: "11111111-1111-4111-8111-111111111111",
    delta_pct: 6.5,
    delta_input_tokens: 120_000,
    delta_cached_tokens: 980_000,
    delta_output_tokens: 14_000,
    delta_reasoning_tokens: 8_500,
    turns: 12,
    ...overrides,
  };
}

const SnapshotsListSchema = Schema.Struct({
  snapshots: Schema.Array(SnapshotMetadata),
});



describe("QuotaNerf API end-to-end against real SQLite D1 schema", () => {
  it("reads community history in time order without a full scan or temporary sort", () => {
    const sqlite = createSqliteBurstStore(":memory:");
    try {
      const plan = sqlite.db.prepare(`
        EXPLAIN QUERY PLAN SELECT * FROM raw_bursts
        WHERE is_canary = 0 AND bucket_utc >= ?
        ORDER BY bucket_utc, start_ts
      `).all("2026-11-15T00:00:00Z");
      const steps = plan.map(row => row["detail"]).join("\n");
      expect(steps).toContain("SEARCH raw_bursts");
      expect(steps).not.toContain("TEMP B-TREE");
    } finally {
      sqlite.close();
    }
  });

  it("quarantines synchronized copies without suppressing unrelated installations", () => {
    const report = (id: string, day: number, input: number) => ({
      ...makeBurstPayload(), id: id+day, contributor_hash:id, status:"accepted" as const,
      delta_input_tokens:input, delta_cache_write_tokens:0,
      bucket_utc: new Date(Date.UTC(2026, 11, day)).toISOString(),
      received_at: new Date(Date.UTC(2026, 11, day)).toISOString(),
    });
    const rows = [
      report("a",10,50_000),report("b",10,50_000),report("c",10,70_000),
      report("a",12,51_000),report("b",12,51_000),report("c",12,72_000),report("new",12,60_000),
    ];
    rows.push(report("future", 14, 80_000));
    expect(eligibleReports(rows,"2026-12-13T00:00:00Z").map(row => row.id)).toEqual(["c10","c12","new12"]);
  });

  it("can retry every write after a transient v2 storage failure", async () => {
    const sqlite = createSqliteBurstStore(":memory:");
    try {
      const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("hex");
      const layer = Layer.mergeAll(sqlite.layer, memoryCacheLayer(), memorySnapshotLayer(), httpAlertWebhookLayer(undefined));
      const legacy = makeBurstPayload();
      const reading = { ts: "2026-12-15T16:05:00Z", window_type: "5h", used_pct: 10,
        resets_at: legacy.window_resets_at_bucket, plan_tier: legacy.plan_tier };
      const bin = { minute_utc: "2026-12-15T16:10:00Z", model: "gpt-5.3-codex", reasoning_effort: "high",
        cli_version: "0.173.0", input_tokens: 10000, cached_tokens: 0, cache_write_tokens: 0,
        output_tokens: 1000, reasoning_tokens: 0, turns: 1 };
      const base = { schema_version: 2, provider: legacy.provider, machine_id: legacy.machine_id };
      const first = { ...base, restart: true, readings: [reading], bins: [bin] };
      const second = { ...base, readings: [{ ...reading, ts: "2026-12-15T16:15:00Z", used_pct: 15 }],
        bins: [{ ...bin, model: "gpt-5.4-mini" }] };
      const send = (payload: typeof first | typeof second) => {
        const body = JSON.stringify({ bursts: [payload] });
        const req = new Request("http://local/api/v1/ingest", {
          method: "POST", headers: { authorization: signReport(key, body) }, body,
        });
        return Effect.runPromise(handleApiRequest(req, { writeLimiter: new InMemoryRateLimiter(100, 1000), authLimiter: new InMemoryRateLimiter(100, 1000) }).pipe(Effect.provide(layer)));
      };
      for (const [table, report] of [["quota_readings", first], ["raw_bursts", second]] as const) {
        sqlite.db.exec(`CREATE TRIGGER fail_once BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'busy'); END;`);
        expect((await send(report)).status).toBeGreaterThanOrEqual(500);
        sqlite.db.exec("DROP TRIGGER fail_once");
        expect((await send(report)).status).toBe(200);
        expect((await send(report)).status).toBe(200);
      }
      expect(sqlite.db.prepare("SELECT delta_input_tokens FROM raw_bursts").all()).toEqual([{ delta_input_tokens: 20000 }]);
    } finally {
      sqlite.close();
    }
  });

  it("continues v2 across signed batches, prices each model and exports only bursts alongside v1", async () => {
    const sqlite = createSqliteBurstStore(":memory:");
    try {
      const layer = Layer.mergeAll(sqlite.layer, memoryCacheLayer(), memorySnapshotLayer(), httpAlertWebhookLayer(undefined));
      const call = (req: Request) => Effect.runPromise(handleApiRequest(req).pipe(Effect.provide(layer)));
      const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("hex");
      const send = async (bursts: readonly unknown[]) => {
        const body = JSON.stringify({ bursts });
        return call(new Request("http://local/api/v1/ingest", {
          method: "POST", headers: { authorization: signReport(key, body) }, body,
        }));
      };
      const legacy = makeBurstPayload({ model: "mixed" });
      const reading = { ts: "2026-12-15T16:05:00Z", window_type: "5h", used_pct: 10,
        resets_at: legacy.window_resets_at_bucket, plan_tier: legacy.plan_tier };
      const bin = { minute_utc: "2026-12-15T16:10:00Z", model: "gpt-5.3-codex", reasoning_effort: "high",
        cli_version: "0.173.0", input_tokens: 10000, cached_tokens: 0, cache_write_tokens: 0,
        output_tokens: 1000, reasoning_tokens: 0, turns: 1 };
      const base = { schema_version: 2, provider: legacy.provider, machine_id: legacy.machine_id };
      const first = { ...base, restart: true, readings: [reading], bins: [bin] };
      const second = { ...base, readings: [{ ...reading, ts: "2026-12-15T16:15:00Z", used_pct: 15 }],
        bins: [{ ...bin, model: "gpt-5.4-mini" }] };
      expect((await send([{ ...first, bins: [{ ...bin, prompt: "forbidden" }] }])).status).toBe(400);
      expect((await decodeResponse(await send([legacy, first]), IngestResponse)).outcomes).toHaveLength(2);
      expect(await decodeResponse(await send([second]), IngestResponse)).toMatchObject({ accepted: 1 });
      expect((await send([second])).status).toBe(200);
      expect((await send([first])).status).toBe(200);
      expect(sqlite.db.prepare("SELECT anchor_used_pct FROM burst_chains").get()).toEqual({ anchor_used_pct: 15 });
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM token_bins").get()).toEqual({ n: 2 });
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM quota_readings").get()).toEqual({ n: 2 });
      const priced = await Effect.runPromise(Effect.gen(function* () {
        const store = yield* BurstStore;
        const rows = yield* store.queryBursts({});
        expect(rows).toHaveLength(2);
        return (yield* loadCatalog()).priced(rows);
      }).pipe(Effect.provide(layer)));
      expect(priced).toHaveLength(1);
      expect(priced[0]).toMatchObject({ schema_version: 2, delta_pct: 5, delta_input_tokens: 20000,
        rates: { inputPer1M: 1.625, outputPer1M: 9.75 } });
      await Effect.runPromise(runNightlySnapshotExport("2026-12-15").pipe(Effect.provide(layer)));
      for (const ext of ["json", "csv"]) {
        const res = await call(new Request("http://local/api/v1/snapshots/2026-12-15." + ext));
        expect(res.status).toBe(200);
        const snapshot = await res.text();
        expect(snapshot).toContain("20000");
        expect(snapshot).not.toMatch(/minute_utc|used_pct|machine_id|gpt-5.4-mini|16:10:00/);
      }
    } finally {
      sqlite.close();
    }
  });

  it("enforces signed reports, Sybil 1-vote/hr cap, overlap filtering, strict allowlist, and immediate 1-person summaries", async () => {
    const sqlite = createSqliteBurstStore(":memory:");

    // Keep these synthetic intervals inside the 48-hour overlap lookback.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-15T20:00:00Z") });
    try {
      const appLayer = Layer.mergeAll(
        sqlite.layer,
        memoryCacheLayer(),
        memorySnapshotLayer(),
        httpAlertWebhookLayer(undefined),
      );

      const call = (req: Request) => Effect.runPromise(handleApiRequest(req).pipe(Effect.provide(appLayer)));

      for (const chart of ["timeseries", "heatmap"]) {
        const mismatch = await call(new Request(
          `http://local/api/v1/dashboard/${chart}?provider=codex&plan_tier=claude_max_200`,
        ));
        expect(mismatch.status).toBe(400);
        expect(await mismatch.json()).toMatchObject({ error: "invalid_query" });
        const team = await call(new Request(
          `http://local/api/v1/dashboard/${chart}?provider=claude&plan_tier=claude_team_premium&window_type=5h`,
        ));
        expect(team.status).toBe(200);
      }
      const signingKey = generateKeyPairSync("ed25519").privateKey.export({format: "der",type:"pkcs8"}).toString("hex");
      const signed = ({body}: {body: string}, now = Date.now()) => new Request("http://local/api/v1/ingest", {
        method:"POST", headers:{authorization:signReport(signingKey,body,now)}, body,
      });
      const body = JSON.stringify({bursts:[makeBurstPayload()]});
      expect((await call(signed({body}, 1_700_000_000_000))).status).toBe(401);
      const altered = new Request(signed({body}), {method:"POST", body:body+" "});
      expect((await call(altered)).status).toBe(401);
      const authLimiter = new InMemoryRateLimiter(0, 10_000);
      expect((await Effect.runPromise(handleApiRequest(signed({body}), {authLimiter}).pipe(Effect.provide(appLayer)))).status).toBe(429);

      // Reject excess keys (prompt/hostname) at /api/v1/ingest with HTTP 400
      const taintedRes = await call(
        signed({
          body: JSON.stringify({
            bursts: [{ ...makeBurstPayload(), prompt: "secret prompt", hostname: "macbook" }],
          }),
        }),
      );
      expect(taintedRes.status).toBe(400);

      const future = await call(signed({
        body: JSON.stringify({ bursts: [makeBurstPayload({ end_ts: "2026-12-16T14:25:00Z" })] }),
      }));
      expect((await decodeResponse(future, IngestResponse)).outcomes[0]?.reason).toContain("future");

      // 5. Submit valid burst + duplicate same-hour Sybil vote + cross-machine overlap + zero-token diagnostic
      const ingestRes = await call(
        signed({
          body: JSON.stringify({
            bursts: [
              makeBurstPayload(),
              makeBurstPayload({
                start_ts: "2026-12-15T14:30:00Z",
                end_ts: "2026-12-15T14:45:00Z",
              }),
              makeBurstPayload({
                machine_id: "22222222-2222-4222-8222-222222222222",
                start_ts: "2026-12-15T14:10:00Z",
                end_ts: "2026-12-15T14:20:00Z",
              }),
              makeBurstPayload({
                bucket_utc: "2026-12-15T15:00:00Z",
                start_ts: "2026-12-15T15:05:00Z",
                end_ts: "2026-12-15T15:10:00Z",
                delta_pct: 5.0,
                delta_input_tokens: 0,
                delta_cached_tokens: 0,
                delta_output_tokens: 0,
                delta_reasoning_tokens: 0,
                turns: 0,
              }),
            ],
          }),
        }),
      );
      expect(ingestRes.status).toBe(200);
      const ingestJson = await decodeResponse(ingestRes, IngestResponse);
      expect(ingestJson.accepted).toBe(1);
      expect(ingestJson.diagnostics).toBe(1);
      expect(ingestJson.excluded).toBe(2);
      expect(ingestJson.outcomes[1]?.reason).toContain("Sybil cap");
      expect(ingestJson.outcomes[2]?.status).toBe("overlap_excluded");
      expect(ingestJson.outcomes[3]?.status).toBe("web_bleed_diagnostic");

      sqlite.db.prepare("UPDATE raw_bursts SET received_at = ?").run(new Date(Date.now() - 60_000).toISOString());
      const dashboard = await decodeResponse(await call(new Request("http://local/api/v1/dashboard/summary")), DashboardSummaryResponse);
      expect(dashboard.activity_24h).toMatchObject([{ provider: "codex", received: 4, quota_only: 1 }]);
      expect(dashboard.summaries).toHaveLength(1);
      expect(dashboard.summaries[0]?.unique_contributors_7d).toBe(1);
      expect(dashboard.summaries[0]?.latest_community_q25_usd).not.toBeNull();

      const countReports = () => sqlite.db.prepare("SELECT COUNT(*) AS n FROM raw_bursts").get();
      const beforeRetry = countReports();
      const retry = await call(signed({
        body: JSON.stringify({ bursts: [makeBurstPayload()] }),
      }));
      expect(await decodeResponse(retry, IngestResponse)).toMatchObject({ accepted: 1, excluded: 0 });
      expect(countReports()).toEqual(beforeRetry);

      const [concA, concB] = await Promise.all([
        call(
          signed({
            body: JSON.stringify({
              bursts: [
                makeBurstPayload({
                  bucket_utc: "2026-12-15T17:00:00Z",
                  start_ts: "2026-12-15T17:05:00Z",
                  end_ts: "2026-12-15T17:20:00Z",
                }),
              ],
            }),
          }),
        ),
        call(
          signed({
            body: JSON.stringify({
              bursts: [
                makeBurstPayload({
                  machine_id: "33333333-3333-4333-8333-333333333333",
                  bucket_utc: "2026-12-15T17:00:00Z",
                  start_ts: "2026-12-15T17:25:00Z",
                  end_ts: "2026-12-15T17:40:00Z",
                }),
              ],
            }),
          }),
        ),
      ]);
      expect(concA.status).toBe(200);
      expect(concB.status).toBe(200);
      const concJsonA = await decodeResponse(concA, IngestResponse);
      const concJsonB = await decodeResponse(concB, IngestResponse);
      expect(concJsonA.accepted + concJsonB.accepted).toBe(1);

      // Forged bucket_utc that does not match end_ts UTC hour is excluded
      const forgedBucketRes = await call(
        signed({
          body: JSON.stringify({
            bursts: [
              makeBurstPayload({
                bucket_utc: "2026-12-15T18:00:00Z",
                start_ts: "2026-12-15T17:45:00Z",
                end_ts: "2026-12-15T17:55:00Z",
              }),
            ],
          }),
        }),
      );
      const forgedJson = await decodeResponse(forgedBucketRes, IngestResponse);
      expect(forgedJson.accepted).toBe(0);
      expect(forgedJson.excluded).toBe(1);

      // 7. Verify HTTP 308 redirect preservation across a real local redirect server
      const targetServer = createServer(async (req, res) => {
        const chunks: Array<Buffer> = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
        const headers = new Headers();
        if (req.headers.authorization !== undefined) headers.set("authorization", req.headers.authorization);
        const webReq = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
          method: req.method ?? "GET",
          headers,
          body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
        });
        const webRes = await call(webReq);
        res.statusCode = webRes.status;
        res.setHeader("content-type", "application/json");
        res.end(await webRes.text());
      });
      await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", () => resolve()));
      activeServers.push(targetServer);
      const targetBase = `http://127.0.0.1:${extractPort(targetServer)}`;

      const redirectServer = createServer((req, res) => {
        res.statusCode = 308;
        res.setHeader("location", `${targetBase}${req.url ?? "/"}`);
        res.end();
      });
      await new Promise<void>((resolve) => redirectServer.listen(0, "127.0.0.1", () => resolve()));
      activeServers.push(redirectServer);
      const redirectBase = `http://127.0.0.1:${extractPort(redirectServer)}`;

      const tmp = await mkdtemp(path.join(tmpdir(), "qn-308-"));
      tempDirs.push(tmp);
      const { uploadBursts } = await import("../../../packages/cli/src/client.ts");
      const redirectedIngest = await Effect.runPromise(
        uploadBursts({
          apiBaseUrl: redirectBase,
          signingKey,
          payloads: [
            makeBurstPayload({
              bucket_utc: "2026-12-15T16:00:00Z",
              start_ts: "2026-12-15T16:05:00Z",
              end_ts: "2026-12-15T16:20:00Z",
            }),
          ],
          sentLogFile: path.join(tmp, "sent-log.jsonl"),
        }),
      );
      expect(redirectedIngest.accepted).toBe(1);
    } finally {
      vi.useRealTimers();
      sqlite.close();
    }
  });

  it("sends a single private digest on new exceptions and retries failed delivery", async () => {
    const sqlite = createSqliteBurstStore(":memory:");
    const messages: string[] = [];
    let price = 1;
    let indexPrice = 1;
    let unavailable = false;
    let indexDown = false;
    let rejectDelivery = false;
    const server = createServer(async (req, res) => {
      if (req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += String(chunk);
        if (!rejectDelivery) messages.push(body);
        res.writeHead(rejectDelivery ? 503 : 204).end();
        return;
      }
      if (unavailable && req.url === "/claude") {
        res.end("<table><tr><th>Name</th><th>Input</th><th>Output</th><th>5m writes</th><th>1h writes</th><th>Hits and refreshes</th></tr>" +
          "<tr><td>Claude Test 5.1 (long context)</td><td>$1</td><td>$5</td><td>$1.25</td><td>$2</td><td>$0.10</td></tr></table>");
        return;
      }
      if (req.url === "/index" && indexDown) {
        res.writeHead(503).end();
        return;
      }
      if (req.url === "/index") {
        const vendor = (id: string, input: number, write?: number) => ({
          models: { [id]: { id, cost: { input, output: 5, cache_read: 0.1, cache_write: write } } },
        });
        res.end(JSON.stringify({
          openai: {
            models: {
              ...vendor("gpt-5.3-codex-preview", indexPrice, 1.25).models,
              ...vendor("gpt-6-sol", 2, 2.5).models,
            },
          },
          anthropic: unavailable ? { models: {} } : vendor("claude-test-5-1", 1, 1.25),
          google: vendor("gemini-test", 1),
        }));
        return;
      }
      const row = (...cells: string[]) => "<tr>" + cells.map(c => `<td>${c}</td>`).join("") + "</tr>";
      if (req.url === "/gemini") {
        res.end("## Gemini Test {#gemini-test}\n`gemini-test`\nStandard\n<table>" +
          row("Feature", "Free Tier", "Paid Tier, per 1M tokens in USD") +
          row("Input price", "-", "$1") + row("Output price (including thinking tokens)", "-", "$5") +
          row("Context caching price", "-", "$0.10") + "</table>");
        return;
      }
      if (req.url === "/claude") {
        res.end("<table>" + row("Name", "Input", "Output", "5m writes", "1h writes", "Hits and refreshes") +
          row("Claude Test 5.1", "$1 / MTok", "$5 / MTok", "$1.25 / MTok", "$2 / MTok", "$0.10 / MTok") + "</table>");
        return;
      }
      res.end('<div data-value="standard"><div class="hidden">Standard</div><table>' +
        row("Model", "Input", "Output", "Cached input", "30m write", "12h write") +
        row("gpt-5.3-codex-preview", "$" + price, "$5", "$0.10", "$1.25", "$2") + "</table></div>");
    });
    activeServers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${extractPort(server)}`;
    const pages = { index: base + "/index", codex: base + "/codex", claude: base + "/claude", antigravity: base + "/gemini" };
    const layer = Layer.mergeAll(sqlite.layer, memoryCacheLayer());
    const check = (day: number) => Effect.runPromise(
      runMaintenance(Date.UTC(2026, 11, day, 2, 30), base + "/digest", pages).pipe(Effect.provide(layer)),
    );
    try {
      const insert = sqlite.db.prepare(`INSERT INTO raw_bursts
        (id, contributor_hash, machine_id, status, provider, plan_tier, model, reasoning_effort,
         cli_version, window_type, window_resets_at_bucket, bucket_utc, start_ts, end_ts, delta_pct,
         delta_input_tokens, delta_cached_tokens, delta_output_tokens, delta_reasoning_tokens, turns, received_at)
        VALUES (?, ?, 'private-machine', 'accepted', 'codex', 'pro_200', ?, 'high',
                '1.0.0', '5h', ?, ?, ?, ?, 5, 1000, 0, 100, 0, 1, ?)`);
      for (let day = 1; day <= 8; day++) {
        const ts = new Date(Date.UTC(2026, 11, day)).toISOString();
        for (let i = 0; i < (day === 8 ? 10 : 40); i++) {
          const model = day < 8 ? "gpt-5.3-codex" : i < 5 ? "unknown" : "gpt-5.3-codex-preview";
          insert.run(`${day}-${i}`, `private-user-${i}`, model, ts, ts, ts, new Date(Date.parse(ts)+i*1000).toISOString(), new Date(Date.parse(ts)+i*60000).toISOString());
        }
      }
      const bootstrap = () => Effect.runPromise(bootstrapPrices("2026-12-08T01:00:00.000Z", pages).pipe(Effect.provide(layer)));
      unavailable = true;
      const partial = await bootstrap();
      expect([...partial.latest.keys()]).toEqual(["codex:gpt-5.3-codex-preview", "codex:gpt-6-sol", "antigravity:gemini-test"]);
      unavailable = false;
      expect(sqlite.db.prepare("SELECT count(*) AS n FROM price_revisions").get()).toEqual({ n: 1 });
      await check(8);
      expect(messages).toHaveLength(0);
      const catalog = () => Effect.runPromise(buildMethodologyDocument().pipe(Effect.provide(layer)));
      const initial = await catalog();
      expect(initial.last_verified_prices?.map(p => p.model)).toEqual([
        "gpt-5.3-codex-preview", "gpt-6-sol", "gemini-test", "claude-test-5-1",
      ]);
      const trend = await Effect.runPromise(getTimeseries({
        provider: "codex", planTier: "pro_200", windowType: "5h", range: "7d",
        nowIso: "2026-12-09T01:00:00Z",
      }).pipe(Effect.provide(layer)));
      expect(trend.points.at(-1)?.unique_contributors).toBe(5);
      price = 2;
      unavailable = true;
      rejectDelivery = true;
      await expect(check(9)).rejects.toThrow("503");
      rejectDelivery = false;
      await check(9);
      await check(9);
      expect(await catalog()).toEqual(initial);
      indexPrice = 2;
      await check(10);
      const updated = await catalog();
      expect(updated.pricing_table).toEqual(initial.pricing_table);
      expect(updated.pricing_version).toBe(initial.pricing_version);
      expect(updated.last_verified_prices?.find(p => p.provider === "codex")?.inputPer1M).toBe(2);
      expect(messages).toHaveLength(1);
      const digest = messages[0]!;
      expect(digest).toContain("10 reports yesterday");
      expect(digest).toContain("claude · no reports yesterday");
      expect(digest).toContain("5 lack model IDs");
      expect(digest).not.toContain("Review unpriced model");
      expect(digest).toContain("Couldn’t verify standard prices");
      expect(digest).not.toContain("private-");
      unavailable = false;
      await check(11);
      expect(messages).toHaveLength(1);
      unavailable = true;
      await check(12);
      expect(messages).toHaveLength(2);
      indexDown = true;
      await check(13);
      expect(messages[2]).toContain("Couldn’t read Models.dev");
      expect(await catalog()).toEqual(updated);
    } finally {
      sqlite.close();
    }
  });

  it("runs full hourly Cron aggregation, detects community-quorum silent nerf, and exports anonymized R2 JSON/CSV snapshots", async () => {
    const sqlite = createSqliteBurstStore(":memory:");
    try {
      const appLayer = Layer.mergeAll(
        sqlite.layer,
        memoryCacheLayer(),
        memorySnapshotLayer(),
        httpAlertWebhookLayer(undefined),
      );

      const nowIso = "2026-12-15T16:00:00Z";
      const seeded = await Effect.runPromise(seedLocalDatabase(nowIso).pipe(Effect.provide(appLayer)));
      expect(seeded.burstsInserted).toBeGreaterThan(500);
      expect(seeded.snapshotsExported).toBe(5);

      const agg = await Effect.runPromise(runHourlyAggregation(nowIso).pipe(Effect.provide(appLayer)));
      expect(agg.slicesProcessed).toBeGreaterThanOrEqual(6);
      expect(agg.alertsTriggered).toBeGreaterThanOrEqual(1);

      const call = (req: Request) => Effect.runPromise(handleApiRequest(req).pipe(Effect.provide(appLayer)));

      const health = await call(new Request("http://local/api/v1/report-health"));
      expect(health.status).toBe(200);
      const activity = await health.json();
      expect(activity).toMatchObject({ window_hours: 24, providers: {
        claude: expect.any(String), codex: expect.any(String), antigravity: expect.any(String),
      } });
      expect(JSON.stringify(activity)).not.toContain("machine_id");
      const sumRes = await call(new Request("http://local/api/v1/dashboard/summary"));
      expect(sumRes.status).toBe(200);
      expect(sumRes.headers.get("cache-control")).toBe("public, max-age=60, stale-while-revalidate=300");
      expect(sumRes.headers.get("netlify-cdn-cache-control")).toBe("public, max-age=60, stale-while-revalidate=3600");
      const sumJson = await decodeResponse(sumRes, DashboardSummaryResponse);
      expect(sumJson.summaries.length).toBeGreaterThanOrEqual(6);
      const claudeAlert = sumJson.active_alerts.find(
        (a) => a.provider === "claude" && a.plan_tier === "claude_max_200",
      );
      expect(claudeAlert?.severity).toBe("community_quorum");

      const tsRes = await call(
        new Request(
          "http://local/api/v1/dashboard/timeseries?provider=claude&plan_tier=claude_max_200&window_type=5h&range=30d",
        ),
      );
      expect(tsRes.status).toBe(200);
      const tsJson = await decodeResponse(tsRes, TimeseriesResponse);
      expect(tsJson.points.length).toBeGreaterThan(20);
      expect(tsJson.beta_current).not.toBeNull();
      expect(tsJson.model_costs?.at(-1)?.costs.length).toBeGreaterThan(0);
      expect(JSON.stringify(tsJson.model_costs)).not.toContain("contributor_hash");
      expect(tsJson.verbosity.length).toBeGreaterThan(0);

      // Uncached 90d cache-miss timeseries at the same timestamp must report identical 7d baseline and 6h current betas
      sqlite.db.exec("UPDATE hourly_aggregates SET pricing_version = 'old' WHERE provider = 'claude'");
      const ts90AtSameTime = await Effect.runPromise(
        getTimeseries({
          provider: "claude",
          planTier: "claude_max_200",
          windowType: "5h",
          range: "90d",
          nowIso,
        }).pipe(Effect.provide(appLayer)),
      );
      expect(ts90AtSameTime.points).toEqual(tsJson.points);
      expect(ts90AtSameTime.model_costs).toEqual(tsJson.model_costs);
      expect(ts90AtSameTime.beta_baseline_7d).toEqual(tsJson.beta_baseline_7d);
      expect(ts90AtSameTime.beta_current).toEqual(tsJson.beta_current);

      // Cold GET with empty caches must not run cross-plan cost fitting: returns [] for model_costs
      // while keeping this plan's points and betas identical.
      const cold = await Effect.runPromise(getTimeseries({
        provider: "claude", planTier: "claude_max_200", windowType: "5h", range: "90d", nowIso,
      }).pipe(Effect.provide(Layer.mergeAll(sqlite.layer, memoryCacheLayer()))));
      expect(cold.model_costs).toEqual([]);
      expect(cold.points).toEqual(ts90AtSameTime.points);
      expect(cold.beta_baseline_7d).toEqual(ts90AtSameTime.beta_baseline_7d);
      expect(cold.beta_current).toEqual(ts90AtSameTime.beta_current);

      // Cron-populated daily cache uses the 1h post-midnight close grace so 00:00 UTC still
      // serves the previous close day and 01:00 UTC switches to the newly closed day.
      const graceCache = memoryCacheLayer();
      const graceLayer = Layer.mergeAll(sqlite.layer, graceCache, memorySnapshotLayer(), httpAlertWebhookLayer(undefined));
      await Effect.runPromise(runHourlyAggregation("2026-12-16T00:00:00Z").pipe(Effect.provide(graceLayer)));
      const beforeGraceTs = await Effect.runPromise(getTimeseries({
        provider: "claude", planTier: "claude_max_200", windowType: "5h", range: "30d", nowIso: "2026-12-16T00:30:00Z",
      }).pipe(Effect.provide(graceLayer)));
      expect(beforeGraceTs.model_costs?.at(-1)?.day).toBe("2026-12-14");
      await Effect.runPromise(runHourlyAggregation("2026-12-16T01:00:00Z").pipe(Effect.provide(graceLayer)));
      const afterGraceTs = await Effect.runPromise(getTimeseries({
        provider: "claude", planTier: "claude_max_200", windowType: "5h", range: "30d", nowIso: "2026-12-16T01:00:00Z",
      }).pipe(Effect.provide(graceLayer)));
      expect(afterGraceTs.model_costs?.at(-1)?.day).toBe("2026-12-15");

      const ts90Res = await call(
        new Request(
          "http://local/api/v1/dashboard/timeseries?provider=claude&plan_tier=claude_max_200&window_type=5h&range=90d",
        ),
      );
      expect(ts90Res.status).toBe(200);

      const heatRes = await call(
        new Request(
          "http://local/api/v1/dashboard/heatmap?provider=codex&plan_tier=pro_200&window_type=5h",
        ),
      );
      expect(heatRes.status).toBe(200);
      const heatJson = await decodeResponse(heatRes, HeatmapResponse);
      expect(heatJson.cells).toHaveLength(168);
      expect(heatJson.peak_throttle_pct).toBeLessThan(-5);

      const snapMeta = await Effect.runPromise(
        runNightlySnapshotExport("2026-12-14", nowIso).pipe(Effect.provide(appLayer)),
      );
      expect(snapMeta.burst_count).toBeGreaterThan(0);

      const listRes = await call(new Request("http://local/api/v1/snapshots"));
      const listJson = await decodeResponse(listRes, SnapshotsListSchema);
      expect(listJson.snapshots.length).toBeGreaterThanOrEqual(5);

      const csvRes = await call(new Request("http://local/api/v1/snapshots/2026-12-14.csv"));
      expect(csvRes.status).toBe(200);
      const csvText = await csvRes.text();
      expect(csvText).toContain("bucket_utc,provider,plan_tier");
      expect(csvText).not.toContain("contrib_");
      expect(csvText).not.toContain("00000000-0000-4000");

      const jsonRes = await call(new Request("http://local/api/v1/snapshots/2026-12-14.json"));
      expect(jsonRes.status).toBe(200);
      const jsonText = await jsonRes.text();
      expect(jsonText).not.toContain("contributor_hash");
      expect(jsonText).not.toContain("machine_id");

      const methRes = await call(new Request("http://local/api/v1/methodology"));
      expect(methRes.status).toBe(200);
      const methJson = await decodeResponse(methRes, MethodologyResponse);
      expect(methJson.pricing_version).toBe("2026-12-15-frozen-v1");
      expect(methJson.quorum.community_min_contributors).toBe(25);

      // A suffix must not inherit the price of an existing model, even on signed runs.
      sqlite.db.exec("UPDATE raw_bursts SET model = model || '-preview' WHERE provider = 'claude'");
      const repriced = await Effect.runPromise(runHourlyAggregation(nowIso).pipe(Effect.provide(appLayer)));
      expect(repriced.summaryPayload.active_alerts.some(a => a.provider === "claude")).toBe(false);
      expect(repriced.summaryPayload.summaries.some(s => s.provider === "claude")).toBe(false);
      expect(repriced.summaryPayload.summaries.some(s => s.provider === "codex")).toBe(true);
    } finally {
      sqlite.close();
    }
  }, 60_000);

  it("filters extreme upper-tail spikes in low-volume hours while preserving downward nerfs", async () => {
    const sqlite = createSqliteBurstStore(":memory:");
    const appLayer = Layer.mergeAll(
      sqlite.layer,
      memoryCacheLayer(),
      memorySnapshotLayer(),
      httpAlertWebhookLayer(undefined),
    );
    try {
      const insert = sqlite.db.prepare(`INSERT INTO raw_bursts
        (id, contributor_hash, machine_id, status, provider, plan_tier, model, reasoning_effort,
         cli_version, window_type, window_resets_at_bucket, bucket_utc, start_ts, end_ts, delta_pct,
         delta_input_tokens, delta_cached_tokens, delta_output_tokens, delta_reasoning_tokens, turns, received_at)
        VALUES (?, ?, ?, 'accepted', 'codex', 'plus_20', 'gpt-5.3-codex', 'medium',
                '0.1.21', '5h', ?, ?, ?, ?, ?, ?, 0, 0, 0, 3, ?)`);

      // Seed 6 baseline hours (~.50 implied: 200k input at .75/1M = .35 for 2% -> .50)
      for (let h = 1; h <= 6; h++) {
        const hour = `2026-12-13T0${h}:00:00Z`;
        const end = `2026-12-13T0${h}:05:00Z`;
        insert.run(`base-${h}`, `contrib-${h}`, `mach-${h}`, "2026-12-13T10:00:00Z", hour, hour, end, 2, 200_000, end);
      }

      // Low-volume hour (only 2 bursts): one normal (.50) + one 10x spike ()
      const spikeHour = "2026-12-13T23:00:00Z";
      insert.run("spike-norm", "contrib-a", "mach-a", "2026-12-14T02:00:00Z", spikeHour, spikeHour, "2026-12-13T23:04:00Z", 2, 200_000, "2026-12-13T23:04:00Z");
      insert.run("spike-bad", "contrib-b", "mach-b", "2026-12-14T02:00:00Z", spikeHour, spikeHour, "2026-12-13T23:05:00Z", 2, 2_000_000, "2026-12-13T23:05:00Z");

      // Genuine 60% downward nerf (~$10 implied) reported by 5 installations in one hour.
      // A chart point needs 5 installations before it stops pooling earlier hours, so the
      // cut must show up in that same hour rather than being averaged away.
      const nerfHour = "2026-12-14T01:00:00Z";
      for (let i = 1; i <= 5; i++) {
        const end = `2026-12-14T01:0${i}:00Z`;
        insert.run(`nerf-${i}`, `contrib-${i}`, `mach-${i}`, "2026-12-14T05:00:00Z", nerfHour, nerfHour, end, 5, 200_000, end);
      }

      const nowIso = "2026-12-14T02:00:00Z";
      await Effect.runPromise(runHourlyAggregation(nowIso).pipe(Effect.provide(appLayer)));

      const ts = await Effect.runPromise(
        getTimeseries({
          provider: "codex",
          planTier: "plus_20",
          windowType: "5h",
          range: "7d",
          nowIso,
        }).pipe(Effect.provide(appLayer)),
      );

      const spikePoint = ts.points.find((p) => p.bucket_utc === spikeHour);
      expect(spikePoint?.community_q25_usd).not.toBeNull();
      expect(spikePoint!.community_q25_usd!).toBeLessThan(30);

      const nerfPoint = ts.points.find((p) => p.bucket_utc === nerfHour);
      expect(nerfPoint?.community_q25_usd).not.toBeNull();
      expect(nerfPoint!.community_q25_usd!).toBeLessThanOrEqual(11);
    } finally {
      sqlite.close();
    }
  });

  it("drops partial web-bleed runs but keeps a real 60% cut", () => {
    const normal = Array.from({ length: 8 }, (_, i) => storedRun(`n${i}`, `c${i}`, `2026-12-14T0${i}:00:00Z`, 2, 128_000));
    // 20% of quota burned during a $0.02 CLI turn: the rest went to web chat or another machine.
    const bleed = storedRun("bleed", "cb", "2026-12-14T09:00:00Z", 20, 8_000);
    // A genuine 60% cut: $6.40 against the $16 slice median.
    const nerf = storedRun("nerf", "cn", "2026-12-14T10:00:00Z", 5, 128_000);
    const kept = withinSliceBounds([...normal, bleed, nerf], "codex").map((b) => b.id);
    expect(kept).toContain("nerf");
    expect(kept).not.toContain("bleed");
    expect(kept).toHaveLength(9);
  });

  it("pools quiet hours over a trailing window so one person's run is not the community value", async () => {
    const sqlite = createSqliteBurstStore(":memory:");
    const appLayer = Layer.mergeAll(sqlite.layer, memoryCacheLayer(), memorySnapshotLayer(), httpAlertWebhookLayer(undefined));
    try {
      const insert = sqlite.db.prepare(`INSERT INTO raw_bursts
        (id, contributor_hash, machine_id, status, provider, plan_tier, model, reasoning_effort,
         cli_version, window_type, window_resets_at_bucket, bucket_utc, start_ts, end_ts, delta_pct,
         delta_input_tokens, delta_cached_tokens, delta_output_tokens, delta_reasoning_tokens, turns, received_at)
        VALUES (?, ?, ?, 'accepted', 'codex', 'plus_20', 'gpt-5.3-codex', 'medium',
                '0.1.21', '5h', '2026-12-14T12:00:00Z', ?, ?, ?, ?, ?, 0, 0, 0, 3, ?)`);
      // One installation per hour at ~$16, then a lone run at $4 in hour 08.
      for (let h = 0; h <= 8; h++) {
        const hour = `2026-12-14T0${h}:00:00Z`;
        const end = `2026-12-14T0${h}:05:00Z`;
        insert.run(`run-${h}`, `contrib-${h}`, `mach-${h}`, hour, hour, end, h === 8 ? 8 : 2, 128_000, end);
      }
      const ts = await Effect.runPromise(
        getTimeseries({ provider: "codex", planTier: "plus_20", windowType: "5h", range: "7d", nowIso: "2026-12-14T12:00:00Z" })
          .pipe(Effect.provide(appLayer)),
      );
      // Hourly, this point was the lone $4 run (n=1). Pooled with the 4 previous hours, the
      // window's MAD filter now sees it as an outlier against its neighbours.
      const lone = ts.points.find((p) => p.bucket_utc === "2026-12-14T08:00:00Z")!;
      expect(lone.unique_contributors).toBe(4);
      expect(lone.burst_count).toBe(4);
      expect(lone.community_q25_usd!).toBeGreaterThan(12);
      // Once enough history exists, each point covers the 5 nearest installations.
      expect(ts.points.slice(4, 8).map((p) => p.unique_contributors)).toEqual([5, 5, 5, 5]);
    } finally {
      sqlite.close();
    }
  });

  it("keeps headline dollars and percent coherent, hides thin % (<5), and widens a thin 6h window to 24h", () => {
    const nowIso = "2026-12-15T16:00:00Z";
    const ids = ["a", "b", "c", "d", "e"];
    const baseline = ids.flatMap((id) => [
      storedRun(`${id}-1`, id, "2026-12-11T10:00:00Z", 2, 128_000),
      storedRun(`${id}-2`, id, "2026-12-12T10:00:00Z", 2, 128_000),
    ]);
    const recent = [
      storedRun("a-now", "a", "2026-12-15T14:00:00Z", 5, 224_000), // -30%, inside 6h
      storedRun("b-now", "b", "2026-12-15T06:00:00Z", 5, 160_000), // -50%, 10h ago
      storedRun("c-now", "c", "2026-12-15T04:00:00Z", 5, 192_000), // -40%, 12h ago
      storedRun("d-now", "d", "2026-12-15T05:00:00Z", 5, 192_000), // -40%, 11h ago
      storedRun("e-now", "e", "2026-12-15T03:00:00Z", 5, 160_000), // -50%, 13h ago
    ];
    const tenure = ids.flatMap((id) =>
      [6, 7, 8, 9, 10].map((day) => storedRun(`${id}-h${day}`, id, `2026-12-${String(day).padStart(2, "0")}T10:00:00Z`, 2, 128_000)),
    );
    // With only 3 matched established installations, % is hidden while Now $ still renders.
    const thinBursts = [...baseline.slice(0, 6), ...recent.slice(0, 3)];
    const thin = buildProviderTierSummary("codex", "plus_20", "5h", reporterWeights([...tenure, ...thinBursts], nowIso), thinBursts, thinBursts, null, nowIso);
    expect(thin.delta_vs_7d_pct).toBeNull();
    expect(thin.baseline_7d_usd).toBeNull();
    expect(thin.latest_community_q25_usd).not.toBeNull();

    // With 5 matched established installations, 1 in 6h widens to 24h and all 5 count: median -40%.
    const bursts = [...baseline, ...recent];
    const summary = buildProviderTierSummary("codex", "plus_20", "5h", reporterWeights([...tenure, ...bursts], nowIso), bursts, bursts, null, nowIso);
    expect(summary.delta_vs_7d_pct).toBe(-40);
    expect(summary.baseline_7d_usd).toBeCloseTo(16, 0);
    expect(summary.latest_community_q25_usd!).toBeCloseTo(summary.baseline_7d_usd! * 0.6, 1);

    // 5 day-2 installations have total weight 5/6 (< 5) and cannot unlock the headline %.
    const day2 = ["n1", "n2", "n3", "n4", "n5"].flatMap((id) => [
      storedRun(`${id}-1`, id, "2026-12-14T10:00:00Z", 2, 128_000),
      storedRun(`${id}-2`, id, "2026-12-15T14:00:00Z", 5, 160_000),
    ]);
    const day2Summary = buildProviderTierSummary("codex", "plus_20", "5h", reporterWeights(day2, nowIso), day2, day2, null, nowIso);
    expect(day2Summary.delta_vs_7d_pct).toBeNull();

    // 10 day-2 installations inside 6h have weight 10/6 (< 10), so the 24h window stays open for established reporters.
    const sybil6h = Array.from({ length: 10 }, (_, i) => [
      storedRun(`s${i}-1`, `s${i}`, "2026-12-14T10:00:00Z", 2, 128_000),
      storedRun(`s${i}-2`, `s${i}`, "2026-12-15T15:00:00Z", 2, 128_000),
    ]).flat();
    const combined = [...bursts, ...sybil6h];
    const combinedWeights = reporterWeights([...tenure, ...combined], nowIso);
    const widened = buildProviderTierSummary("codex", "plus_20", "5h", combinedWeights, combined, combined, null, nowIso);
    expect(widened.delta_vs_7d_pct).toBe(-40);
  });

  it("keeps exact-hour Z buckets when nowIso has .000Z and denies tenure to quarantined copies", async () => {
    const exactHour = storedRun("curr", "solo", "2026-12-15T14:00:00Z", 2, 128_000);
    expect(eligibleReports([exactHour], "2026-12-15T14:00:00.000Z").map((r) => r.id)).toEqual(["curr"]);

    const sqlite = createSqliteBurstStore(":memory:");
    const appLayer = Layer.mergeAll(sqlite.layer, memoryCacheLayer(), memorySnapshotLayer(), httpAlertWebhookLayer(undefined));
    try {
      const nowIso = "2026-12-20T16:00:00Z";
      // Six installations sending identical copied bursts across 8 days get quarantined before tenure is computed.
      const copiers = ["c1", "c2", "c3", "c4", "c5", "c6"];
      insertStoredRuns(sqlite, copiers.flatMap((id) => [
        ...[12, 13, 14, 15, 16, 17, 18, 19].map((day) => timedRun(id, `2026-12-${day}T10:00:00Z`, 0, 128_000)),
        timedRun(id, "2026-12-20T13:00:00Z", 0, 89_600),
      ]));
      const agg = await Effect.runPromise(runHourlyAggregation(nowIso).pipe(Effect.provide(appLayer)));
      expect(agg.summaryPayload.summaries.find((s) => s.plan_tier === "plus_20")).toBeUndefined();
      expect(agg.summaryPayload.active_alerts).toHaveLength(0);
    } finally {
      sqlite.close();
    }
  });

  it("keeps fresh keys with a backdated baseline on the chart but out of the headline and alerts", async () => {
    const sqlite = createSqliteBurstStore(":memory:");
    const appLayer = Layer.mergeAll(sqlite.layer, memoryCacheLayer(), memorySnapshotLayer(), httpAlertWebhookLayer(undefined));
    try {
      const nowIso = "2026-12-20T16:00:00Z";
      // Six real installations: on-time daily reports at $16 for 8 days, then $11.20 (-30%).
      const real = ["real-a", "real-b", "real-c", "real-d", "real-e", "real-f"];
      const rows = real.flatMap((id, i) => [
        ...[12, 13, 14, 15, 16, 17, 18, 19].map((day) => timedRun(id, `2026-12-${day}T10:00:00Z`, i, 128_000)),
        timedRun(id, "2026-12-20T13:00:00Z", i, 89_600),
      ]);
      // Seven keys registered today upload, in one session, a backdated week, an on-time
      // "baseline" from this morning and an unchanged "now".
      const session = "2026-12-20T15:00:00Z";
      const fresh = ["fresh-1", "fresh-2", "fresh-3", "fresh-4", "fresh-5", "fresh-6", "fresh-7"];
      rows.push(...fresh.flatMap((id, i) => [
        ...[13, 14, 15, 16, 17, 18, 19].map((day) => timedRun(id, `2026-12-${day}T10:00:00Z`, 10 + i, 128_000, session)),
        timedRun(id, "2026-12-20T03:00:00Z", 10 + i, 128_000, session),
        timedRun(id, "2026-12-20T14:00:00Z", 10 + i, 128_000, session),
      ]));
      insertStoredRuns(sqlite, rows);

      const agg = await Effect.runPromise(runHourlyAggregation(nowIso).pipe(Effect.provide(appLayer)));
      const summary = agg.summaryPayload.summaries.find((s) => s.plan_tier === "plus_20")!;
      expect(summary.delta_vs_7d_pct).toBeCloseTo(-30, 0);
      expect(summary.baseline_7d_usd).toBeCloseTo(16, 0);
      expect(summary.established_vote_share_pct).toBe(100);
      // Fresh keys still count as contributors on the dashboard.
      expect(summary.unique_contributors_7d).toBe(13);
      const alert = agg.summaryPayload.active_alerts.find((a) => a.plan_tier === "plus_20");
      expect(alert).toMatchObject({ severity: "watching", shifted_contributors: 6, total_contributors: 6 });
      expect(alert?.matched_delta_pct).toBeCloseTo(-30, 0);

      const ts7d = await Effect.runPromise(
        getTimeseries({ provider: "codex", planTier: "plus_20", windowType: "5h", range: "7d", nowIso }).pipe(Effect.provide(appLayer)),
      );
      const point = (bucket: string) => ts7d.points.find((p) => p.bucket_utc === bucket);
      expect(point("2026-12-20T14:00:00Z")?.unique_contributors).toBe(7);
      expect(point("2026-12-16T10:00:00Z")?.unique_contributors).toBe(13);

      // The uncached rebuild path weighs votes the same way as the hourly job.
      const ts90d = await Effect.runPromise(
        getTimeseries({ provider: "codex", planTier: "plus_20", windowType: "5h", range: "90d", nowIso }).pipe(Effect.provide(appLayer)),
      );
      expect(ts90d.beta_baseline_7d).not.toBeNull();
      expect(ts90d.beta_baseline_7d).toEqual(ts7d.beta_baseline_7d);
    } finally {
      sqlite.close();
    }
  });

  it("guards v2 body size, future timestamps, concurrent/retried restarts, non-regressing bins, and derived totals", async () => {
    const sqlite = createSqliteBurstStore(":memory:");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-15T17:00:00Z") });
    try {
      const layer = Layer.mergeAll(sqlite.layer, memoryCacheLayer(), memorySnapshotLayer(), httpAlertWebhookLayer(undefined));
      const limits = { writeLimiter: new InMemoryRateLimiter(100, 1000), authLimiter: new InMemoryRateLimiter(100, 1000) };
      const call = (req: Request) => Effect.runPromise(handleApiRequest(req, limits).pipe(Effect.provide(layer)));
      const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("hex");
      const sendRaw = (body: string) => call(new Request("http://local/api/v1/ingest", {
        method: "POST",
        headers: { authorization: signReport(key, body) },
        body,
      }));
      const send = (bursts: readonly unknown[]) => sendRaw(JSON.stringify({ bursts }));

      // 512 KiB request bound.
      const huge = "x".repeat(512 * 1024 + 1);
      expect((await sendRaw(huge)).status).toBe(413);

      const base = { schema_version: 2, provider: "codex", machine_id: "11111111-1111-4111-8111-111111111111" };
      const r0 = { ts: "2026-12-15T16:00:00Z", window_type: "5h", used_pct: 10, resets_at: "2026-12-15T21:00:00Z", plan_tier: "pro_200" };
      const r1 = { ...r0, ts: "2026-12-15T16:10:00Z", used_pct: 15 };
      const binHigh = {
        minute_utc: "2026-12-15T16:05:00Z", model: "gpt-5.3-codex", reasoning_effort: "high", cli_version: "0.173.0",
        input_tokens: 50_000, cached_tokens: 10_000, cache_write_tokens: 0, output_tokens: 5_000, reasoning_tokens: 1_000, turns: 4,
      };
      const binLow = { ...binHigh, input_tokens: 10_000, cached_tokens: 2_000, output_tokens: 1_000, reasoning_tokens: 100, turns: 1 };

      // Future reading rejected via reportV2Problem(report, receivedAt).
      const future = await decodeResponse(
        await send([{ ...base, readings: [{ ...r0, ts: "2026-12-15T18:00:00Z" }], bins: [] }]),
        IngestResponse,
      );
      expect(future.excluded).toBe(1);
      expect(future.outcomes[0]).toMatchObject({ status: "monotonicity_rejected", reason: "reading is in the future" });

      // Concurrent duplicate restarts + follow-up never regress chains or bin totals.
      const restartReport = { ...base, restart: true, readings: [r0], bins: [binHigh] };
      const [firstA, firstB] = await Promise.all([send([restartReport]), send([restartReport])]);
      expect([firstA.status, firstB.status]).toContain(200);
      for (const response of [firstA, firstB]) {
        if (response.status !== 200) {
          expect(response.status).toBe(500);
          expect((await send([restartReport])).status).toBe(200);
        }
      }

      // Sending a lower cumulative bin for the same minute must not regress stored totals.
      expect((await send([{ ...base, readings: [r1], bins: [binLow] }])).status).toBe(200);
      expect(sqlite.db.prepare("SELECT input_tokens, turns FROM token_bins").get()).toEqual({ input_tokens: 50_000, turns: 4 });
      expect(sqlite.db.prepare("SELECT anchor_used_pct FROM burst_chains").get()).toEqual({ anchor_used_pct: 15 });

      // Replaying the restart report must not reset the chain.
      expect((await send([restartReport])).status).toBe(200);
      expect(sqlite.db.prepare("SELECT anchor_used_pct FROM burst_chains").get()).toEqual({ anchor_used_pct: 15 });

      // Derived burst exceeding 500M tokens is rejected before insertion into raw_bursts.
      const r2 = { ...r0, ts: "2026-12-15T16:20:00Z", used_pct: 20 };
      const hugeBins = [
        { ...binHigh, minute_utc: "2026-12-15T16:12:00Z", input_tokens: 300_000_000 },
        { ...binHigh, minute_utc: "2026-12-15T16:13:00Z", input_tokens: 300_000_000 },
      ];
      const overflowRes = await decodeResponse(await send([{ ...base, readings: [r2], bins: hugeBins }]), IngestResponse);
      expect(overflowRes.excluded).toBe(1);
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM raw_bursts").get()).toEqual({ n: 1 });

      // Same-minute pause/resume or earlier carryover bin must not defeat resetChains.
      const beforeSameMin = { ...r0, ts: "2026-12-15T16:25:10Z", used_pct: 22 };
      expect((await send([{ ...base, readings: [beforeSameMin], bins: [] }])).status).toBe(200);
      expect(sqlite.db.prepare("SELECT anchor_used_pct FROM burst_chains").get()).toEqual({ anchor_used_pct: 22 });

      const countBeforeRestart = sqlite.db.prepare("SELECT COUNT(*) AS n FROM raw_bursts").get();
      const resumedSameMin = { ...r0, ts: "2026-12-15T16:25:45Z", used_pct: 30 };
      const carryoverBin = { ...binHigh, minute_utc: "2026-12-15T16:25:00Z", input_tokens: 10_000, turns: 1 };
      const restartSameMin = await decodeResponse(
        await send([{ ...base, restart: true, readings: [resumedSameMin], bins: [carryoverBin] }]),
        IngestResponse,
      );
      expect(restartSameMin).toMatchObject({ accepted: 0, diagnostics: 0, excluded: 0 });
      expect(sqlite.db.prepare("SELECT anchor_used_pct FROM burst_chains").get()).toEqual({ anchor_used_pct: 30 });
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM raw_bursts").get()).toEqual(countBeforeRestart);
    } finally {
      vi.useRealTimers();
      sqlite.close();
    }
  });

  it("stores and charts late uploads but leaves them out of the paired baseline", async () => {
    const sqlite = createSqliteBurstStore(":memory:");
    const appLayer = Layer.mergeAll(sqlite.layer, memoryCacheLayer(), memorySnapshotLayer(), httpAlertWebhookLayer(undefined));
    try {
      const nowIso = "2026-12-20T16:00:00Z";
      // Five established installations (on time for 8 days earlier this month) go offline for a
      // week, then upload that week at once and report a -30% run on time.
      const ids = ["a", "b", "c", "d", "e"];
      insertStoredRuns(sqlite, ids.flatMap((id, i) => [
        ...[5, 6, 7, 8, 9, 10, 11, 12].map((day) => timedRun(id, `2026-12-${String(day).padStart(2, "0")}T10:00:00Z`, i, 128_000)),
        ...[14, 15, 16, 17, 18, 19].map((day) => timedRun(id, `2026-12-${day}T10:00:00Z`, i, 128_000, "2026-12-20T15:30:00Z")),
        timedRun(id, "2026-12-20T13:00:00Z", i, 89_600),
      ]));
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM raw_bursts").get()).toEqual({ n: 75 });

      const late = await Effect.runPromise(runHourlyAggregation(nowIso).pipe(Effect.provide(appLayer)));
      const lateSummary = late.summaryPayload.summaries.find((s) => s.plan_tier === "plus_20")!;
      expect(lateSummary.delta_vs_7d_pct).toBeNull();
      expect(lateSummary.baseline_7d_usd).toBeNull();
      expect(lateSummary.established_vote_share_pct).toBeNull();
      expect(lateSummary.latest_community_q25_usd).not.toBeNull();
      expect(lateSummary.accepted_bursts_7d).toBe(35);
      expect(late.summaryPayload.active_alerts).toHaveLength(0);

      const ts = await Effect.runPromise(
        getTimeseries({ provider: "codex", planTier: "plus_20", windowType: "5h", range: "7d", nowIso }).pipe(Effect.provide(appLayer)),
      );
      const offlineDay = ts.points.find((p) => p.bucket_utc === "2026-12-17T10:00:00Z");
      expect(offlineDay?.unique_contributors).toBe(5);
      expect(offlineDay?.community_q25_usd).toBeCloseTo(16, 0);

      // Had the same week arrived on time, it would have been a baseline.
      sqlite.db.exec("UPDATE raw_bursts SET received_at = end_ts");
      const onTime = await Effect.runPromise(runHourlyAggregation(nowIso).pipe(Effect.provide(appLayer)));
      expect(onTime.summaryPayload.summaries.find((s) => s.plan_tier === "plus_20")?.delta_vs_7d_pct).toBeCloseTo(-30, 0);
    } finally {
      sqlite.close();
    }
  });

  it("purges raw v2 tables older than 30 days, counts web_bleed before pricing, and excludes web_bleed from unknown-model alarms", async () => {
    const sqlite = createSqliteBurstStore(":memory:");
    const appLayer = Layer.mergeAll(sqlite.layer, memoryCacheLayer(), memorySnapshotLayer(), httpAlertWebhookLayer(undefined));
    try {
      const nowMs = Date.parse("2026-12-20T02:30:00Z");
      const oldIso = "2026-11-10T00:00:00Z";
      const freshIso = "2026-12-19T12:00:00Z";

      // Seed old (>30d) and fresh (<30d) rows in raw v2 tables.
      sqlite.db.prepare(`INSERT INTO quota_readings VALUES ('c', 'm', 'codex', '5h', ?, 1, 10, ?, 'pro_200', ?)`).run(oldIso, oldIso, oldIso);
      sqlite.db.prepare(`INSERT INTO quota_readings VALUES ('c', 'm', 'codex', '5h', ?, 2, 12, ?, 'pro_200', ?)`).run(freshIso, freshIso, freshIso);
      sqlite.db.prepare(`INSERT INTO token_bins VALUES ('c', 'm', 'codex', 1, '2026-11-10T00:00:00Z', 'gpt-5.3-codex', 'high', '0.173.0', 100, 0, 0, 10, 0, 1, ?)`).run(oldIso);
      sqlite.db.prepare(`INSERT INTO token_bins VALUES ('c', 'm', 'codex', 2, '2026-12-19T12:00:00Z', 'gpt-5.3-codex', 'high', '0.173.0', 100, 0, 0, 10, 0, 1, ?)`).run(freshIso);
      sqlite.db.prepare(`INSERT INTO stream_restarts VALUES ('old-receipt', ?)`).run(oldIso);
      sqlite.db.prepare(`INSERT INTO stream_restarts VALUES ('fresh-receipt', ?)`).run(freshIso);

      // Seed accepted bursts + 12 zero-token web_bleed_diagnostic bursts (model = 'unknown') for yesterday.
      const insertBurst = sqlite.db.prepare(`INSERT INTO raw_bursts
        (id, contributor_hash, machine_id, status, provider, plan_tier, model, reasoning_effort,
         cli_version, window_type, window_resets_at_bucket, bucket_utc, start_ts, end_ts, delta_pct,
         delta_input_tokens, delta_cached_tokens, delta_output_tokens, delta_reasoning_tokens, turns, received_at)
        VALUES (?, ?, ?, ?, 'codex', 'plus_20', ?, 'medium', '0.173.0', '5h', '2026-12-19T17:00:00Z',
                '2026-12-19T12:00:00Z', ?, ?, 5, ?, 0, 0, 0, ?, ?)`);
      for (let i = 0; i < 10; i++) {
        const mm = String(i).padStart(2, "0");
        insertBurst.run(`acc-${i}`, `c-${i}`, `m-${i}`, "accepted", "gpt-5.3-codex",
          `2026-12-19T12:${mm}:00Z`, `2026-12-19T12:${mm}:30Z`, 200_000 + i * 1_000, 3, freshIso);
      }
      for (let i = 0; i < 12; i++) {
        const mm = String(20 + i).padStart(2, "0");
        insertBurst.run(`bleed-${i}`, `b-${i}`, `mb-${i}`, "web_bleed_diagnostic", "unknown",
          `2026-12-19T12:${mm}:00Z`, `2026-12-19T12:${mm}:30Z`, 0, 0, freshIso);
      }

      // Aggregation counts web_bleed_diagnostic even though model='unknown' is dropped by pricing.
      const agg = await Effect.runPromise(runHourlyAggregation("2026-12-19T13:00:00Z").pipe(Effect.provide(appLayer)));
      const codexPlus = agg.summaryPayload.summaries.find(s => s.provider === "codex" && s.plan_tier === "plus_20" && s.window_type === "5h");
      expect(codexPlus?.web_bleed_diagnostics_7d).toBe(12);

      // Maintenance purges >30d raw v2 rows and does NOT fire unknown-model parser alarm for web_bleed_diagnostic.
      const sent: Array<{ issues: Array<string> }> = [];
      const hook = createServer((req, res) => {
        if (req.url !== "/hook") {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        let body = "";
        req.on("data", chunk => { body += chunk; });
        req.on("end", () => { sent.push(JSON.parse(body)); res.end("ok"); });
      });
      await new Promise<void>(resolve => hook.listen(0, "127.0.0.1", resolve));
      activeServers.push(hook);
      const baseUrl = `http://127.0.0.1:${extractPort(hook)}`;
      const dummySources = { codex: `${baseUrl}/skip`, claude: `${baseUrl}/skip`, antigravity: `${baseUrl}/skip`, index: `${baseUrl}/skip` };

      await Effect.runPromise(runMaintenance(nowMs, `${baseUrl}/hook`, dummySources).pipe(Effect.provide(appLayer)));

      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM quota_readings").get()).toEqual({ n: 1 });
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM token_bins").get()).toEqual({ n: 1 });
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM stream_restarts").get()).toEqual({ n: 1 });
      expect(sent.flatMap(m => m.issues).some(msg => msg.includes("lack model IDs"))).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it("keeps daily model-cost fitting off cold GET /summary and avoids caching empty model_costs before cron runs", async () => {
    const sqlite = createSqliteBurstStore(":memory:");
    const appLayer = Layer.mergeAll(sqlite.layer, memoryCacheLayer(), memorySnapshotLayer(), httpAlertWebhookLayer(undefined));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T03:00:00Z"));
    try {
      const nowIso = "2026-12-20T03:00:00Z";
      // Six contributors completing a full UTC day on 2026-12-19.
      const rows = ["a", "b", "c", "d", "e", "f"].map((id, i) =>
        timedRun(id, "2026-12-19T12:00:00Z", i, 128_000),
      );
      insertStoredRuns(sqlite, rows);

      // 1. Cold GET /api/v1/dashboard/summary must NOT fit daily model costs or poison timeseries cache.
      const summaryRes = await Effect.runPromise(
        handleApiRequest(new Request("http://local/api/v1/dashboard/summary")).pipe(Effect.provide(appLayer)),
      );
      expect(summaryRes.status).toBe(200);

      // 2. Cold getTimeseries (including 90d) returns empty model_costs without caching [] for 30 minutes.
      const cold90d = await Effect.runPromise(
        getTimeseries({ provider: "codex", planTier: "plus_20", windowType: "5h", range: "90d", nowIso }).pipe(Effect.provide(appLayer)),
      );
      expect(cold90d.model_costs).toEqual([]);

      // 3. Once the hourly cron runs, 90d immediately serves the fitted model_costs without waiting 30m.
      await Effect.runPromise(runHourlyAggregation(nowIso).pipe(Effect.provide(appLayer)));
      const warm90d = await Effect.runPromise(
        getTimeseries({ provider: "codex", planTier: "plus_20", windowType: "5h", range: "90d", nowIso }).pipe(Effect.provide(appLayer)),
      );
      expect(warm90d.model_costs?.length ?? 0).toBeGreaterThan(0);
      expect(warm90d.model_costs?.at(-1)?.day).toBe("2026-12-19");
    } finally {
      vi.useRealTimers();
      sqlite.close();
    }
  });
});

// Input-only Codex run: implied limit = input tokens * $2.50/1M / delta_pct * 100.
function storedRun(id: string, contributor: string, bucket: string, deltaPct: number, input: number): StoredBurst {
  const end = bucket.replace(":00:00Z", ":10:00Z");
  return {
    ...makeBurstPayload({
      plan_tier: "plus_20", bucket_utc: bucket, start_ts: bucket, end_ts: end, delta_pct: deltaPct,
      delta_input_tokens: input, delta_cached_tokens: 0, delta_output_tokens: 0, delta_reasoning_tokens: 0,
    }),
    id, contributor_hash: contributor, status: "accepted", delta_cache_write_tokens: 0, received_at: end,
  };
}

describe("Account tag", () => {
  afterEach(() => { vi.useRealTimers(); });
  const TAG = "5e".repeat(32);
  const OTHER_TAG = "a7".repeat(32);

  function setup() {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-15T20:00:00Z") });
    const sqlite = createSqliteBurstStore(":memory:");
    const appLayer = Layer.mergeAll(sqlite.layer, memoryCacheLayer(), memorySnapshotLayer(), httpAlertWebhookLayer(undefined));
    const limits = { authLimiter: new InMemoryRateLimiter(100, 60_000), writeLimiter: new InMemoryRateLimiter(100, 60_000) };
    const call = (req: Request) => Effect.runPromise(handleApiRequest(req, limits).pipe(Effect.provide(appLayer)));
    const upload = async (key: string, bursts: ReadonlyArray<unknown>) => {
      const body = JSON.stringify({ bursts });
      const res = await call(new Request("http://local/api/v1/ingest", {
        method: "POST", headers: { authorization: signReport(key, body) }, body,
      }));
      expect(res.status).toBe(200);
      return decodeResponse(res, IngestResponse);
    };
    const statusOf = (start: string, machine: string) =>
      sqlite.db.prepare("SELECT status FROM raw_bursts WHERE start_ts = ? AND machine_id = ?").get(start, machine)?.["status"];
    return { sqlite, appLayer, call, upload, statusOf };
  }
  const newKey = () => generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("hex");
  const LAPTOP = "11111111-1111-4111-8111-111111111111";
  const DESKTOP = "22222222-2222-4222-8222-222222222222";
  const idle = { delta_input_tokens: 0, delta_cached_tokens: 0, delta_output_tokens: 0, delta_reasoning_tokens: 0, turns: 0 };

  const reading = { ts: "2026-12-15T14:05:00Z", window_type: "5h", used_pct: 20,
    resets_at: "2026-12-15T19:00:00Z", plan_tier: "pro_200" };
  const closing = { ...reading, ts: "2026-12-15T14:25:00Z", used_pct: 30 };
  const bin = { minute_utc: "2026-12-15T14:10:00Z", model: "gpt-5.3-codex", reasoning_effort: "high",
    cli_version: "0.173.0", input_tokens: 100000, cached_tokens: 0, cache_write_tokens: 0,
    output_tokens: 0, reasoning_tokens: 0, turns: 1 };
  const laptopReport = { schema_version: 2, provider: "codex", machine_id: LAPTOP, account_tag: TAG,
    restart: true, readings: [reading, closing], bins: [bin] };
  const desktopReport = { ...laptopReport, machine_id: DESKTOP, bins: [{ ...bin, model: "gpt-5.4-mini" }] };

  it("counts 100k + 100k once for a single 10% change and retires all tagged inputs", async () => {
    const { sqlite, appLayer, upload, call } = setup();
    try {
      const laptop = newKey();
      const desktop = newKey();
      await upload(laptop, [laptopReport]);
      const rows = () => Effect.runPromise(Effect.gen(function* () {
        return yield* (yield* BurstStore).queryBursts({});
      }).pipe(Effect.provide(appLayer)));
      const [original] = await rows();
      vi.setSystemTime(new Date("2026-12-15T20:01:00Z"));
      const cache = sqlite.db.prepare(`INSERT INTO hourly_aggregates
        (provider, plan_tier, window_type, bucket_utc, updated_at) VALUES ('codex','pro_200',?,'2026-12-15T15:00:00Z','sample')`);
      cache.run("5h");
      cache.run("7d");
      await upload(desktop, [desktopReport]);
      expect(sqlite.db.prepare("SELECT window_type FROM hourly_aggregates").all()).toEqual([{ window_type: "7d" }]);
      cache.run("5h");
      expect((await upload(laptop, [laptopReport])).accepted).toBe(0);
      expect(sqlite.db.prepare("SELECT * FROM hourly_aggregates").all()).toHaveLength(2);
      await upload(desktop, [{ ...desktopReport, readings: [] }]);
      const combined = await rows();
      expect(combined).toHaveLength(1);
      expect(combined[0]).toMatchObject({ status: "accepted", contributor_hash: original!.contributor_hash,
        delta_pct: 10, delta_input_tokens: 200000, turns: 2, model: "mixed",
        models: [{ model: bin.model, input_tokens: 100000 }, { model: "gpt-5.4-mini", input_tokens: 100000 }] });
      await Effect.runPromise(runNightlySnapshotExport("2026-12-15").pipe(Effect.provide(appLayer)));
      for (const ext of ["json", "csv"]) {
        const res = await call(new Request("http://local/api/v1/snapshots/2026-12-15." + ext));
        const snapshot = await res.text();
        expect(snapshot).toContain("200000");
        expect(snapshot).not.toContain(TAG);
        expect(snapshot).not.toMatch(/minute_utc|used_pct|machine_id|gpt-5.4-mini/);
      }
      const weekly = { ...reading, window_type: "7d", resets_at: "2026-12-20T09:30:00Z" };
      await upload(desktop, [{ ...desktopReport, readings: [weekly], bins: [] }]);
      const retire = (ts: string) => Effect.runPromise(runAccountTagRetention(ts).pipe(Effect.provide(appLayer)));
      expect(await retire("2026-12-22T09:59:59Z")).toBe(0);
      expect(await retire("2026-12-22T10:00:00Z")).toBe(1);
      expect(sqlite.db.prepare("SELECT * FROM account_inputs").all()).toEqual([]);
      expect(sqlite.db.prepare("SELECT * FROM account_replays").all()).toEqual([]);
      const historical = await rows();
      expect(historical).toHaveLength(1);
      expect(historical[0]).toMatchObject({ contributor_hash: original!.contributor_hash, machine_id: LAPTOP,
        delta_input_tokens: 200000, delta_pct: 10, models: combined[0]!.models });
      expect(historical[0]?.account_tag).toBeUndefined();
      vi.setSystemTime(new Date("2026-12-22T11:00:00Z"));
      expect((await upload(desktop, [{ ...desktopReport, readings: [weekly] }])).excluded).toBe(1);
      expect(sqlite.db.prepare("SELECT * FROM account_inputs").all()).toEqual([]);
    } finally { sqlite.close(); }
  });

  it("replaces obsolete intervals after late readings and bins, isolated by account and window", async () => {
    const { sqlite, upload } = setup();
    try {
      const laptop = newKey();
      const desktop = newKey();
      await upload(laptop, [{ ...laptopReport, readings: [closing], bins: [] }, { ...laptopReport, readings: [reading] }]);
      await upload(desktop, [{ ...desktopReport, readings: [{ ...reading, ts: "2026-12-15T14:15:00Z", used_pct: 24 }], bins: [] }]);
      await upload(desktop, [{ ...desktopReport, readings: [], bins: [{ ...bin, minute_utc: "2026-12-15T14:21:00Z" }] }]);
      const weekly = [reading, closing].map(r => ({ ...r, window_type: "7d", resets_at: "2026-12-21T09:30:00Z" }));
      await upload(laptop, [{ ...laptopReport, readings: weekly }, { ...laptopReport, account_tag: OTHER_TAG },
        { ...laptopReport, account_tag: undefined }]);
      expect(sqlite.db.prepare("SELECT window_type,delta_pct,delta_input_tokens FROM raw_bursts WHERE account_tag=? ORDER BY window_type,end_ts").all(TAG))
        .toEqual([{ window_type: "5h", delta_pct: 4, delta_input_tokens: 100000 },
          { window_type: "5h", delta_pct: 6, delta_input_tokens: 100000 },
          { window_type: "7d", delta_pct: 10, delta_input_tokens: 200000 }]);
      expect(sqlite.db.prepare("SELECT delta_input_tokens FROM raw_bursts WHERE account_tag IS NOT ?").all(TAG))
        .toEqual([{ delta_input_tokens: 100000 }, { delta_input_tokens: 100000 }]);
    } finally { sqlite.close(); }
  });

  for (const reversed of [true, false]) {
    it(`combines matching model bins across machines in either order (reversed: ${reversed})`, async () => {
      const { sqlite, upload } = setup();
      try {
        const reports = [
          { ...laptopReport, readings: [reading] },
          { ...laptopReport, machine_id: DESKTOP, readings: [closing] },
        ];
        for (const report of reversed ? reports.reverse() : reports) {
          const key = newKey();
          await upload(key, [report]);
          await upload(key, [report]);
        }
        expect(sqlite.db.prepare(`SELECT delta_pct, delta_input_tokens, json_extract(models_json, '$[0].input_tokens') AS tokens,
          json_array_length(models_json) AS models FROM raw_bursts WHERE status='accepted'`).all())
          .toEqual([{ delta_pct: 10, delta_input_tokens: 200000, tokens: 200000, models: 1 }]);
      } finally { sqlite.close(); }
    });
  }

  for (const legacyFirst of [true, false]) {
    it(`excludes both busy sides of mixed overlap (legacy first: ${legacyFirst})`, async () => {
      const { sqlite, upload } = setup();
      try {
        const key = newKey();
        const legacy = makeBurstPayload({ account_tag: TAG });
        for (const report of legacyFirst ? [legacy, laptopReport] : [laptopReport, legacy]) await upload(key, [report]);
        expect(sqlite.db.prepare("SELECT status FROM raw_bursts").all())
          .toEqual([{ status: "overlap_excluded" }, { status: "overlap_excluded" }]);
      } finally { sqlite.close(); }
    });
  }

  it("excludes both overlapping reports of one account from different installations", async () => {
    const { sqlite, upload, statusOf } = setup();
    try {
      const laptop = newKey();
      const desktop = newKey();
      const first = await upload(laptop, [makeBurstPayload({ account_tag: TAG })]);
      expect(first.outcomes[0]?.status).toBe("accepted");

      // The desktop only saw quota move: it was idle, so the laptop's report is complete.
      const bleed = await upload(desktop, [makeBurstPayload({
        machine_id: DESKTOP, account_tag: TAG, start_ts: "2026-12-15T14:10:00Z", end_ts: "2026-12-15T14:20:00Z", delta_pct: 4, ...idle,
      })]);
      expect(bleed.outcomes[0]?.status).toBe("web_bleed_diagnostic");
      expect(statusOf("2026-12-15T14:05:00Z", LAPTOP)).toBe("accepted");

      // Both machines were busy: the stored report is excluded too, not only the new one.
      const busy = await upload(desktop, [makeBurstPayload({
        machine_id: DESKTOP, account_tag: TAG, start_ts: "2026-12-15T14:15:00Z", end_ts: "2026-12-15T14:35:00Z",
      })]);
      expect(busy.outcomes[0]).toMatchObject({ status: "overlap_excluded", reason: expect.stringContaining("same account") });
      expect(statusOf("2026-12-15T14:05:00Z", LAPTOP)).toBe("overlap_excluded");

      // Different accounts, same time: independent.
      const stranger = await upload(newKey(), [makeBurstPayload({
        machine_id: "33333333-3333-4333-8333-333333333333", account_tag: OTHER_TAG, start_ts: "2026-12-15T14:10:00Z", end_ts: "2026-12-15T14:30:00Z",
      })]);
      expect(stranger.outcomes[0]?.status).toBe("accepted");

      // Same account at different times: accepted, but one account has one vote per hour.
      const hour = { bucket_utc: "2026-12-15T16:00:00Z", account_tag: TAG };
      const later = await upload(desktop, [makeBurstPayload({ ...hour, machine_id: DESKTOP, start_ts: "2026-12-15T16:00:00Z", end_ts: "2026-12-15T16:20:00Z" })]);
      expect(later.outcomes[0]?.status).toBe("accepted");
      const sameHour = await upload(laptop, [makeBurstPayload({ ...hour, start_ts: "2026-12-15T16:30:00Z", end_ts: "2026-12-15T16:45:00Z" })]);
      expect(sameHour.outcomes[0]).toMatchObject({ status: "outlier_excluded", reason: expect.stringContaining("account") });
      const nextHour = await upload(laptop, [makeBurstPayload({
        account_tag: TAG, bucket_utc: "2026-12-15T17:00:00Z", start_ts: "2026-12-15T17:00:00Z", end_ts: "2026-12-15T17:20:00Z",
      })]);
      expect(nextHour.outcomes[0]?.status).toBe("accepted");
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM raw_bursts WHERE account_tag = ?").get(TAG)).toEqual({ n: 6 });
    } finally {
      sqlite.close();
    }
  });

  const insertRow = (sqlite: ReturnType<typeof createSqliteBurstStore>) => sqlite.db.prepare(`INSERT INTO raw_bursts
    (id, contributor_hash, machine_id, status, provider, plan_tier, model, reasoning_effort, cli_version, window_type,
     window_resets_at_bucket, bucket_utc, start_ts, end_ts, delta_pct, delta_input_tokens, delta_cached_tokens,
     delta_output_tokens, delta_reasoning_tokens, turns, received_at, account_tag)
    VALUES (?, ?, ?, ?, 'codex', 'pro_200', 'gpt-5.3-codex', 'high', '0.173.0', ?, ?, ?, ?, ?, 6.5, 120000, 980000, 14000, 8500, 12, ?, ?)`);

  it("counts installations that share a tag as one installation in estimates", async () => {
    const { sqlite, appLayer } = setup();
    try {
      const insert = insertRow(sqlite);
      const row = (id: string, who: string, hour: number, tag: string | null) => insert.run(
        id, who, `machine-${who}`, "accepted", "5h", "2026-12-15T19:00:00Z", `2026-12-15T${hour}:00:00Z`,
        `2026-12-15T${hour}:05:00Z`, `2026-12-15T${hour}:25:00Z`, `2026-12-15T${hour}:26:00Z`, tag);
      row("a1", "laptop", 10, TAG);
      row("b1", "desktop", 12, TAG);
      row("c1", "stranger", 14, null);
      const rows = await Effect.runPromise(Effect.gen(function* () {
        const store = yield* BurstStore;
        return { bursts: yield* store.queryBursts({}), members: yield* store.accountTagMembers() };
      }).pipe(Effect.provide(appLayer)));
      expect(accountOwners(rows.members)).toEqual(new Map([[TAG, "laptop"]]));
      expect(countAccountsOnce(rows.bursts, accountOwners(rows.members)).map(b => b.contributor_hash)).toEqual(["laptop", "laptop", "stranger"]);

      const res = await Effect.runPromise(runHourlyAggregation("2026-12-15T20:00:00Z").pipe(Effect.provide(appLayer)));
      expect(res.summaryPayload.summaries[0]?.unique_contributors_7d).toBe(2);
    } finally {
      sqlite.close();
    }
  });

  it("stores the week's reports under the oldest installation and deletes the tag after reset plus 48 hours", async () => {
    const { sqlite, appLayer } = setup();
    try {
      const insert = insertRow(sqlite);
      // The laptop reported first, weeks ago, without a tag.
      insert.run("a0", "laptop", "machine-laptop", "accepted", "5h", "2026-11-01T19:00:00Z", "2026-11-01T14:00:00Z",
        "2026-11-01T14:05:00Z", "2026-11-01T14:25:00Z", "2026-11-01T14:26:00Z", null);
      insert.run("a1", "laptop", "machine-laptop", "accepted", "7d", "2026-12-20T09:00:00Z", "2026-12-15T10:00:00Z",
        "2026-12-15T10:05:00Z", "2026-12-15T10:25:00Z", "2026-12-15T10:26:00Z", TAG);
      // An untagged vote of the laptop in hour 15 (for example from a source without tags).
      insert.run("a2", "laptop", "machine-laptop", "accepted", "5h", "2026-12-15T19:00:00Z", "2026-12-15T15:00:00Z",
        "2026-12-15T15:00:00Z", "2026-12-15T15:10:00Z", "2026-12-15T15:11:00Z", null);
      insert.run("b1", "desktop", "machine-desktop", "accepted", "5h", "2026-12-15T19:00:00Z", "2026-12-15T12:00:00Z",
        "2026-12-15T12:05:00Z", "2026-12-15T12:25:00Z", "2026-12-15T12:26:00Z", TAG);
      insert.run("b2", "desktop", "machine-desktop", "accepted", "5h", "2026-12-15T19:00:00Z", "2026-12-15T15:00:00Z",
        "2026-12-15T15:30:00Z", "2026-12-15T15:50:00Z", "2026-12-15T15:51:00Z", TAG);
      insert.run("b3", "desktop", "machine-desktop", "web_bleed_diagnostic", "5h", "2026-12-15T19:00:00Z", "2026-12-15T10:00:00Z",
        "2026-12-15T10:10:00Z", "2026-12-15T10:20:00Z", "2026-12-15T10:21:00Z", TAG);
      // A second account with 5h reports only: its reset is unknown, so it waits 7 days after its first report.
      insert.run("c1", "stranger", "machine-stranger", "accepted", "5h", "2026-12-15T19:00:00Z", "2026-12-15T14:00:00Z",
        "2026-12-15T14:05:00Z", "2026-12-15T14:25:00Z", "2026-12-15T14:26:00Z", OTHER_TAG);

      const retire = (nowIso: string) => Effect.runPromise(runAccountTagRetention(nowIso).pipe(Effect.provide(appLayer)));
      const rows = () => sqlite.db.prepare("SELECT id, contributor_hash, machine_id, status, account_tag FROM raw_bursts ORDER BY id").all();

      expect(accountTagExpiryMs({ account_tag: TAG, first_start_ts: "2026-12-15T10:05:00Z", weekly_reset: "2026-12-20T09:00:00Z" }))
        .toBe(Date.parse("2026-12-22T10:00:00Z"));
      expect(accountTagExpiryMs({ account_tag: OTHER_TAG, first_start_ts: "2026-12-15T14:05:00Z", weekly_reset: null }))
        .toBe(Date.parse("2026-12-24T14:05:00Z"));

      const before = rows();
      expect(await retire("2026-12-22T09:59:59Z")).toBe(0);
      expect(rows()).toEqual(before);

      expect(await retire("2026-12-22T10:00:00Z")).toBe(1);
      expect(rows()).toEqual([
        { id: "a0", contributor_hash: "laptop", machine_id: "machine-laptop", status: "accepted", account_tag: null },
        { id: "a1", contributor_hash: "laptop", machine_id: "machine-laptop", status: "accepted", account_tag: null },
        { id: "a2", contributor_hash: "laptop", machine_id: "machine-laptop", status: "accepted", account_tag: null },
        { id: "b1", contributor_hash: "laptop", machine_id: "machine-laptop", status: "accepted", account_tag: null },
        // A second vote for the laptop in hour 15: excluded, as the hourly cap would have done.
        { id: "b2", contributor_hash: "laptop", machine_id: "machine-laptop", status: "outlier_excluded", account_tag: null },
        { id: "b3", contributor_hash: "laptop", machine_id: "machine-laptop", status: "web_bleed_diagnostic", account_tag: null },
        { id: "c1", contributor_hash: "stranger", machine_id: "machine-stranger", status: "accepted", account_tag: OTHER_TAG },
      ]);
      expect(JSON.stringify(rows())).not.toContain("desktop");

      expect(await retire("2026-12-24T14:05:00Z")).toBe(1);
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM raw_bursts WHERE account_tag IS NOT NULL").get()).toEqual({ n: 0 });
      expect(await retire("2026-12-30T00:00:00Z")).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it("never exposes the tag in public endpoints or snapshots", async () => {
    const { sqlite, appLayer, call, upload } = setup();
    try {
      await upload(newKey(), [makeBurstPayload({ account_tag: TAG })]);
      await upload(newKey(), [makeBurstPayload({
        machine_id: DESKTOP, account_tag: TAG, bucket_utc: "2026-12-15T16:00:00Z", start_ts: "2026-12-15T16:05:00Z", end_ts: "2026-12-15T16:25:00Z",
      })]);
      const nowIso = "2026-12-15T20:00:00Z";
      await Effect.runPromise(runHourlyAggregation(nowIso).pipe(Effect.provide(appLayer)));
      await Effect.runPromise(runNightlySnapshotExport("2026-12-15", nowIso).pipe(Effect.provide(appLayer)));
      const bodies: Array<string> = [];
      for (const route of [
        "dashboard/summary",
        "dashboard/timeseries?provider=codex&plan_tier=pro_200&window_type=5h&range=7d",
        "dashboard/heatmap?provider=codex&plan_tier=pro_200&window_type=5h",
        "alerts", "snapshots", "snapshots/2026-12-15.json", "snapshots/2026-12-15.csv", "methodology", "report-health",
      ]) {
        const res = await call(new Request(`http://local/api/v1/${route}`));
        expect(res.status, route).toBe(200);
        bodies.push(await res.text());
      }
      expect(bodies.join("\n")).toContain("2026-12-15T16:00:00Z");
      for (const body of bodies) {
        expect(body).not.toContain(TAG);
        expect(body).not.toContain("account_tag");
      }
    } finally {
      sqlite.close();
    }
  });

  it("scopes overlap checks by provider and status, excludes canary/rejected from tag windows, and invalidates stale hourly aggregates on retirement", async () => {
    const { sqlite, appLayer, upload, statusOf } = setup();
    try {
      const laptop = newKey();
      const desktop = newKey();
      expect((await upload(laptop, [makeBurstPayload({ account_tag: TAG })])).outcomes[0]?.status).toBe("accepted");

      // A rejected burst on the same account must not poison an accepted burst.
      const rejected = await upload(desktop, [makeBurstPayload({
        machine_id: DESKTOP, account_tag: TAG, start_ts: "2026-12-15T14:25:00Z", end_ts: "2026-12-15T14:05:00Z",
      })]);
      expect(rejected.outcomes[0]?.status).toBe("monotonicity_rejected");
      expect(statusOf("2026-12-15T14:05:00Z", LAPTOP)).toBe("accepted");

      // A different provider carrying the same tag must not trigger cross-provider overlap exclusion.
      const otherProvider = await upload(desktop, [makeBurstPayload({
        provider: "claude", plan_tier: "claude_pro_20", model: "claude-sonnet-4-6",
        machine_id: DESKTOP, account_tag: TAG, start_ts: "2026-12-15T14:10:00Z", end_ts: "2026-12-15T14:20:00Z",
      })]);
      expect(otherProvider.outcomes[0]?.status).toBe("accepted");
      expect(statusOf("2026-12-15T14:05:00Z", LAPTOP)).toBe("accepted");

      // Canary and rejected rows must be ignored by accountTagWindows.
      sqlite.db.prepare(`INSERT INTO raw_bursts
        (id, contributor_hash, machine_id, is_canary, status, provider, plan_tier, model, reasoning_effort, cli_version, window_type,
         window_resets_at_bucket, bucket_utc, start_ts, end_ts, delta_pct, delta_input_tokens, delta_cached_tokens,
         delta_output_tokens, delta_reasoning_tokens, turns, received_at, account_tag)
        VALUES ('canary-row', 'canary', 'm-c', 1, 'accepted', 'codex', 'pro_200', 'gpt-5.3-codex', 'high', '0.173.0', '7d',
                '2026-12-10T00:00:00Z', '2026-12-09T14:00:00Z', '2026-12-09T14:05:00Z', '2026-12-09T14:25:00Z',
                5, 100000, 0, 10000, 0, 5, '2026-12-09T14:26:00Z', ?)`).run(TAG);
      const windows = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* BurstStore;
          return yield* store.accountTagWindows();
        }).pipe(Effect.provide(appLayer)),
      );
      expect(windows).toEqual([{ account_tag: TAG, first_start_ts: "2026-12-15T14:05:00Z", weekly_reset: null }]);

      // Retiring a tag invalidates cached hourly_aggregates (>48h included) for affected slices.
      await Effect.runPromise(runHourlyAggregation("2026-12-15T20:00:00Z").pipe(Effect.provide(appLayer)));
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM hourly_aggregates WHERE bucket_utc = '2026-12-15T14:00:00Z'").get()).toEqual({ n: 2 });
      expect(await Effect.runPromise(runAccountTagRetention("2026-12-25T00:00:00Z").pipe(Effect.provide(appLayer)))).toBe(1);
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM hourly_aggregates WHERE bucket_utc = '2026-12-15T14:00:00Z'").get()).toEqual({ n: 0 });
    } finally {
      sqlite.close();
    }
  });

  it("isolates cross-provider replay ownership, ignores rejected legacy rows, merges bin columns via MAX, keeps per-burst received_at, and blocks late/retired uploads", async () => {
    const { sqlite, appLayer, upload } = setup();
    try {
      const olderClaude = newKey();
      const codexLaptop = newKey();
      const codexDesktop = newKey();

      // 1. Older contributor submits a tagged Claude burst with the same tag; Codex v2 replay must still publish.
      const claudeV1 = makeBurstPayload({
        provider: "claude",
        plan_tier: "claude_pro_20",
        model: "claude-sonnet-4-6",
        account_tag: TAG,
      });
      expect((await upload(olderClaude, [claudeV1])).outcomes[0]?.status).toBe("accepted");

      vi.setSystemTime(new Date("2026-12-15T20:01:00Z"));
      // 2. Rejected legacy Codex v1 row with overlapping span must not poison Codex v2 replay.
      const badLegacy = makeBurstPayload({
        machine_id: DESKTOP,
        account_tag: TAG,
        start_ts: "2026-12-15T14:25:00Z",
        end_ts: "2026-12-15T14:05:00Z",
      });
      expect((await upload(codexDesktop, [badLegacy])).outcomes[0]?.status).toBe("monotonicity_rejected");

      // 3. Per-column MAX bin merging across reports from the same installation (including turns and cache_write_tokens).
      const binHighInput = { ...bin, input_tokens: 120000, output_tokens: 1000, cache_write_tokens: 0, turns: 1 };
      const binHighTurns = { ...bin, input_tokens: 90000, output_tokens: 5000, cache_write_tokens: 4000, turns: 4 };
      await upload(codexLaptop, [{ ...laptopReport, bins: [binHighInput] }]);
      await upload(codexLaptop, [{ ...laptopReport, readings: [], bins: [binHighTurns] }]);

      const mergedRow = sqlite.db.prepare(
        "SELECT status, delta_input_tokens, delta_cache_write_tokens, delta_output_tokens, turns, received_at FROM raw_bursts WHERE provider = 'codex' AND schema_version = 2",
      ).get();
      expect(mergedRow).toEqual({
        status: "accepted",
        delta_input_tokens: 120000,
        delta_cache_write_tokens: 4000,
        delta_output_tokens: 5000,
        turns: 4,
        received_at: "2026-12-15T20:01:00Z",
      });

      // 4. Per-burst received_at: a later unrelated upload on Dec 18 must not backdate a Dec 15 burst split.
      vi.setSystemTime(new Date("2026-12-15T20:05:00Z"));
      await upload(codexDesktop, [{
        ...desktopReport,
        readings: [{ ...reading, ts: "2026-12-15T14:15:00Z", used_pct: 24 }],
        bins: [],
      }]);
      vi.setSystemTime(new Date("2026-12-18T10:00:00Z"));
      const weekly = { ...reading, ts: "2026-12-18T09:00:00Z", window_type: "7d", resets_at: "2026-12-20T09:30:00Z", used_pct: 40 };
      await upload(codexDesktop, [{ ...desktopReport, readings: [weekly], bins: [] }]);
      const splitRows = sqlite.db.prepare(
        "SELECT start_ts, end_ts, received_at FROM raw_bursts WHERE provider = 'codex' AND schema_version = 2 ORDER BY start_ts",
      ).all();
      expect(splitRows).toEqual([
        { start_ts: "2026-12-15T14:05:00Z", end_ts: "2026-12-15T14:15:00Z", received_at: "2026-12-15T20:05:00Z" },
        { start_ts: "2026-12-15T14:15:00Z", end_ts: "2026-12-15T14:25:00Z", received_at: "2026-12-15T20:05:00Z" },
      ]);

      // 5. Once stored weekly_reset expires (before retention runs), late 5h-only v2 and v1 uploads are rejected.
      vi.setSystemTime(new Date("2026-12-22T10:05:00Z"));
      const late5h = {
        ...desktopReport,
        readings: [{ ...reading, ts: "2026-12-21T14:00:00Z", resets_at: "2026-12-21T19:00:00Z" }],
        bins: [],
      };
      expect((await upload(codexDesktop, [late5h])).outcomes[0]).toMatchObject({
        status: "monotonicity_rejected",
        reason: "account upload grace period has ended",
      });
      const lateV1 = makeBurstPayload({
        account_tag: TAG,
        bucket_utc: "2026-12-21T14:00:00Z",
        start_ts: "2026-12-21T14:05:00Z",
        end_ts: "2026-12-21T14:25:00Z",
        window_resets_at_bucket: "2026-12-21T19:00:00Z",
      });
      expect((await upload(codexDesktop, [lateV1])).outcomes[0]).toMatchObject({
        status: "monotonicity_rejected",
        reason: "account upload grace period has ended",
      });

      // 6. After retirement, tombstones still block late 5h-only/bins-only/v1 uploads and purge at 30d.
      expect(await Effect.runPromise(runAccountTagRetention("2026-12-22T10:05:00Z").pipe(Effect.provide(appLayer)))).toBe(1);
      expect((await upload(codexDesktop, [late5h])).outcomes[0]?.status).toBe("monotonicity_rejected");
      expect((await upload(codexDesktop, [lateV1])).outcomes[0]?.status).toBe("monotonicity_rejected");
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM account_inputs").get()).toEqual({ n: 0 });
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM retired_account_tags WHERE account_tag = ?").get(TAG)).toEqual({ n: 1 });
      await Effect.runPromise(Effect.gen(function* () {
        return yield* (yield* BurstStore).purgeRawTelemetry("2027-01-25T00:00:00Z");
      }).pipe(Effect.provide(appLayer)));
      expect(sqlite.db.prepare("SELECT COUNT(*) AS n FROM retired_account_tags").get()).toEqual({ n: 0 });
    } finally {
      sqlite.close();
    }
  });
});

// Input-only Codex run at 2% for `input` tokens, offset by `slot` minutes so installations do
// not look synchronized. 128k tokens imply $16, 89.6k imply $11.20 (-30%).
function timedRun(contributor: string, bucket: string, slot: number, input: number, receivedAt?: string): StoredBurst {
  const at = (minutes: number) => new Date(Date.parse(bucket) + minutes * 60_000).toISOString().replace(".000Z", "Z");
  const end = at(10 + slot);
  return {
    ...makeBurstPayload({
      plan_tier: "plus_20", bucket_utc: bucket, start_ts: at(1 + slot), end_ts: end, delta_pct: 2,
      delta_input_tokens: input, delta_cached_tokens: 0, delta_output_tokens: 0, delta_reasoning_tokens: 0,
    }),
    id: `${contributor}-${bucket}`, contributor_hash: contributor, status: "accepted", delta_cache_write_tokens: 0,
    received_at: receivedAt ?? at(12 + slot),
  };
}

function insertStoredRuns(sqlite: ReturnType<typeof createSqliteBurstStore>, rows: readonly StoredBurst[]) {
  const insert = sqlite.db.prepare(`INSERT INTO raw_bursts
    (id, contributor_hash, machine_id, status, provider, plan_tier, model, reasoning_effort,
     cli_version, window_type, window_resets_at_bucket, bucket_utc, start_ts, end_ts, delta_pct,
     delta_input_tokens, delta_cached_tokens, delta_output_tokens, delta_reasoning_tokens, turns, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const r of rows) {
    insert.run(r.id, r.contributor_hash, r.machine_id, r.status, r.provider, r.plan_tier, r.model, r.reasoning_effort,
      r.cli_version, r.window_type, r.window_resets_at_bucket, r.bucket_utc, r.start_ts, r.end_ts, r.delta_pct,
      r.delta_input_tokens, r.delta_cached_tokens, r.delta_output_tokens, r.delta_reasoning_tokens, r.turns, r.received_at);
  }
}
