import { useMemo, useState } from "react";
import type { TimeseriesPoint } from "@quotanerf/shared";

interface ImpliedValueChartProps {
  readonly points: ReadonlyArray<TimeseriesPoint>;
  readonly baseline7dUsd: number | null;
  readonly isLoading?: boolean;
  readonly hasError?: boolean;
}

interface Coord {
  readonly x: number;
  readonly y: number;
}

interface TimeTick {
  readonly tsMs: number;
  readonly x: number;
  readonly label: string;
}

interface ChartScale {
  readonly minY: number;
  readonly maxY: number;
  readonly minTs: number;
  readonly maxTs: number;
  readonly xForTimestamp: (tsMs: number) => number;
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
  readonly timestamps: ReadonlyArray<number>;
  readonly q25Path: string;
  readonly q50Path: string;
  readonly canaryPath: string;
  readonly bandPath: string;
  readonly canaryCoords: ReadonlyArray<Coord>;
  readonly labels: ReadonlyArray<DirectLabel>;
  readonly xTicks: ReadonlyArray<TimeTick>;
}

const VIEW_WIDTH = 920;
const VIEW_HEIGHT = 320;
const PAD_LEFT = 54;
const PAD_RIGHT = 136;
const PAD_TOP = 18;
const PAD_BOTTOM = 34;
const TWO_DAYS_MS = 48 * 60 * 60 * 1000;

function formatShortUtc(iso: string): string {
  const dt = new Date(iso);
  const month = dt.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const day = dt.getUTCDate();
  const hour = String(dt.getUTCHours()).padStart(2, "0");
  return `${month} ${day} ${hour}:00`;
}

function formatAxisTick(tsMs: number, spanMs: number): string {
  const dt = new Date(tsMs);
  const month = dt.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const day = dt.getUTCDate();
  if (spanMs <= TWO_DAYS_MS) {
    const hour = String(dt.getUTCHours()).padStart(2, "0");
    return `${month} ${day} ${hour}h`;
  }
  return `${month} ${day}`;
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
  timestamps: ReadonlyArray<number>,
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

  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = Number.NEGATIVE_INFINITY;
  for (const ts of timestamps) {
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
  }
  if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) {
    minTs = 0;
    maxTs = 0;
  }

  const timeSpanMs = maxTs - minTs;
  const xForTimestamp = (tsMs: number) =>
    timeSpanMs <= 0 ? PAD_LEFT + plotW / 2 : PAD_LEFT + ((tsMs - minTs) / timeSpanMs) * plotW;
  const yForValue = (value: number) =>
    PAD_TOP + (1 - (value - minY) / Math.max(1, maxY - minY)) * plotH;

  const yTicks = [0, 1, 2, 3, 4].map((i) => minY + ((maxY - minY) * i) / 4);
  return { minY, maxY, minTs, maxTs, xForTimestamp, yForValue, yTicks };
}

