import { useMemo, useState } from "react";
import type { TimeseriesPoint } from "@quotanerf/shared";

interface ImpliedValueChartProps {
  readonly points: ReadonlyArray<TimeseriesPoint>;
  readonly baseline7dUsd: number | null;
}

interface Coord {
  readonly x: number;
  readonly y: number;
}

interface ChartScale {
  readonly minY: number;
  readonly maxY: number;
  readonly xForIndex: (index: number) => number;
  readonly yForValue: (value: number) => number;
  readonly yTicks: ReadonlyArray<number>;
}

interface DirectLabel {
  readonly id: string;
  readonly text: string;
  readonly color: string;
  readonly rawY: number;
  y: number;
}

interface ComputedChartGeometry {
  readonly scale: ChartScale;
  readonly q25Path: string;
  readonly q50Path: string;
  readonly canaryPath: string;
  readonly bandPath: string;
  readonly canaryCoords: ReadonlyArray<Coord>;
  readonly labels: ReadonlyArray<DirectLabel>;
  readonly xTicks: ReadonlyArray<{ readonly index: number; readonly label: string }>;
}

const VIEW_WIDTH = 920;
const VIEW_HEIGHT = 320;
const PAD_LEFT = 54;
const PAD_RIGHT = 136;
const PAD_TOP = 18;
const PAD_BOTTOM = 34;

function formatShortUtc(iso: string): string {
  const dt = new Date(iso);
  const month = dt.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const day = dt.getUTCDate();
  const hour = String(dt.getUTCHours()).padStart(2, "0");
  return `${month} ${day} ${hour}:00`;
}

function formatDayTick(iso: string): string {
  const dt = new Date(iso);
  const month = dt.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  return `${month} ${dt.getUTCDate()}`;
}

function buildPolylinePath(coords: ReadonlyArray<Coord>): string {
  return coords
    .map((pt, idx) => `${idx === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
    .join(" ");
}

function buildBandPath(upper: ReadonlyArray<Coord>, lower: ReadonlyArray<Coord>): string {
  if (upper.length < 2 || upper.length !== lower.length) return "";
  const fwd = buildPolylinePath(upper);
  const rev = [...lower]
    .reverse()
    .map((pt) => `L${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
    .join(" ");
  return `${fwd} ${rev} Z`;
}

function computeChartScale(
  points: ReadonlyArray<TimeseriesPoint>,
  baseline7dUsd: number | null,
): ChartScale {
  let rawMin = Number.POSITIVE_INFINITY;
  let rawMax = Number.NEGATIVE_INFINITY;
  const include = (v: number | null) => {
    if (v === null) return;
    if (v < rawMin) rawMin = v;
    if (v > rawMax) rawMax = v;
  };
  for (const p of points) {
    include(p.canary_usd);
    include(p.community_q25_usd);
    include(p.community_q50_usd);
    include(p.ci95_low_usd);
    include(p.ci95_high_usd);
  }
  include(baseline7dUsd);

  if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax)) {
    rawMin = 0;
    rawMax = 50;
  }
  const span = Math.max(2, rawMax - rawMin);
  const minY = Math.max(0, Math.floor((rawMin - span * 0.14) / 2) * 2);
  const maxY = Math.ceil((rawMax + span * 0.14) / 2) * 2;
  const plotW = VIEW_WIDTH - PAD_LEFT - PAD_RIGHT;
  const plotH = VIEW_HEIGHT - PAD_TOP - PAD_BOTTOM;

  const xForIndex = (index: number) =>
    points.length <= 1 ? PAD_LEFT + plotW / 2 : PAD_LEFT + (index / (points.length - 1)) * plotW;
  const yForValue = (value: number) =>
    PAD_TOP + (1 - (value - minY) / Math.max(1, maxY - minY)) * plotH;

  const yTicks = [0, 1, 2, 3, 4].map((i) => minY + ((maxY - minY) * i) / 4);
  return { minY, maxY, xForIndex, yForValue, yTicks };
}

function layoutDirectLabels(
  points: ReadonlyArray<TimeseriesPoint>,
  scale: ChartScale,
): ReadonlyArray<DirectLabel> {
  let canary: number | null = null;
  let q25: number | null = null;
  let q50: number | null = null;

  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i];
    if (p === undefined) continue;
    if (canary === null && p.canary_usd !== null) canary = p.canary_usd;
    if (q25 === null && p.community_q25_usd !== null) q25 = p.community_q25_usd;
    if (q50 === null && p.community_q50_usd !== null) q50 = p.community_q50_usd;
    if (canary !== null && q25 !== null && q50 !== null) break;
  }

  const candidates: Array<Omit<DirectLabel, "y">> = [];
  if (canary !== null) {
    candidates.push({
      id: "canary",
      text: `Canary $${canary.toFixed(2)}`,
      color: "var(--series-canary)",
      rawY: scale.yForValue(canary),
    });
  }
  if (q25 !== null) {
    candidates.push({
      id: "q25",
      text: `Q25 $${q25.toFixed(2)}`,
      color: "var(--series-q25)",
      rawY: scale.yForValue(q25),
    });
  }
  if (q50 !== null) {
    candidates.push({
      id: "q50",
      text: `Q50 $${q50.toFixed(2)}`,
      color: "var(--series-q50)",
      rawY: scale.yForValue(q50),
    });
  }

  const placed = candidates.sort((a, b) => a.rawY - b.rawY).map((item) => ({ ...item, y: item.rawY }));
  for (let i = 1; i < placed.length; i++) {
    const prev = placed[i - 1];
    const curr = placed[i];
    if (prev !== undefined && curr !== undefined && curr.y - prev.y < 15) {
      curr.y = prev.y + 15;
    }
  }
  return placed;
}

