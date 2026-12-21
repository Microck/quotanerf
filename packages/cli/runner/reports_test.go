package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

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
	const start int64 = 1797343200000
	const minute = 60000
	sample := Quota{Provider: "codex", TimestampMs: start, WindowType: "5h", DetectedPlanTier: "pro_100", ResetsAtIso: "2026-12-15T19:00:00Z", AccountTag: tag}
	turn := Turn{Provider: "codex", TimestampMs: start, Model: "gpt-5.3-codex", ReasoningEffort: "high", CliVersion: "0.1.0", InputTokens: 100000, Turns: 1, AccountTag: tag}
	other := turn
	other.AccountTag = ""
	reports, _, _, _ := buildReports("codex", "", "11111111-1111-4111-8111-111111111111", []Turn{turn, other}, []Quota{sample}, start+300000, true, nil)
	if len(reports) != 2 || reports[0].Payload.AccountTag != "" || reports[1].Payload.AccountTag != tag || len(reports[1].Payload.Readings) != 1 || reports[1].Payload.Bins[0].InputTokens != 100000 {
		t.Fatal(reports)
	}

	// State-level check: tagged reports never mark V2Streams, isolate emitted_bins per tag,
	// and non-Codex turns without simultaneous readings inherit ActiveAccountTags.
	c := Config{MachineID: "11111111-1111-4111-8111-111111111111"}
	s := State{Version: 1}
	claudeQ := Quota{Provider: "claude", TimestampMs: start, WindowType: "7d", UsedPercent: 12, DetectedPlanTier: "claude_max_200", ResetsAtIso: "2026-12-22T17:20:00Z", AccountTag: tag}
	claudeT1 := Turn{Provider: "claude", TimestampMs: start + minute + 5000, Model: "claude-sonnet-4-6", ReasoningEffort: "high", CliVersion: "0.1.0", InputTokens: 1000, Turns: 1}
	claudeT2 := Turn{Provider: "claude", TimestampMs: start + minute + 35000, Model: "claude-sonnet-4-6", ReasoningEffort: "high", CliVersion: "0.1.0", InputTokens: 2500, Turns: 1}
	s.collectReports(c, []Turn{claudeT1}, []Quota{claudeQ}, start+10*minute)
	if len(s.V2Streams) != 0 || len(s.PendingReports) != 1 || s.PendingReports[0].Payload.AccountTag != tag || s.PendingReports[0].Payload.Restart {
		t.Fatalf("unexpected tagged claude state: streams=%v reports=%+v", s.V2Streams, s.PendingReports)
	}
	// Late turn in same minute with no quota reading inherits tag and carries cumulative bin total.
	s.collectReports(c, []Turn{claudeT2}, nil, start+12*minute)
	if len(s.PendingReports) != 2 || s.PendingReports[1].Payload.AccountTag != tag || s.PendingReports[1].Payload.Bins[0].InputTokens != 3500 {
		t.Fatalf("expected active-tag carryover and cumulative bin: %+v", s.PendingReports)
	}
	// Subsequent untagged reading clears ActiveAccountTags, gets Restart: true, and isolates bins.
	untaggedQ := Quota{Provider: "claude", TimestampMs: start + 20*minute, WindowType: "5h", UsedPercent: 15, DetectedPlanTier: "claude_max_200", ResetsAtIso: "2026-12-15T19:00:00Z"}
	untaggedT := Turn{Provider: "claude", TimestampMs: start + minute + 45000, Model: "claude-sonnet-4-6", ReasoningEffort: "high", CliVersion: "0.1.0", InputTokens: 400, Turns: 1}
	s.collectReports(c, []Turn{untaggedT}, []Quota{untaggedQ}, start+25*minute)
	if len(s.PendingReports) != 3 || s.PendingReports[2].Payload.AccountTag != "" || !s.PendingReports[2].Payload.Restart || s.PendingReports[2].Payload.Bins[0].InputTokens != 400 {
		t.Fatalf("expected isolated untagged report with restart: %+v", s.PendingReports[2])
	}
	if !slices.Contains(s.V2Streams, "claude") {
		t.Fatalf("expected untagged report to register claude in V2Streams: %v", s.V2Streams)
	}
}

