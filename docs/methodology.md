# Statistical methodology and verification

## From readings to bursts

The signed ingest endpoint accepts v1 bursts and v2 reports in the same batch. For local logs, schema v2 sends absolute readings with a UTC timestamp, window, used percentage, reset time and plan (null if unknown). Each active UTC minute has a separate row for each model, reasoning effort and CLI version. Rows contain turn counts and the five token counters below. The collector holds back the current and previous minute and waits for a recognized plan before starting a stream. Pending v1 uploads retain their original format. Cursors, unfinished anchors and unconsumed turns carry over to v2.

A request can carry up to 32 entries, 100 readings and 500 minute rows in total, within 512 KiB. Readings and active minutes more than ten minutes ahead of receipt are rejected. The reset time can legitimately be in the future.

The server tracks each account tag (or untagged installation), provider and window separately. A burst needs two readings at most three hours apart with the same known plan and reset. Reset timestamps may differ by up to one second while both resets are in the future. A decrease, saturation at 100%, a longer gap or a plan or reset change starts a new interval. Otherwise the server keeps the opening reading until usage rises by at least two percentage points (one for Antigravity's weekly window).

A burst includes minutes after the opening minute through the closing minute, inclusive. For example, 10:02:30 to 10:05:15 includes 10:03, 10:04 and 10:05. A minute cannot be divided between adjacent bursts, so attribution close to a reading can differ from v1. If the threshold is reached in the opening minute, the server waits for a later minute instead of reporting an empty interval. Collectors resend cumulative totals when a late turn updates a recently sent minute. Retrying an older total cannot reduce the stored counts. Late data reopens tagged account streams during the grace period; untagged streams keep their settled bursts. Raw readings and minute totals, including those outside bursts, are eligible for deletion 30 days after receipt. Public JSON and CSV snapshots contain only burst summaries.

CLIProxyAPI continues to settle v1 intervals locally because one proxy can serve several accounts and account matching stays on the machine.

## Direct quota-consumption model

QuotaNerf models quota consumption directly across settled, contiguous intervals $i$ (requiring sufficient quota movement and rejecting reset crossings, 100% saturation, and rolling-window decay):

$$\Delta q_i = \sum_k \beta_k T_{ik} + U_i - E_i + \epsilon_i$$

- $T_{ik}$: mutually exclusive token counts (`input`, `cached_input`, `cache_write`, `output`, `reasoning`) in millions.
- $\beta_k \ge 0$: estimated percentage of the quota window consumed per 1M tokens of category $k$.
- $U_i \ge 0$: unobserved external usage (web/mobile chat or another machine), which pushes $\Delta q_i$ upward.
- $E_i \ge 0$: rolling-window expiration decay, which pushes $\Delta q_i$ downward.

Because $U_i$ is strictly non-negative, OLS and raw averages overestimate quota burn whenever contributors also use web chat. QuotaNerf fits non-negative lower-quantile regression (Q20, Q25, Q30) alongside median regression (Q50) using iteratively reweighted least squares on the asymmetric pinball loss, weighted equally per contributor ($w_i = 1 / n_{\text{contributor}(i)}$).

## Standardized implied window value ($)

For each provider, QuotaNerf plugs $\hat{\beta}_k$ into a frozen reference coding workload $T^{\text{ref}}$ priced with a frozen public API list-price table (`2026-12-15-frozen-v1`):

$$V_{\text{window}} = \frac{100}{\sum_k \hat{\beta}_k T^{\text{ref}}_k} \cdot C^{\text{ref}}$$

The server matches the provider and model ID exactly. For v2 the server prices each model’s tokens separately, sums their costs and uses the whole burst’s quota change once. The estimator uses a token-weighted rate for each category, which gives the same cost as summing by model. Reasoning is priced as output. A burst stays unpriced if any model with tokens lacks a rate. Legacy v1 `mixed` bursts lack a breakdown and remain unpriced. Reports without a verified rate stay in the raw audit export but cannot count toward a finding, a quorum or a dollar estimate. The CLI sends token counts, so adding a price on the server needs no client release. Offline estimates use the catalog bundled with that CLI.

## Maintenance

Each day the server cross-checks the standard text prices from [OpenAI](https://developers.openai.com/api/docs/pricing), [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing) and [Google](https://aistudio.google.com/docs/pricing.md) against the exact provider and model ID in [Models.dev](https://models.dev/api.json). It approves a price only when both sources agree on input, output, cached input and any separate cache write charge. It uses the short cache write rate and counts thinking tokens at the output rate. It skips ambiguous tiers, missing rates and conflicts, then retries automatically on the next run. No report data goes to these sources.

D1 keeps each approved revision. The first verified rate for each new model joins the frozen comparison table. Later changes update only the last verified prices in `/api/v1/methodology`, so a price change alone cannot move the quota chart. Previously published reference rates remain fixed. A failed fetch leaves prior approvals intact.

The check groups community reports by receipt day in UTC. For each provider it flags a drop of at least 70% against the previous seven days' median when that median is at least 20 reports. With at least 10 reports, the check flags a possible parser problem if 20% lack model IDs or 20% fail quota checks. These are warnings, not proof of a broken parser. No extra client telemetry is collected.

Set the private Worker secret `MAINTENANCE_WEBHOOK_URL` to receive one JSON message with a `content` field when new exceptions appear. Without a destination the Worker logs findings. Unchanged issues stay quiet until they clear and recur. Each day at 02:30 UTC, the Worker checks the previous UTC day. Signed benchmark runs can reveal new models but do not count toward reporting volume.

## Provider data sources

| Provider | Token source | Quota source | Credentials read |
| :--- | :--- | :--- | :--- |
| Codex CLI | `~/.codex/sessions/**/rollout-*.jsonl` (`token_count` events, converted to mutually exclusive counts) | Same file (`rate_limits`, classified by `window_minutes`, never by position) | None |
| Claude Code | `~/.claude/projects/**/*.jsonl` (streaming `assistant` records deduplicated by `message.id`, max `output_tokens`) | Claude Code status line or a scheduled `/usage` check in a private folder | None |
| CLIProxyAPI (opt-in, Codex and Claude) | Successful queue requests matched by auth index in (start, end], using exclusive token counts | Latest credential observation per account and window. Codex uses window minutes and plan signals. Claude uses fractional utilization × 100 and the account’s plan. | Management key from the specified file |
| Antigravity CLI | `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript_full.jsonl` and T3-managed transcripts (`PLANNER_RESPONSE` steps) | `agy usage --json` (fallback: `agy -p "/usage" --output-format json`) | None |

CLIProxyAPI sync pops usage records. Enable usage statistics, reserve the queue for one reader and set retention to at least the polling interval ([setup](../README.md#use-cliproxyapi-for-codex-and-claude-code)). Enabling or re-enabling records `proxy.enabled_at` in Unix milliseconds. Earlier requests and quota observations are ignored to avoid counting local usage twice. The first poll, a reset, a missing account, an expired cursor or a change without matching usage cannot produce a report. If observation times tie, the lexicographically smallest model name wins. An invalid latest reading or an older observation leaves that window’s previous baseline in place. Valid later turns carry forward.

Standalone Antigravity and T3 Code can be signed in to different accounts. Each sync asks both logins for their quota and records the first that answers: the standalone login if `agy` is on `PATH`, otherwise the T3 Code login. Tokens come from that login only, unless both report the same weekly reset (within one second), which means they share an account. The choice is kept in `agy-logins.json` in the data directory. If neither login answers, new transcripts wait for the next sync. When the source moves to another login, its tokens count from that moment, and local stats start over there. The same happens when that login signs in to another account, which shows as a weekly reset that moves before it is due. Turns and readings held from the previous account are dropped. A login that stops answering as a new week starts is left out until it answers again. Its unread tokens then count only if it still shares the account. Usage on a second account is not counted.

Manual sync, scheduled collection and proxy switches take the same nonblocking OS lock in the data directory. Sync holds it through upload acknowledgments. A failed management lookup leaves the queue and proxy cursor untouched. Antigravity checkpoints and pending uploads continue. Disabling the proxy clears local Codex and Claude carryover and records `local_since_ms`. Both collectors ignore local turns and readings at or before that cutoff, even in newly discovered logs.

Null optional fields count as absent. For malformed requests with an auth index, each window retains rejected timestamps even before its first valid observation and keeps them until it skips the interval containing them. An unparseable timestamp suppresses the next advancing interval. Valid requests newer than the observation carry forward. Requests without an auth index are dropped and counted in `proxy.dropped_rows` for that poll. Invalid accounts and quota observations are skipped independently. An unreadable queue response invalidates the cursor. A full 10,000-record batch is treated as potentially truncated and invalidates the cursor.

The collector reads v8 `/credentials` before popping `/observability/usage/queue`. Older proxies use v0 `/auth-files` and `/usage-queue`. Sync requires enabled statistics and at least 900 seconds of retention. The time from the previous queue request’s start to the current response must fit within retention. For each hashed account, the collector compares the increase in `success` with the number of successful rows received in this poll. A counter reset or a shortfall skips the interval and advances the baseline. For example, three rows for five successes produce no report for that account. The counter and queue are asynchronous. Late rows can cause a skipped interval and extra rows can mask a loss. Keep a single reader.

Claude Pro, Max 5x and Max 20x map to `claude_pro_20`, `claude_max_100` and `claude_max_200`. Team requires an explicit seat. A global setting only applies to one enabled Claude account. Proxy model aliases outside the approved model list become `unknown` before storage or upload.

For example, a Claude reading of 0.25 followed by 0.28 with the same reset gives a 3 percentage point change. Only requests for that account in the interval contribute tokens. Account matching stays local. Reports use the existing fields, machine ID and reporter key. The limit of one accepted vote per contributor, provider, plan, window and hour still applies.

## Comparing installations and confirming a change

The server pairs earlier and recent observations from the same installation, provider, plan, quota window, model and reasoning effort. It combines matching workloads into one vote per installation. An installation identifies a signing key. Several installations can share one subscription.

Reports ending more than ten minutes ahead of receipt are rejected. Only reports the server received within 24 hours of their end time can enter a comparison. Later uploads, such as a first sync or a machine that was offline, are stored and appear in the charts and contributor counts, but they can't serve as a baseline or a recent observation.

Each vote is weighted by how long the server has seen that installation report on time in that provider, plan and quota window over the last 30 days. Days are 24-hour periods counted from its first on-time report. The weight is 0 on the first day, so a new installation appears in the charts right away but has no say in the headline change or alerts. Each further day with an on-time report adds 1/6, up to full weight after seven such days. Keys created together gain weight a day at a time rather than all at once. The outlier filters for comparisons only look at weighted, on-time reports.

A single matched installation can produce a comparison. The headline change is the weighted median of the per-installation changes. A median drop of at least 15% where the installations down by that much add up to a weight of at least five triggers a watch. Confirmation requires a weight of at least 25 and non-overlapping confidence intervals for the baseline and recent estimates. Alerts and summaries show the share of the vote from installations at full weight (`established_vote_share_pct` in the summary).

## Daily model costs (shadow)

The Tokens panel and `GET /api/v1/dashboard/timeseries` expose `model_costs` for the selected provider, plan and window. Each entry covers one complete UTC day. A day closes after a 1-hour UTC grace period (01:00 UTC) so late receipts arriving just after midnight are included consistently in the daily cache, the latest day, and historical cutoffs. The 7d view includes up to seven points. The longer views include up to 29 from the hourly job's rolling 30 days. Missing days and cells mean insufficient data. The hourly cron job builds and caches the daily fit across plans for each provider, window and pricing version; cold GET requests read that cache or return `[]` instead of refitting across plans on the request path. Later receipts can revise history on the next build. No new fields leave the machine.

`pct_per_1m`, `low` and `high` are percentage points of that window per million tokens, and `implied_window_usd` is `100 * list_price / pct_per_1m` (implied API dollar value per full 100% quota window for that model and token category, exposing per-model subscription subsidy differences automatically). At 10 points per million input and 30 per million output, 200,000 input and 100,000 output tokens predict 2 + 3 = 5 points. Cached input, cache writes and reasoning have their own coefficients. Each accepted v2 burst contributes a single equation with counts summed across effort bins per model. Legacy single-model bursts also contribute. Unpriced workloads are skipped.

### Fit and uncertainty

For each provider and window, divide the quota change by the burst's frozen API spend. Predict this ratio as the plan multiplier times the contributor effect times the sum of each model and token category's spend share multiplied by a learned correction. The resulting cost is the frozen price times the correction times the plan multiplier. Corrections start at one, stay positive and are shared across plans. A unit penalty toward one matters most for uncommon workloads. Compare plan multipliers within a fit. A multiplier half as large suggests twice the capacity for equal work. Disjoint workloads weaken this comparison.

The fit alternates 20 smoothed asymmetric Q25 updates with plan and contributor updates. Each contributor has total weight one per plan, divided among their bursts. The plan scale is the lower quartile of contributors' median adjusted burn. The contributor effect uses the lower quartile of observed to predicted ratios, clipped to 0.33–3 and shrunk toward one with six pseudo-observations. This absorbs some persistent extra usage within the fit. New installations contribute immediately. The same effective contributor key as dashboard aggregation determines weighting, support and tenure. `effect_iqr_pct` is the difference between the 75th and 25th percentile multipliers times 100.

Publication requires five contributors per plan and cell. Bands describe sensitivity, with no calibrated coverage guarantee. For spend-share design X and contributor weights W, conditional information is the reciprocal diagonal of the inverse of XᵀWX with a 1e-8 diagonal stabilizer. The half-width in correction units is 2.5 times a robust per-contributor scale (1.4826 times the median across contributors of each contributor's median absolute residual, floored at half a quota step and 5% relative noise) divided by the square root of that information, so a single extreme residual cannot inflate the bands. Below ten contributors or two units of conditional information, or above 48 columns per plan, mark the cell weak and span zero to at least three times the estimate. Collinearity, coarse readings, changing workload and unobserved usage can dominate these bands.

### Shadow decisions and replay

Only the latest complete day carries comparisons. The existing headline, alerts and webhooks continue independently. Refit that day and the preceding seven days using only contributors at full tenure (seven on-time receipt days in the available history). Apply eligibility separately to those reports. Exclude future receipts and lags outside 0–24 hours. A cell rise requires at least 20%, two supported fits and a current lower bound above the previous upper bound.

For each matched contributor compare Q25 burn relative to the baseline model mix in both periods. Skip current rows containing unseen terms. With at least ten matches publish counts in five percent-change bins split at −20, 0, 20 and 50 (edges included on the right-hand bin). Shares are fractions. Report the shifted group's median rise only with at least three rises of 20% or more. A partial signal needs that minimum, fewer than half shifted, and a two-standard-error Wilson lower bound above the historical 90th percentile by more than five percentage points. Reconstruct up to ten prior qualifying daily shares over the previous 21 days, each with its own preceding week, plan-local fit, 01:00 UTC receipt cutoff and tenure. Fewer than five qualifying days suppress partial signals. Overlapping comparisons are correlated. No contributor values or identifiers are published.

Run `pnpm exec tsx apps/api/replay-costs.ts` offline. With 20 synthetic installations reporting for 20 days, increasing input cost from 10 to 14 on the final day produced these results.

| Installations shifted | Existing 6h detector | Daily shadow |
| --- | --- | --- |
| 0 | No alert | No alert |
| 6 | No alert | Partial |
| 20 | Watching | Rise |

An optional file argument accepts a JSON array of approved, sanitized StoredBurst fixtures with stable synthetic contributor keys and preserved receipt timing. Replay uses bundled frozen prices and reports aggregate decisions at UTC day boundaries. Keep inputs outside the repository. Public snapshots omit contributor links, receipt times and mixed-model counts. No suitable real history was available here. Synthetic recovery does not establish real-world false-positive rates. Before switching, compare coverage, false alarms in independently identified stable weeks, detection delay and missed known changes by plan and window on representative history.

## Account tags

Several installations can share one subscription. The $U_i$ term above then includes the other machine's usage, and each machine would add its own vote. Codex and Claude Code reports carry an optional `account_tag` to correct this:

$$\text{tag} = \operatorname{SHA-256}(\texttt{quotanerf/account-tag/v1} \parallel \text{provider} \parallel \lfloor r_{7d} \rfloor_{\text{hour}} \parallel \text{id}_1 \parallel \dots)$$

Parts are joined with NUL bytes and the digest is lowercase hex. $r_{7d}$ is the account's weekly reset in UTC, rounded down to the hour. Five-hour readings use the weekly reset of the same account. The identifier always requires an opaque account or organization ID: the Codex `creator_user_id` from `session_meta`, the Claude `orgId` from `claude auth status --json` for Pro, Max and other individual plans, and the Claude `orgId` plus lowercased seat email for Team, Enterprise and unknown plans. Standalone email addresses (such as Antigravity's status-line payload) are never hashed on their own. Go and TypeScript share a test fixture for this derivation. A missing identifier or reset means no tag. V2 separates tags before deduplication and minute binning. Antigravity, OMP, Pi and CLIProxyAPI reports have no tag because those sources do not expose an opaque account ID without reading credentials.

### Combining installations

Each v2 upload carries at most one tag. Codex turns inherit the tag from their own quota event. Claude Code samples quota separately, so a scan can attribute turns only when it has one unambiguous tag. Missing or conflicting attribution leaves turns untagged. Activity without a corresponding reading can therefore be missing from the account estimate. Split uploads repeat a weekly reading when available so the server can determine expiry.

The server orders the account's absolute readings by time for each window. Simultaneous samples give one observation, preferring a known plan and then the higher percentage. It counts a minute, model, effort and CLI version once per signing key and machine. A repeated bin is a complete total. If copies disagree, the largest token total wins, so a smaller correction cannot undo a larger one. Separate machines' counts add, including each model's breakdown. For example, two machines each reporting 100,000 tokens while quota moves from 20% to 30% give 200,000 / 10 = 20,000 tokens per percentage point.

Each tagged upload replays the open week, including delayed bins and readings from other machines. A machine's restart does not reset the shared account. The same plan, reset, span and minute boundaries apply as above. The server replaces superseded bursts and invalidates affected hourly estimates for the next aggregation. Published snapshots remain burst summaries and are not rewritten automatically. Replaying a full week costs more for very active accounts.

A v1 delta cannot be combined. Busy overlapping v1 reports from distinct installations, or a busy v1 and v2 interval in the same window, are both excluded. Adjacent intervals and idle observations do not conflict. The hourly cap still limits each installation and account to one accepted vote per provider, plan and window. Different tags on one installation have separate streams but share that installation's voting limit and historical identity.

During the open week the oldest installation represents the account. The hourly job retires the tag 48 hours after the end of its weekly reset hour, capped at nine days after the earliest sample. Without a weekly reading only the cap is available. The job keeps bursts under the oldest installation and removes tagged inputs, including uploads that never formed a burst. No replacement account identifier is stored. D1 Time Travel can recover deleted values for up to 30 days. Public endpoints and snapshots never include tags or minute data.
