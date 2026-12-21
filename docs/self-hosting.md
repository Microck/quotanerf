# self-hosting

for a local copy, follow the [development setup](../README.md#run-it-locally). the sample dashboard runs without a cloudflare account or a connected subscription.

## deploy your own dashboard and api

the [alchemy stack](../alchemy.run.ts) provisions a [worker](../apps/api/src/worker.ts) with the built website, a d1 database, kv cache, r2 snapshots and scheduled jobs. use a separate cloudflare account or check for existing resources with the same names first. cloudflare usage can incur charges.

1. install the [development prerequisites](../README.md#run-it-locally) and run `pnpm install --frozen-lockfile`.
2. copy `.env.example` to `.env` and set your cloudflare account id and api token. keep the file and the local `.alchemy` state private. keep that state between deployments.
3. run `pnpm build`, then `pnpm exec alchemy deploy --help` to check the deployment options for the installed version. run `pnpm deploy` when you're ready to provision the resources.
4. open the worker url printed by alchemy. check `/health` and `/api/v1/report-health` on that host. a new instance starts without community reports. hourly aggregation and nightly exports run on the worker.

## point a collector at your instance

start with a fresh installation. use your own worker's https origin in place of the example below. enabling sharing starts scheduled uploads.

```sh
npx -y quotanerf@<version> share enable --api-url https://your-worker.example --updates off
```

replace `<version>` with the release you reviewed and pin later commands to it, for example `npx -y quotanerf@<version> share status`. check `--dry-run` for the destination and `share status` for collection status. the npm package still comes from the public registry. signed binary updates are a separate [release process](collector-releases.md). deploying the dashboard alone doesn't produce signed collectors.
