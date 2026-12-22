import { ModelCosts } from "../../components/ModelCosts.tsx";
import { fetchMethodology, fetchSnapshots, snapshotDownloadUrl } from "../../api.ts";
import { flushSync } from "react-dom";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  getPlanTiersForProvider,
  type DashboardSummaryResponse,
  type MethodologyResponse,
  type PlanTier,
  type Provider,
  type ProviderTierSummary,
  type TimeRange,
  type TimeseriesResponse,
  type WindowType,
} from "@quotanerf/shared";
import { PROVIDER_META } from "../fixtureData.ts";
import type { studioData } from "../demo.ts";
import { useLiveCharts } from "../../live.ts";
import {
  CollapseIcon,
  CopyIconSwap,
  DryRunBlock,
  ExpandIcon,
  FramelessTrendChart,
  MinimalHeatmap,
  MinimalWeightsTable,
  RhythmBars,
  countLabel,
  deltaColor,
  fmtDeltaWhole,
  fmtUsdCompact,
  getConsistentMetrics,
  humanVerdict,
  shortTierLabel,
  useClipboardCopy,
} from "../ProtoComponents.tsx";
import { Methodology } from "../../components/Methodology.tsx";
import type { Sculpture3DCanvas as Sculpture3DCanvasComponent } from "../Sculpture3DCanvas.tsx";

const PROVIDERS: ReadonlyArray<Provider> = ["claude", "codex", "antigravity"];

// Three.js was ~60% of the entry bundle (650 of 1,045 kB), so the sculpture ships as its own
// chunk. The browser starts fetching it at module load, in parallel with hydration; prerender
// (no `document`) skips it.
// This is deliberately not React.lazy + Suspense: renderToString cannot wait for a lazy
// component, so the boundary would ship as a client-rendered fallback and hydration would
// report a recoverable error. Instead, server and first client render both emit the same
// placeholder, and the real canvas swaps in once the usage figures are on screen.
const sculptureModule = !globalThis.document ? null : import("../Sculpture3DCanvas.tsx");

/** Holds the sculpture's exact footprint until the Three.js chunk arrives, so there is no layout shift. */
function SculptureSlot({ ready, ...props }: Parameters<typeof Sculpture3DCanvasComponent>[0] & { ready: boolean }) {
  const [Canvas, setCanvas] = useState<typeof Sculpture3DCanvasComponent | null>(null);
  useEffect(() => {
    if (!ready) return;
    let active = true;
    // Starting WebGL can block the page for a second on slow machines, so let the figures paint
    // first: the timeout runs after the next frame.
    // A failed chunk load leaves the placeholder in place, like a missing WebGL context.
    sculptureModule?.then((mod) => requestAnimationFrame(() => setTimeout(() => {
      if (active) setCanvas(() => mod.Sculpture3DCanvas);
    })), () => {});
    return () => {
      active = false;
    };
  }, [ready]);
  if (Canvas) return <Canvas {...props} />;
  const size = props.size ?? 240;
  // Mirrors Sculpture3DCanvas's wrapper and resting shadow; keep the two in sync.
  return (
    <div className="relative inline-flex flex-col items-center select-none" aria-hidden="true">
      <div style={{ width: size, height: size }} />
      <span
        className="pointer-events-none absolute bottom-[21px] rounded-full"
        style={{
          width: Math.round(size * 0.3),
          height: 7,
          background: "radial-gradient(ellipse at center, rgba(0,0,0,0.085) 0%, transparent 72%)",
          filter: "blur(3px)",
        }}
      />
    </div>
  );
}

const INSTALL_CMD = "npx -y quotanerf share enable";

type Chart = "history" | "busy" | "tokens";
type OpenPanel = null | Chart | "dryrun" | "snapshots" | "method";

const detailPanelId = "qn-detail-panel-studio";
const brand = (
  <a
    href="#top"
    className="inline-flex items-center gap-1.5 no-underline"
    style={{ color: "var(--qn-ink)" }}
  >
    <img
      src="/proto-brand/quotanerf-icon.svg"
      alt=""
      aria-hidden="true"
      width={17}
      height={17}
      className="block h-[17px] w-[17px] shrink-0"
    />
    <span
      style={{
        fontSize: "14px",
        fontWeight: 500,
        letterSpacing: "0.14px",
        lineHeight: 1,
      }}
    >
      QuotaNerf
    </span>
  </a>
);

function isChart(panel: OpenPanel): panel is Chart {
  return panel === "history" || panel === "busy" || panel === "tokens";
}

const reminderKey = "quotanerf:share-reminder";

