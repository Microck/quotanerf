<div align="center">
  <a href="https://quotanerf.micr.dev"><picture><source media="(prefers-color-scheme: dark)" srcset="apps/web/public/proto-brand/quotanerf-horizontal-light.svg"><img src="apps/web/public/proto-brand/quotanerf-horizontal.svg" width="360" alt="quotanerf"></picture></a>
  <p>see how far 1% of your quota goes in codex, claude code and antigravity.</p>
  <a href="https://www.npmjs.com/package/quotanerf"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/npm/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=dark"><img src="https://shieldcn.dev/npm/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=light" alt="npm version"></picture></a>
  <a href="https://github.com/Microck/quotanerf/actions/workflows/ci.yml"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/github/ci/Microck/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;workflow=ci.yml&amp;branch=main&amp;mode=dark"><img src="https://shieldcn.dev/github/ci/Microck/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;workflow=ci.yml&amp;branch=main&amp;mode=light" alt="ci"></picture></a>
  <a href="https://github.com/Microck/quotanerf/blob/main/LICENSE"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/github/license/Microck/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=dark"><img src="https://shieldcn.dev/github/license/Microck/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=light" alt="license"></picture></a>
</div>

## did they nerf my plan or did i just use it more?

i kept seeing people say they were hitting their limits sooner. i wanted to know if the same amount of work was eating up more of their quota.

