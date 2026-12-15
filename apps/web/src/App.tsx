import { useEffect, useState } from "react";
import {
  getPlanTiersForProvider,
  PLAN_TIER_CATALOG,
  PROVIDERS,
  TIME_RANGES,
  WINDOW_TYPES,
  type DashboardSummaryResponse,
  type HeatmapResponse,
  type MethodologyResponse,
  type NerfAlert,
  type PlanTier,
  type Provider,
  type ProviderTierSummary,
  type SnapshotMetadata,
  type TimeRange,
  type TimeseriesResponse,
  type WindowType,
} from "@quotanerf/shared";
import {
  fetchDashboardSummary,
  fetchHeatmap,
  fetchMethodology,
  fetchSnapshots,
  fetchTimeseries,
} from "./api.ts";
import { DataAndCliSection } from "./components/DataAndCliSection.tsx";
import { ImpliedValueChart } from "./components/ImpliedValueChart.tsx";
import { PeakHeatmap } from "./components/PeakHeatmap.tsx";
import { VerbosityChart } from "./components/VerbosityChart.tsx";
import { WeightsPanel } from "./components/WeightsPanel.tsx";

const PROVIDER_LABELS = {
  codex: "Codex",
  claude: "Claude Code",
  antigravity: "Antigravity",
} as const satisfies Record<Provider, string>;



function labelForTier(tier: PlanTier): string {
  const found = PLAN_TIER_CATALOG.find((entry) => entry.tier === tier);
  return found?.label ?? tier;
}

function formatDelta(delta: number | null): string {
  if (delta === null) return "-";
  const sign = delta > 0 ? "+" : "";
  return `${sign}${delta.toFixed(1)}%`;
}

function severityLabel(severity: ProviderTierSummary["alert_severity"]): string {
  if (severity === "canary_confirmed") return "Nerf confirmed (Canary)";
  if (severity === "community_quorum") return "Nerf quorum (>=25 devs)";
  if (severity === "watching") return "Watching shift";
  return "Stable";
}

function formatDollar(value: number | null): string {
  return value !== null ? `$${value.toFixed(2)}` : "-";
}