function computeChartGeometry(
  points: ReadonlyArray<TimeseriesPoint>,
  baseline7dUsd: number | null,
): ComputedChartGeometry {
  const scale = computeChartScale(points, baseline7dUsd);
  const q25Coords: Array<Coord> = [];
  const q50Coords: Array<Coord> = [];
  const canaryCoords: Array<Coord> = [];
  const ciUpper: Array<Coord> = [];
  const ciLower: Array<Coord> = [];

  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (pt === undefined) continue;
    const x = scale.xForIndex(i);
    if (pt.community_q25_usd !== null) q25Coords.push({ x, y: scale.yForValue(pt.community_q25_usd) });
    if (pt.community_q50_usd !== null) q50Coords.push({ x, y: scale.yForValue(pt.community_q50_usd) });
    if (pt.canary_usd !== null) canaryCoords.push({ x, y: scale.yForValue(pt.canary_usd) });
    if (pt.ci95_high_usd !== null && pt.ci95_low_usd !== null) {
      ciUpper.push({ x, y: scale.yForValue(pt.ci95_high_usd) });
      ciLower.push({ x, y: scale.yForValue(pt.ci95_low_usd) });
    }
  }

  const step = Math.max(1, Math.floor(points.length / 6));
  const xTicks: Array<{ readonly index: number; readonly label: string }> = [];
  for (let i = 0; i < points.length; i += step) {
    const pt = points[i];
    if (pt !== undefined) xTicks.push({ index: i, label: formatDayTick(pt.bucket_utc) });
  }

  return {
    scale,
    q25Path: q25Coords.length >= 2 ? buildPolylinePath(q25Coords) : "",
    q50Path: q50Coords.length >= 2 ? buildPolylinePath(q50Coords) : "",
    canaryPath: canaryCoords.length >= 2 ? buildPolylinePath(canaryCoords) : "",
    bandPath: buildBandPath(ciUpper, ciLower),
    canaryCoords,
    labels: layoutDirectLabels(points, scale),
    xTicks,
  };
}

function ActiveReadoutBar({ point }: { readonly point: TimeseriesPoint }) {
  return (
    <div
      className="mb-3 flex flex-wrap items-baseline gap-x-5 gap-y-1 text-xs font-mono-num"
      style={{ color: "var(--ink-secondary)" }}
    >
      <span style={{ color: "var(--ink-primary)", fontWeight: 500 }}>
        {formatShortUtc(point.bucket_utc)} UTC
      </span>
      <span style={{ color: "var(--series-canary)" }}>
        Canary {point.canary_usd !== null ? `$${point.canary_usd.toFixed(2)}` : "-"}
      </span>
      <span style={{ color: "var(--series-q25)" }}>
        Q25 {point.community_q25_usd !== null ? `$${point.community_q25_usd.toFixed(2)}` : "-"}
      </span>
      <span>
        Q50 {point.community_q50_usd !== null ? `$${point.community_q50_usd.toFixed(2)}` : "-"}
      </span>
      {point.ci95_low_usd !== null && point.ci95_high_usd !== null && (
        <span>
          95% CI ${point.ci95_low_usd.toFixed(2)}-${point.ci95_high_usd.toFixed(2)}
        </span>
      )}
      <span>
        {point.unique_contributors} contributors, {point.burst_count} bursts
      </span>
    </div>
  );
}

