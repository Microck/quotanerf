# Statistical methodology and verification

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

Freezing both the token mix and list prices guarantees that changes in model popularity, prompt cache hit rates, or provider API pricing cannot masquerade as a subscription nerf.

## Provider data sources

| Provider | Token source | Quota source | Credentials read |
| :--- | :--- | :--- | :--- |
| Codex CLI | `~/.codex/sessions/**/rollout-*.jsonl` (`token_count` events, converted to mutually exclusive counts) | Same file (`rate_limits`, classified by `window_minutes`, never by position) | None |
| Claude Code | `~/.claude/projects/**/*.jsonl` (streaming `assistant` records deduplicated by `message.id`, max `output_tokens`) | Official `statusLine` stdin JSON via non-destructive `~/.claude/settings.json` wrapper | None |
| Antigravity CLI | `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript_full.jsonl` (`PLANNER_RESPONSE` steps) | `agy usage --json` (fallback: `agy -p "/usage" --output-format json`) | None |

## Layered anti-spoofing and nerf alert quorum

1. **Controlled canary benchmarks.** Signed HMAC-SHA256 runs on deterministic prompts during idle windows establish unforgeable ground truth.
2. **GitHub Sybil cap.** One-time GitHub OAuth device flow checks account age (>= 30 days), stores only a salted SHA-256 hash, and enforces at most 1 accepted vote per contributor per `(provider, plan_tier, window_type, hour)`.
3. **Server-side physics and overlap filtering.** Exact `[start_ts, end_ts]` interval-overlap checks drop concurrent cross-machine bleed for the same contributor while keeping sequential work inside the same hour. Positive-delta, zero-token bursts are retained under `web_bleed_diagnostic` rather than dropped silently. Group aggregation discards observations beyond $3 \times \text{MAD}$.
4. **Public alert quorum.** A shift banner activates at `canary_confirmed` when >= 2 recent canary runs drop >= 15% against the 7-day baseline, or at `community_quorum` when >= 25 independent contributors shift >= 15% in the same direction with non-overlapping 95% contributor-bootstrapped confidence intervals.
