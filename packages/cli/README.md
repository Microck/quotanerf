# QuotaNerf

Track changes in subscription limits for Codex, Claude Code and Antigravity at https://quotanerf.micr.dev.

Run `npx -y quotanerf share enable` to start sharing. QuotaNerf schedules a check right away and every 15 minutes after that. No account or setup questions are required. If it detects Claude Code, it automatically wraps the status line to read quota percentages and keeps your existing command running. Uninstalling restores it.

Setup lists Codex, Claude Code and Antigravity. If agy is missing from PATH, setup and each scheduled check look up T3 Code’s active Antigravity release. “Local data only” means QuotaNerf found logs but couldn’t find the command. If the command exists but fails, setup shows which version check to run. When npm leaves Claude Code’s placeholder installed, QuotaNerf uses Claude’s bundled launcher for version and plan checks. It never repairs or reinstalls other tools on its own. Run `npx -y quotanerf share status` to check again. Detection alone does not mean a report has been sent.

QuotaNerf reads Codex plan labels from quota events, Claude plans from local CLI status and Antigravity plans from usage or its interactive status line. If you have no custom Antigravity status line, setup adds a silent local reader alongside the default display. It saves only the normalized plan and weekly reset time, and uses that plan only for matching, unexpired quota windows. It discards the rest of the status payload, including email. Open the interactive Antigravity CLI once per weekly window if your editor does not run status lines. Uninstall removes the reader. The server skips intervals with unknown or changing plans. It never uploads account status output.

To override a missing label, run `npx quotanerf share enable --provider antigravity --tier google_ai_pro_20` for Google AI Pro, `google_ai_ultra_100` for AI Ultra ($100), or `google_ai_ultra_200` for AI Ultra ($200). Replace the tier with `auto` to clear the override.

## Checking collection

Run `npx -y quotanerf share status` for local provider health. Check the latest quota sample, successful upload, usage time and queued reports. Local collection starts reporting once it recognizes a plan. Reports contain absolute readings and per-minute token and turn counts by model, reasoning effort and CLI version. The current and previous minute wait for a later sync. The server builds bursts using the [quota thresholds](../../docs/methodology.md#from-readings-to-bursts). An upload can contain older usage and does not guarantee inclusion in a chart.

Codex Pro $100 (`prolite`) and Pro $200 have separate histories. Claude Code supplies percentages through its interactive status line after a response on supported subscriptions. A T3 transcript or a limit error alone has no measured percentage. QuotaNerf never estimates it.

When sharing is enabled and a recent status-line reading is missing, the scheduled collector checks Claude’s login status locally. For a recognized subscription, it opens Claude Code in safe mode to read `/usage` in a private empty directory. It can approve Claude’s persistent folder trust only on creation of that directory, never for a project. It does not answer other prompts. Claude may use additional RAM and run organization-managed hooks. Failed checks retry hourly. Status diagnostics stay local. The public `/api/v1/report-health` endpoint summarizes existing community reports over 24 hours without identifying machines.

## Automatic collector updates

While sharing is on, one scheduled check per day asks quotanerf.micr.dev for the latest stable collector for your OS and CPU. The request sends no report or installation ID. The server sees your IP address. QuotaNerf verifies the release signature and file hash before running it. If the new collector fails its local check, the previous version takes over. Upload failures stay queued for retry.

Run `npx -y quotanerf updates off` to stop checking or `npx -y quotanerf updates on` to resume. To opt out during setup, use `npx -y quotanerf share enable --updates off`. Pausing sharing also pauses update checks.

If you installed 0.1.8 or earlier, run `npx -y quotanerf@latest share enable` once to install the updater. Updates cover scheduled collection. The launcher and setup commands come from npm.

### What `updates off` covers

With updates off, QuotaNerf runs only the version you installed:

- Scheduled checks run the installed runner’s own collector. A release downloaded before you turned updates off stays on disk but doesn’t run. `updates on` resumes it.
- The Claude Code and Antigravity status lines run the installed runner (`quotanerf-sync --claude-status` and `--agy-status`). They never download QuotaNerf from npm. Older setups ran the Claude Code status line with `npx quotanerf`. `updates off` and setup rewrite it and keep your own status line command.
- Status commands such as `share status` and `proxy status` never change installed files. `sync` and `proxy enable` refuse to replace the installed runner. Add `--replace-runner` to accept the runner bundled in the CLI you ran.
- Run `npx -y quotanerf updates` to see the CLI version, the installed runner version, the collector that scheduled checks run and the status line targets. `share status` reports the same in `installation`.

It doesn’t pin `npx` itself. `npx -y quotanerf …` runs whatever version npm resolves, and setup commands (`share enable`, `init --scheduler`, `init --claude-hook`) install the runner bundled in that version. To keep the current installation, pin the version you installed, for example `npx -y quotanerf@<version> share enable --provider claude --tier claude_max_100`. Runners installed by 0.1.23 or earlier report an unknown version and keep running a downloaded release even with updates off. Reinstall a pinned version with `share enable --updates off` (or `init --scheduler` if you don’t share) to apply the freeze.

Reports contain a random installation ID, provider, plan, model, effort, CLI version, session times, token counts, turns and quota changes. The CLI signs reports locally. It never sends prompts, code, file names or credentials. Public daily downloads omit the installation ID.

Codex, Claude Code and Antigravity reports also carry a weekly account tag: a SHA-256 hash of the provider, the weekly reset hour and an account ID (Codex user ID, Claude organization ID plus email on Team and Enterprise seats, Antigravity email). The CLI never stores or sends the ID or email. The server combines tagged v2 readings and tokens across installations and counts the account once. Overlapping busy reports involving a v1 delta are excluded on both sides. It never publishes the tag and deletes it along with tagged v2 inputs 48 hours after the weekly reset hour ends, or nine days after the first sample when no weekly reading is available. D1 Time Travel can recover deleted data for up to 30 days. The tag is pseudonymous personal data and is on whenever sharing is on. See [the account tag](https://github.com/Microck/quotanerf#the-account-tag).

Use `npx quotanerf sync --dry-run` to preview reports, `npx quotanerf log` to inspect uploads, `npx quotanerf share disable` to pause sharing, or `npx quotanerf uninstall` to remove it.
