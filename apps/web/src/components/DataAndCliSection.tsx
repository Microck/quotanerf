import { useState } from "react";
import {
  PROVIDERS,
  type MethodologyResponse,
  type SnapshotMetadata,
} from "@quotanerf/shared";
import { snapshotDownloadUrl } from "../api.ts";

interface DataAndCliSectionProps {
  readonly snapshots: ReadonlyArray<SnapshotMetadata>;
  readonly methodology: MethodologyResponse | null;
}

const CLI_STEPS = [
  { step: "1. Local setup (zero uploads)", cmd: "npx quotanerf init" },
  { step: "2. Inspect local burn rate offline", cmd: "quotanerf stats" },
  { step: "3. Audit exact outbound JSON", cmd: "quotanerf --dry-run" },
  { step: "4. Opt in via GitHub Sybil check", cmd: "quotanerf share enable" },
] as const;

export function DataAndCliSection({ snapshots, methodology }: DataAndCliSectionProps) {
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  const handleCopy = (cmd: string) => {
    void navigator.clipboard.writeText(cmd).then(() => {
      setCopiedCmd(cmd);
      setTimeout(() => {
        setCopiedCmd((curr) => (curr === cmd ? null : curr));
      }, 1500);
    });
  };

  return (
    <section id="data-cli" className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-12">
      <div className="surface-panel p-5 lg:col-span-5">
        <h2 className="text-base font-semibold tracking-tight">Local companion CLI</h2>
        <p className="mt-1.5 text-sm leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
          Runs offline by default with zero credential file access. Reads only numeric token counters
          and quota percentages on a 15-minute OS schedule (0 MB idle RAM).
        </p>

        <div className="mt-4 space-y-2.5">
          {CLI_STEPS.map((item) => (
            <div key={item.cmd}>
              <div className="mb-1 text-xs" style={{ color: "var(--ink-muted)" }}>
                {item.step}
              </div>
              <div
                className="flex items-center justify-between gap-2 rounded px-3 py-2 font-mono-num text-xs"
                style={{
                  backgroundColor: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                }}
              >
                <code>{item.cmd}</code>
                <button
                  type="button"
                  onClick={() => handleCopy(item.cmd)}
                  className="cursor-pointer rounded px-2 py-0.5 text-xs font-sans font-medium"
                  style={{
                    color: copiedCmd === item.cmd ? "var(--series-q25)" : "var(--ink-secondary)",
                    backgroundColor: "var(--bg-surface)",
                    border: "1px solid var(--border-hairline)",
                  }}
                >
                  {copiedCmd === item.cmd ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="surface-panel p-5 lg:col-span-7">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-semibold tracking-tight">Public daily snapshots and methodology</h2>
          {methodology !== null && (
            <span className="text-xs font-mono-num" style={{ color: "var(--ink-muted)" }}>
              Pricing table {methodology.pricing_version}
            </span>
          )}
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr
                className="border-b"
                style={{ borderColor: "var(--border-hairline)", color: "var(--ink-muted)" }}
              >
                <th className="py-2 font-medium">Date (UTC)</th>
                <th className="py-2 text-right font-medium">Bursts</th>
                <th className="py-2 text-right font-medium">Canary</th>
                <th className="py-2 text-right font-medium">Export</th>
              </tr>
            </thead>
            <tbody className="font-mono-num">
              {snapshots.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-4 font-sans" style={{ color: "var(--ink-secondary)" }}>
                    No nightly R2 snapshots published yet.
                  </td>
                </tr>
              ) : (
                snapshots.slice(0, 7).map((snap) => (
                  <tr
                    key={snap.date_utc}
                    className="border-b"
                    style={{ borderColor: "var(--border-hairline)" }}
                  >
                    <td className="py-2">{snap.date_utc}</td>
                    <td className="py-2 text-right">{snap.burst_count.toLocaleString()}</td>
                    <td className="py-2 text-right">{snap.canary_count.toLocaleString()}</td>
                    <td className="py-2 text-right space-x-3">
                      <a
                        href={snapshotDownloadUrl(snap.json_key)}
                        className="underline"
                        style={{ color: "var(--series-q25)" }}
                      >
                        JSON
                      </a>
                      <a
                        href={snapshotDownloadUrl(snap.csv_key)}
                        className="underline"
                        style={{ color: "var(--series-q25)" }}
                      >
                        CSV
                      </a>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {methodology !== null && (
          <div
            className="mt-5 border-t pt-4 text-xs"
            style={{ borderColor: "var(--border-hairline)", color: "var(--ink-secondary)" }}
          >
            <div className="font-mono-num" style={{ color: "var(--ink-primary)" }}>
              {methodology.estimator.model}
            </div>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
              {PROVIDERS.map((p) => methodology.reference_workloads[p]).map((w) => (
                <div
                  key={w.provider}
                  className="rounded p-2.5"
                  style={{ backgroundColor: "var(--bg-subtle)" }}
                >
                  <div className="font-medium" style={{ color: "var(--ink-primary)" }}>
                    <span className="capitalize">{w.provider}</span>{" "}
                    <span className="font-mono-num text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                      {w.referenceModel}
                    </span>
                  </div>
                  <div className="mt-1 font-mono-num">
                    {Math.round(w.inputTokens / 1000)}k in, {Math.round(w.cachedTokens / 1000)}k cached,{" "}
                    {Math.round(w.outputTokens / 1000)}k out, {Math.round(w.reasoningTokens / 1000)}k reason
                  </div>
                  <div className="mt-0.5 font-mono-num" style={{ color: "var(--ink-muted)" }}>
                    Frozen basket ${w.frozenUsd.toFixed(2)}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