function useShareReminder(expanded: boolean) {
  const [due, setDue] = useState(false);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return sessionStorage.getItem(reminderKey) === "seen";
    } catch {
      return false;
    }
  });
  const visible = due && !expanded && !dismissed;

  useEffect(() => {
    if (dismissed || due) return;
    let remaining = 30_000;
    let started: number | undefined;
    let timer: number;
    function schedule() {
      if (document.hidden) {
        window.clearTimeout(timer);
        if (started !== undefined) remaining -= performance.now() - started;
        started = undefined;
      } else {
        started = performance.now();
        timer = window.setTimeout(() => setDue(true), remaining);
      }
    }
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [dismissed, due]);

  useEffect(() => {
    if (!visible && !dismissed) return;
    try {
      sessionStorage.setItem(reminderKey, "seen");
    } catch {
      // The in-memory dismissal still works when storage is disabled.
    }
  }, [visible, dismissed]);

  return { visible, dismiss: () => setDismissed(true) };
}

function Setup({ reportOpen, onReport, expanded }: {
  reportOpen: boolean;
  onReport: () => void;
  expanded: boolean;
}) {
  const reminder = useShareReminder(expanded);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const modal = dialog.current!;
    if (reminder.visible) modal.showModal();
    else modal.close();
  }, [reminder.visible]);
  const command = useRef<HTMLButtonElement>(null);
  const [showInstructions, setShowInstructions] = useState(false);
  const cmdCodeRef = useRef<HTMLElement | null>(null);
  const { status: copyStatus, copy } = useClipboardCopy();
  const cmdKey = "studio-cmd";
  const isCopied = copyStatus.key === cmdKey && copyStatus.state === "copied";
  const isManualCopy = copyStatus.key === cmdKey && copyStatus.state === "manual";
  return (
    <aside className="order-2 space-y-7 lg:order-1">
      <div>
        <div className="hidden lg:block">{brand}</div>
        <h1 className="m-0 text-balance lg:mt-3.5 lg:pl-4" style={{ color: "var(--qn-ink-secondary)" }}>
          Track changes to Claude Code, Codex and Antigravity usage limits.
        </h1>
      </div>

      <div>
        <button
          type="button"
          ref={command}
          data-spotlight={showInstructions}
          onClick={() => {
            setShowInstructions(false);
            reminder.dismiss();
            void copy(INSTALL_CMD, cmdKey, cmdCodeRef.current);
          }}
          aria-describedby="qn-setup-help"
          className="qn-cmd-btn flex min-h-[42px] w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] border-0 px-3 py-0 text-left"
          aria-label="Copy setup command"
        >
          <code
            ref={cmdCodeRef}
            className="font-adapter-mono text-[12px] leading-none whitespace-nowrap"
            style={{ letterSpacing: "0em" }}
          >
            {INSTALL_CMD}
          </code>
          <span
            className="inline-flex shrink-0 items-center"
            style={{ color: "var(--qn-ink-secondary)" }}
          >
            <CopyIconSwap copied={isCopied} />
          </span>
        </button>

        <p
          id="qn-setup-help"
          className="mt-2 mb-0 min-h-8 text-[12px]"
          style={{ color: "var(--qn-ink-muted)", lineHeight: "16px" }}
          aria-live="polite"
        >
          {isManualCopy
            ? "Select the command and copy it manually."
            : isCopied
              ? "Copied. Run it in your terminal to start automatic reporting."
              : showInstructions
                ? "Copy this command and run it in your terminal to start automatic reporting."
                : "QuotaNerf needs your reports to spot cuts."}
        </p>
      </div>

      <div className="qn-trust">
        <dl>
          <dt>What it sends</dt>
          <dd>
            Your plan, model, token counts, percentage of quota used, session times and a random
            install ID. It never sends prompts, code, file names or credentials.
          </dd>
          <dt>How it runs</dt>
          <dd>
            QuotaNerf checks usage on setup and every 15 minutes. Checks with uploads
            averaged 6 MB of RAM in tests on Windows, macOS and Linux. It uses none between checks.
          </dd>
          <dt>How we verify cuts</dt>
          <dd>
            QuotaNerf compares each installation with its own history on the same plan and model.
            If the same mix of tokens uses more quota, the limit has dropped.
          </dd>
        </dl>
        <button
          type="button"
          aria-expanded={reportOpen}
          aria-controls={detailPanelId}
          onClick={onReport}
          className="qn-underlined-btn ml-4 min-h-9 cursor-pointer text-[13px]"
        >
          {reportOpen ? "Hide example report" : "See an example report"}
        </button>
        <p className="ml-4 mt-2 text-[12px]">
          Uninstall with{" "}
          <code className="font-adapter-mono whitespace-nowrap text-[11px]">
            npx quotanerf uninstall
          </code>
        </p>
      </div>
      <dialog
        ref={dialog}
        className="qn-reminder"
        aria-labelledby="qn-reminder-title"
        aria-describedby="qn-reminder-description"
        onCancel={reminder.dismiss}
        onClick={event => {
          if (event.target === event.currentTarget) reminder.dismiss();
        }}
      >
        <div className="p-7 text-center">
          <img src="/proto-brand/quotanerf-icon.svg" alt="" width={24} height={24} className="mx-auto mb-4" />
          <h2 id="qn-reminder-title" className="text-[21px] leading-6 font-medium">
            Help spot the next cut
          </h2>
          <p id="qn-reminder-description" className="mt-2 leading-5 text-balance text-[var(--qn-ink-secondary)]">
            QuotaNerf relies on reports from people like you to track changes in usage limits.
          </p>
          <div className="mt-6 flex items-center justify-center gap-5">
            <button
              type="button"
              className="qn-pressable min-h-10 cursor-pointer rounded-[5px] bg-[var(--qn-ink)] px-4 text-white"
              onClick={() => {
                dialog.current?.close();
                reminder.dismiss();
                setShowInstructions(true);
                command.current?.focus({ preventScroll: true });
                command.current?.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "instant" : "smooth" });
              }}
            >
              How to help
            </button>
            <button type="button" className="qn-underlined-btn min-h-10 cursor-pointer" onClick={reminder.dismiss}>
              Not now
            </button>
          </div>
        </div>
      </dialog>
    </aside>
  );
}

