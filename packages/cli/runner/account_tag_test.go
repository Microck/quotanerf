package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The TypeScript collector checks the same file in cli.test.ts.
func TestAccountTagMatchesSharedFixture(t *testing.T) {
	var fixture struct {
		Tags []struct {
			Name        string   `json:"name"`
			Provider    string   `json:"provider"`
			WeeklyReset string   `json:"weekly_reset"`
			Identifier  []string `json:"identifier"`
			Tag         string   `json:"tag"`
		} `json:"tags"`
		Claude []struct {
			Name        string       `json:"name"`
			Status      claudeStatus `json:"status"`
			WeeklyReset string       `json:"weekly_reset"`
			Tag         string       `json:"tag"`
		} `json:"claude"`
	}
	if err := readJSON("../test/account-tag.json", &fixture); err != nil || len(fixture.Tags) == 0 || len(fixture.Claude) == 0 {
		t.Fatal(err)
	}
	for _, c := range fixture.Tags {
		if got := accountTag(c.Provider, c.WeeklyReset, c.Identifier); got != c.Tag {
			t.Errorf("%s: got %q, want %q", c.Name, got, c.Tag)
		}
	}
	for _, c := range fixture.Claude {
		samples := []Quota{
			{Provider: "claude", WindowType: "5h", ResetsAtIso: "2026-12-15T19:00:00Z"},
			{Provider: "claude", WindowType: "7d", ResetsAtIso: c.WeeklyReset},
		}
		c.Status.tagSamples(samples)
		if samples[0].AccountTag != c.Tag || samples[1].AccountTag != c.Tag {
			t.Errorf("claude %s: got %q/%q, want %q", c.Name, samples[0].AccountTag, samples[1].AccountTag, c.Tag)
		}
	}
}

func TestClaudeTeamMembersGetDifferentTags(t *testing.T) {
	reset := "2026-12-22T09:00:00Z"
	org := "00000000-0000-4000-8000-0000000007ea"
	a := accountTag("claude", reset, claudeAccountIdentifier("team", org, "a@example.com"))
	b := accountTag("claude", reset, claudeAccountIdentifier("team", org, "b@example.com"))
	solo := accountTag("claude", reset, claudeAccountIdentifier("max", org, "a@example.com"))
	if a == "" || b == "" || a == b || solo == a || solo != accountTag("claude", reset, claudeAccountIdentifier("max", org, "b@example.com")) {
		t.Fatalf("team %q %q, individual %q", a, b, solo)
	}
}

func codexTagEvent(minute int, used float64) string {
	return fmt.Sprintf(`{"timestamp":"2026-12-15T14:%02d:00Z","type":"event_msg","payload":{"type":"token_count",`+
		`"info":{"last_token_usage":{"input_tokens":1000,"output_tokens":10}},"rate_limits":{"plan_type":"plus",`+
		`"primary":{"used_percent":%g,"window_minutes":300,"resets_at":1797361200},`+
		`"secondary":{"used_percent":3,"window_minutes":10080,"resets_at":1797960000}}}}`+"\n", minute, used)
}

func codexSessionMeta(user string) string {
	return `{"timestamp":"2026-12-15T14:00:00Z","type":"session_meta","payload":{"cli_version":"0.173.0","creator_user_id":"` + user + `"}}` + "\n"
}

func TestCodexAccountTagSurvivesResumedScans(t *testing.T) {
	t.Setenv("PATH", "")
	p := emptyTestPaths(t.TempDir())
	dir := filepath.Join(p.CodexSessionsDir, "2026", "12", "15")
	mustWriteFile(t, filepath.Join(dir, "rollout-a.jsonl"), codexSessionMeta("user-Sample0000Example")+codexTagEvent(1, 10))
	mustWriteFile(t, filepath.Join(dir, "rollout-b.jsonl"), codexSessionMeta("user-Other0000Example")+codexTagEvent(1, 10))
	mustWriteFile(t, filepath.Join(dir, "rollout-c.jsonl"), `{"type":"session_meta","payload":{"cli_version":"0.173.0"}}`+"\n"+codexTagEvent(1, 10))

	// Both windows use the weekly reset, not the 5h one.
	weekly := accountTag("codex", unixSecondsToIsoUtc(1797960000), []string{"user-Sample0000Example"})
	state := &State{Version: 1}
	_, quotas, _, err := scan(p, state)
	if err != nil || len(quotas) != 6 {
		t.Fatalf("scan: %v %d", err, len(quotas))
	}
	tags := map[string]int{}
	for _, q := range quotas {
		tags[q.AccountTag]++
	}
	// a and b differ, and c has no user ID.
	if len(tags) != 3 || tags[weekly] != 2 || tags[""] != 2 {
		t.Fatalf("tags: %v", tags)
	}

	f, err := os.OpenFile(filepath.Join(dir, "rollout-a.jsonl"), os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	f.WriteString(codexTagEvent(9, 14))
	// A turn without rate_limits on the resumed scan must still carry the active weekly tag.
	f.WriteString(`{"timestamp":"2026-12-15T14:10:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":500,"output_tokens":50}}}}` + "\n")
	f.Close()
	resumedTurns, resumed, _, err := scan(p, state)
	if err != nil || len(resumed) != 2 || resumed[0].AccountTag != weekly || resumed[1].AccountTag != weekly {
		t.Fatalf("resumed scan lost the tag: %v %+v", err, resumed)
	}
	if len(resumedTurns) != 2 || resumedTurns[0].AccountTag != weekly || resumedTurns[1].AccountTag != weekly {
		t.Fatalf("resumed rate_limits-free turn lost the tag: %+v", resumedTurns)
	}

	state.collectReports(Config{MachineID: "a1b2c3d4-e5f6-4789-abcd-ef0123456789"}, nil, append(quotas[:2], resumed...), 1900000000000)
	var tagged int
	for _, entry := range state.PendingReports {
		if !entry.Payload.valid() {
			t.Fatalf("invalid report: %+v", entry.Payload)
		}
		if entry.Payload.AccountTag == weekly {
			tagged++
		}
	}
	if tagged != 1 {
		t.Fatalf("expected one tagged 5h report, got %+v", state.PendingReports)
	}
	encoded, _ := json.Marshal(state)
	if strings.Contains(string(encoded), "Sample0000") || strings.Contains(string(encoded), "Other0000") {
		t.Fatal("state stores a raw user ID")
	}
}

func TestIntervalAccountTag(t *testing.T) {
	a, b := strings.Repeat("a", 64), strings.Repeat("b", 64)
	for _, c := range []struct{ start, end, want string }{
		{a, a, a}, {"", a, a}, {a, "", a}, {a, b, ""}, {"", "", ""},
	} {
		if got := intervalAccountTag(Quota{AccountTag: c.start}, Quota{AccountTag: c.end}); got != c.want {
			t.Errorf("%q %q: %q", c.start, c.end, got)
		}
	}
	r := Report{SchemaVersion: 1, Model: "gpt-5", CliVersion: "unknown", MachineID: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
		Provider: "codex", PlanTier: "plus_20", ReasoningEffort: "unknown", WindowType: "5h",
		StartTs: "2026-12-15T14:00:00Z", EndTs: "2026-12-15T14:10:00Z", WindowResetsAtBucket: "2026-12-15T19:00:00Z",
		BucketUtc: "2026-12-15T14:00:00Z", DeltaPct: 3, AccountTag: "dev@example.com"}
	if r.valid() {
		t.Fatal("accepted a non-hex account tag")
	}
	r.AccountTag = a
	if !r.valid() {
		t.Fatal("rejected a valid account tag")
	}
}
