package main

import (
	"cmp"
	"slices"
	"sort"
	"time"
)

// Since schema v2, local data goes out as readings and bins (reports.go) and the
// server builds bursts. These v1 rules remain for CLIProxyAPI intervals.
// Keep them in sync with burst-builder.ts.
var providerPlans = map[string][]string{
	"codex":       {"plus_20", "pro_100", "pro_200", "pro_500"},
	"claude":      {"claude_pro_20", "claude_max_100", "claude_max_200", "claude_team_standard", "claude_team_premium"},
	"antigravity": {"google_ai_pro_20", "google_ai_ultra_100", "google_ai_ultra_200"},
}

func makeReport(c Config, tier string, a, b Quota, delta float64, turns []Turn) Report {
	reset, _ := time.Parse(time.RFC3339Nano, b.ResetsAtIso)
	r := Report{SchemaVersion: 1, MachineID: c.MachineID, Provider: b.Provider, WindowType: b.WindowType,
		PlanTier: tier,
		StartTs:  a.TimestampIso, EndTs: b.TimestampIso, DeltaPct: delta,
		WindowResetsAtBucket: reset.UTC().Truncate(time.Hour).Format(time.RFC3339),
		BucketUtc:            time.UnixMilli(b.TimestampMs).UTC().Truncate(time.Hour).Format(time.RFC3339),
		Model:                cmp.Or(b.Model, a.Model, "unknown"), CliVersion: cmp.Or(b.CliVersion, a.CliVersion, "unknown"), ReasoningEffort: "unknown",
		AccountTag: intervalAccountTag(a, b)}
	weights := map[string]int64{}
	best := int64(-1)
	for _, t := range turns {
		r.DeltaInputTokens += t.InputTokens
		r.DeltaCachedTokens += t.CachedTokens
		r.DeltaCacheWriteTokens += t.CacheWriteTokens
		r.DeltaOutputTokens += t.OutputTokens
		r.DeltaReasoningTokens += t.ReasoningTokens
		r.Turns += t.Turns
		weights[t.Model] += t.InputTokens + t.CachedTokens + t.CacheWriteTokens + t.OutputTokens + t.ReasoningTokens
		if weights[t.Model] > best {
			best = weights[t.Model]
			r.Model = t.Model
			r.CliVersion = t.CliVersion
			r.ReasoningEffort = t.ReasoningEffort
		}
	}
	if len(weights) > 1 {
		r.Model = "mixed"
	}
	return r
}

// Codex can round the same future reset to neighboring seconds.
func sameReset(a, b Quota) bool {
	if a.ResetsAtIso == b.ResetsAtIso {
		return true
	}
	if b.Provider != "codex" {
		return false
	}
	start, e1 := time.Parse(time.RFC3339Nano, a.ResetsAtIso)
	end, e2 := time.Parse(time.RFC3339Nano, b.ResetsAtIso)
	return e1 == nil && e2 == nil && start.UnixMilli() > b.TimestampMs && end.UnixMilli() > b.TimestampMs && start.Sub(end).Abs() <= time.Second
}