function Verdict({
  summary,
  verdict,
  showTier,
}: {
  summary: ProviderTierSummary;
  verdict: ReturnType<typeof humanVerdict>;
  showTier: boolean;
}) {
  return (
    <div
      key={`${summary.provider}:${summary.plan_tier}:${summary.window_type}`}
      className="qn-verdict-enter mt-4 max-w-[430px]"
    >
      <div
        className="qn-headline flex min-h-7 items-center justify-center gap-2.5"
        style={{
          fontSize: "24px",
          lineHeight: "28px",
          letterSpacing: "0em",
          fontWeight: 500,
        }}
      >
        <span style={{ color: verdict.isNerf ? "var(--qn-nerf)" : "var(--qn-ink)" }}>
          {verdict.headline.split(" ").map((word, i) => (
            <span className="qn-verdict-word" key={word} style={{ animationDelay: `${i * 42}ms` }}>
              {i > 0 ? "\u00a0" : ""}{word}
            </span>
          ))}
        </span>
        {verdict.headlineDelta && (
          <span
            className="font-adapter-mono"
            style={{
              fontSize: "17px",
              lineHeight: 1,
              fontWeight: 500,
              letterSpacing: "0em",
              color: deltaColor(summary.alert_severity),
            }}
          >
            {verdict.headlineDelta}
          </span>
        )}
      </div>

      <p className="mt-3 mb-0 leading-[19px] text-balance">
        {showTier && `${shortTierLabel(summary.plan_tier)} · `}
        {summary.window_type === "5h" ? "5-hour limit" : "Weekly limit"}
        <span className="block">{verdict.plainSentence}</span>
      </p>

      <p className="mt-2 mb-0 text-[13px]" style={{ color: "var(--qn-ink-muted)" }}>
        {verdict.proofLine}
      </p>
    </div>
  );
}

function MissingPlan({ state, summaries, tier, windowType, onSwitch, onClose, toggleRef }: {
  state: SummaryRequest;
  summaries: typeof studioData.summaries;
  tier: PlanTier;
  windowType: WindowType;
  onSwitch: (windowType: WindowType) => void;
  onClose: (() => void) | null;
  toggleRef: React.RefObject<HTMLButtonElement | null>;
}) {
  if (state.status === "loading") {
    return (
      <div role="status" className="qn-pending qn-pending-verdict qn-verdict-slot mt-4">
        <span className="sr-only">Loading usage reports</span>
        <i /><i /><i />
        <div className="qn-pending-bars" />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <p role="alert" className="qn-verdict-slot mt-4 content-center">
        Couldn’t load usage reports. <button className="qn-underlined-btn" onClick={state.retry}>Try again</button>
      </p>
    );
  }
  return (
    <div className="qn-verdict-enter qn-verdict-slot mt-4 max-w-[400px] content-center">
      <p>
        {summaries.length === 0 ? "Waiting for enough data to compare limits." :
          `No estimate yet for the ${shortTierLabel(tier)} ${windowType === "7d" ? "weekly" : "5-hour"} limit.`}
      </p>
      {summaries.some(row => row.plan_tier === tier && row.window_type !== windowType) && (
        <button
          type="button"
          onClick={() => onSwitch(windowType === "7d" ? "5h" : "7d")}
          className="qn-underlined-btn mt-3 min-h-9 cursor-pointer text-[13px]"
        >
          Switch to {windowType === "7d" ? "5-hour session" : "weekly limit"}
        </button>
      )}
      {onClose && (
        <button ref={toggleRef} type="button" className="qn-chip-btn mx-auto mt-3 block min-h-9 cursor-pointer px-3" onClick={onClose}>
          Close
        </button>
      )}
    </div>
  );
}

