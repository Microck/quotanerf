# QuotaNerf

Open-source, privacy-first local companion and public dashboard that tracks how much compute AI coding subscriptions deliver per 1% of quota over time.

Targets OpenAI Codex CLI, Anthropic Claude Code, and Google Antigravity CLI (`agy`).

## Why this exists

Developers paying $20 to $250/month for coding subscriptions have no objective way to tell whether a 5-hour or 7-day rolling limit tightened silently after a model launch or during weekday peak hours. QuotaNerf replaces anecdotes with two lines on every chart:

1. **Canary ground truth.** Controlled benchmark accounts run a fixed coding prompt every 4 hours during exclusive-use windows and sign each measurement with HMAC-SHA256.
2. **Community quantile estimate.** Opt-in developers contribute strictly numeric, enum-only burst deltas from local CLI logs, aggregated with equal-contributor Q20/Q25/Q30/Q50 quantile regression and contributor-level bootstrap confidence intervals.

## Quick start (CLI)

The companion runs offline by default. Nothing leaves your machine unless you explicitly opt in.

```bash
npx quotanerf init
quotanerf stats
quotanerf --dry-run
```

To contribute anonymized bursts after auditing `--dry-run`:

```bash
quotanerf share enable
quotanerf log
quotanerf share disable
quotanerf uninstall
```

## Privacy guarantees

- **Zero credential access.** The CLI structurally refuses to open `auth.json`, `.credentials.json`, `.claude.json`, `antigravity-oauth-token`, or any OAuth/keyring file.
- **Strict allowlist.** Outbound payloads accept only numbers and bounded enums (provider, tier, model slug, effort, semver, UTC hour buckets, token counts, and quota delta). Excess keys such as prompts, paths, repo names, or hostnames fail schema validation on both client and server.
- **Zero idle overhead.** Uses an OS scheduled task (`launchd`, `systemd --user`, or Windows Task Scheduler) that wakes every 15 minutes, reads only newly appended log bytes from the saved offset, posts ~300 bytes if a settled burst is ready, and exits.
- **No IP persistence.** Rate limiting stays strictly in Worker isolate memory. GitHub OAuth device flow checks account age (>= 30 days) and stores only a one-way salted SHA-256 hash.

## Monorepo layout

```text
quotanerf/
├── alchemy.run.ts          # Cloudflare Workers, D1, KV, R2, Cron, DNS via Alchemy
├── packages/
│   ├── shared/             # Effect v4 schemas, frozen pricing, quantile regression, physics filters
│   └── cli/                # `quotanerf` companion CLI, incremental log parsers, canary runner
└── apps/
    ├── api/                # Cloudflare Worker (Effect router, D1/KV/R2, hourly + nightly crons)
    └── web/                # Public dashboard (quotanerf.micr.dev)
```

## Local development

Requires Node 22+ and pnpm 12+.

```bash
pnpm install
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

Run the local SQLite-backed API (seeded through the real hourly aggregation and nightly snapshot pipeline) alongside the Vite dashboard:

```bash
pnpm dev:api
pnpm dev:web
```

Deploy the Cloudflare stack with Alchemy:

```bash
cp .env.example .env
pnpm build
pnpm deploy
```

See [docs/methodology.md](docs/methodology.md) for the exact statistical model, provider log parsers, and alert quorum rules.