func TestCumulativeLateTurnCarryoverAndBounds(t *testing.T) {
	const start int64 = 1797343200000
	const minute = 60000
	c := Config{MachineID: "11111111-1111-4111-8111-111111111111"}
	q := Quota{Provider: "codex", TimestampMs: start, WindowType: "5h", UsedPercent: 10, DetectedPlanTier: "pro_100", ResetsAtIso: "2026-12-15T19:00:00Z"}
	t1 := Turn{Provider: "codex", TimestampMs: start + minute + 5000, Model: "gpt-5.3-codex", ReasoningEffort: "high", CliVersion: "0.1.0", InputTokens: 1000, OutputTokens: 100, Turns: 1}
	t2 := Turn{Provider: "codex", TimestampMs: start + minute + 40000, Model: "gpt-5.3-codex", ReasoningEffort: "high", CliVersion: "0.1.0", InputTokens: 2500, OutputTokens: 200, Turns: 1}

	s := State{Version: 1}
	s.collectReports(c, []Turn{t1}, []Quota{q}, start+10*minute)
	if len(s.PendingReports) != 1 || s.PendingReports[0].Payload.Bins[0].InputTokens != 1000 {
		t.Fatalf("unexpected first report: %+v", s.PendingReports)
	}
	s.collectReports(c, []Turn{t2}, nil, start+12*minute)
	if len(s.PendingReports) != 2 {
		t.Fatalf("expected 2 reports, got %d", len(s.PendingReports))
	}
	b := s.PendingReports[1].Payload.Bins[0]
	if b.InputTokens != 3500 || b.OutputTokens != 300 || b.Turns != 2 {
		t.Fatalf("expected cumulative bin total, got %+v", b)
	}
	// Age-out clears expired carryover bins.
	s.collectReports(c, nil, nil, start+12*minute+maxEmittedBinAgeMs+minute)
	if len(s.EmittedBins) != 0 {
		t.Fatalf("expected emitted bins to expire, got %d", len(s.EmittedBins))
	}
}