function buildTimeTicks(scale: ChartScale): ReadonlyArray<TimeTick> {
  const spanMs = scale.maxTs - scale.minTs;
  if (spanMs <= 0) {
    return [
      {
        tsMs: scale.minTs,
        x: scale.xForTimestamp(scale.minTs),
        label: formatAxisTick(scale.minTs, 0),
      },
    ];
  }
  const tickCount = 5;
  const ticks: Array<TimeTick> = [];
  for (let i = 0; i <= tickCount; i++) {
    const tsMs = scale.minTs + (spanMs * i) / tickCount;
    ticks.push({
      tsMs,
      x: scale.xForTimestamp(tsMs),
      label: formatAxisTick(tsMs, spanMs),
    });
  }
  return ticks;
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

function findNearestTimestampIndex(timestamps: ReadonlyArray<number>, targetMs: number): number {
  let bestIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < timestamps.length; i++) {
    const ts = timestamps[i];
    if (ts === undefined) continue;
    const dist = Math.abs(ts - targetMs);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function computeChartGeometry(
  points: ReadonlyArray<TimeseriesPoint>,
  baseline7dUsd: number | null,
): ComputedChartGeometry {
  const timestamps = points.map((pt) => Date.parse(pt.bucket_utc));
  const scale = computeChartScale(points, timestamps, baseline7dUsd);
  const q25Coords: Array<Coord> = [];
  const q50Coords: Array<Coord> = [];
  const canaryCoords: Array<Coord> = [];
  const ciUpper: Array<Coord> = [];
  const ciLower: Array<Coord> = [];

  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    const ts = timestamps[i];
    if (pt === undefined || ts === undefined) continue;
    const x = scale.xForTimestamp(ts);
    if (pt.community_q25_usd !== null) q25Coords.push({ x, y: scale.yForValue(pt.community_q25_usd) });
    if (pt.community_q50_usd !== null) q50Coords.push({ x, y: scale.yForValue(pt.community_q50_usd) });
    if (pt.canary_usd !== null) canaryCoords.push({ x, y: scale.yForValue(pt.canary_usd) });
    if (pt.ci95_high_usd !== null && pt.ci95_low_usd !== null) {
      ciUpper.push({ x, y: scale.yForValue(pt.ci95_high_usd) });
      ciLower.push({ x, y: scale.yForValue(pt.ci95_low_usd) });
    }
  }

  return {
    scale,
    timestamps,
    q25Path: q25Coords.length >= 2 ? buildPolylinePath(q25Coords) : "",
    q50Path: q50Coords.length >= 2 ? buildPolylinePath(q50Coords) : "",
    canaryPath: canaryCoords.length >= 2 ? buildPolylinePath(canaryCoords) : "",
    bandPath: buildBandPath(ciUpper, ciLower),
    canaryCoords,
    labels: layoutDirectLabels(points, scale),
    xTicks: buildTimeTicks(scale),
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

export function ImpliedValueChart({
  points,
  baseline7dUsd,
  isLoading = false,
  hasError = false,
}: ImpliedValueChartProps) {
  const [hoveredBucketUtc, setHoveredBucketUtc] = useState<string | null>(null);
  const geom = useMemo(
    () => (points.length > 0 ? computeChartGeometry(points, baseline7dUsd) : null),
    [points, baseline7dUsd],
  );

  if (isLoading) {
    return (
      <div className="py-16 text-center text-sm" style={{ color: "var(--ink-secondary)" }}>
        Loading implied value series...
      </div>
    );
  }

  if (hasError && geom === null) {
    return (
      <div className="py-16 text-center text-sm" style={{ color: "var(--ink-secondary)" }}>
        Unable to load implied value series for this slice.
      </div>
    );
  }

  if (geom === null) {
    return (
      <div className="py-16 text-center text-sm" style={{ color: "var(--ink-secondary)" }}>
        No settled quota bursts recorded in this window yet.
      </div>
    );
  }

  const matchedHoverIdx =
    hoveredBucketUtc !== null ? points.findIndex((p) => p.bucket_utc === hoveredBucketUtc) : -1;
  const isHovering = matchedHoverIdx >= 0;
  const activeIdx = isHovering ? matchedHoverIdx : points.length - 1;
  const activePoint = points[activeIdx];
  const activeTs = geom.timestamps[activeIdx];

  const handlePointerMove = (evt: React.PointerEvent<SVGSVGElement>) => {
    const rect = evt.currentTarget.getBoundingClientRect();
    const relX = ((evt.clientX - rect.left) / rect.width) * VIEW_WIDTH;
    const plotW = VIEW_WIDTH - PAD_LEFT - PAD_RIGHT;
    const norm = Math.min(1, Math.max(0, (relX - PAD_LEFT) / plotW));
    const targetMs = geom.scale.minTs + norm * (geom.scale.maxTs - geom.scale.minTs);
    const nearestIdx = findNearestTimestampIndex(geom.timestamps, targetMs);
    const nearestPoint = points[nearestIdx];
    if (nearestPoint !== undefined) {
      setHoveredBucketUtc(nearestPoint.bucket_utc);
    }
  };

  const handleKeyDown = (evt: React.KeyboardEvent<SVGSVGElement>) => {
    if (evt.key === "ArrowLeft") {
      evt.preventDefault();
      const prev = points[Math.max(0, activeIdx - 1)];
      if (prev !== undefined) setHoveredBucketUtc(prev.bucket_utc);
    } else if (evt.key === "ArrowRight") {
      evt.preventDefault();
      const next = points[Math.min(points.length - 1, activeIdx + 1)];
      if (next !== undefined) setHoveredBucketUtc(next.bucket_utc);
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
        onPointerLeave={() => setHoveredBucketUtc(null)}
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

        {isHovering && activePoint !== undefined && activeTs !== undefined && (
          <g>
            <line
              x1={geom.scale.xForTimestamp(activeTs)}
              x2={geom.scale.xForTimestamp(activeTs)}
              y1={PAD_TOP}
              y2={VIEW_HEIGHT - PAD_BOTTOM}
              stroke="var(--border-strong)"
              strokeWidth={1}
            />
            {activePoint.community_q25_usd !== null && (
              <circle
                cx={geom.scale.xForTimestamp(activeTs)}
                cy={geom.scale.yForValue(activePoint.community_q25_usd)}
                r={4}
                fill="var(--series-q25)"
              />
            )}
            {activePoint.canary_usd !== null && (
              <circle
                cx={geom.scale.xForTimestamp(activeTs)}
                cy={geom.scale.yForValue(activePoint.canary_usd)}
                r={4.2}
                fill="var(--series-canary)"
              />
            )}
          </g>
        )}

        {geom.xTicks.map((tick) => (
          <text
            key={tick.tsMs}
            x={tick.x}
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
