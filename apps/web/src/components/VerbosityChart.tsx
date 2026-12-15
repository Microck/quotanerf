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
        output: Math.round(agg.outSum / Math.max(1, agg.count)),
        reasoning: Math.round(agg.reasonSum / Math.max(1, agg.count)),
      }));

    let maxVal = 100;
    for (const d of days) {
      if (d.output > maxVal) maxVal = d.output;
      if (d.reasoning > maxVal) maxVal = d.reasoning;
    }

    const plotW = WIDTH - PAD_L - PAD_R;
    const plotH = HEIGHT - PAD_T - PAD_B;
    const xFor = (i: number) =>
      days.length <= 1 ? PAD_L + plotW / 2 : PAD_L + (i / (days.length - 1)) * plotW;
    const yFor = (v: number) => PAD_T + (1 - v / (maxVal * 1.15)) * plotH;

    const outPath = days
      .map((d, i) => `${i === 0 ? "M" : "L"}${xFor(i).toFixed(1)},${yFor(d.output).toFixed(1)}`)
      .join(" ");
    const reasonPath = days
      .map((d, i) => `${i === 0 ? "M" : "L"}${xFor(i).toFixed(1)},${yFor(d.reasoning).toFixed(1)}`)
      .join(" ");

    return {
      days,
      maxVal,
      xFor,
      yFor,
      outPath,
      reasonPath,
      latest: days[days.length - 1],
      recentRows: [...verbosity].reverse().slice(0, 6),
    };
  }, [verbosity]);

  if (computed === null) {
    return null;
  }

  const { days, maxVal, xFor, yFor, outPath, reasonPath, latest, recentRows } = computed;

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

        {days.length >= 2 && (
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
        )}

        {days.map((d, i) => (
          <text
            key={d.day}
            x={xFor(i)}
            y={HEIGHT - 8}
            textAnchor="middle"
            fontSize={10}
            fontFamily="var(--font-mono)"
            fill="var(--ink-muted)"
          >
            {d.day.slice(5)}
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