func TestSharedLimitsBatchSplittingAndMixed32Plus8HTTP500(t *testing.T) {
	const start int64 = 1797343200000
	const minute = 60000
	machine := "11111111-1111-4111-8111-111111111111"
	key := "302e020100300506032b6570042204200101010101010101010101010101010101010101010101010101010101010101"

	// Report splitting respects maxReportReadings=100 and maxReportBins=500.
	var quotas []Quota
	for i := range 145 {
		quotas = append(quotas, Quota{
			Provider: "codex", TimestampMs: start + int64(i)*minute, WindowType: "5h",
			UsedPercent: float64(10 + i%50), DetectedPlanTier: "pro_100", ResetsAtIso: "2026-12-15T19:00:00Z",
		})
	}
	var turns []Turn
	for i := range 560 {
		turns = append(turns, Turn{
			Provider: "codex", TimestampMs: start + int64(i)*minute + 10000, Model: "gpt-5.3-codex",
			ReasoningEffort: "high", CliVersion: "0.1.0", InputTokens: 500, OutputTokens: 50, Turns: 1,
		})
	}
	built, _, _, _ := buildReports("codex", "", machine, turns, quotas, start+700*minute, false, nil)
	if len(built) < 2 {
		t.Fatalf("expected split reports, got %d", len(built))
	}
	for _, entry := range built {
		if !entry.Payload.valid() || len(entry.Payload.Readings) > maxReportReadings || len(entry.Payload.Bins) > maxReportBins {
			t.Fatalf("report violated shared limits: readings=%d bins=%d", len(entry.Payload.Readings), len(entry.Payload.Bins))
		}
	}

	// Deliver splits by <=100 readings across a batch (two 60-reading v2 reports -> 2 batches).
	dir := t.TempDir()
	statePath := filepath.Join(dir, "state.json")
	logPath := filepath.Join(dir, "sent-log.jsonl")
	r60, _, _, _ := buildReports("codex", "", machine, nil, quotas[:60], start+200*minute, true, nil)
	s := State{Version: 1, PendingReports: []EntryV2{r60[0], r60[0]}}
	var batchSizes []int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Bursts []json.RawMessage }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			return
		}
		batchSizes = append(batchSizes, len(body.Bursts))
		outcomes := make([]map[string]any, len(body.Bursts))
		for i := range body.Bursts {
			outcomes[i] = map[string]any{"index": i, "status": "accepted"}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"accepted": len(body.Bursts), "diagnostics": 0, "excluded": 0, "outcomes": outcomes,
		})
	}))
	defer server.Close()
	if err := s.deliver(server.URL, key, statePath, logPath); err != nil {
		t.Fatal(err)
	}
	if len(batchSizes) != 2 || batchSizes[0] != 1 || batchSizes[1] != 1 {
		t.Fatalf("expected 2 batches of 1 for 60+60 readings, got %v", batchSizes)
	}

	// 38 v1 + 2 v2 = 40 entries -> 32 + 8 mixed with HTTP 500 retry on second batch.
	v1Base := Report{
		SchemaVersion: 1, Provider: "codex", PlanTier: "pro_200", Model: "gpt-5.3-codex",
		ReasoningEffort: "high", CliVersion: "0.1.0", WindowType: "5h",
		WindowResetsAtBucket: "2026-12-15T19:00:00Z", BucketUtc: "2026-12-15T14:00:00Z",
		StartTs: "2026-12-15T14:00:00Z", EndTs: "2026-12-15T14:05:00Z", MachineID: machine,
		DeltaPct: 5, DeltaInputTokens: 1000, Turns: 1,
	}
	var uploads []Entry
	for i := range 38 {
		uploads = append(uploads, Entry{Key: fmt.Sprintf("v1:%d", i), Payload: v1Base})
	}
	rSmall, _, _, _ := buildReports("codex", "", machine, nil, quotas[:2], start+200*minute, true, nil)
	mixed := State{Version: 1, PendingUploads: uploads, PendingReports: []EntryV2{rSmall[0], rSmall[0]}}
	mixedSizes := []int{}
	failSecond := true
	server2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Bursts []json.RawMessage }
		_ = json.NewDecoder(r.Body).Decode(&body)
		if failSecond && len(mixedSizes) == 1 {
			failSecond = false
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		mixedSizes = append(mixedSizes, len(body.Bursts))
		outcomes := make([]map[string]any, len(body.Bursts))
		for i := range body.Bursts {
			outcomes[i] = map[string]any{"index": i, "status": "accepted"}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"accepted": len(body.Bursts), "diagnostics": 0, "excluded": 0, "outcomes": outcomes,
		})
	}))
	defer server2.Close()
	if err := mixed.deliver(server2.URL, key, statePath, logPath); err == nil {
		t.Fatal("expected HTTP 500 error on second batch")
	}
	if len(mixedSizes) != 1 || mixedSizes[0] != 32 || len(mixed.PendingUploads) != 6 || len(mixed.PendingReports) != 2 {
		t.Fatalf("unexpected state after partial delivery: sizes=%v v1=%d v2=%d", mixedSizes, len(mixed.PendingUploads), len(mixed.PendingReports))
	}
	if err := mixed.deliver(server2.URL, key, statePath, logPath); err != nil {
		t.Fatal(err)
	}
	if len(mixedSizes) != 2 || mixedSizes[0] != 32 || mixedSizes[1] != 8 || len(mixed.PendingUploads) != 0 || len(mixed.PendingReports) != 0 {
		t.Fatalf("unexpected state after retry: sizes=%v v1=%d v2=%d", mixedSizes, len(mixed.PendingUploads), len(mixed.PendingReports))
	}
}

