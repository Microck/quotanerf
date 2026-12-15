import { useMemo, useState } from "react";
import type { HeatmapCell, HeatmapResponse } from "@quotanerf/shared";

interface PeakHeatmapProps {
  readonly heatmap: HeatmapResponse | null;
  readonly hasError?: boolean;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const CELL_W = 22;
const CELL_H = 22;
const GAP = 3;
const LEFT_LABEL = 38;
const TOP_LABEL = 22;

function cellFillForRatio(value: number | null, medianUsd: number | null): string {
  if (value === null || medianUsd === null || medianUsd <= 0) {
    return "url(#missing-hatch)";
  }
  const pct = ((value - medianUsd) / medianUsd) * 100;
  if (pct <= -12) return "color-mix(in oklch, var(--heat-low) 88%, var(--bg-surface))";
  if (pct <= -5) return "color-mix(in oklch, var(--heat-low) 46%, var(--heat-mid))";
  if (pct < 5) return "var(--heat-mid)";
  if (pct < 12) return "color-mix(in oklch, var(--heat-high) 42%, var(--heat-mid))";
  return "color-mix(in oklch, var(--heat-high) 82%, var(--bg-surface))";
}

export function PeakHeatmap({ heatmap, hasError = false }: PeakHeatmapProps) {
  const [selected, setSelected] = useState<HeatmapCell | null>(null);

  const renderedCells = useMemo(() => {
    if (heatmap === null) return [];
    return heatmap.cells.map((cell) => ({
      cell,
      x: LEFT_LABEL + cell.utc_hour * (CELL_W + GAP),
      y: TOP_LABEL + cell.day_of_week * (CELL_H + GAP),
      fill: cellFillForRatio(cell.implied_usd, heatmap.median_usd),
    }));
  }, [heatmap]);

  if (heatmap === null) {
    return (
      <div className="py-10 text-sm" style={{ color: "var(--ink-secondary)" }}>
        {hasError ? "Unable to load UTC hour matrix for this slice." : "Loading UTC hour matrix..."}
      </div>
    );
  }

  const width = LEFT_LABEL + 24 * (CELL_W + GAP) + 8;
  const height = TOP_LABEL + 7 * (CELL_H + GAP) + 8;

  return (
    <>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold tracking-tight">Peak vs off-peak hours (UTC)</h2>
        <div className="flex flex-wrap gap-4 text-xs font-mono-num" style={{ color: "var(--ink-secondary)" }}>
          <span>
            Peak wkdy 13-20h:{" "}
            <strong style={{ color: "var(--ink-primary)" }}>
              {heatmap.peak_avg_usd !== null ? `$${heatmap.peak_avg_usd.toFixed(2)}` : "-"}
            </strong>
          </span>
          <span>
            Off-peak:{" "}
            <strong style={{ color: "var(--ink-primary)" }}>
              {heatmap.offpeak_avg_usd !== null ? `$${heatmap.offpeak_avg_usd.toFixed(2)}` : "-"}
            </strong>
          </span>
          {heatmap.peak_throttle_pct !== null && (
            <span
              style={{
                color: heatmap.peak_throttle_pct < -5 ? "var(--series-canary)" : "var(--series-q25)",
                fontWeight: 500,
              }}
            >
              {heatmap.peak_throttle_pct > 0 ? "+" : ""}
              {heatmap.peak_throttle_pct.toFixed(1)}% spread
            </span>
          )}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-auto"
        role="img"
        aria-label="Implied window value by UTC hour and day of week"
      >
        <defs>
          <pattern
            id="missing-hatch"
            width="6"
            height="6"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <rect width="6" height="6" fill="var(--bg-subtle)" />
            <line x1="0" y1="0" x2="0" y2="6" stroke="var(--border-hairline)" strokeWidth="1.5" />
          </pattern>
        </defs>

        {[0, 3, 6, 9, 12, 15, 18, 21].map((hour) => (
          <text
            key={hour}
            x={LEFT_LABEL + hour * (CELL_W + GAP) + CELL_W / 2}
            y={14}
            textAnchor="middle"
            fontSize={10}
            fontFamily="var(--font-mono)"
            fill="var(--ink-muted)"
          >
            {String(hour).padStart(2, "0")}
          </text>
        ))}

        {DAYS.map((dayName, dayIdx) => (
          <text
            key={dayName}
            x={LEFT_LABEL - 8}
            y={TOP_LABEL + dayIdx * (CELL_H + GAP) + CELL_H / 2 + 3.5}
            textAnchor="end"
            fontSize={10.5}
            fontFamily="var(--font-mono)"
            fill="var(--ink-muted)"
          >
            {dayName}
          </text>
        ))}

        {renderedCells.map(({ cell, x, y, fill }) => {
          const isFocused =
            selected?.day_of_week === cell.day_of_week && selected?.utc_hour === cell.utc_hour;

          return (
            <rect
              key={`${cell.day_of_week}-${cell.utc_hour}`}
              x={x}
              y={y}
              width={CELL_W}
              height={CELL_H}
              rx={3}
              fill={fill}
              stroke={isFocused ? "var(--ink-primary)" : "transparent"}
              strokeWidth={isFocused ? 1.5 : 0}
              onMouseEnter={() => setSelected(cell)}
              onMouseLeave={() => setSelected(null)}
            />
          );
        })}
      </svg>

      <div
        className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs font-mono-num"
        style={{ color: "var(--ink-secondary)" }}
      >
        {selected !== null ? (
          <span>
            {DAYS[selected.day_of_week]} {String(selected.utc_hour).padStart(2, "0")}:00 UTC:{" "}
            <strong style={{ color: "var(--ink-primary)" }}>
              {selected.implied_usd !== null ? `$${selected.implied_usd.toFixed(2)}` : "insufficient data"}
            </strong>{" "}
            ({selected.burst_count} bursts, {selected.unique_contributors} contributors)
          </span>
        ) : (
          <span>
            Median across observed hours: {heatmap.median_usd !== null ? `$${heatmap.median_usd.toFixed(2)}` : "-"}
          </span>
        )}
        <div className="flex items-center gap-2">
          <span>Throttled</span>
          <span className="inline-block h-2.5 w-2.5 rounded-xs" style={{ backgroundColor: "var(--heat-low)", border: "1px solid var(--border-hairline)" }} />
          <span className="inline-block h-2.5 w-2.5 rounded-xs" style={{ backgroundColor: "var(--heat-mid)", border: "1px solid var(--border-hairline)" }} />
          <span className="inline-block h-2.5 w-2.5 rounded-xs" style={{ backgroundColor: "var(--heat-high)", border: "1px solid var(--border-hairline)" }} />
          <span>Generous</span>
        </div>
      </div>
    </>
  );
}
