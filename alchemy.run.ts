import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect } from "effect";
import QuotaNerfApi from "./apps/api/src/worker.ts";

/**
 * QuotaNerf Cloudflare Infrastructure-as-Effects stack.
 * Provisions D1 (with SQL migrations), KV (precomputed dashboard charts),
 * R2 (nightly anonymized JSON/CSV snapshots), Cron Triggers, static dashboard
 * assets, and the quotanerf.micr.dev custom domain.
 */
export default Alchemy.Stack(
  "QuotaNerf",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const api = yield* QuotaNerfApi;
    return {
      url: api.url,
      urls: api.urls,
    };
  }),
);