export function ImpliedValueChart({ points, baseline7dUsd }: ImpliedValueChartProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const geom = useMemo(
    () => (points.length > 0 ? computeChartGeometry(points, baseline7dUsd) : null),
    [points, baseline7dUsd],
  );

  if (geom === null) {
    return (
      <div className="py-16 text-center text-sm" style={{ color: "var(--ink-secondary)" }}>
        No settled quota bursts recorded in this window yet.
      </div>
    );
  }
  const activeIdx = hoverIdx ?? points.length - 1;
  const activePoint = points[activeIdx];

  const handlePointerMove = (evt: React.PointerEvent<SVGSVGElement>) => {
    const rect = evt.currentTarget.getBoundingClientRect();
    const relX = ((evt.clientX - rect.left) / rect.width) * VIEW_WIDTH;
    const plotW = VIEW_WIDTH - PAD_LEFT - PAD_RIGHT;
    const norm = Math.min(1, Math.max(0, (relX - PAD_LEFT) / plotW));
    setHoverIdx(Math.round(norm * Math.max(0, points.length - 1)));
  };

  const handleKeyDown = (evt: React.KeyboardEvent<SVGSVGElement>) => {
    if (evt.key === "ArrowLeft") {
      evt.preventDefault();
      setHoverIdx(Math.max(0, activeIdx - 1));
    } else if (evt.key === "ArrowRight") {
      evt.preventDefault();
      setHoverIdx(Math.min(points.length - 1, activeIdx + 1));
    }
  };

  return (
    <>
      {activePoint !== undefined && <ActiveReadoutBar point={activePoint} />}

      <svg
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        className="w-full h-auto select-none"
        role="img"
        aria-label="Standardized implied window value over time comparing Canary ground truth and community quantiles"
        tabIndex={0}
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setHoverIdx(null)}
        onKeyDown={handleKeyDown}
      >
        {geom.scale.yTicks.map((tick) => {
          const y = geom.scale.yForValue(tick);
          return (
            <g key={tick}>
              <line
                x1={PAD_LEFT}
                x2={VIEW_WIDTH - PAD_RIGHT}
                y1={y}
                y2={y}
                stroke="var(--border-hairline)"
                strokeWidth={1}
              />
              <text
                x={PAD_LEFT - 10}
                y={y + 4}
                textAnchor="end"
                fontSize={11}
                fontFamily="var(--font-mono)"
                fill="var(--ink-muted)"
              >
                ${tick.toFixed(0)}
              </text>
            </g>
          );
        })}

        {baseline7dUsd !== null && (
          <line
            x1={PAD_LEFT}
            x2={VIEW_WIDTH - PAD_RIGHT}
            y1={geom.scale.yForValue(baseline7dUsd)}
            y2={geom.scale.yForValue(baseline7dUsd)}
            stroke="var(--border-strong)"
            strokeWidth={1}
            strokeDasharray="2 4"
          />
        )}

        {geom.bandPath.length > 0 && (
          <path d={geom.bandPath} fill="var(--series-q25-band)" />
        )}

        {geom.q50Path.length > 0 && (
          <path
            d={geom.q50Path}
            fill="none"
            stroke="var(--series-q50)"
            strokeWidth={1.3}
            strokeDasharray="4 3"
          />
        )}

        {geom.q25Path.length > 0 && (
          <path
            d={geom.q25Path}
            fill="none"
            stroke="var(--series-q25)"
            strokeWidth={2}
            strokeLinejoin="round"
          />
        )}

        {geom.canaryPath.length > 0 && (
          <path
            d={geom.canaryPath}
            fill="none"
            stroke="var(--series-canary)"
            strokeWidth={2.25}
            strokeLinejoin="round"
          />
        )}

        {geom.canaryCoords.map((pt, idx) => (
          <circle
            key={idx}
            cx={pt.x}
            cy={pt.y}
            r={2.8}
            fill="var(--bg-surface)"
            stroke="var(--series-canary)"
            strokeWidth={1.6}
          />
        ))}

        {hoverIdx !== null && activePoint !== undefined && (
          <g>
            <line
              x1={geom.scale.xForIndex(hoverIdx)}
              x2={geom.scale.xForIndex(hoverIdx)}
              y1={PAD_TOP}
              y2={VIEW_HEIGHT - PAD_BOTTOM}
              stroke="var(--border-strong)"
              strokeWidth={1}
            />
            {activePoint.community_q25_usd !== null && (
              <circle
                cx={geom.scale.xForIndex(hoverIdx)}
                cy={geom.scale.yForValue(activePoint.community_q25_usd)}
                r={4}
                fill="var(--series-q25)"
              />
            )}
            {activePoint.canary_usd !== null && (
              <circle
                cx={geom.scale.xForIndex(hoverIdx)}
                cy={geom.scale.yForValue(activePoint.canary_usd)}
                r={4.2}
                fill="var(--series-canary)"
              />
            )}
          </g>
        )}

        {geom.xTicks.map((tick) => (
          <text
            key={tick.index}
            x={geom.scale.xForIndex(tick.index)}
            y={VIEW_HEIGHT - 10}
            textAnchor="middle"
            fontSize={11}
            fontFamily="var(--font-mono)"
            fill="var(--ink-muted)"
          >
            {tick.label}
          </text>
        ))}

        {geom.labels.map((label) => (
          <text
            key={label.id}
            x={VIEW_WIDTH - PAD_RIGHT + 10}
            y={label.y + 4}
            fontSize={11.5}
            fontWeight={500}
            fontFamily="var(--font-mono)"
            fill={label.color}
          >
            {label.text}
          </text>
        ))}
      </svg>
    </>
  );
}