func (s *State) settle(c Config, fresh []Turn, readings []Quota) {
	turns := map[string][]Turn{}
	quotas := map[string][]Quota{}
	for _, t := range append(s.PendingTurns, fresh...) {
		turns[t.Provider] = append(turns[t.Provider], t)
	}
	if s.LastQuotaMs == nil {
		s.LastQuotaMs = make(map[string]int64)
	}
	for _, q := range append(s.PendingAnchors, readings...) {
		s.LastQuotaMs[q.Provider] = max(s.LastQuotaMs[q.Provider], q.TimestampMs)
		quotas[q.Provider] = append(quotas[q.Provider], q)
	}
	s.PendingTurns = []Turn{}
	s.PendingAnchors = []Quota{}
	seen := map[string]bool{}
	for _, key := range s.EmittedBurstKeys {
		seen[key] = true
	}
	for _, provider := range []string{"codex", "claude", "antigravity"} {
		ts, qs := turns[provider], quotas[provider]
		sort.SliceStable(ts, func(i, j int) bool { return ts[i].TimestampMs < ts[j].TimestampMs })
		sort.SliceStable(qs, func(i, j int) bool { return qs[i].TimestampMs < qs[j].TimestampMs })
		var latest, oldest int64
		if len(ts) > 0 {
			latest = ts[len(ts)-1].TimestampMs
		}
		for _, window := range []string{"5h", "7d"} {
			threshold := 2.0
			if window == "7d" && provider == "antigravity" {
				threshold = 1
			}
			var anchor Quota
			idx := 0
			for _, q := range qs {
				if q.WindowType != window {
					continue
				}
				override := c.PlanTiers[provider]
				tier := cmp.Or(override, q.DetectedPlanTier)
				const maxBurstSpanMs = 3 * 60 * 60 * 1000
				if !slices.Contains(providerPlans[provider], tier) || (override == "" && anchor.DetectedPlanTier != q.DetectedPlanTier) || anchor.Provider == "" || !sameReset(anchor, q) || q.TimestampMs-anchor.TimestampMs > maxBurstSpanMs || q.UsedPercent < anchor.UsedPercent || q.UsedPercent >= 100 {
					anchor = q
					continue
				}
				delta := clampRoundPercent(q.UsedPercent - anchor.UsedPercent)
				if delta < threshold {
					continue
				}
				for idx < len(ts) && ts[idx].TimestampMs <= anchor.TimestampMs {
					idx++
				}
				start := idx
				for idx < len(ts) && ts[idx].TimestampMs <= q.TimestampMs {
					idx++
				}
				key := provider + ":" + window + ":" + anchor.TimestampIso + ":" + q.TimestampIso
				if !seen[key] {
					s.PendingUploads = append(s.PendingUploads, Entry{key, makeReport(c, tier, anchor, q, delta, ts[start:idx])})
					s.EmittedBurstKeys = append(s.EmittedBurstKeys, key)
					seen[key] = true
				}
				anchor = q
			}
			if anchor.Provider != "" {
				s.PendingAnchors = append(s.PendingAnchors, anchor)
				latest = max(latest, anchor.TimestampMs)
				if oldest == 0 || anchor.TimestampMs < oldest {
					oldest = anchor.TimestampMs
				}
			}
		}
		// Preserve unresolved turns for both reset windows, up to 48 hours.
		cutoff := max(oldest, latest-(48*time.Hour).Milliseconds())
		for _, t := range ts {
			if t.TimestampMs > cutoff {
				s.PendingTurns = append(s.PendingTurns, t)
			}
		}
	}
	s.trim()
}

const maxPendingQueueSize = 1000

// boundPendingQueues caps the combined v1+v2 queue size. If v2 reports are dropped,
// the earliest remaining report for each affected provider restarts its server chain.
func (s *State) boundPendingQueues() {
	total := len(s.PendingUploads) + len(s.PendingReports)
	if total <= maxPendingQueueSize {
		return
	}
	excess := total - maxPendingQueueSize
	dropUploads := min(excess, len(s.PendingUploads))
	if dropUploads > 0 {
		s.PendingUploads = append([]Entry(nil), s.PendingUploads[dropUploads:]...)
	}
	dropReports := excess - dropUploads
	if dropReports <= 0 {
		return
	}
	droppedProviders := map[string]bool{}
	for _, entry := range s.PendingReports[:dropReports] {
		if entry.Payload.AccountTag == "" {
			droppedProviders[entry.Payload.Provider] = true
		}
	}
	s.PendingReports = append([]EntryV2(nil), s.PendingReports[dropReports:]...)
	s.markDroppedReportRestarts(droppedProviders)
}

func (s *State) markDroppedReportRestarts(droppedProviders map[string]bool) {
	if len(droppedProviders) == 0 {
		return
	}
	restarted := map[string]bool{}
	for i := range s.PendingReports {
		provider := s.PendingReports[i].Payload.Provider
		if s.PendingReports[i].Payload.AccountTag != "" || !droppedProviders[provider] || restarted[provider] || len(s.PendingReports[i].Payload.Readings) == 0 {
			continue
		}
		restarted[provider] = true
		if !s.PendingReports[i].Payload.Restart {
			s.PendingReports[i].Payload.Restart = true
			s.PendingReports[i].Key = reportKey(s.PendingReports[i].Payload)
		}
	}
	s.V2Streams = slices.DeleteFunc(s.V2Streams, func(p string) bool {
		return droppedProviders[p] && !restarted[p]
	})
}

// trim bounds the dedupe sets and pending queues without dropping keys of retained uploads.
func (s *State) trim() {
	s.boundPendingQueues()
	if len(s.ClaudeWatermarks) > 500 {
		s.ClaudeWatermarks = s.ClaudeWatermarks[len(s.ClaudeWatermarks)-500:]
	}
	if len(s.EmittedBurstKeys) > 2000 {
		s.EmittedBurstKeys = s.EmittedBurstKeys[len(s.EmittedBurstKeys)-2000:]
		retained := map[string]bool{}
		for _, key := range s.EmittedBurstKeys {
			retained[key] = true
		}
		for _, item := range s.PendingUploads {
			if !retained[item.Key] {
				s.EmittedBurstKeys = append(s.EmittedBurstKeys, item.Key)
			}
		}
	}
}