func TestBoundedPendingQueueAndPausedShare(t *testing.T) {
	const start int64 = 1797343200000
	const minute = 60000
	machine := "11111111-1111-4111-8111-111111111111"
	plan := "pro_100"
	s := State{Version: 1, V2Streams: []string{"codex"}, PendingUploads: []Entry{{Key: "v1"}}}
	for i := range maxPendingQueueSize + 5 {
		r := ReportV2{
			SchemaVersion: 2, Provider: "codex", MachineID: machine,
			Readings: []Reading{{Ts: formatUtcIsoMs(start + int64(i)*minute), WindowType: "5h", UsedPct: 10, ResetsAt: "2026-12-15T19:00:00Z", PlanTier: &plan}},
			Bins:     []Bin{},
		}
		s.PendingReports = append(s.PendingReports, EntryV2{Key: reportKey(r), Payload: r})
	}
	s.boundPendingQueues()
	if len(s.PendingUploads) != 0 || len(s.PendingReports) != maxPendingQueueSize || !s.PendingReports[0].Payload.Restart {
		t.Fatalf("unexpected bounded queue: v1=%d v2=%d restart=%v", len(s.PendingUploads), len(s.PendingReports), s.PendingReports[0].Payload.Restart)
	}

	// SharePaused clears pending queues and skips queuing paused activity.
	dir := t.TempDir()
	confDir := filepath.Join(dir, "conf")
	dataDir := filepath.Join(dir, "data")
	_ = os.MkdirAll(confDir, 0700)
	_ = os.MkdirAll(dataDir, 0700)
	if err := saveJSON(filepath.Join(dataDir, "state.json"), &s); err != nil {
		t.Fatal(err)
	}
	cfg := Config{Version: 1, MachineID: machine, SharingEnabled: false, SharePaused: true}
	if err := collectUsage(confDir, dataDir, Paths{HomeDir: dir}, cfg); err != nil {
		t.Fatal(err)
	}
	var after State
	if err := readJSON(filepath.Join(dataDir, "state.json"), &after); err != nil {
		t.Fatal(err)
	}
	if len(after.PendingUploads) != 0 || len(after.PendingReports) != 0 || len(after.V2Streams) != 0 {
		t.Fatalf("paused collectUsage retained queued data: %+v", after)
	}

	// Past 500 bins before the first reading, Restart must sit on the first reading-bearing chunk.
	var manyTurns []Turn
	for i := range maxReportBins + 5 {
		ms := start + int64(i)*minute
		manyTurns = append(manyTurns, Turn{
			Provider: "codex", TimestampMs: ms, TimestampIso: formatUtcIsoMs(ms),
			Model: "gpt-5.3-codex", ReasoningEffort: "medium", CliVersion: "0.173.0",
			InputTokens: 1000, OutputTokens: 100, Turns: 1,
		})
	}
	readingMs := start + int64(maxReportBins+10)*minute
	chunks, _, _, _ := buildReports(
		"codex", "pro_200", machine, manyTurns,
		[]Quota{{Provider: "codex", DetectedPlanTier: "pro_200", TimestampMs: readingMs, TimestampIso: formatUtcIsoMs(readingMs), WindowType: "5h", UsedPercent: 10, ResetsAtIso: formatUtcIsoMs(readingMs + 5*60*minute), CliVersion: "0.173.0"}},
		readingMs+10*minute, false, nil,
	)
	if len(chunks) < 2 || len(chunks[0].Payload.Readings) != 0 || chunks[0].Payload.Restart || len(chunks[1].Payload.Readings) != 1 || !chunks[1].Payload.Restart {
		t.Fatalf("unexpected restart placement across >500-bin split: %+v", chunks)
	}
}
