import { useState } from "react";
import type { ModelCostDay } from "@quotanerf/shared";

const pct = (v: number) => Number(v.toPrecision(3)) + "%";
const usd = (v: number | null) => {
  if (v === null || !Number.isFinite(v)) return "—";
  if (v >= 100) return "$" + Math.round(v).toLocaleString("en-US");
  return "$" + Number(v.toPrecision(3));
};

export function ModelCosts({ days }: { days: readonly ModelCostDay[] }) {
  const [selected, setSelected] = useState("");
  const latest = days.at(-1);
  if (!latest) return <p className="py-3 text-sm">Waiting for five contributors on a complete UTC day (updated hourly).</p>;
  const cells = new Map<string, { day: string; cost: ModelCostDay["costs"][number] }[]>();
  for (const { day, costs } of days)
    for (const cost of costs) {
      const key = cost.model + " / " + cost.token;
      const series = cells.get(key) ?? [];
      series.push({ day, cost });
      cells.set(key, series);
    }
  const active = cells.has(selected) ? selected : cells.keys().next().value;
  const series = active ? cells.get(active)! : [];
  const max = Math.max(0, ...series.map((p) => p.cost.high));
  const pricedLatest = latest.costs.filter(
    (c): c is ModelCostDay["costs"][number] & { implied_window_usd: number } =>
      !c.weak && c.implied_window_usd !== null && c.implied_window_usd > 0,
  );
  const byValue = [...pricedLatest].sort((a, b) => a.implied_window_usd - b.implied_window_usd);
  const lowestValue = byValue[0];
  const highestValue = byValue.at(-1);
  const valueSpread =
    lowestValue && highestValue && lowestValue !== highestValue
      ? highestValue.implied_window_usd / lowestValue.implied_window_usd
      : null;

  return (
    <section className="my-4 text-[13px]">
      <h3 className="font-semibold">Model costs · experimental</h3>
      <p>
        Share of this window per 1M tokens and implied API value per full window (100%). Select a row for daily
        estimates and uncertainty ranges. * Weak evidence.
      </p>
      {cells.size > 0 && (
        <div className="overflow-x-auto">
          <table className="my-2 w-full text-left tabular-nums">
            <thead>
              <tr>
                <th>Model / token</th>
                <th>Last UTC day</th>
                <th>Cost</th>
                <th>Range</th>
                <th>API $ / 100%</th>
              </tr>
            </thead>
            <tbody>
              {[...cells].map(([key, points]) => {
                const { day, cost } = points.at(-1)!;
                return (
                  <tr key={key} className={key === active ? "bg-current/5" : ""}>
                    <th scope="row">
                      <button
                        type="button"
                        className="cursor-pointer py-1 text-left underline"
                        aria-pressed={key === active}
                        onClick={() => setSelected(key)}
                      >
                        {key}
                      </button>
                    </th>
                    <td>{day}</td>
                    <td>
                      {pct(cost.pct_per_1m)}
                      {cost.weak && "*"}
                    </td>
                    <td>
                      {pct(cost.low)}–{pct(cost.high)}
                    </td>
                    <td>
                      {usd(cost.implied_window_usd)}
                      {cost.weak && cost.implied_window_usd !== null && "*"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {valueSpread !== null && valueSpread >= 1.15 && lowestValue && highestValue && (
            <p className="mt-1">
              Relative subsidy on {latest.day}: {highestValue.model} / {highestValue.token} (
              {usd(highestValue.implied_window_usd)}) delivers {valueSpread.toFixed(1)}x more API value per full window
              than {lowestValue.model} / {lowestValue.token} ({usd(lowestValue.implied_window_usd)}).
            </p>
          )}
          <h4 className="mt-3 font-semibold">{active} · daily cost</h4>
          <div className="max-h-64 overflow-auto">
            <table className="my-2 w-full text-left tabular-nums">
              <thead>
                <tr>
                  <th>UTC</th>
                  <th>Cost</th>
                  <th>Range</th>
                  <th>API $ / 100%</th>
                  <th>0 – {pct(max)}</th>
                </tr>
              </thead>
              <tbody>
                {series.map(({ day, cost }) => (
                  <tr key={day}>
                    <td>{day}</td>
                    <td>
                      {pct(cost.pct_per_1m)}
                      {cost.weak && "*"}
                    </td>
                    <td>
                      {pct(cost.low)}–{pct(cost.high)}
                    </td>
                    <td>
                      {usd(cost.implied_window_usd)}
                      {cost.weak && cost.implied_window_usd !== null && "*"}
                    </td>
                    <td className="w-1/4">
                      <div className="relative h-3 bg-current/5">
                        <span
                          className="absolute h-full bg-current/25"
                          style={{
                            left: (max > 0 ? (100 * cost.low) / max : 0) + "%",
                            width: (max > 0 ? (100 * (cost.high - cost.low)) / max : 0) + "%",
                          }}
                        />
                        <span
                          className="absolute h-full border-l-2"
                          style={{ left: (max > 0 ? (100 * cost.pct_per_1m) / max : 0) + "%" }}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {!cells.size && <p>No model and token type reached five contributors.</p>}
      <p className="mt-2">
        {latest.day} · Installation effect IQR {latest.effect_iqr_pct.toFixed(1)} pp
      </p>
      {latest.changes && (
        <p>
          Daily change vs prior week by contributor (below −20%, −20 to 0%, 0 to 20%, 20 to 50%, ≥50%) ·{" "}
          {latest.changes.histogram.join(" / ")}
        </p>
      )}
      {latest.shadow_alerts.map((a) => (
        <p key={a.cell ?? a.kind}>
          Shadow signal · {a.cell ?? "Partial rollout"} +{pct(a.rise_pct)}
          {a.kind === "partial" &&
            latest.changes &&
            " for " + pct(100 * latest.changes.shifted_share) + " of matched contributors"}
        </p>
      ))}
    </section>
  );
}