quotanerf counts how many tokens you used between two quota readings. the [charts](https://quotanerf.micr.dev) show how that changes over time. you can read them without installing anything.

## what leaves my machine?

run this to see exactly what quotanerf would send. it won't upload anything.

```sh
npx -y quotanerf --dry-run
```

if the list is empty, check whether quotanerf recognized your plan. the current minute and the previous minute wait for a later sync.

for each provider, quotanerf sends timestamped quota readings (window, percentage used, reset time and plan when known). it also sends turn counts and token totals for each active utc minute, grouped by model, reasoning effort and cli version. input, cached input, cache writes, output and reasoning are counted separately. this can show when you were active, including minutes when your quota didn't change.

the server combines these readings and counts into intervals called bursts. public snapshots show burst totals only. older collectors and CLIProxyAPI still send completed bursts.

quotanerf signs each report locally. the server can link reports from the same install using a random id and the public key.

your prompts, code, file names, credentials and private key stay on your machine.

### the account tag

reports from codex and claude code also carry an account tag. it's a sha-256 hash of the provider, the account's weekly reset time rounded down to the hour and an opaque account or organization id:

- codex: your user id from the `session_meta` line of its session logs
- claude code: your organization id from `claude auth status`, plus your email on team and enterprise seats so colleagues get different tags

quotanerf keeps the id and email in memory only. it saves and uploads just the tag. five-hour reports use the tag of the weekly window. `quotanerf log` shows it as `account_tag`. reports from antigravity, omp, pi and CLIProxyAPI have no tag, since those sources don't expose an opaque account id without reading credentials (standalone emails are never hashed on their own).

the tag tells the server when two installs use the same account. for v2 uploads it combines readings into one quota timeline and adds each machine's tokens. overlapping busy reports that involve a v1 delta are excluded on both sides. while the window is open, installs that share a tag count as one install in estimates and votes. the tag changes at every weekly reset.

the server never shows the tag in public charts, endpoints or downloads. an hourly job deletes the tag and the tagged readings and minute bins 48 hours after the weekly reset hour ends. without a weekly reading it uses the first sample plus nine days. the combined bursts stay under the account's oldest install. cloudflare d1's time travel can still restore deleted data for up to 30 days.

anyone who knows your account id and reset time can recompute the tag, so it is pseudonymous personal data under the gdpr. it's on by default whenever sharing is on. `quotanerf share disable` stops all reports, tag included.

## share your usage

the first time you enable sharing, existing logs can be included. preview them with `npx -y quotanerf --dry-run` first. `share disable` clears queued uploads. when you enable sharing again, collection for upload starts from that point. local `stats` still works while sharing is off.

```sh
npx -y quotanerf share enable
```

on windows, macos and linux, quotanerf checks your logs once at setup and every 15 minutes after that. it exits between checks. while sharing is on, it checks for signed updates once a day. add `--updates off` to the command above to skip update checks. with updates off, the scheduled checks and status line hooks run only the version you installed. `npx -y quotanerf updates` shows which versions run. `npx` itself fetches the newest cli unless you pin it, so use `npx -y quotanerf@<version> …` to keep the installed version. the [cli guide](packages/cli/README.md#automatic-collector-updates) lists what `updates off` covers.

| what you want to do | command |
| --- | --- |
| check each provider and the last upload | `npx -y quotanerf share status` |
| inspect past uploads | `npx -y quotanerf log` |
| pause sharing | `npx -y quotanerf share disable` |
| remove the collector and its hooks | `npx -y quotanerf uninstall` |

### what changes in my cli?

claude code keeps your existing status line command. quotanerf wraps it with the locally installed runner to read quota percentages. the hook never downloads quotanerf from npm. if they're missing, quotanerf can launch claude in safe mode and read `/usage`. it can approve claude's folder trust prompt only for a new, empty private folder it creates. that trust persists. launching claude can use extra memory and run managed hooks.

for antigravity, quotanerf can add a status line reader if you don't already have a custom one. the [cli guide](packages/cli/README.md) covers setup and updates.

### use CLIProxyAPI for codex and claude code

if several machines or accounts share a proxy, run this source on one install. it replaces local codex and claude scans, including omp and pi. antigravity still uses local data. enabling the source leaves your sharing preference unchanged.

**sync consumes the proxy's entire usage queue, including records for other providers.** use it only with a dedicated queue and a single reader. another reader can silently remove part of an interval. in CLIProxyAPI, set `observability.usage.usage-statistics-enabled` to `true` and `observability.usage.redis-usage-queue-retention-seconds` to `3600`. the proxy default of 60 seconds is too short for 15-minute checks.

```sh
npx -y quotanerf proxy enable --key-file ./example-management.key
npx -y quotanerf proxy status
npx -y quotanerf sync
npx -y quotanerf --dry-run
npx -y quotanerf proxy disable
```

keep the management key in a dedicated private file readable by the scheduler. the default url is `http://127.0.0.1:8317/v8/management`. use `--url https://proxy.example.invalid` for a trusted remote proxy. quotanerf tries v0 only if the v8 credentials route returns 404. it checks the proxy's usage settings before draining the queue. `--retention-seconds` caps the time between polls (900–3600 seconds, default 3600). the shorter of that cap and the proxy's retention applies.

each `proxy enable` records a new `proxy.enabled_at`. sync ignores earlier requests and uses the first quota observation at or after that time as the baseline. sync again after usage to measure a change. dry runs check metadata and show the last sync's proxy reports without consuming the queue or uploading.

if you enabled proxy mode with 0.1.22, your next manual `quotanerf sync` or `quotanerf proxy enable` refreshes the scheduled runner and activates the shared lock. with automatic updates off, these commands refuse to replace the installed runner. add `--replace-runner` to accept the runner bundled in the cli you ran. `quotanerf proxy status` only reports the pending upgrade. let any old scheduled run finish first.

keep the data directory on a local filesystem. file locks (`flock`) can be advisory or unreliable on NFS, SMB and FUSE mounts. manual and scheduled syncs share a lock. an overlapping sync skips that run. the CLI treats a lock helper that does not respond within 10 seconds at startup as busy. once acquired, the helper has two seconds to confirm ownership before a queue read or write to disk. a busy proxy switch exits with an error. retry when the sync finishes.

proxy mode needs a native runner. enabling it refreshes the scheduled runner. with updates off, it needs `--replace-runner` unless the installed runner already matches. runners that encounter an unsupported lock protocol skip the proxy. if the helper is missing, sync continues with the active local sources and skips the proxy. you can still disable proxy mode. if the helper exits before the queue read, sync skips that read. after a read, sync checks for changes to the state file before saving if the lock was lost.

`proxy disable` starts local codex and claude collection from that point and keeps queued reports.

if management access fails, sync keeps the proxy cursor and continues local antigravity collection and delivery of queued reports. check `proxy status` for the last error. an unreadable or full queue response requires a fresh baseline.

quotanerf detects codex and claude pro, max 5x and max 20x plans per account. for a single enabled claude account without plan metadata, it uses `plan_tiers.claude`. team seats require an explicit `claude_team_standard` or `claude_team_premium` setting. for multiple accounts, set `proxy.claude_plans` in the local config to a map from the sha256 hex digest of `claude:<auth_index>` to the corresponding tier. accounts with ambiguous plans are skipped.

the same report fields leave the machine when sharing is enabled. the proxy url, management key, account identifiers and raw responses stay local. all accounts use the install's existing id and signing key.

## verify your install

new versions are built, tested and published by the [release workflow](.github/workflows/release.yml) from a tagged commit. the version page on npm shows a provenance section that links to that commit and workflow run. the [GitHub releases](https://github.com/Microck/quotanerf/releases) carry the six collectors and their `SHA256SUMS`.

check that the npm package came from that workflow and that its collectors match the release. `gh attestation verify` needs the [GitHub CLI](https://cli.github.com) signed in:

```sh
VERSION=0.1.24 # the version you want to check
npm pack "quotanerf@$VERSION"
gh attestation verify "quotanerf-$VERSION.tgz" --repo Microck/quotanerf \
  --signer-workflow Microck/quotanerf/.github/workflows/release.yml --source-ref "refs/tags/v$VERSION"
gh release download "v$VERSION" --repo Microck/quotanerf --pattern SHA256SUMS
tar -xzf "quotanerf-$VERSION.tgz"
(cd package/dist && sha256sum -c ../../SHA256SUMS)
```

on macos, use `shasum -a 256 -c` instead of `sha256sum -c`. you can check a single collector downloaded from the release the same way, for example `gh attestation verify sync-linux-x64 --repo Microck/quotanerf --signer-workflow Microck/quotanerf/.github/workflows/release.yml --source-ref "refs/tags/v$VERSION"`.

to check the build itself, [rebuild the collectors](docs/collector-releases.md#rebuilding-a-release) from the tag and compare the checksums. automatic updates install collectors with these checksums, signed with the release key.

## reading the charts

if the same job used to take 2% of your quota and now takes 3%, you're spending 50% more quota on it. you'd fit about a third fewer of those jobs into a full window.

the dollar figure estimates what that full window of work would cost through the api. quotanerf uses a fixed mix of token types and holds api prices constant so a price change alone can't move the chart. [here's the math](docs/methodology.md).

the report count can go up before the chart moves. a comparison needs older and newer readings from the same install with the same plan, model, effort setting and quota window. if you use one account on two machines, they count as one install when their reports carry the same [account tag](#the-account-tag). without a tag, they count as two installs even though they share a quota.

## run it locally

use node 24, pnpm 12.11.2 and go 1.22 or newer.

```sh
pnpm install --frozen-lockfile
pnpm dev:api
```

in another terminal, run `pnpm dev:web` and open [localhost:5173](http://localhost:5173). the api runs on port 8787 with sample data in memory. set `QUOTANERF_NO_SEED=1` for an empty database or `QUOTANERF_DB_PATH` to keep a local sqlite file between runs.

the [collector](packages/cli) and [api](apps/api) share the [report format and estimation code](packages/shared). the [dashboard](apps/web) reads the results from the api.

[contributing](CONTRIBUTING.md) · [self-hosting](docs/self-hosting.md) · [report a security issue](SECURITY.md)

## license

the code uses the [mit license](LICENSE). the fonts have separate licenses. adapter mono and neue haas unica are included with permission. see the notices for [ibm](apps/web/public/fonts/ibm-ofl.txt) and [newsreader](apps/web/public/fonts/newsreader-ofl.txt).
