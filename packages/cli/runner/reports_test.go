package main

import "testing"

func TestCollectReportsMigratesPendingState(t *testing.T) {
	const start int64 = 1797343200000
	const minute = 60000
	c := Config{MachineID: "11111111-1111-4111-8111-111111111111"}
	q := Quota{Provider: "codex", TimestampMs: start, WindowType: "5h", UsedPercent: 10, DetectedPlanTier: "pro_100", ResetsAtIso: "2026-12-15T19:00:00Z"}
	turn := Turn{Provider: "codex", TimestampMs: start + minute, Model: "gpt-5.3-codex", ReasoningEffort: "high", CliVersion: "0.1.0", InputTokens: 30, CachedTokens: 8, CacheWriteTokens: 2, OutputTokens: 5, ReasoningTokens: 4, Turns: 1}
	s := State{Version: 1, PendingAnchors: []Quota{q}, PendingTurns: []Turn{turn}, PendingUploads: []Entry{{Key: "legacy"}}, Cursors: []Cursor{{Path: "sample", Offset: 120}}}
	fresh := turn
	fresh.TimestampMs += 2000
	recent := turn
	recent.TimestampMs = start + 5*minute
	s.collectReports(c, []Turn{fresh, recent}, nil, start+5*minute)
	if len(s.PendingReports) != 1 || len(s.PendingUploads) != 1 || s.PendingUploads[0].Key != "legacy" || s.Cursors[0].Offset != 120 || len(s.PendingTurns) != 1 || len(s.PendingAnchors) != 0 {
		t.Fatal("migration lost queue or cursor", s)
	}
	r := s.PendingReports[0].Payload
	if !r.valid() || !r.Restart || len(r.Readings) != 1 || len(r.Bins) != 1 {
		t.Fatal(r)
	}
	b := r.Bins[0]
	if b.InputTokens != 60 || b.CachedTokens != 16 || b.CacheWriteTokens != 4 || b.OutputTokens != 10 || b.ReasoningTokens != 8 || b.Turns != 2 {
		t.Fatal(b)
	}
	s.collectReports(c, nil, nil, start+8*minute)
	s.collectReports(c, nil, nil, start+10*minute)
	if len(s.PendingReports) != 2 || s.PendingReports[1].Payload.Restart || len(s.PendingReports[1].Payload.Bins) != 1 || len(s.PendingTurns) != 0 {
		t.Fatal(s)
	}
	r.Bins = append(r.Bins, b)
	if r.valid() {
		t.Fatal("duplicate bin accepted")
	}
}

func TestTaggedBinsStaySeparate(t *testing.T) {
	const tag = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	sample := Quota{Provider: "codex", TimestampMs: 1797343200000, WindowType: "5h", DetectedPlanTier: "pro_100", ResetsAtIso: "2026-12-15T19:00:00Z", AccountTag: tag}
	turn := Turn{TimestampMs: sample.TimestampMs, InputTokens: 100000, AccountTag: tag}
	other := turn
	other.AccountTag = ""
	reports, _, _ := buildReports("codex", "", "11111111-1111-4111-8111-111111111111", []Turn{turn, other}, []Quota{sample}, sample.TimestampMs+300000, true)
	if len(reports) != 2 || reports[0].Payload.AccountTag != "" || reports[1].Payload.AccountTag != tag || len(reports[1].Payload.Readings) != 1 || reports[1].Payload.Bins[0].InputTokens != 100000 {
		t.Fatal(reports)
	}
}