function ActiveAlertsBanner({
  alerts,
  onSelect,
}: {
  readonly alerts: ReadonlyArray<NerfAlert>;
  readonly onSelect: (p: Provider, t: PlanTier, w: WindowType) => void;
}) {
  if (alerts.length === 0) return null;
  return (
    <div className="mt-5 space-y-2">
      {alerts.map((alert) => (
        <div
          key={alert.id}
          role="alert"
          className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 rounded-md px-4 py-3 text-sm"
          style={{
            backgroundColor: "var(--alert-bg)",
            border: "1px solid var(--alert-border)",
            color: "var(--alert-ink)",
          }}
        >
          <div>
            <strong className="font-semibold">{severityLabel(alert.severity)}:</strong>{" "}
            <span>{alert.summary}</span>
            {alert.matched_delta_pct !== null && (
              <span className="ml-2 font-mono-num text-xs">
                (matched contributors {formatDelta(alert.matched_delta_pct)})
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => onSelect(alert.provider, alert.plan_tier, alert.window_type)}
            className="shrink-0 cursor-pointer rounded px-2.5 py-1 text-xs font-medium"
            style={{
              backgroundColor: "var(--bg-surface)",
              color: "var(--alert-ink)",
              border: "1px solid var(--alert-border)",
            }}
          >
            Inspect slice
          </button>
        </div>
      ))}
    </div>
  );
}

function HeroSummaryHeader({
  windowType,
  planTier,
  activeSummary,
}: {
  readonly windowType: WindowType;
  readonly planTier: PlanTier;
  readonly activeSummary: ProviderTierSummary | null;
}) {
  const headlineUsd =
    activeSummary?.latest_canary_usd ?? activeSummary?.latest_community_q25_usd ?? null;
  const delta = activeSummary?.delta_vs_7d_pct ?? null;
  const iqrText =
    activeSummary !== null &&
    activeSummary.iqr_p25_usd !== null &&
    activeSummary.iqr_p75_usd !== null
      ? `$${activeSummary.iqr_p25_usd.toFixed(2)}-$${activeSummary.iqr_p75_usd.toFixed(2)}`
      : "-";

  return (
    <div
      className="flex flex-wrap items-end justify-between gap-4 border-b pb-5"
      style={{ borderColor: "var(--border-hairline)" }}
    >
      <div>
        <h1 className="text-sm font-medium" style={{ color: "var(--ink-secondary)" }}>
          Standardized implied {windowType} window value, {labelForTier(planTier)}
        </h1>
        <div className="mt-1.5 flex flex-wrap items-baseline gap-4">
          <span className="font-serif-display text-4xl font-semibold tabular-nums sm:text-5xl">
            {headlineUsd !== null ? `$${headlineUsd.toFixed(2)}` : "-"}
          </span>
          {delta !== null && (
            <span
              className="font-mono-num text-sm font-medium"
              style={{ color: delta <= -10 ? "var(--series-canary)" : "var(--series-q25)" }}
            >
              {formatDelta(delta)} vs 7d baseline
              {activeSummary?.baseline_7d_usd !== null && activeSummary?.baseline_7d_usd !== undefined
                ? ` ($${activeSummary.baseline_7d_usd.toFixed(2)})`
                : ""}
            </span>
          )}
        </div>
      </div>

      {activeSummary !== null && (
        <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs font-mono-num sm:text-right">
          <div>
            <span style={{ color: "var(--ink-muted)" }}>Canary </span>
            <strong style={{ color: "var(--series-canary)" }}>
              {formatDollar(activeSummary.latest_canary_usd)}
            </strong>
          </div>
          <div>
            <span style={{ color: "var(--ink-muted)" }}>Community Q25 </span>
            <strong style={{ color: "var(--series-q25)" }}>
              {formatDollar(activeSummary.latest_community_q25_usd)}
            </strong>
          </div>
          <div style={{ color: "var(--ink-secondary)" }}>
            {activeSummary.unique_contributors_7d} contributors, {activeSummary.canary_runs_7d} canary runs
          </div>
          <div style={{ color: "var(--ink-secondary)" }}>IQR {iqrText}</div>
        </div>
      )}
    </div>
  );
}

function TrackedTiersTable({
  rows,
  activeProvider,
  activeTier,
  activeWindow,
  onSelect,
}: {
  readonly rows: ReadonlyArray<ProviderTierSummary>;
  readonly activeProvider: Provider;
  readonly activeTier: PlanTier;
  readonly activeWindow: WindowType;
  readonly onSelect: (p: Provider, t: PlanTier, w: WindowType) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <section className="surface-panel mt-6 p-5">
      <h2 className="mb-3 text-base font-semibold tracking-tight">Tracked subscription tiers</h2>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr
              className="border-b"
              style={{ borderColor: "var(--border-hairline)", color: "var(--ink-muted)" }}
            >
              <th className="py-2 font-medium">Subscription</th>
              <th className="py-2 font-medium">Window</th>
              <th className="py-2 text-right font-medium">Canary</th>
              <th className="py-2 text-right font-medium">Community Q25</th>
              <th className="py-2 text-right font-medium">7d baseline</th>
              <th className="py-2 text-right font-medium">6h delta</th>
              <th className="py-2 text-right font-medium">Contributors</th>
              <th className="py-2 text-right font-medium">Status</th>
            </tr>
          </thead>
          <tbody className="font-mono-num">
            {rows.map((row) => {
              const isActive =
                row.provider === activeProvider &&
                row.plan_tier === activeTier &&
                row.window_type === activeWindow;
              const isAlert =
                row.alert_severity === "canary_confirmed" ||
                row.alert_severity === "community_quorum";
              return (
                <tr
                  key={`${row.provider}-${row.plan_tier}-${row.window_type}`}
                  onClick={() => onSelect(row.provider, row.plan_tier, row.window_type)}
                  className="cursor-pointer border-b"
                  style={{
                    borderColor: "var(--border-hairline)",
                    backgroundColor: isActive ? "var(--bg-subtle)" : "transparent",
                  }}
                >
                  <td className="py-2.5 font-sans font-medium">{labelForTier(row.plan_tier)}</td>
                  <td className="py-2.5">{row.window_type}</td>
                  <td className="py-2.5 text-right" style={{ color: "var(--series-canary)" }}>
                    {formatDollar(row.latest_canary_usd)}
                  </td>
                  <td className="py-2.5 text-right" style={{ color: "var(--series-q25)" }}>
                    {formatDollar(row.latest_community_q25_usd)}
                  </td>
                  <td className="py-2.5 text-right">{formatDollar(row.baseline_7d_usd)}</td>
                  <td
                    className="py-2.5 text-right"
                    style={{
                      color:
                        row.delta_vs_7d_pct !== null && row.delta_vs_7d_pct <= -10
                          ? "var(--series-canary)"
                          : "var(--ink-secondary)",
                    }}
                  >
                    {formatDelta(row.delta_vs_7d_pct)}
                  </td>
                  <td className="py-2.5 text-right">{row.unique_contributors_7d}</td>
                  <td
                    className="py-2.5 text-right font-sans"
                    style={{ color: isAlert ? "var(--series-canary)" : "var(--ink-secondary)" }}
                  >
                    {severityLabel(row.alert_severity)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function SliceControlStrip({
  provider,
  planTier,
  windowType,
  range,
  onProviderChange,
  onTierChange,
  onWindowChange,
  onRangeChange,
}: {
  readonly provider: Provider;
  readonly planTier: PlanTier;
  readonly windowType: WindowType;
  readonly range: TimeRange;
  readonly onProviderChange: (p: Provider) => void;
  readonly onTierChange: (t: PlanTier) => void;
  readonly onWindowChange: (w: WindowType) => void;
  readonly onRangeChange: (r: TimeRange) => void;
}) {
  const tiersForProvider = getPlanTiersForProvider(provider);
  return (
    <section
      id="implied-value"
      className="mt-6 flex flex-wrap items-center justify-between gap-3"
      aria-label="Chart slice filters"
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="segmented-control" role="group" aria-label="Provider">
          {PROVIDERS.map((p) => (
            <button
              key={p}
              type="button"
              className="segmented-btn"
              aria-pressed={provider === p}
              onClick={() => onProviderChange(p)}
            >
              {PROVIDER_LABELS[p]}
            </button>
          ))}
        </div>

        <label className="sr-only" htmlFor="tier-select">Plan tier</label>
        <select
          id="tier-select"
          value={planTier}
          onChange={(evt) => {
            const matched = tiersForProvider.find((t) => t.tier === evt.target.value);
            if (matched !== undefined) onTierChange(matched.tier);
          }}
          className="rounded-md px-3 py-1.5 text-sm font-medium"
          style={{
            backgroundColor: "var(--bg-surface)",
            color: "var(--ink-primary)",
            border: "1px solid var(--border-hairline)",
          }}
        >
          {tiersForProvider.map((entry) => (
            <option key={entry.tier} value={entry.tier}>
              {entry.label}
            </option>
          ))}
        </select>

        <div className="segmented-control" role="group" aria-label="Quota window">
          {WINDOW_TYPES.map((w) => (
            <button
              key={w}
              type="button"
              className="segmented-btn"
              aria-pressed={windowType === w}
              onClick={() => onWindowChange(w)}
            >
              {w === "5h" ? "5h window" : "7d weekly"}
            </button>
          ))}
        </div>
      </div>

      <div className="segmented-control" role="group" aria-label="Time range">
        {TIME_RANGES.map((r) => (
          <button
            key={r}
            type="button"
            className="segmented-btn"
            aria-pressed={range === r}
            onClick={() => onRangeChange(r)}
          >
            {r}
          </button>
        ))}
      </div>
    </section>
  );
}

interface KeyedSlice<T> {
  readonly key: string;
  readonly value: T;
}

function useDashboardData(
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  range: TimeRange,
) {
  const tsKey = `${provider}|${planTier}|${windowType}|${range}`;
  const hmKey = `${provider}|${planTier}|${windowType}`;

  const [summary, setSummary] = useState<DashboardSummaryResponse | null>(null);
  const [timeseriesEntry, setTimeseriesEntry] = useState<KeyedSlice<TimeseriesResponse> | null>(null);
  const [heatmapEntry, setHeatmapEntry] = useState<KeyedSlice<HeatmapResponse> | null>(null);
  const [snapshots, setSnapshots] = useState<ReadonlyArray<SnapshotMetadata>>([]);
  const [methodology, setMethodology] = useState<MethodologyResponse | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [tsError, setTsError] = useState<KeyedSlice<string> | null>(null);
  const [hmError, setHmError] = useState<KeyedSlice<string> | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.allSettled([
      fetchDashboardSummary(controller.signal),
      fetchSnapshots(controller.signal),
      fetchMethodology(controller.signal),
    ]).then(([sumRes, snapsRes, methRes]) => {
      if (controller.signal.aborted) return;
      if (sumRes.status === "fulfilled") {
        setSummary(sumRes.value);
        setSummaryError(null);
      } else {
        setSummaryError(
          sumRes.reason instanceof Error ? sumRes.reason.message : "Failed to load dashboard summary.",
        );
      }
      if (snapsRes.status === "fulfilled") setSnapshots(snapsRes.value);
      if (methRes.status === "fulfilled") setMethodology(methRes.value);
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchTimeseries({ provider, planTier, windowType, range }, controller.signal)
      .then((ts) => {
        if (controller.signal.aborted) return;
        setTimeseriesEntry({ key: tsKey, value: ts });
        setTsError(null);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setTsError({
            key: tsKey,
            value: err instanceof Error ? err.message : "Failed to load timeseries.",
          });
        }
      });
    return () => controller.abort();
  }, [provider, planTier, windowType, range, tsKey]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchHeatmap({ provider, planTier, windowType }, controller.signal)
      .then((hm) => {
        if (controller.signal.aborted) return;
        setHeatmapEntry({ key: hmKey, value: hm });
        setHmError(null);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setHmError({
            key: hmKey,
            value: err instanceof Error ? err.message : "Failed to load heatmap.",
          });
        }
      });
    return () => controller.abort();
  }, [provider, planTier, windowType, hmKey]);

  const timeseries = timeseriesEntry?.key === tsKey ? timeseriesEntry.value : null;
  const heatmap = heatmapEntry?.key === hmKey ? heatmapEntry.value : null;
  const activeTsError = tsError?.key === tsKey ? tsError.value : null;
  const activeHmError = hmError?.key === hmKey ? hmError.value : null;
  const errorMsg = summaryError ?? activeTsError ?? activeHmError;

  return {
    summary,
    timeseries,
    heatmap,
    snapshots,
    methodology,
    errorMsg,
    tsLoading: timeseries === null && activeTsError === null,
    tsHasError: activeTsError !== null,
    hmHasError: activeHmError !== null,
  };
}

function deriveSliceView(
  summary: DashboardSummaryResponse | null,
  timeseries: TimeseriesResponse | null,
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
) {
  const summaries = summary?.summaries ?? [];
  const activeAlerts = summary?.active_alerts ?? [];
  const activeSummary =
    summaries.find(
      (s) => s.provider === provider && s.plan_tier === planTier && s.window_type === windowType,
    ) ?? null;
  return {
    summaries,
    activeAlerts,
    activeSummary,
    chartPoints: timeseries?.points ?? [],
    verbosityRows: timeseries?.verbosity ?? [],
    currentBeta: timeseries?.beta_current ?? activeSummary?.beta_q25 ?? null,
    baselineBeta: timeseries?.beta_baseline_7d ?? activeSummary?.beta_baseline_7d ?? null,
    baselineUsd: activeSummary?.baseline_7d_usd ?? null,
  };
}

export function App() {
  const [darkMode, setDarkMode] = useState(false);
  const [provider, setProvider] = useState<Provider>("claude");
  const [planTier, setPlanTier] = useState<PlanTier>("claude_max_200");
  const [windowType, setWindowType] = useState<WindowType>("5h");
  const [range, setRange] = useState<TimeRange>("30d");

  const {
    summary,
    timeseries,
    heatmap,
    snapshots,
    methodology,
    errorMsg,
    tsLoading,
    tsHasError,
    hmHasError,
  } = useDashboardData(
    provider,
    planTier,
    windowType,
    range,
  );

  const handleToggleDarkMode = () => {
    const next = !darkMode;
    document.documentElement.classList.toggle("dark", next);
    setDarkMode(next);
  };

  const {
    summaries,
    activeAlerts,
    activeSummary,
    chartPoints,
    verbosityRows,
    currentBeta,
    baselineBeta,
    baselineUsd,
  } = deriveSliceView(summary, timeseries, provider, planTier, windowType);

  const handleSelectProvider = (next: Provider) => {
    setProvider(next);
    const firstTracked = summaries.find((s) => s.provider === next);
    const fallback = getPlanTiersForProvider(next)[0];
    if (firstTracked !== undefined) setPlanTier(firstTracked.plan_tier);
    else if (fallback !== undefined) setPlanTier(fallback.tier);
  };

  const handleJumpToSlice = (p: Provider, t: PlanTier, w: WindowType) => {
    setProvider(p);
    setPlanTier(t);
    setWindowType(w);
  };

  return (
    <div id="top" className="mx-auto max-w-[1160px] px-4 pb-16 pt-6 sm:px-6">
      <header
        className="flex flex-wrap items-center justify-between gap-4 border-b pb-4"
        style={{ borderColor: "var(--border-hairline)" }}
      >
        <div className="flex items-baseline gap-3">
          <a href="#top" className="font-serif-display text-2xl font-semibold tracking-tight">
            QuotaNerf
          </a>
          <span className="font-mono-num text-xs" style={{ color: "var(--ink-muted)" }}>
            quotanerf.micr.dev
          </span>
        </div>

        <nav className="flex flex-wrap items-center gap-5 text-sm" style={{ color: "var(--ink-secondary)" }}>
          <a href="#implied-value" className="hover:underline">Implied value</a>
          <a href="#peak-hours" className="hover:underline">Peak hours</a>
          <a href="#weights" className="hover:underline">Weights</a>
          <a href="#data-cli" className="hover:underline">Data &amp; CLI</a>
          <button
            type="button"
            onClick={handleToggleDarkMode}
            className="cursor-pointer rounded px-2.5 py-1 text-xs font-medium"
            style={{
              backgroundColor: "var(--bg-subtle)",
              color: "var(--ink-primary)",
              border: "1px solid var(--border-hairline)",
            }}
          >
            {darkMode ? "Light" : "Dark"}
          </button>
        </nav>
      </header>

      <ActiveAlertsBanner alerts={activeAlerts} onSelect={handleJumpToSlice} />

      {errorMsg !== null && (
        <div
          role="alert"
          className="mt-5 rounded-md px-4 py-3 text-sm"
          style={{
            backgroundColor: "var(--alert-bg)",
            border: "1px solid var(--alert-border)",
            color: "var(--alert-ink)",
          }}
        >
          {errorMsg}
        </div>
      )}

      <SliceControlStrip
        provider={provider}
        planTier={planTier}
        windowType={windowType}
        range={range}
        onProviderChange={handleSelectProvider}
        onTierChange={setPlanTier}
        onWindowChange={setWindowType}
        onRangeChange={setRange}
      />

      <section className="surface-panel mt-5 p-5 sm:p-6">
        <HeroSummaryHeader
          windowType={windowType}
          planTier={planTier}
          activeSummary={activeSummary}
        />
        <div className="mt-5">
          <ImpliedValueChart
            points={chartPoints}
            baseline7dUsd={baselineUsd}
            isLoading={tsLoading}
            hasError={tsHasError}
          />
        </div>
      </section>

      <TrackedTiersTable
        rows={summaries}
        activeProvider={provider}
        activeTier={planTier}
        activeWindow={windowType}
        onSelect={handleJumpToSlice}
      />

      <section className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div id="peak-hours" className="surface-panel p-5 lg:col-span-7">
          <PeakHeatmap heatmap={heatmap} hasError={hmHasError} />
        </div>
        <div id="weights" className="surface-panel p-5 lg:col-span-5">
          <WeightsPanel current={currentBeta} baseline={baselineBeta} />
        </div>
      </section>

      {verbosityRows.length > 0 && (
        <section className="surface-panel mt-6 p-5">
          <VerbosityChart verbosity={verbosityRows} />
        </section>
      )}

      <DataAndCliSection snapshots={snapshots} methodology={methodology} />
    </div>
  );
}
