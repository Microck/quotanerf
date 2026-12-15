import { Option, Schema } from "effect";
import {
  DashboardSummaryResponse,
  HeatmapResponse,
  MethodologyResponse,
  SnapshotMetadata,
  TimeseriesResponse,
  type PlanTier,
  type Provider,
  type TimeRange,
  type WindowType,
} from "@quotanerf/shared";

const SnapshotsListResponse = Schema.Struct({
  snapshots: Schema.Array(SnapshotMetadata),
});

const SummaryJsonCodec = Schema.fromJsonString(DashboardSummaryResponse);
const TimeseriesJsonCodec = Schema.fromJsonString(TimeseriesResponse);
const HeatmapJsonCodec = Schema.fromJsonString(HeatmapResponse);
const SnapshotsJsonCodec = Schema.fromJsonString(SnapshotsListResponse);
const MethodologyJsonCodec = Schema.fromJsonString(MethodologyResponse);

const API_BASE = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/+$/, "");

async function fetchDecoded<T>(
  path: string,
  codec: Schema.Codec<T, string, never, never>,
  signal: AbortSignal,
): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { accept: "application/json" },
    signal,
  });
  if (!res.ok) {
    throw new Error(`Request to ${path} failed with HTTP ${res.status}`);
  }
  const text = await res.text();
  const decoded = Schema.decodeUnknownOption(codec)(text);
  if (Option.isNone(decoded)) {
    throw new Error(`Invalid payload received from ${path}`);
  }
  return decoded.value;
}

export function fetchDashboardSummary(signal: AbortSignal): Promise<DashboardSummaryResponse> {
  return fetchDecoded("/api/v1/dashboard/summary", SummaryJsonCodec, signal);
}

export function fetchTimeseries(
  params: {
    readonly provider: Provider;
    readonly planTier: PlanTier;
    readonly windowType: WindowType;
    readonly range: TimeRange;
  },
  signal: AbortSignal,
): Promise<TimeseriesResponse> {
  const qs = new URLSearchParams({
    provider: params.provider,
    plan_tier: params.planTier,
    window_type: params.windowType,
    range: params.range,
  });
  return fetchDecoded(`/api/v1/dashboard/timeseries?${qs.toString()}`, TimeseriesJsonCodec, signal);
}

export function fetchHeatmap(
  params: {
    readonly provider: Provider;
    readonly planTier: PlanTier;
    readonly windowType: WindowType;
  },
  signal: AbortSignal,
): Promise<HeatmapResponse> {
  const qs = new URLSearchParams({
    provider: params.provider,
    plan_tier: params.planTier,
    window_type: params.windowType,
  });
  return fetchDecoded(`/api/v1/dashboard/heatmap?${qs.toString()}`, HeatmapJsonCodec, signal);
}

export function fetchSnapshots(signal: AbortSignal): Promise<ReadonlyArray<SnapshotMetadata>> {
  return fetchDecoded("/api/v1/snapshots", SnapshotsJsonCodec, signal).then((r) => r.snapshots);
}

export function fetchMethodology(signal: AbortSignal): Promise<MethodologyResponse> {
  return fetchDecoded("/api/v1/methodology?v=1", MethodologyJsonCodec, signal);
}

export function snapshotDownloadUrl(key: string): string {
  const filename = key.replace(/^snapshots\//, "");
  return `${API_BASE}/api/v1/snapshots/${filename}`;
}
