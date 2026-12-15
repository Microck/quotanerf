import type { BetaWeights } from "@quotanerf/shared";

interface WeightsPanelProps {
  readonly current: BetaWeights | null;
  readonly baseline: BetaWeights | null;
}

interface WeightRow {
  readonly label: string;
  readonly currentPctPer1M: number;
  readonly baselinePctPer1M: number | null;
  readonly tokensPer1Pct: number;
}

function formatCompactTokens(tokens: number): string {
  if (tokens <= 0) return "-";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

function formatWeightDelta(current: number, base: number | null): string {
  if (base === null || base <= 1e-6) return "-";
  const delta = ((current - base) / base) * 100;
  const sign = delta > 0 ? "+" : "";
  return `${sign}${delta.toFixed(0)}%`;
}

export function WeightsPanel({ current, baseline }: WeightsPanelProps) {
  if (current === null) {
    return (
      <div className="py-8 text-sm" style={{ color: "var(--ink-secondary)" }}>
        Waiting for sufficient bursts to estimate per-category quota weights.
      </div>
    );
  }

  const rows: ReadonlyArray<WeightRow> = [
    {
      label: "Input (uncached)",
      currentPctPer1M: current.pct_per_1m_input,
      baselinePctPer1M: baseline?.pct_per_1m_input ?? null,
      tokensPer1Pct: current.tokens_per_1pct_input,
    },
    {
      label: "Cached input",
      currentPctPer1M: current.pct_per_1m_cached,
      baselinePctPer1M: baseline?.pct_per_1m_cached ?? null,
      tokensPer1Pct: current.tokens_per_1pct_cached,
    },
    {
      label: "Cache write",
      currentPctPer1M: current.pct_per_1m_cache_write,
      baselinePctPer1M: baseline?.pct_per_1m_cache_write ?? null,
      tokensPer1Pct: current.tokens_per_1pct_cache_write,
    },
    {
      label: "Output",
      currentPctPer1M: current.pct_per_1m_output,
      baselinePctPer1M: baseline?.pct_per_1m_output ?? null,
      tokensPer1Pct: current.tokens_per_1pct_output,
    },
    {
      label: "Reasoning",
      currentPctPer1M: current.pct_per_1m_reasoning,
      baselinePctPer1M: baseline?.pct_per_1m_reasoning ?? null,
      tokensPer1Pct: current.tokens_per_1pct_reasoning,
    },
  ];

  const cacheBase = baseline?.cache_discount_ratio ?? null;
  const cacheWeakened =
    cacheBase !== null && cacheBase > 0 && current.cache_discount_ratio > cacheBase * 1.15;

  return (
    <>
      <h2 className="mb-4 text-base font-semibold tracking-tight">Per-category quota weights</h2>

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr
              className="border-b"
              style={{ borderColor: "var(--border-hairline)", color: "var(--ink-muted)" }}
            >
              <th className="py-2 font-medium">Category</th>
              <th className="py-2 text-right font-medium">% / 1M tok</th>
              <th className="py-2 text-right font-medium">Tok / 1%</th>
              <th className="py-2 text-right font-medium">vs 7d</th>
            </tr>
          </thead>
          <tbody className="font-mono-num">
            {rows.map((row) => {
              const deltaText = formatWeightDelta(row.currentPctPer1M, row.baselinePctPer1M);
              const isHeavier =
                row.baselinePctPer1M !== null &&
                row.baselinePctPer1M > 0 &&
                row.currentPctPer1M > row.baselinePctPer1M * 1.12;
              return (
                <tr
                  key={row.label}
                  className="border-b"
                  style={{ borderColor: "var(--border-hairline)" }}
                >
                  <td className="py-2.5 font-sans" style={{ color: "var(--ink-primary)" }}>
                    {row.label}
                  </td>
                  <td className="py-2.5 text-right">{row.currentPctPer1M.toFixed(2)}%</td>
                  <td className="py-2.5 text-right" style={{ color: "var(--ink-secondary)" }}>
                    {formatCompactTokens(row.tokensPer1Pct)}
                  </td>
                  <td
                    className="py-2.5 text-right"
                    style={{ color: isHeavier ? "var(--series-canary)" : "var(--ink-secondary)" }}
                  >
                    {deltaText}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div
        className="mt-4 grid grid-cols-2 gap-3 pt-3 text-xs border-t"
        style={{ borderColor: "var(--border-hairline)" }}
      >
        <div>
          <div style={{ color: "var(--ink-muted)" }}>Cache weight ratio</div>
          <div
            className="mt-0.5 text-sm font-mono-num font-medium"
            style={{ color: cacheWeakened ? "var(--series-canary)" : "var(--ink-primary)" }}
          >
            {current.cache_discount_ratio.toFixed(2)}x
            {cacheBase !== null && (
              <span className="ml-1.5 text-xs font-normal" style={{ color: "var(--ink-muted)" }}>
                (7d {cacheBase.toFixed(2)}x)
              </span>
            )}
          </div>
        </div>
        <div>
          <div style={{ color: "var(--ink-muted)" }}>Reasoning multiplier</div>
          <div className="mt-0.5 text-sm font-mono-num font-medium">
            {current.reasoning_multiplier.toFixed(2)}x
            {baseline !== null && (
              <span className="ml-1.5 text-xs font-normal" style={{ color: "var(--ink-muted)" }}>
                (7d {baseline.reasoning_multiplier.toFixed(2)}x)
              </span>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