function DailyTotals({ snapshots, live }: Pick<typeof studioData, "snapshots"> & {live: boolean}) {
  if (!snapshots.length) return <p>No daily totals yet.</p>;
  return (
    <div
      className="font-adapter-mono max-h-[50vh] space-y-2 overflow-y-auto text-[12px]"
      style={{ letterSpacing: "0em" }}
    >
      {snapshots.map((s) => (
        <div key={s.date_utc} className="flex items-start justify-between gap-2">
          <span className="shrink-0">{s.date_utc}</span>
          <span className="flex flex-wrap justify-end gap-x-3 text-[var(--qn-ink-muted)]">
            {live && <a href={snapshotDownloadUrl(s.csv_key)}>CSV</a>}
            <span>{countLabel(s.burst_count, "session")}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

function prefersReducedMotion() {
  return matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function usePlotMotion(
  panel: Chart,
  series: TimeseriesResponse,
  visible: boolean,
) {
  const plot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = plot.current;
    if (!root || !visible || root.closest("[data-stress]") || prefersReducedMotion()) return;

    // "backwards" holds each element at its first keyframe until its staggered turn.
    const play = (
      selector: string,
      keyframes: PropertyIndexedKeyframes,
      duration: number,
      easing: string,
      delay: (index: number) => number,
    ) => Array.from(root.querySelectorAll(selector), (element, index) =>
      element.animate(keyframes, { duration, easing, delay: delay(index), fill: "backwards" }));

    const motion =
      panel === "history"
        ? play("path[stroke]", { strokeDashoffset: [1, 0] }, 440, "cubic-bezier(.215,.61,.355,1)", i => i * 46)
        : panel === "busy"
          // Spread out from the middle of the 24-hour by 7-day grid.
          ? play("button", { scale: [0.1, 1] }, 230, "cubic-bezier(.34,1.56,.64,1)",
              i => 14 * Math.hypot(i % 24 - 11.5, Math.floor(i / 24) - 3))
          : play("tbody tr", { clipPath: ["inset(0 100% 0 0)", "inset(0 0% 0 0)"] }, 245,
              "cubic-bezier(.165,.84,.44,1)", i => i * 32);
    return () => {
      for (const animation of motion) animation.cancel();
    };
  }, [panel, series, visible]);
  return plot;
}

function ChartPanel({
  visible,
  panel,
  summary,
  heatmap,
  series,
  range,
  onRange,
  expanded,
  toggleRef,
  onToggle,
}: {
  visible: boolean;
  panel: Chart;
  summary: ProviderTierSummary;
  heatmap: import("@quotanerf/shared").HeatmapResponse | null;
  series: TimeseriesResponse;
  range: TimeRange;
  onRange: (range: TimeRange) => void;
  expanded: boolean;
  toggleRef: React.RefObject<HTMLButtonElement | null>;
  onToggle: () => void;
}) {
  const plot = usePlotMotion(panel, series, visible);
  return (
    <>
      <div className="mb-3 flex items-center justify-end gap-3">
        {panel === "history" && (
          <div className="qn-ranges mr-auto font-adapter-mono flex gap-2 text-[12px] tracking-normal">
            {(["7d", "30d", "90d"] as const).map((r) => (
              <button
                key={r}
                type="button"
                aria-pressed={range === r}
                onClick={() => onRange(r)}
                className="qn-text-btn inline-flex min-h-9 cursor-pointer items-center px-1"
              >
                <span>{r}</span>
              </button>
            ))}
          </div>
        )}
        {heatmap && heatmap.peak_throttle_pct !== null && (
          <p className="mr-auto text-[13px] leading-[17px] text-balance">
            {heatmap.peak_throttle_pct <= -5 ? (
              <>
                Weekdays, 13:00–21:00 UTC<br />
                <span className="font-medium text-[var(--qn-nerf)]">
                  {Math.round(Math.abs(heatmap.peak_throttle_pct))}% less API value
                </span> than off-peak
              </>
            ) : "No clear drop during busy weekday hours."}
          </p>
        )}
        {panel === "tokens" && (
          <p className="mr-auto text-[13px] leading-[17px]">Quota used per million tokens</p>
        )}
        <button
          ref={toggleRef}
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          className="qn-expand qn-chip-btn inline-flex min-h-9 cursor-pointer items-center justify-center gap-1 rounded-[4px] px-2 text-[12px]"
        >
          {expanded ? <CollapseIcon /> : <ExpandIcon />}
          {expanded ? "Close" : "Expand"}
        </button>
      </div>
      <div className="qn-plot" ref={plot}>
        <div key={`${panel}:${summary.plan_tier}:${summary.window_type}:${range}`}>
          {panel === "history" && (
            <FramelessTrendChart
              points={series.points}
              baseline7dUsd={summary.baseline_7d_usd}
              expanded={expanded}
            />
          )}
          {heatmap && <MinimalHeatmap heatmap={heatmap} expanded={expanded} />}
          {panel === "tokens" && (
            <>
              {series.model_costs && <ModelCosts days={series.model_costs} />}
              <MinimalWeightsTable current={series.beta_current} baseline={series.beta_baseline_7d} />
            </>
          )}
        </div>
      </div>
    </>
  );
}

function PlanHeading({ state, empty }: { state: SummaryRequest; empty: boolean }) {
  if (state.status === "loading") {
    return (
      <div aria-hidden="true" className="qn-pending mt-2 flex flex-col gap-5">
        <div className="qn-plan-grid h-[13px]"><i /><i /><i /><i /></div>
        {PROVIDERS.map(provider => (
          <div key={provider}>
            <div className="mb-1.5 flex h-[17px] items-center"><i /></div>
            <div className="qn-plan-grid h-[38px]"><i /><i /><i /><i /></div>
            <div className="qn-plan-grid mt-0.5 h-[38px]"><i /><i /><i /><i /></div>
          </div>
        ))}
      </div>
    );
  }
  if (state.status === "error") return null;
  if (empty) return null;
  return (
    <div className="qn-plan-grid mt-2 mb-4 text-[11.5px] text-[var(--qn-ink-muted)]">
      <span className="text-left">Plan</span>
      <span aria-label="Change since yesterday">Yesterday</span>
      <span aria-label="Change since last week">Last week</span>
      <span>Now</span>
    </div>
  );
}

type Detail = MethodologyResponse | typeof studioData.snapshots;

function LiveDetail({ panel }: { panel: "method" | "snapshots" }) {
  const [detail, setDetail] = useState<Detail | "error" | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    const request = panel === "method" ? fetchMethodology(signal) : fetchSnapshots(signal);
    void request.then(value => {
      if (!controller.signal.aborted) setDetail(value);
    }).catch(() => {
      if (!controller.signal.aborted) setDetail("error");
    });
    return () => controller.abort();
  }, [panel, attempt]);

  if (detail === null) return <div role="status" aria-label="Loading details" className="qn-pending"><i /></div>;
  if (detail === "error") {
    function retry() {
      setDetail(null);
      setAttempt(n => n + 1);
    }
    return (
      <p role="alert">
        Couldn’t load this section. <button className="qn-underlined-btn" onClick={retry}>Try again</button>
      </p>
    );
  }
  return "quorum" in detail ? <Methodology quorum={detail.quorum} /> : <DailyTotals live snapshots={detail} />;
}

export type SummaryRequest =
  | { status: "loading" }
  | { status: "error"; retry: () => void }
  | { status: "ready"; summaries: typeof studioData.summaries; activity?: DashboardSummaryResponse["activity_24h"] };

type StudioProps = { readonly initialTakeover?: boolean } & (
  | { live: true; request: SummaryRequest }
  | { live?: false; data: typeof studioData; quorum: MethodologyResponse["quorum"] }
);

function studioSource(props: StudioProps) {
  if (props.live) return { request: props.request, demoSeries: undefined };
  const request: SummaryRequest = { status: "ready", summaries: props.data.summaries };
  return { request, demoSeries: props.data.series };
}

interface Selection {
  provider: Provider;
  tier: PlanTier;
  userPicked: boolean;
}

// Before the first user choice, show the initial provider's plan with the most reporters,
// so one unusual installation does not become the headline.
function resolveSelection(selection: Selection, rows: readonly ProviderTierSummary[]) {
  if (selection.userPicked || !rows.length) return selection;
  const own = rows.filter(row => row.provider === selection.provider);
  const row = (own.length ? own : rows).reduce((best, next) =>
    next.unique_contributors_7d > best.unique_contributors_7d ? next : best);
  return { provider: row.provider, tier: row.plan_tier };
}

export function VariantStudio(props: StudioProps) {
  const { initialTakeover = false, live } = props;
  const { request, demoSeries } = studioSource(props);
  const summaries = request.status === "ready" ? request.summaries : [];
  const [windowType, setWindowType] = useState<WindowType>("7d");
  const [selection, setSelection] = useState<Selection>({
    provider: "claude",
    tier: "claude_max_200",
    userPicked: false,
  });
  const [openPanel, setOpenPanel] = useState<OpenPanel>(initialTakeover ? "history" : null);
  const [takeover, setTakeover] = useState<boolean>(initialTakeover);
  const [panelVisible, setPanelVisible] = useState(initialTakeover);
  const [range, setRange] = useState<TimeRange>("7d");

  const toggleRef = useRef<HTMLButtonElement>(null);
  const studioScroll = useRef(0);

  const toggleChart = useCallback(() => {
    if (!takeover) studioScroll.current = window.scrollY;
    // Measure the live elements before layout changes. A page snapshot stalls on the WebGL canvas.
    const studio = toggleRef.current?.closest(".qn-studio");
    const moving = studio && !prefersReducedMotion()
      ? Array.from(studio.querySelectorAll<HTMLElement>(".qn-providers, .qn-verdict-enter, .qn-tabs, .qn-collapse"))
      : [];
    const from = moving.map(el => el.getBoundingClientRect());
    for (const el of moving) {
      for (const animation of el.getAnimations()) {
        if (animation.id === "chart-resize") animation.cancel();
      }
    }

    flushSync(() => setTakeover(!takeover));
    const button = toggleRef.current;
    button?.focus({ preventScroll: true });
    window.scrollTo({ top: takeover ? studioScroll.current : 0, behavior: "instant" });
    if (takeover) button?.scrollIntoView({ block: "nearest", behavior: "instant" });

    const to = moving.map(el => el.getBoundingClientRect());
    moving.forEach((el, i) => {
      const start = from[i]!;
      const end = to[i]!;
      if (!start.height || !end.height) return;
      const x = start.left - end.left + (start.width - end.width) / 2;
      const y = start.top - end.top;
      const chart = el.classList.contains("qn-collapse");
      const scale = chart ? `scale(${start.width / end.width}, ${start.height / end.height})` : "";
      el.animate(
        [{ transform: `translate(${x}px, ${y}px) ${scale}` }, { transform: "none" }],
        { id: "chart-resize", duration: chart ? 380 : 330, easing: "cubic-bezier(.2,.8,.2,1)" },
      );
    });
  }, [takeover]);

  useEffect(() => {
    if (!takeover) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.repeat) toggleChart();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [takeover, toggleChart]);

  const summariesForWindow = useMemo(
    () => summaries.filter((s) => s.window_type === windowType),
    [windowType, summaries],
  );

  const { provider: selectedProvider, tier: selectedTier } = resolveSelection(selection, summariesForWindow);
  const providerRows = summariesForWindow.filter((row) => row.provider === selectedProvider);
  // Never silently fall back to a different tier when the user selected a specific plan.
  const activeSummary = providerRows.find((row) => row.plan_tier === selectedTier);
  const charts = useLiveCharts(live ? activeSummary : undefined, range, openPanel === "busy");

  const selected = useMemo(() => {
    if (!activeSummary) return null;
    const { provider, plan_tier, window_type } = activeSummary;
    return {
      summary: activeSummary,
      verdict: humanVerdict(activeSummary),
      series: demoSeries ? demoSeries(provider, plan_tier, window_type, range) : charts.series,
    };
  }, [activeSummary, range, demoSeries, charts.series]);
  const showTierPicker = takeover && providerRows.length > 1;
  // Not every plan has a 5-hour limit, so that view lists only plans with a 5-hour estimate.
  // The weekly view also keeps the main plans that are still waiting for data.
  const listedPlans = (provider: Provider) => getPlanTiersForProvider(provider).filter((meta) =>
    summariesForWindow.some((row) => row.plan_tier === meta.tier) ||
    (windowType === "7d" && (!meta.hiddenUntilData || summaries.some((row) => row.plan_tier === meta.tier))));

  const selectTier = (provider: Provider, tier: PlanTier) => {
    setSelection({ provider, tier, userPicked: true });
  };

  function togglePanel(panel: NonNullable<OpenPanel>) {
    const opening = takeover || panel !== openPanel || !panelVisible;
    setPanelVisible(opening);
    if (opening && !isChart(panel)) {
      requestAnimationFrame(() => {
        const detail = document.getElementById(detailPanelId);
        if (detail && detail.getBoundingClientRect().top < 0) {
          detail.scrollIntoView({ block: "start", behavior: prefersReducedMotion() ? "instant" : "smooth" });
        }
      });
    }
    setOpenPanel(panel);
  }

  const visiblePanel = panelVisible ? openPanel : null;
  const expandedPanel = panelVisible && (!isChart(openPanel) || !!activeSummary);

  function renderDetails() {
    if (openPanel === "dryrun") return <DryRunBlock monoClass="font-adapter-mono" />;
    if (openPanel === "method" || openPanel === "snapshots") {
      if (live) return <LiveDetail key={openPanel} panel={openPanel} />;
      return openPanel === "method" ? <Methodology quorum={props.quorum} /> :
        <DailyTotals live={false} snapshots={props.data.snapshots} />;
    }
    if (!isChart(openPanel) || !selected) return null;
    const heatmap = live ? charts.heatmap : openPanel === "busy"
      ? props.data.heatmap(selectedProvider, selected.summary.plan_tier, windowType) ?? null : null;
    if (charts.error || !selected.series || (openPanel === "busy" && !heatmap)) {
      return (
        <div className="flex items-center justify-between">
          <p role="status">{charts.error ? "Couldn’t load this chart. Refresh the page to try again." : "Loading chart…"}</p>
          {takeover && <button ref={toggleRef} onClick={toggleChart}>Close</button>}
        </div>
      );
    }
    return (
      <ChartPanel
        visible={expandedPanel}
        panel={openPanel}
        summary={selected.summary}
        heatmap={heatmap}
        series={selected.series}
        range={range}
        onRange={setRange}
        expanded={takeover}
        toggleRef={toggleRef}
        onToggle={toggleChart}
      />
    );
  }
  return (
    <div
      className="font-unica qn-page-shell relative min-h-screen"
      style={{
        background: "var(--qn-ground)",
        color: "var(--qn-ink)",
        fontSize: "14px",
        lineHeight: "16.8px",
        letterSpacing: "0.14px",
        fontWeight: 400,
      }}
    >
      <main
        className="qn-studio mx-auto max-w-[1160px] px-[24px] pt-[6.5vh] pb-20 sm:px-[40px] lg:pt-[10.5vh]"
        data-expanded={takeover}
      >
        <div className="qn-columns grid grid-cols-1 items-start gap-y-12 lg:grid-cols-[292px_minmax(0,1fr)_292px] lg:gap-x-[28px] xl:gap-x-[48px]">
          <Setup expanded={takeover} reportOpen={visiblePanel === "dryrun"} onReport={() => togglePanel("dryrun")} />

          {/* Center column: Live 3D sculpture + instant plain-English verdict */}
          <section
            className="min-w-0 order-1 flex flex-col items-center text-center lg:order-2"
            aria-label="Selected plan status"
          >
            <div className="qn-identity mb-3 lg:hidden">{brand}</div>

            <div className="qn-sculpture -mt-4 mb-1">
              <SculptureSlot
                ready={request.status !== "loading"}
                provider={selectedProvider}
                isNerf={Boolean(selected?.verdict.isNerf)}
                size={242}
              />
            </div>

            {/* Provider switcher — vertically centered */}
            <div className="qn-providers flex items-center justify-center gap-[20px] text-[14px]">
              {PROVIDERS.map((provider) => {
                const isSelected = selectedProvider === provider;
                const pMeta = PROVIDER_META[provider];
                return (
                  <button
                    key={provider}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => {
                      const rows = summariesForWindow.filter(row => row.provider === provider);
                      const row = rows.find(row => row.plan_tier === pMeta.defaultTier) ?? rows[0];
                      selectTier(provider, row?.plan_tier ?? pMeta.defaultTier);
                    }}
                    className="qn-text-btn inline-flex min-h-[36px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                    style={{
                      fontWeight: isSelected ? 500 : 400,
                    }}
                  >
                    {pMeta.name}
                  </button>
                );
              })}
            </div>

            {selected ? (
              <>
                <Verdict
                  summary={selected.summary}
                  verdict={selected.verdict}
                  showTier={!showTierPicker}
                />

                {!takeover && (
                  <div
                    className="qn-rhythm mt-5 flex h-[22px] justify-center"
                    key={selectedTier + windowType + range}
                  >
                    <RhythmBars
                      points={selected.series?.points ?? []}
                      baselineUsd={selected.summary.baseline_7d_usd}
                      isNerf={selected.verdict.isNerf}
                      bars={36}
                      height={22}
                    />
                  </div>
                )}

                {showTierPicker && (
                  <div className="qn-tier-strip mt-3 flex flex-wrap justify-center gap-2">
                    {listedPlans(selectedProvider).map((meta) => {
                      const row = providerRows.find((r) => r.plan_tier === meta.tier);
                      const sel = meta.tier === selectedTier;
                      const rm = row ? getConsistentMetrics(row) : null;
                      return (
                        <button
                          key={meta.tier}
                          type="button"
                          aria-pressed={sel}
                          onClick={() => selectTier(selectedProvider, meta.tier)}
                          className="qn-plan-row inline-flex min-h-[32px] cursor-pointer items-center gap-2 rounded-[5px] border-0 px-2.5 text-[13px]"
                        >
                          <span style={{ fontWeight: sel ? 500 : 400 }}>
                            {shortTierLabel(meta.tier)}
                          </span>
                          <span
                            className="font-adapter-mono text-[11.5px]"
                            style={{
                              color: row ? deltaColor(row.alert_severity) : "var(--qn-ink-muted)",
                              letterSpacing: "0em",
                            }}
                          >
                            {rm ? fmtDeltaWhole(rm.changePct) : "-"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
                <div className="qn-tabs mt-5 flex flex-wrap items-center justify-center gap-[20px] text-[13.5px]">
                  {(
                    [
                      ["history", "History"],
                      ["busy", "When limits drop"],
                      ["tokens", "Token cost"],
                    ] as const
                  ).map(([id, label]) => {
                    const active = visiblePanel === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        aria-expanded={active}
                        aria-controls={detailPanelId}
                        onClick={() => togglePanel(id)}
                        className="qn-text-btn inline-flex min-h-[36px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                        style={{
                          fontWeight: active ? 500 : 400,
                        }}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </>
            ) : (
              <MissingPlan
                state={request}
                summaries={summaries}
                tier={selectedTier}
                windowType={windowType}
                onSwitch={setWindowType}
                onClose={takeover ? toggleChart : null}
                toggleRef={toggleRef}
              />
            )}

            <div
              id={detailPanelId}
              className="qn-collapse mt-4 w-full max-w-[510px] text-left"
              inert={!expandedPanel}
              data-open={expandedPanel}
            >
              <div className="qn-collapse-inner">
                <div className="pt-4 qn-rule-t">
                  {renderDetails()}
                </div>
              </div>
            </div>
          </section>

          {/* Right column: Every plan at first sight — strictly vertically centered rows */}
          <aside className="qn-plans order-3 space-y-8" aria-label="All tracked plans">
            <div>
              <div className="flex items-center justify-between text-[13.5px]">
                <span>Usage limit</span>
                <div className="flex items-center gap-1">
                  {(
                    [
                      ["5h", "5 hours"],
                      ["7d", "1 week"],
                    ] as const
                  ).map(([w, label]) => (
                    <button
                      key={w}
                      type="button"
                      aria-pressed={windowType === w}
                      onClick={() => setWindowType(w)}
                      className="qn-text-btn inline-flex min-h-[38px] cursor-pointer items-center border-0 bg-transparent px-1.5 text-[13px]"
                      style={{ fontWeight: windowType === w ? 500 : 400 }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <PlanHeading state={request} empty={summariesForWindow.length === 0 && windowType === "5h"} />
              {request.status === "ready" && (
                <div className="flex flex-col gap-5">
                  {PROVIDERS.filter((provider) => listedPlans(provider).length > 0).map((provider) => (
                    <div key={provider}>
                      <div className="mb-1.5 text-[13px]" style={{ color: "var(--qn-ink-muted)" }}>
                        {PROVIDER_META[provider].name}
                      </div>
                      <div className="flex flex-col gap-0.5">
                        {listedPlans(provider).map((meta) => {
                          const row = summariesForWindow.find(
                            (s) => s.provider === provider && s.plan_tier === meta.tier,
                          );
                          const selected = provider === selectedProvider && meta.tier === selectedTier;
                          const metrics = row ? getConsistentMetrics(row) : null;
                          const hasMultiUserDelta = !live || (row !== undefined && row.unique_contributors_7d >= 2);
                          const weekly = metrics && hasMultiUserDelta ? fmtDeltaWhole(metrics.changePct) : "-";
                          const daily =
                            row && hasMultiUserDelta
                              ? fmtDeltaWhole(live ? row.delta_vs_yesterday_pct : props.data.yesterday(row))
                              : "-";
                          const nowVal = metrics ? fmtUsdCompact(metrics.currentUsd) : "-";
                          return (
                            <button
                              key={`${provider}:${meta.tier}`}
                              type="button"
                              aria-pressed={selected}
                              onClick={() => selectTier(provider, meta.tier)}
                              className="qn-plan-row qn-plan-grid -mx-2.5 min-h-[38px] cursor-pointer rounded-[5px] px-2.5 text-[13px]"
                            >
                              <span
                                className="text-left leading-tight"
                                style={{ fontWeight: selected ? 500 : 400 }}
                              >
                                {shortTierLabel(meta.tier)}
                              </span>

                              <span
                                className="font-adapter-mono"
                                style={row ? undefined : { color: "var(--qn-ink-muted)" }}
                                aria-label={row ? `${daily} vs. yesterday` : "No data vs. yesterday"}
                              >
                                {daily}
                              </span>
                              <span
                                className="font-adapter-mono"
                                style={{ color: row ? deltaColor(row.alert_severity) : "var(--qn-ink-muted)" }}
                                aria-label={row ? `${weekly} vs. last week` : "No data vs. last week"}
                              >
                                {weekly}
                              </span>
                              <span
                                className="font-adapter-mono qn-plan-usd"
                                style={row ? undefined : { color: "var(--qn-ink-muted)" }}
                              >
                                {nowVal}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {request.status === "ready" && request.activity && (
              <section className="text-[13px]" aria-label="Reports received in the last 24 hours">
                <p className="mb-2 text-[var(--qn-ink-muted)]">Received in the last 24 hours</p>
                {PROVIDERS.map(provider => {
                  const row = request.activity?.find(entry => entry.provider === provider);
                  const reports = row ? row.received - row.quota_only : 0;
                  return (
                    <div className="flex min-h-7 items-baseline justify-between gap-2" key={provider}>
                      <span>{PROVIDER_META[provider].name}</span>
                      <span className="text-right tabular-nums">
                        {reports > 0 ? countLabel(reports, "report") : row?.quota_only ? "Quota only" : "No reports"}
                      </span>
                    </div>
                  );
                })}
              </section>
            )}

            <nav
              className="flex flex-col items-start gap-1 text-[13px]"
              aria-label="Resources"
              inert={request.status === "loading"}
            >
              <button
                type="button"
                aria-expanded={visiblePanel === "snapshots"}
                aria-controls={detailPanelId}
                onClick={() => togglePanel("snapshots")}
                className="qn-underlined-btn inline-flex min-h-[34px] cursor-pointer items-center border-0 bg-transparent p-0"
              >
                Daily totals
              </button>
              <button
                type="button"
                aria-expanded={visiblePanel === "method"}
                aria-controls={detailPanelId}
                onClick={() => togglePanel("method")}
                className="qn-underlined-btn inline-flex min-h-[34px] cursor-pointer items-center border-0 bg-transparent p-0"
              >
                Methodology
              </button>
              <a
                href="https://github.com/Microck/quotanerf"
                target="_blank"
                rel="noreferrer"
                className="qn-underlined-btn inline-flex min-h-[34px] items-center"
              >
                GitHub ↗
              </a>
            </nav>
          </aside>
        </div>
      </main>
    </div>
  );
}
