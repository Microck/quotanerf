import * as Cloudflare from "@alchemy.run/cloudflare";

/**
 * Shared Cloudflare storage resources deployed by alchemy.run.ts and bound into
 * the QuotaNerf API Worker.
 */
export const QuotaNerfDb = Cloudflare.D1.Database("QuotaNerfDb", {
  migrations: "./apps/api/migrations",
  primaryLocationHint: "weur",
});

export const QuotaNerfCache = Cloudflare.KV.Namespace("QuotaNerfCache");

export const QuotaNerfSnapshots = Cloudflare.R2.Bucket("QuotaNerfSnapshots", {
  locationHint: "weur",
});
