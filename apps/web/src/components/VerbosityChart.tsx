import { useMemo } from "react";
import type { VerbosityPoint } from "@quotanerf/shared";

interface VerbosityChartProps {
  readonly verbosity: ReadonlyArray<VerbosityPoint>;
}

const WIDTH = 920;
const HEIGHT = 180;
const PAD_L = 54;
const PAD_R = 128;
const PAD_T = 16;
const PAD_B = 28;

function formatUtcMonthDay(tsMs: number): string {
  const dt = new Date(tsMs);
  const month = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const day = String(dt.getUTCDate()).padStart(2, "0");
  return `${month}-${day}`;
}

export function VerbosityChart({ verbosity }: VerbosityChartProps) {
  const computed = useMemo(() => {
    if (verbosity.length === 0) return null;

    // Collapse multiple model/effort entries into burst-weighted daily means of slice medians.
    const byDay = new Map<string, { outSum: number; reasonSum: number; count: number }>();
    for (const row of verbosity) {
      const prev = byDay.get(row.day_utc);
      if (prev !== undefined) {
        prev.outSum += row.median_output_per_turn * row.burst_count;
        prev.reasonSum += row.median_reasoning_per_turn * row.burst_count;
        prev.count += row.burst_count;
      } else {
        byDay.set(row.day_utc, {
          outSum: row.median_output_per_turn * row.burst_count,
          reasonSum: row.median_reasoning_per_turn * row.burst_count,
          count: row.burst_count,
        });
      }
    }

    const days = [...byDay.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([day, agg]) => ({
        day,
        tsMs: Date.parse(`${day}T00:00:00Z`),
        output: Math.round(agg.outSum / Math.max(1, agg.count)),
        reasoning: Math.round(agg.reasonSum / Math.max(1, agg.count)),
      }));

    let maxVal = 100;
    let minTs = Number.POSITIVE_INFINITY;
    let maxTs = Number.NEGATIVE_INFINITY;
    for (const d of days) {
      if (d.output > maxVal) maxVal = d.output;
      if (d.reasoning > maxVal) maxVal = d.reasoning;
      if (d.tsMs < minTs) minTs = d.tsMs;
      if (d.tsMs > maxTs) maxTs = d.tsMs;
    }

    const plotW = WIDTH - PAD_L - PAD_R;
    const plotH = HEIGHT - PAD_T - PAD_B;
    const spanMs = maxTs - minTs;
    const xForTs = (tsMs: number) =>
      spanMs <= 0 ? PAD_L + plotW / 2 : PAD_L + ((tsMs - minTs) / spanMs) * plotW;
    const yFor = (v: number) => PAD_T + (1 - v / (maxVal * 1.15)) * plotH;

    const outPath = days
      .map((d, i) => `${i === 0 ? "M" : "L"}${xForTs(d.tsMs).toFixed(1)},${yFor(d.output).toFixed(1)}`)
      .join(" ");
    const reasonPath = days
      .map((d, i) => `${i === 0 ? "M" : "L"}${xForTs(d.tsMs).toFixed(1)},${yFor(d.reasoning).toFixed(1)}`)
      .join(" ");

    const xTicks: Array<{ readonly key: string; readonly x: number; readonly label: string }> = [];
    if (spanMs <= 0 || days.length <= 7) {
      for (const d of days) {
        xTicks.push({ key: d.day, x: xForTs(d.tsMs), label: d.day.slice(5) });
      }
    } else {
      const tickCount = 5;
      for (let i = 0; i <= tickCount; i++) {
        const tsMs = minTs + (spanMs * i) / tickCount;
        xTicks.push({ key: String(tsMs), x: xForTs(tsMs), label: formatUtcMonthDay(tsMs) });
      }
    }

    return {
      days,
      maxVal,
      xForTs,
      yFor,
      outPath,
      reasonPath,
      xTicks,
      latest: days[days.length - 1],
      recentRows: [...verbosity].reverse().slice(0, 6),
    };
  }, [verbosity]);

  if (computed === null) {
    return null;
  }

  const { days, maxVal, xForTs, yFor, outPath, reasonPath, xTicks, latest, recentRows } = computed;

  return (
    <>
      <h2 className="mb-3 text-base font-semibold tracking-tight">Output and reasoning tokens per turn</h2>

      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="w-full h-auto"
        role="img"
        aria-label="Median output and reasoning tokens per turn over time"
      >
        {[0, 0.5, 1].map((frac) => {
          const val = Math.round(maxVal * 1.15 * frac);
          const y = yFor(val);
          return (
            <g key={frac}>
              <line
                x1={PAD_L}
                x2={WIDTH - PAD_R}
                y1={y}
                y2={y}
                stroke="var(--border-hairline)"
                strokeWidth={1}
              />
              <text
                x={PAD_L - 8}
                y={y + 4}
                textAnchor="end"
                fontSize={10.5}
                fontFamily="var(--font-mono)"
                fill="var(--ink-muted)"
              >
                {val}
              </text>
            </g>
          );
        })}

        {days.length >= 2 ? (
          <>
            <path d={outPath} fill="none" stroke="var(--series-q25)" strokeWidth={1.9} />
            <path
              d={reasonPath}
              fill="none"
              stroke="var(--series-canary)"
              strokeWidth={1.7}
              strokeDasharray="4 3"
            />
          </>
        ) : (
          latest !== undefined && (
            <>
              <circle cx={xForTs(latest.tsMs)} cy={yFor(latest.output)} r={3.2} fill="var(--series-q25)" />
              <circle cx={xForTs(latest.tsMs)} cy={yFor(latest.reasoning)} r={3.2} fill="var(--series-canary)" />
            </>
          )
        )}

        {xTicks.map((tick) => (
          <text
            key={tick.key}
            x={tick.x}
            y={HEIGHT - 8}
            textAnchor="middle"
            fontSize={10}
            fontFamily="var(--font-mono)"
            fill="var(--ink-muted)"
          >
            {tick.label}
          </text>
        ))}

        {latest !== undefined && (
          <>
            <text
              x={WIDTH - PAD_R + 10}
              y={yFor(latest.output) + 4}
              fontSize={11}
              fontFamily="var(--font-mono)"
              fill="var(--series-q25)"
            >
              Output {latest.output}/t
            </text>
            <text
              x={WIDTH - PAD_R + 10}
              y={Math.max(yFor(latest.output) + 18, yFor(latest.reasoning) + 4)}
              fontSize={11}
              fontFamily="var(--font-mono)"
              fill="var(--series-canary)"
            >
              Reason {latest.reasoning}/t
            </text>
          </>
        )}
      </svg>

      <div className="mt-4 overflow-x-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr
              className="border-b"
              style={{ borderColor: "var(--border-hairline)", color: "var(--ink-muted)" }}
            >
              <th className="py-1.5 font-medium">Day (UTC)</th>
              <th className="py-1.5 font-medium">Model</th>
              <th className="py-1.5 font-medium">Effort</th>
              <th className="py-1.5 font-medium">CLI</th>
              <th className="py-1.5 text-right font-medium">Output / turn</th>
              <th className="py-1.5 text-right font-medium">Reasoning / turn</th>
              <th className="py-1.5 text-right font-medium">Bursts</th>
            </tr>
          </thead>
          <tbody className="font-mono-num">
            {recentRows.map((row) => (
              <tr
                key={`${row.day_utc}-${row.model}-${row.reasoning_effort}-${row.cli_version}`}
                className="border-b"
                style={{ borderColor: "var(--border-hairline)" }}
              >
                <td className="py-1.5">{row.day_utc}</td>
                <td className="py-1.5">{row.model}</td>
                <td className="py-1.5">{row.reasoning_effort}</td>
                <td className="py-1.5" style={{ color: "var(--ink-secondary)" }}>{row.cli_version}</td>
                <td className="py-1.5 text-right">{row.median_output_per_turn.toLocaleString()}</td>
                <td className="py-1.5 text-right">{row.median_reasoning_per_turn.toLocaleString()}</td>
                <td className="py-1.5 text-right" style={{ color: "var(--ink-secondary)" }}>{row.burst_count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
