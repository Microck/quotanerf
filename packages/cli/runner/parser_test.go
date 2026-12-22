package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestClaudeUsageScreen(t *testing.T) {
	now := time.Date(2026, 12, 31, 23, 10, 0, 0, time.UTC)
	screen := `Current session
 20% left
 Resets 1:15am (UTC)
 Current week (all models)
 31% used
 Resets Jan 3, 5pm (UTC)
 Current week (Fable)
 99% used
 Resets Jan 3, 5pm (UTC)`
	got := parseClaudeUsage(screen, "claude_max_100", now)
	if len(got) != 2 || got[0].UsedPercent != 80 || got[1].UsedPercent != 31 || !strings.HasPrefix(got[0].ResetsAtIso, "2027-01-01T01:15") || !strings.HasPrefix(got[1].ResetsAtIso, "2027-01-03T17:00") {
		t.Fatal(got)
	}
	for _, bad := range []string{"Current session\n5% used", "Current session\n150% used\nResets 1am (UTC)", "Current week (Opus)\n4% used\nResets Jan 2, 1pm (UTC)", "Current week\n9% used\nResets Jan 2, 1pm (PST)"} {
		if len(parseClaudeUsage(bad, "claude_max_100", now)) != 0 {
			t.Fatal(bad)
		}
	}
}

func TestPrivateClaudeUsageDirectory(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "claude-usage")
	if err := createUsageDir(dir); err != nil {
		t.Fatal(err)
	}
	if !emptyProbeDir(dir) {
		real, err := filepath.EvalSymlinks(dir)
		t.Fatalf("new directory is not private: canonical=%t resolveErr=%v permissions=%t", real == dir, err, privateUsageDir(dir))
	}
	dialog := "Accessing workspace:\n" + dir + "\nQuick safety check: is this a project you created or one you trust?\n> No, exit\nYes, I trust this folder\nEnter to confirm · Esc to cancel"
	selected := strings.Replace(dialog, "> No, exit\nYes", "No, exit\n> Yes", 1)
	if trustKey(selected+"\nConfirm something else?", dir, true) != "" || trustKey(selected, strings.ToUpper(dir), true) != "" || trustKey(dialog, dir, false) != "\x1b[B" || trustKey(dialog, dir, true) != "" || trustKey(selected, dir, true) != "\r" || trustKey(selected, root, false) != "" || trustKey("Proceed? > Yes, I trust this folder", dir, false) != "" {
		t.Fatal("trust selection")
	}
	link := filepath.Join(root, "link")
	if os.Symlink(dir, link) == nil && emptyProbeDir(link) {
		t.Fatal("accepted link")
	}
	if err := os.WriteFile(filepath.Join(dir, "project"), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if emptyProbeDir(dir) {
		t.Fatal("accepted nonempty directory")
	}
}

func TestManagedAgyTranscripts(t *testing.T) {
	t.Setenv("PATH", "")
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p := emptyTestPaths(home)
	p.HomeDir = home
	dir := filepath.Join(home, ".t3", "userdata", "providers", "antigravity", strings.Repeat("a", 64), "antigravity-acp", "brain", "session", ".system_generated", "logs")
	line := `{"source":"MODEL","created_at":"2026-12-16T15:40:00Z","input_tokens":101,"output_tokens":25}` + "\n"
	for _, name := range []string{"transcript.jsonl", "transcript_full.jsonl"} {
		mustWriteFile(t, filepath.Join(dir, name), line)
	}
	var state State
	turns, _, _, err := scan(p, &state)
	if err != nil || len(turns) != 1 || turns[0].InputTokens != 101 {
		t.Fatalf("managed transcripts: %v %v", turns, err)
	}
	turns, _, _, err = scan(p, &state)
	if err != nil || len(turns) != 0 {
		t.Fatal("replayed managed turns", err)
	}
}

func TestProLiteWeekly(t *testing.T) {
	var turns []Turn
	var readings []Quota
	for i, pct := range []int{20, 20, 21, 22} {
		line := fmt.Sprintf(`{"type":"event_msg","timestamp":"2026-12-16T12:0%d:00Z","payload":{"type":"token_count","rate_limits":{"plan_type":"prolite","primary":{"window_minutes":10080,"used_percent":%d,"resets_at":1797960000}}}}`, i, pct)
		processCodexLine([]byte(line), &codexFileState{}, &turns, &readings)
	}
	var s State
	readings[1].ResetsAtIso = formatUtcIsoMs(1797960001000)
	s.settle(Config{}, nil, readings[:2])
	if len(s.PendingUploads) != 0 || s.LastQuotaMs["codex"] != readings[1].TimestampMs || s.PendingAnchors[0].TimestampMs != readings[0].TimestampMs {
		t.Fatal("latest reading must not advance baseline")
	}
	// A 1% integer weekly delta must not emit (avoids boundary-crossing noise).
	s.settle(Config{}, nil, readings[2:3])
	if len(s.PendingUploads) != 0 {
		t.Fatal("1% weekly Codex delta should wait for >= 2%")
	}
	s.settle(Config{}, nil, readings[3:])
	if len(s.PendingUploads) != 1 || s.PendingUploads[0].Payload.DeltaPct != 2 || s.PendingUploads[0].Payload.PlanTier != "pro_100" || s.PendingUploads[0].Payload.WindowType != "7d" {
		t.Fatal("missing weekly Pro 100 report")
	}
}

func TestSubscriptionAccounting(t *testing.T) {
	var turns []Turn
	var quotas []Quota
	processCodexLine([]byte(`{"type":"event_msg","timestamp":"2026-12-15T12:00:00Z","payload":{"type":"token_count","info":{"model_name":"gpt-6.3-astra","last_token_usage":{"input_tokens":80,"cache_read_input_tokens":50,"output_tokens":8,"reasoning_output_tokens":12}}}}`), &codexFileState{}, &turns, &quotas)
	if len(turns) != 1 || turns[0].InputTokens != 30 || turns[0].CachedTokens != 50 || turns[0].ReasoningTokens != 8 || turns[0].Model != "gpt-6.3-astra" {
		t.Fatalf("codex: %+v", turns)
	}
	best := map[string]pendingClaudeSnapshot{}
	var order []string
	index := 0
	for _, req := range []string{"a", "a", "b", "req_vrtx_1"} {
		processClaudeLine([]byte(`{"type":"assistant","timestamp":"2026-12-15T12:00:00Z","requestId":"`+req+`","message":{"id":"m","usage":{"input_tokens":1,"output_tokens":2}}}`), "test", best, &order, &index)
	}
	if len(best) != 2 || best["m:b"].outputTokens != 2 {
		t.Fatalf("claude: %+v", best)
	}
	raw := `{"command":{"data":{"groups":[{"buckets":[{"id":"gemini-weekly","remainingFraction":0.75,"resetTime":"2026-12-21T12:00:00Z"}]}]}}}`
	q := parseAgyUsageOutput([]byte(raw), "2026-12-15T12:00:00Z", "1.5.32", "")
	if len(q) != 1 || q[0].UsedPercent != 25 {
		t.Fatalf("antigravity: %+v", q)
	}
}

func TestAgyStatusPlan(t *testing.T) {
	dir := t.TempDir()
	input := `{"plan_tier":"Google AI Pro","email":"private@example.com","quota":{"gemini-weekly":{"reset_time":"2027-01-02T00:00:00Z"}}}`
	recordAgyPlan(dir, strings.NewReader(input))
	raw, err := os.ReadFile(filepath.Join(dir, "agy-plan.json"))
	if err != nil || string(raw) != `{"tier":"google_ai_pro_20","reset":"2027-01-02T00:00:00Z"}` {
		t.Fatalf("unexpected stored fields: %s %v", raw, err)
	}
	for _, tc := range []struct{ reset, expected string }{
		{"2027-01-02T00:00:00.000Z", "google_ai_pro_20"},
		{"2027-01-03T00:00:00Z", ""},
	} {
		usage := `{"command":{"data":{"groups":[{"buckets":[{"id":"gemini-weekly","remaining_fraction":0.5,"reset_time":"` + tc.reset + `"}]}]}}}`
		q := parseAgyUsageOutput([]byte(usage), "2027-01-01T00:00:00Z", "1.5.32", dir)
		if len(q) != 1 || q[0].DetectedPlanTier != tc.expected {
			t.Fatalf("wrong plan for %s", tc.reset)
		}
	}
	recordAgyPlan(dir, strings.NewReader(strings.Replace(input, "Google AI Pro", "Google AI Ultra", 1)))
	raw, err = os.ReadFile(filepath.Join(dir, "agy-plan.json"))
	if err != nil || string(raw) != `{"tier":"google_ai_ultra_ambiguous","reset":"2027-01-02T00:00:00Z"}` {
		t.Fatalf("expected ambiguous ultra marker, got: %s %v", raw, err)
	}
	usage := `{"command":{"data":{"groups":[{"buckets":[{"id":"gemini-weekly","remaining_fraction":0.5,"reset_time":"2027-01-02T00:00:00Z"}]}]}}}`
	if q := parseAgyUsageOutput([]byte(usage), "2027-01-01T00:00:00Z", "1.5.32", dir); len(q) != 1 || q[0].DetectedPlanTier != "" {
		t.Fatalf("ambiguous ultra must not emit a guessed plan tier: %+v", q)
	}
	recordAgyPlan(dir, strings.NewReader(strings.Replace(input, "Google AI Pro", "Free", 1)))
	if _, err := os.Stat(filepath.Join(dir, "agy-plan.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("stale plan after switch")
	}

	for _, tc := range []struct{ id, want string }{
		{"g1-pro-tier", "google_ai_pro_20"},
		{"g1-ultra-lite-tier", "google_ai_ultra_100"},
		{"g1-ultra-tier", "google_ai_ultra_200"},
		{"g1-free-tier", ""},
	} {
		payload := `{"userStatus":{"email":"private@example.com","userTier":{"id":"` + tc.id + `"}}}`
		if got := parseAgyUserStatusTier([]byte(payload)); got != tc.want {
			t.Fatalf("parseAgyUserStatusTier(%q) = %q, want %q", tc.id, got, tc.want)
		}
	}
}

func TestManagedAgy(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("PATH", home)
	root := agyToolRoot(home)
	id := strings.Repeat("a", 64)
	dir := filepath.Join(root, "versions", id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	suffix := ""
	if runtime.GOOS == "windows" {
		suffix = ".exe"
	}
	agyBinary := filepath.Join(dir, "agy"+suffix)
	if err := os.WriteFile(agyBinary, nil, 0700); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ id, want string }{{id, agyBinary}, {"../outside", ""}, {strings.Repeat("b", 64), ""}} {
		if err := os.WriteFile(filepath.Join(root, "active.json"), []byte(`{"releaseId":"`+test.id+`"}`), 0600); err != nil {
			t.Fatal(err)
		}
		if got := resolveAgy(); got != test.want {
			t.Fatalf("got %q, want %q", got, test.want)
		}
	}

	// T3 binary named `antigravity` works without .install-complete.json and with it.
	if err := os.Remove(agyBinary); err != nil {
		t.Fatal(err)
	}
	antigravityBinary := filepath.Join(dir, "antigravity"+suffix)
	if err := os.WriteFile(antigravityBinary, nil, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "active.json"), []byte(`{"releaseId":"`+id+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if got, managed := resolveAgyTarget(home); got != antigravityBinary || !managed {
		t.Fatalf("without manifest: got (%q, %v), want (%q, true)", got, managed, antigravityBinary)
	}

	manifestPath := filepath.Join(dir, ".install-complete.json")
	if err := os.WriteFile(manifestPath, []byte(`{"releaseId":"`+id+`","version":"1.6.1","executable":{"name":"antigravity"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if got, managed := resolveAgyTarget(home); got != antigravityBinary || !managed {
		t.Fatalf("with manifest: got (%q, %v), want (%q, true)", got, managed, antigravityBinary)
	}

	// Path traversal or invalid executable.name in .install-complete.json must be rejected.
	for _, badName := range []string{"../evil", "sub/antigravity", `..\evil.exe`, "..", ""} {
		payload, _ := json.Marshal(map[string]any{"releaseId": id, "executable": map[string]string{"name": badName}})
		if err := os.WriteFile(manifestPath, payload, 0600); err != nil {
			t.Fatal(err)
		}
		if got := resolveAgy(); got != "" {
			t.Fatalf("bad executable.name %q resolved to %q, want empty", badName, got)
		}
	}

	// Symlinked release directory escaping the managed tool root must be rejected.
	if runtime.GOOS != "windows" {
		escaped := t.TempDir()
		if err := os.WriteFile(filepath.Join(escaped, "antigravity"), nil, 0700); err != nil {
			t.Fatal(err)
		}
		symID := strings.Repeat("f", 64)
		if err := os.Symlink(escaped, filepath.Join(root, "versions", symID)); err == nil {
			if err := os.WriteFile(filepath.Join(root, "active.json"), []byte(`{"releaseId":"`+symID+`"}`), 0600); err != nil {
				t.Fatal(err)
			}
			if got, managed := resolveAgyTarget(home); got != "" || managed {
				t.Fatalf("symlinked release dir resolved to (%q, %v), want empty", got, managed)
			}
			if err := os.WriteFile(filepath.Join(root, "active.json"), []byte(`{"releaseId":"`+id+`"}`), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}

	// Restore valid manifest, then verify standalone `agy` on PATH takes precedence.
	if err := os.WriteFile(manifestPath, []byte(`{"releaseId":"`+id+`","executable":{"name":"antigravity"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	standalone := filepath.Join(home, "agy"+suffix)
	if err := os.WriteFile(standalone, nil, 0700); err != nil {
		t.Fatal(err)
	}
	if got, managed := resolveAgyTarget(home); got != standalone || managed {
		t.Fatalf("standalone precedence: got (%q, %v), want (%q, false)", got, managed, standalone)
	}
}

func TestAgyUsageEnvAndManagedProfiles(t *testing.T) {
	home := t.TempDir()
	profile1 := filepath.Join(home, ".t3", "userdata", "providers", "antigravity", strings.Repeat("1", 64))
	usageHome := filepath.Join(profile1, "usage-home")
	brainDir := filepath.Join(profile1, "antigravity-acp", "brain")
	if err := os.MkdirAll(usageHome, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(brainDir, 0700); err != nil {
		t.Fatal(err)
	}
	if got := managedUsageHome(home); got != usageHome {
		t.Fatalf("managedUsageHome = %q, want %q", got, usageHome)
	}
	if got := managedBrain(home); got != brainDir {
		t.Fatalf("managedBrain = %q, want %q", got, brainDir)
	}

	// Multiple 64-hex profiles must be rejected.
	profile2 := filepath.Join(home, ".t3", "userdata", "providers", "antigravity", strings.Repeat("2", 64))
	if err := os.MkdirAll(filepath.Join(profile2, "usage-home"), 0700); err != nil {
		t.Fatal(err)
	}
	if got := managedUsageHome(home); got != "" {
		t.Fatalf("expected empty managedUsageHome with multiple profiles, got %q", got)
	}
	if err := os.RemoveAll(profile2); err != nil {
		t.Fatal(err)
	}

	t.Setenv("GEMINI_HOME", "/stale/gemini")
	t.Setenv("ANTIGRAVITY_APP_DATA_DIR", "/stale/app-data")
	env := agyUsageEnv(usageHome)
	var sawHome, sawUserProfile bool
	for _, entry := range env {
		key, val, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(key) {
		case "GEMINI_HOME", "ANTIGRAVITY_APP_DATA_DIR":
			t.Fatalf("expected %s to be stripped from agyUsageEnv", key)
		case "HOME":
			if val != usageHome {
				t.Fatalf("HOME = %q, want %q", val, usageHome)
			}
			sawHome = true
		case "USERPROFILE":
			if runtime.GOOS == "windows" {
				if val != usageHome {
					t.Fatalf("USERPROFILE = %q, want %q", val, usageHome)
				}
				sawUserProfile = true
			}
		}
	}
	if !sawHome || (runtime.GOOS == "windows" && !sawUserProfile) {
		t.Fatalf("missing expected home env vars: sawHome=%v sawUserProfile=%v", sawHome, sawUserProfile)
	}
}

func TestPollAgyUsageManagedUsageHomeFallback(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script fake CLI requires Unix")
	}
	home := t.TempDir()
	profileDir := filepath.Join(home, ".t3", "userdata", "providers", "antigravity", strings.Repeat("d", 64))
	usageHome := filepath.Join(profileDir, "usage-home")
	if err := os.MkdirAll(filepath.Join(usageHome, ".gemini", "antigravity-cli"), 0700); err != nil {
		t.Fatal(err)
	}

	sampleUsage := `{"status":"SUCCESS","command":{"name":"usage","data":{"plan":"Google AI Pro","groups":[{"buckets":[{"id":"gemini-5h","remaining_fraction":0.75,"reset_time":"2026-12-19T17:00:00Z"},{"id":"gemini-weekly","remaining_fraction":0.60,"reset_time":"2026-12-26T00:00:00Z"}]}]}}}`
	script := fmt.Sprintf(`#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.6.1"; exit 0; fi
if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then
  if [ "$HOME" = "%s" ] && [ -z "$GEMINI_HOME" ] && [ -z "$ANTIGRAVITY_APP_DATA_DIR" ]; then
    printf '%%s\n' '%s'
    exit 0
  fi
  echo "Error: Please sign in to view account usage." >&2
  exit 1
fi
exit 1
`, usageHome, sampleUsage)

	root := agyToolRoot(home)
	release := strings.Repeat("e", 64)
	releaseDir := filepath.Join(root, "versions", release)
	if err := os.MkdirAll(releaseDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(releaseDir, "antigravity"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(releaseDir, ".install-complete.json"), []byte(`{"releaseId":"`+release+`","version":"1.6.1","executable":{"name":"antigravity"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "active.json"), []byte(`{"releaseId":"`+release+`"}`), 0600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("HOME", home)
	t.Setenv("PATH", home)
	t.Setenv("GEMINI_HOME", "/stale/gemini-home")
	t.Setenv("ANTIGRAVITY_APP_DATA_DIR", "/stale/app-data")

	// 1. Managed `antigravity` polls via usage-home with GEMINI_HOME & ANTIGRAVITY_APP_DATA_DIR unset.
	quotaFile := filepath.Join(home, "data", "quota-antigravity.jsonl")
	if _, err := pollAgyUsageCli(quotaFile, home); err != nil {
		t.Fatalf("pollAgyUsageCli failed: %v", err)
	}
	quotas, err := readStoredQuotaFile("antigravity", quotaFile, newCursorStore(nil), make([]byte, 8192))
	if err != nil {
		t.Fatalf("readStoredQuotaFile failed: %v", err)
	}
	if len(quotas) != 2 || quotas[0].WindowType != "5h" || quotas[0].UsedPercent != 25 || quotas[0].CliVersion != "1.6.1" || quotas[0].DetectedPlanTier != "google_ai_pro_20" {
		t.Fatalf("unexpected managed quotas: %+v", quotas)
	}

	// 2. Standalone `agy` on PATH falls back to usage-home when normal HOME is signed out.
	if err := os.WriteFile(filepath.Join(home, "agy"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	standaloneQuotaFile := filepath.Join(home, "data", "quota-antigravity-standalone.jsonl")
	if _, err := pollAgyUsageCli(standaloneQuotaFile, home); err != nil {
		t.Fatalf("standalone fallback pollAgyUsageCli failed: %v", err)
	}
	fallbackQuotas, err := readStoredQuotaFile("antigravity", standaloneQuotaFile, newCursorStore(nil), make([]byte, 8192))
	if err != nil {
		t.Fatalf("readStoredQuotaFile failed: %v", err)
	}
	if len(fallbackQuotas) != 2 || fallbackQuotas[1].WindowType != "7d" || fallbackQuotas[1].UsedPercent != 40 {
		t.Fatalf("unexpected fallback quotas: %+v", fallbackQuotas)
	}

	// 3. Fallback to `-p /usage --output-format json` when `usage --json` fails.
	fallbackScript := fmt.Sprintf(`#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.6.1"; exit 0; fi
if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then exit 1; fi
if [ "$1" = "-p" ] && [ "$2" = "/usage" ] && [ "$3" = "--output-format" ] && [ "$4" = "json" ]; then
  if [ "$HOME" = "%s" ]; then printf '%%s\n' '%s'; exit 0; fi
fi
exit 1
`, usageHome, sampleUsage)
	if err := os.WriteFile(filepath.Join(home, "agy"), []byte(fallbackScript), 0700); err != nil {
		t.Fatal(err)
	}
	slashQuotaFile := filepath.Join(home, "data", "quota-antigravity-slash.jsonl")
	if _, err := pollAgyUsageCli(slashQuotaFile, home); err != nil {
		t.Fatalf("slash fallback pollAgyUsageCli failed: %v", err)
	}
	slashQuotas, err := readStoredQuotaFile("antigravity", slashQuotaFile, newCursorStore(nil), make([]byte, 8192))
	if err != nil {
		t.Fatalf("readStoredQuotaFile failed: %v", err)
	}
	if len(slashQuotas) != 2 || slashQuotas[0].UsedPercent != 25 {
		t.Fatalf("unexpected slash fallback quotas: %+v", slashQuotas)
	}

	// 4. Managed settings.json fallback supplies default model when standalone settings are missing.
	managedAcp := filepath.Join(profileDir, "antigravity-acp")
	convDir := filepath.Join(managedAcp, "brain", "conv-1")
	if err := os.MkdirAll(convDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(managedAcp, "settings.json"), []byte(`{"model":"gemini-3.1-pro-high"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(convDir, "transcript_full.jsonl"), []byte(`{"type":"PLANNER_RESPONSE","created_at":"2026-12-19T12:00:00Z","input_tokens":1000,"output_tokens":200}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	paths := emptyTestPaths(filepath.Join(home, "isolated"))
	paths.HomeDir = home
	turns, _, err := scanAntigravityLogs(paths, newCursorStore(nil), make([]byte, 8192), agyLogins{Standalone: true, Managed: true})
	if err != nil {
		t.Fatalf("scanAntigravityLogs failed: %v", err)
	}
	if len(turns) != 1 || turns[0].Model != "gemini-3.1-pro-high" {
		t.Fatalf("unexpected managed settings scan result: %+v", turns)
	}

	// 5. Symlinked usage-home must be rejected.
	external := t.TempDir()
	if err := os.RemoveAll(usageHome); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(external, usageHome); err != nil {
		t.Skip(err)
	}
	if got := managedUsageHome(home); got != "" {
		t.Fatalf("expected symlinked usage-home to be rejected, got %q", got)
	}
}

func agyTestQuotas(weekly string) []Quota {
	return []Quota{{WindowType: "5h", ResetsAtIso: "2026-12-19T17:00:00Z"}, {WindowType: "7d", ResetsAtIso: weekly}}
}

func TestChooseAgyLogin(t *testing.T) {
	const resetA, resetB = "2026-12-26T00:00:00Z", "2026-12-24T09:30:00Z"
	both := agyLogins{Standalone: true, Managed: true}
	nowMs := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC).UnixMilli()
	for _, test := range []struct {
		name                string
		standalone, managed string
		managedFirst        bool
		prior               agyLogins
		want                agyLogins
	}{
		{"different accounts", resetA, resetB, false, both, agyLogins{Standalone: true, Managed: false, WeeklyReset: resetA}},
		{"different accounts, T3 first", resetA, resetB, true, both, agyLogins{Standalone: false, Managed: true, WeeklyReset: resetB}},
		{"same account", resetA, "2026-12-26T00:00:01Z", false, agyLogins{}, agyLogins{Standalone: true, Managed: true, WeeklyReset: resetA}},
		{"standalone signed out", "", resetB, false, both, agyLogins{Standalone: false, Managed: true, WeeklyReset: resetB}},
		{"known match survives a failed poll", resetA, "", false, agyLogins{Standalone: true, Managed: true, WeeklyReset: resetA}, agyLogins{Standalone: true, Managed: true, WeeklyReset: resetA}},
		{"a new week leaves a silent login unproven", resetA, "", false, agyLogins{Standalone: true, Managed: true, WeeklyReset: "2026-12-19T00:00:00Z"}, agyLogins{Standalone: true, WeeklyReset: resetA}},
		{"unproven match does not", resetA, "", false, both, agyLogins{Standalone: true, WeeklyReset: resetA}},
		{"account switch before the reset does not", resetA, "", false, agyLogins{Standalone: true, Managed: true, WeeklyReset: resetB}, agyLogins{Standalone: true, Managed: false, WeeklyReset: resetA}},
		{"no answer", "", "", false, both, agyLogins{}},
	} {
		t.Run(test.name, func(t *testing.T) {
			standalone, managed := &agyLogin{}, &agyLogin{managed: true}
			if test.standalone != "" {
				standalone.quotas = agyTestQuotas(test.standalone)
			}
			if test.managed != "" {
				managed.quotas = agyTestQuotas(test.managed)
			}
			logins := []*agyLogin{standalone, managed}
			if test.managedFirst {
				slices.Reverse(logins)
			}
			if _, got, _ := chooseAgyLogin(logins, test.prior, nowMs); got != test.want {
				t.Fatalf("got %+v, want %+v", got, test.want)
			}
		})
	}
}

// A login that fails to answer as a new week starts is not counted, but what happens to
// its unread turns depends on the account it proves to use later.
func TestAgyLoginRecovery(t *testing.T) {
	const oldWeek, newWeek, otherWeek = "2026-12-19T00:00:00Z", "2026-12-26T00:00:00Z", "2026-12-24T09:30:00Z"
	now := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC).UnixMilli()
	poll := func(prior agyLogins, standalone, managed string, nowMs int64) agyLogins {
		a, b := &agyLogin{}, &agyLogin{managed: true}
		if standalone != "" {
			a.quotas = agyTestQuotas(standalone)
		}
		if managed != "" {
			b.quotas = agyTestQuotas(managed)
		}
		_, covered, match := chooseAgyLogin([]*agyLogin{a, b}, prior, nowMs)
		covered.startFrom(prior, match, nowMs)
		return covered
	}
	silent := poll(agyLogins{Standalone: true, Managed: true, WeeklyReset: oldWeek, StandaloneSinceMs: 5, ManagedSinceMs: 7}, newWeek, "", now)
	if want := (agyLogins{Standalone: true, WeeklyReset: newWeek, StandaloneSinceMs: 5, ManagedSinceMs: 7}); silent != want {
		t.Fatalf("silent: got %+v, want %+v", silent, want)
	}
	same := poll(silent, newWeek, newWeek, now+1)
	if want := (agyLogins{true, true, newWeek, 5, 7}); same != want {
		t.Fatalf("same account: got %+v, want %+v", same, want)
	}
	separate := poll(silent, newWeek, otherWeek, now+1)
	if want := (agyLogins{true, false, newWeek, 5, agySeparate}); separate != want {
		t.Fatalf("separate account: got %+v, want %+v", separate, want)
	}
	// Known to be separate: even a later match only counts from then on.
	if got, want := poll(separate, newWeek, newWeek, now+2), (agyLogins{true, true, newWeek, 5, now + 2}); got != want {
		t.Fatalf("joined later: got %+v, want %+v", got, want)
	}
	// The silent login becomes the source without proof of a shared account.
	if got, want := poll(silent, "", newWeek, now+1), (agyLogins{false, true, newWeek, agySeparate, now + 1}); got != want {
		t.Fatalf("source moved: got %+v, want %+v", got, want)
	}
	// Never confirmed: a first match after a failed first poll admits no backlog.
	first := poll(agyLogins{Standalone: true, Managed: true}, newWeek, "", now)
	if got, want := poll(first, newWeek, newWeek, now+1), (agyLogins{true, true, newWeek, 0, now + 1}); got != want {
		t.Fatalf("first match: got %+v, want %+v", got, want)
	}
	// A former source that went silent as the other took over was not confirmed either.
	moved := poll(agyLogins{Standalone: true, WeeklyReset: otherWeek, ManagedSinceMs: agySeparate}, "", newWeek, now)
	if got, want := poll(moved, newWeek, newWeek, now+1), (agyLogins{true, true, newWeek, now + 1, now}); got != want {
		t.Fatalf("former source: got %+v, want %+v", got, want)
	}
	// The same login answers, but its reset moved early: it signed in to another account.
	confirmed := agyLogins{true, true, newWeek, 5, 7}
	if got, want := poll(confirmed, "", otherWeek, now), (agyLogins{false, true, otherWeek, agySeparate, now}); got != want {
		t.Fatalf("switched in place: got %+v, want %+v", got, want)
	}
	if got, want := poll(confirmed, otherWeek, otherWeek, now), (agyLogins{true, true, otherWeek, now, now}); got != want {
		t.Fatalf("both switched: got %+v, want %+v", got, want)
	}
	// A poll that starts just before the reset and answers just after it is a normal new week.
	due := time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC).UnixMilli()
	const weekAfter = "2027-01-02T00:00:00Z"
	if got, want := poll(confirmed, weekAfter, weekAfter, due-10_000), (agyLogins{true, true, weekAfter, 5, 7}); got != want {
		t.Fatalf("poll across the reset: got %+v, want %+v", got, want)
	}
	if got, want := poll(confirmed, weekAfter, "", due-10_000), (agyLogins{true, false, weekAfter, 5, 7}); got != want {
		t.Fatalf("poll across the reset beside a silent login: got %+v, want %+v", got, want)
	}
	if got, want := poll(confirmed, newWeek, weekAfter, due-1_000), (agyLogins{true, true, newWeek, 5, 7}); got != want {
		t.Fatalf("new week between the two answers: got %+v, want %+v", got, want)
	}
	if got, want := poll(confirmed, weekAfter, newWeek, due+1_000), (agyLogins{true, true, weekAfter, 5, 7}); got != want {
		t.Fatalf("new week between the two answers, newer first: got %+v, want %+v", got, want)
	}
	// Resets one week apart with no reset near the poll are two accounts.
	if got, want := poll(confirmed, newWeek, oldWeek, now), (agyLogins{true, false, newWeek, 5, agySeparate}); got != want {
		t.Fatalf("one week apart far from a reset: got %+v, want %+v", got, want)
	}
	// A new week never moves the reset back.
	if got, want := poll(confirmed, oldWeek, oldWeek, now), (agyLogins{true, true, oldWeek, now, now}); got != want {
		t.Fatalf("both switched one week back: got %+v, want %+v", got, want)
	}
	// An account switch just before the reset is still a switch.
	if got, want := poll(confirmed, otherWeek, newWeek, due-120_000), (agyLogins{true, false, otherWeek, due - 120_000, agySeparate}); got != want {
		t.Fatalf("switched just before the reset: got %+v, want %+v", got, want)
	}
	if got, want := poll(confirmed, otherWeek, "", due-120_000), (agyLogins{true, false, otherWeek, due - 120_000, agySeparate}); got != want {
		t.Fatalf("switched just before the reset beside a silent login: got %+v, want %+v", got, want)
	}
	// Just after a new week, another account's reset can be almost one week earlier.
	const almostWeekBefore = "2026-12-26T00:02:00Z"
	next := agyLogins{true, true, weekAfter, 5, 7}
	if got, want := poll(next, almostWeekBefore, weekAfter, due+10_000), (agyLogins{true, false, almostWeekBefore, due + 10_000, agySeparate}); got != want {
		t.Fatalf("switched just after the reset: got %+v, want %+v", got, want)
	}
	if got, want := poll(next, almostWeekBefore, "", due+10_000), (agyLogins{true, false, almostWeekBefore, due + 10_000, agySeparate}); got != want {
		t.Fatalf("switched just after the reset beside a silent login: got %+v, want %+v", got, want)
	}
	// A silent login confirmed on the previous account does not carry over to the new one.
	if got, want := poll(silent, otherWeek, "", now+1), (agyLogins{true, false, otherWeek, now + 1, agySeparate}); got != want {
		t.Fatalf("switched beside a silent login: got %+v, want %+v", got, want)
	}
}

// Two logins on different accounts: quota and tokens must come from the same one, and
// the other login only counts from the moment it becomes the source.
func TestAgyTwoAccounts(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script fake CLI requires Unix")
	}
	home := t.TempDir()
	profile := filepath.Join(home, ".t3", "userdata", "providers", "antigravity", strings.Repeat("d", 64))
	usageHome := filepath.Join(profile, "usage-home")
	if err := os.MkdirAll(usageHome, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("PATH", home)
	usage := func(remaining, weekly string) string {
		return `{"command":{"data":{"plan":"Google AI Pro","groups":[{"buckets":[{"id":"gemini-weekly","remaining_fraction":` + remaining + `,"reset_time":"` + weekly + `"}]}]}}}`
	}
	setLogins := func(standalone, managed string) {
		t.Helper()
		script := "#!/bin/sh\nout='" + standalone + "'\n[ \"$HOME\" = '" + usageHome + "' ] && out='" + managed + "'\n" +
			"[ \"$1\" = usage ] && [ -n \"$out\" ] && printf '%s' \"$out\" && exit 0\nexit 1\n"
		if err := os.WriteFile(filepath.Join(home, "agy"), []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
	}
	p := emptyTestPaths(filepath.Join(home, "isolated"))
	p.HomeDir = home
	turn := `{"type":"PLANNER_RESPONSE","created_at":"2026-12-19T12:00:00Z","model":"gemini-4-neon","input_tokens":%d}` + "\n"
	mustWriteFile(t, filepath.Join(p.AntigravityBrainDir, "a", "transcript_full.jsonl"), fmt.Sprintf(turn, 100))
	mustWriteFile(t, filepath.Join(profile, "antigravity-acp", "brain", "b", "transcript_full.jsonl"), fmt.Sprintf(turn, 7000))

	state := &State{}
	scan := func(wantTokens int64, wantUsed ...float64) {
		t.Helper()
		turns, quotas, _, err := scanSources(p, state, false)
		if err != nil {
			t.Fatal(err)
		}
		var tokens int64
		for _, turn := range turns {
			tokens += turn.InputTokens
		}
		var used []float64
		for _, q := range quotas {
			used = append(used, q.UsedPercent)
		}
		if tokens != wantTokens || !slices.Equal(used, wantUsed) {
			t.Fatalf("got %d tokens and quota %v, want %d and %v", tokens, used, wantTokens, wantUsed)
		}
	}
	const resetA, resetB = "2026-12-26T00:00:00Z", "2026-12-24T09:30:00Z"
	setLogins("", "")
	scan(0)
	setLogins(usage("0.75", resetA), usage("0.5", resetB))
	scan(100, 25)
	// The T3 backlog predates its first reading, so it must not join the standalone quota.
	setLogins("", usage("0.5", resetB))
	// Work held from the standalone account is dropped. Other providers keep theirs.
	held := time.Now().Add(-time.Second).UnixMilli()
	state.PendingTurns = []Turn{{Provider: "antigravity", TimestampMs: held}, {Provider: "claude", TimestampMs: held}}
	state.PendingAnchors = []Quota{{Provider: "antigravity", TimestampMs: held}, {Provider: "claude", TimestampMs: held}}
	scan(0, 50)
	if len(state.PendingTurns) != 1 || state.PendingTurns[0].Provider != "claude" || len(state.PendingAnchors) != 1 || state.PendingAnchors[0].Provider != "claude" {
		t.Fatalf("held work crossed accounts: %+v %+v", state.PendingTurns, state.PendingAnchors)
	}
	later := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	mustWriteFile(t, filepath.Join(profile, "antigravity-acp", "brain", "c", "transcript_full.jsonl"),
		`{"type":"PLANNER_RESPONSE","created_at":"`+later+`","model":"gemini-4-neon","input_tokens":30}`+"\n")
	scan(30, 50)
	// A full rescan with the stored decision skips the standalone quota too.
	turns, quotas, err := scanAntigravityLogs(p, newCursorStore(nil), make([]byte, 8192), storedAgyLogins(filepath.Dir(p.AntigravityQuotaFile)))
	if err != nil || len(turns) != 1 || len(quotas) != 2 || quotas[0].UsedPercent != 50 {
		t.Fatalf("rescan mixed accounts: %+v %+v %v", turns, quotas, err)
	}
	// A decision that cannot be saved must not leave the new account's readings behind.
	loginsPath := filepath.Join(filepath.Dir(p.AntigravityQuotaFile), agyLoginsFile)
	if err := os.Remove(loginsPath); err != nil {
		t.Fatal(err)
	}
	mustWriteFile(t, filepath.Join(loginsPath, "blocker"), "")
	before, _ := os.ReadFile(p.AntigravityQuotaFile)
	setLogins(usage("0.75", resetA), "")
	if _, err := pollAgyUsageCli(p.AntigravityQuotaFile, home); err != nil {
		t.Fatal(err)
	}
	if after, _ := os.ReadFile(p.AntigravityQuotaFile); !bytes.Equal(before, after) {
		t.Fatal("recorded readings without their decision")
	}
}

func emptyTestPaths(root string) Paths {
	return Paths{
		CodexSessionsDir:        filepath.Join(root, "codex", "sessions"),
		ClaudeProjectsDir:       filepath.Join(root, "claude", "projects"),
		ClaudeQuotaFile:         filepath.Join(root, "data", "quota-claude.jsonl"),
		AntigravityBrainDir:     filepath.Join(root, "agy", "brain"),
		AntigravitySettingsFile: filepath.Join(root, "agy", "settings.json"),
		AntigravityQuotaFile:    filepath.Join(root, "data", "quota-antigravity.jsonl"),
	}
}

func mustWriteFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func mustAppendFile(t *testing.T, path, content string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatalf("open append %s: %v", path, err)
	}
	defer f.Close()
	if _, err := f.WriteString(content); err != nil {
		t.Fatalf("append %s: %v", path, err)
	}
}

func TestScanCodexIncrementalDedupeAndStreaming(t *testing.T) {
	t.Setenv("PATH", "")
	root := t.TempDir()
	p := emptyTestPaths(root)
	rollout := filepath.Join(p.CodexSessionsDir, "2026", "12", "15", "rollout-2026-12-15-test.jsonl")

	// Primary is 7d (10080m) and secondary is 5h (300m) to verify window_minutes detection.
	filler := strings.Repeat("a", 8000)
	var noise strings.Builder
	for i := 0; i < 16; i++ {
		noise.WriteString(`{"timestamp":"2026-12-15T14:00:02Z","type":"response_item","payload":{"output":"`)
		noise.WriteString(filler)
		noise.WriteString("\"}}\n")
	}

	tokenLine1 := `{"timestamp":"2026-12-15T14:01:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":100000,"cached_input_tokens":80000,"output_tokens":5000,"reasoning_output_tokens":2000},"total_token_usage":{"input_tokens":100000,"cached_input_tokens":80000,"output_tokens":5000,"reasoning_output_tokens":2000}},"rate_limits":{"plan_type":"pro","primary":{"used_percent":12.0,"window_minutes":10080,"resets_at":1797960000},"secondary":{"used_percent":10.0,"window_minutes":300,"resets_at":1797361200}}}}`
	// Unchanged cumulative total should emit 0 turns (both with and without last_token_usage).
	dupWithLast := `{"timestamp":"2026-12-15T14:01:30Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":100000,"cached_input_tokens":80000,"output_tokens":5000,"reasoning_output_tokens":2000},"total_token_usage":{"input_tokens":100000,"cached_input_tokens":80000,"output_tokens":5000,"reasoning_output_tokens":2000}}}}`
	dupTotalOnly := `{"timestamp":"2026-12-15T14:02:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100000,"cached_input_tokens":80000,"output_tokens":5000,"reasoning_output_tokens":2000}},"rate_limits":{"plan_type":"pro","secondary":{"used_percent":12.0,"window_minutes":300,"resets_at":1797361200}}}}`
	// Split next line across scans to verify partial trailing lines are left unconsumed.
	tokenLine2 := `{"timestamp":"2026-12-15T14:06:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":150000,"cached_input_tokens":110000,"output_tokens":8000,"reasoning_output_tokens":3000}},"rate_limits":{"plan_type":"pro","secondary":{"used_percent":17.0,"window_minutes":300,"resets_at":1797361200}}}}`
	partialPrefix := tokenLine2[:48]
	partialSuffix := tokenLine2[48:]

	initial := strings.Join([]string{
		`{"timestamp":"2026-12-15T14:00:00Z","type":"session_meta","payload":{"cli_version":"v0.173.0"}}`,
		`{"timestamp":"2026-12-15T14:00:01Z","type":"turn_context","payload":{"collaboration_mode":{"settings":{"model":"GPT-5.3-Codex","reasoning_effort":"very_high"}}}}`,
	}, "\n") + "\n" + noise.String() + tokenLine1 + "\n" + dupWithLast + "\n" + dupTotalOnly + "\n" + partialPrefix
	mustWriteFile(t, rollout, initial)

	state := &State{Version: 1}
	turns1, quotas1, plans1, err := scan(p, state)
	if err != nil {
		t.Fatalf("scan 1 failed: %v", err)
	}
	if plans1["codex"] != "pro_200" {
		t.Fatalf("expected pro_200 plan, got %q", plans1["codex"])
	}
	if len(turns1) != 1 {
		t.Fatalf("expected 1 turn (dups suppressed, partial deferred), got %d", len(turns1))
	}
	got := turns1[0]
	if got.InputTokens != 20000 || got.CachedTokens != 80000 || got.OutputTokens != 3000 || got.ReasoningTokens != 2000 {
		t.Fatalf("unexpected mutually exclusive token counts: %+v", got)
	}
	if got.Model != "gpt-5.3-codex" || got.ReasoningEffort != "xhigh" || got.CliVersion != "0.173.0" {
		t.Fatalf("unexpected normalized metadata: %+v", got)
	}
	if len(quotas1) != 3 {
		t.Fatalf("expected 3 quotas (7d + 5h + 5h), got %d", len(quotas1))
	}
	if quotas1[0].WindowType != "7d" || quotas1[1].WindowType != "5h" {
		t.Fatalf("expected primary=7d, secondary=5h; got %s, %s", quotas1[0].WindowType, quotas1[1].WindowType)
	}

	// Re-scanning while trailing line is still partial yields 0 turns and 0 quotas.
	turnsIdle, quotasIdle, _, err := scan(p, state)
	if err != nil {
		t.Fatalf("idle scan failed: %v", err)
	}
	if len(turnsIdle) != 0 || len(quotasIdle) != 0 {
		t.Fatalf("expected 0 turns/quotas on partial tail, got %d/%d", len(turnsIdle), len(quotasIdle))
	}

	// Complete the partial trailing line: total_token_usage delta = 50k input (30k cached => 20k uncached), 3k output (1k reasoning => 2k non-reasoning).
	mustAppendFile(t, rollout, partialSuffix+"\n")
	turns2, quotas2, _, err := scan(p, state)
	if err != nil {
		t.Fatalf("scan 2 failed: %v", err)
	}
	if len(turns2) != 1 {
		t.Fatalf("expected 1 turn after completing partial line, got %d", len(turns2))
	}
	if turns2[0].InputTokens != 20000 || turns2[0].CachedTokens != 30000 || turns2[0].OutputTokens != 2000 || turns2[0].ReasoningTokens != 1000 {
		t.Fatalf("unexpected total-delta turn: %+v", turns2[0])
	}
	if turns2[0].Model != "gpt-5.3-codex" || turns2[0].CliVersion != "0.173.0" || turns2[0].ReasoningEffort != "xhigh" {
		t.Fatalf("cursor metadata not carried across scans: %+v", turns2[0])
	}
	if len(quotas2) != 1 || quotas2[0].UsedPercent != 17 {
		t.Fatalf("unexpected quotas2: %+v", quotas2)
	}

	// Truncating the file resets offset and cumulative totals so fresh total-only lines parse.
	freshSmall := `{"timestamp":"2026-12-15T15:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":5000,"cached_input_tokens":1000,"output_tokens":400,"reasoning_output_tokens":100}}}}` + "\n"
	mustWriteFile(t, rollout, freshSmall)
	turns3, _, _, err := scan(p, state)
	if err != nil {
		t.Fatalf("scan after truncate failed: %v", err)
	}
	if len(turns3) != 1 || turns3[0].InputTokens != 4000 || turns3[0].OutputTokens != 300 {
		t.Fatalf("expected truncated file reset to emit turn, got %+v", turns3)
	}
}

func TestScanClaudeDedupeWatermarksUTF8BOMAndQuotas(t *testing.T) {
	t.Setenv("PATH", "")
	root := t.TempDir()
	p := emptyTestPaths(root)
	sessionFile := filepath.Join(p.ClaudeProjectsDir, "proj-a", "session-1.jsonl")

	// Construct a >128 KiB UTF-8 line prefixed with BOM and terminated with CRLF.
	pad := strings.Repeat("🚀日本語", (streamChunkBytes*2)/13+10)
	line1Obj := map[string]any{
		"type":      "assistant",
		"timestamp": "2026-12-15T14:02:00Z",
		"version":   "2.1.312",
		"message": map[string]any{
			"id":      "msg_01ABC",
			"model":   "claude-sonnet-4-6",
			"content": []map[string]string{{"type": "text", "text": pad}},
			"usage": map[string]int{
				"input_tokens":                1000,
				"cache_read_input_tokens":     50000,
				"cache_creation_input_tokens": 5000,
				"output_tokens":               50,
			},
		},
	}
	line2Obj := map[string]any{
		"type":      "assistant",
		"timestamp": "2026-12-15T14:02:05Z",
		"version":   "2.1.312",
		"message": map[string]any{
			"id":    "msg_01ABC",
			"model": "claude-sonnet-4-6",
			"usage": map[string]int{
				"input_tokens":                12000,
				"cache_read_input_tokens":     200000,
				"cache_creation_input_tokens": 15000,
				"output_tokens":               3200,
			},
		},
	}
	b1, _ := json.Marshal(line1Obj)
	b2, _ := json.Marshal(line2Obj)
	if len(b1) <= streamChunkBytes*2 {
		t.Fatalf("expected huge line > 2*64KB, got %d", len(b1))
	}
	mustWriteFile(t, sessionFile, "\xEF\xBB\xBF"+string(b1)+"\r\n"+string(b2)+"\r\n")
	mustWriteFile(t, p.ClaudeQuotaFile, `{"ts":"2026-12-15T14:00:00Z","window_type":"5h","used_percent":20,"resets_at":"2026-12-15T19:00:00Z","model":"claude-sonnet-4-6","cli_version":"2.1.312"}`+"\n")

	state := &State{Version: 1}
	turns1, quotas1, _, err := scan(p, state)
	if err != nil {
		t.Fatalf("claude scan 1 failed: %v", err)
	}
	if len(turns1) != 1 {
		t.Fatalf("expected 1 deduplicated turn, got %d", len(turns1))
	}
	if turns1[0].InputTokens != 12000 || turns1[0].CachedTokens != 200000 || turns1[0].CacheWriteTokens != 15000 || turns1[0].OutputTokens != 3200 || turns1[0].Turns != 1 {
		t.Fatalf("unexpected claude turn1: %+v", turns1[0])
	}
	if len(quotas1) != 1 || quotas1[0].UsedPercent != 20 || quotas1[0].Provider != "claude" {
		t.Fatalf("unexpected claude quotas1: %+v", quotas1)
	}

	// Appending a later streaming chunk for the same message.id emits only token delta with Turns=0.
	line3 := `{"type":"assistant","timestamp":"2026-12-15T14:02:10Z","version":"2.1.312","message":{"id":"msg_01ABC","model":"claude-sonnet-4-6","usage":{"input_tokens":12000,"cache_read_input_tokens":200000,"cache_creation_input_tokens":15000,"output_tokens":4000}}}` + "\n"
	mustAppendFile(t, sessionFile, line3)
	mustAppendFile(t, p.ClaudeQuotaFile, `{"ts":"2026-12-15T14:05:00Z","window_type":"5h","used_percent":26.5,"resets_at":"2026-12-15T19:00:00Z"}`+"\n")

	turns2, quotas2, _, err := scan(p, state)
	if err != nil {
		t.Fatalf("claude scan 2 failed: %v", err)
	}
	if len(turns2) != 1 || turns2[0].OutputTokens != 800 || turns2[0].InputTokens != 0 || turns2[0].Turns != 0 {
		t.Fatalf("unexpected watermark delta turn: %+v", turns2)
	}
	if len(quotas2) != 1 || quotas2[0].UsedPercent != 26.5 {
		t.Fatalf("expected only newly appended quota sample, got %+v", quotas2)
	}

	// Re-scanning with no new bytes produces nothing.
	turns3, quotas3, _, err := scan(p, state)
	if err != nil {
		t.Fatalf("claude scan 3 failed: %v", err)
	}
	if len(turns3) != 0 || len(quotas3) != 0 {
		t.Fatalf("expected 0 turns/quotas on unchanged claude logs, got %d/%d", len(turns3), len(quotas3))
	}
}

func TestScanAntigravityDedupeSettingsAndAgyPolling(t *testing.T) {
	t.Setenv("PATH", "")
	root := t.TempDir()
	p := emptyTestPaths(root)

	// 1. parseAgyUsageOutput ignores unused epoch-0 pools and prefers primary gemini- buckets.
	agySample := []byte(`{
		"status":"SUCCESS",
		"command":{
			"name":"usage",
			"data":{
				"groups":[{
					"buckets":[
						{"id":"gemini-5h","remaining_fraction":0.88,"reset_time":"2026-12-15T19:00:00Z"},
						{"id":"3p-5h","remaining_fraction":0.50,"reset_time":"2026-12-15T19:00:00Z"},
						{"id":"gemini-weekly","remaining_fraction":0.74,"reset_time":"2026-12-22T07:00:00Z"},
						{"id":"unused-7d","remaining_fraction":1.0,"reset_time":"1970-01-01T00:00:00Z"}
					]
				}]
			}
		}
	}`)
	parsed := parseAgyUsageOutput(agySample, "2026-12-15T14:00:00Z", "v1.5.29", "")
	if len(parsed) != 2 {
		t.Fatalf("expected 2 parsed agy quotas, got %d: %+v", len(parsed), parsed)
	}
	if parsed[0].WindowType != "5h" || parsed[0].UsedPercent != 12 || parsed[0].CliVersion != "1.5.29" {
		t.Fatalf("unexpected 5h agy quota: %+v", parsed[0])
	}
	if parsed[1].WindowType != "7d" || parsed[1].UsedPercent != 26 {
		t.Fatalf("unexpected 7d agy quota: %+v", parsed[1])
	}

	// 2. Empty PATH skips agy polling without creating AntigravityQuotaFile.
	if _, err := pollAgyUsageCli(p.AntigravityQuotaFile, ""); err != nil {
		t.Fatalf("pollAgyUsageCli with empty PATH failed: %v", err)
	}
	if _, err := os.Stat(p.AntigravityQuotaFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected absent quota file when agy not on PATH")
	}

	// 3. Both transcript_full.jsonl and transcript.jsonl present -> only transcript_full.jsonl is counted.
	convLogs := filepath.Join(p.AntigravityBrainDir, "conv-1", ".system_generated", "logs")
	mustWriteFile(t, p.AntigravitySettingsFile, `{"model":"gemini-4-neon"}`)
	stepLine := `{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-12-15T14:03:00Z","input_tokens":18000,"cache_read_tokens":120000,"output_tokens":4500,"thinking_tokens":1500}` + "\n"
	mustWriteFile(t, filepath.Join(convLogs, "transcript_full.jsonl"), stepLine)
	mustWriteFile(t, filepath.Join(convLogs, "transcript.jsonl"), stepLine)

	if err := appendQuotaLog(p.AntigravityQuotaFile, parsed); err != nil {
		t.Fatal(err)
	}
	state := &State{Version: 1}
	turns, quotas, _, err := scan(p, state)
	if err != nil {
		t.Fatalf("antigravity scan failed: %v", err)
	}
	if len(turns) != 1 {
		t.Fatalf("expected 1 deduplicated antigravity turn, got %d", len(turns))
	}
	if turns[0].Model != "gemini-4-neon" || turns[0].OutputTokens != 3000 || turns[0].ReasoningTokens != 1500 {
		t.Fatalf("unexpected antigravity turn: %+v", turns[0])
	}
	if len(quotas) != 2 {
		t.Fatalf("expected 2 quotas saved and read incrementally, got %d", len(quotas))
	}

	// Next scan with absent agy yields 0 new quotas (cursor advanced past polled lines).
	turnsNext, quotasNext, _, err := scan(p, state)
	if err != nil {
		t.Fatalf("antigravity rescan failed: %v", err)
	}
	if len(turnsNext) != 0 || len(quotasNext) != 0 {
		t.Fatalf("expected 0 turns/quotas on rescan, got %d/%d", len(turnsNext), len(quotasNext))
	}
}

func TestScanSafePathAndSymlinkAvoidance(t *testing.T) {
	t.Setenv("PATH", "")

	// Credential file as quota or settings path must be rejected by safePath.
	rootCred := t.TempDir()
	pCred := emptyTestPaths(rootCred)
	pCred.ClaudeQuotaFile = filepath.Join(rootCred, ".credentials.json")
	if _, _, _, err := scan(pCred, &State{Version: 1}); err == nil {
		t.Fatalf("expected credential claude quota path to fail safePath")
	}

	pAgyCred := emptyTestPaths(rootCred)
	pAgyCred.AntigravityQuotaFile = filepath.Join(rootCred, "antigravity-oauth-token")
	if _, _, _, err := scan(pAgyCred, &State{Version: 1}); err == nil {
		t.Fatalf("expected credential antigravity quota path to fail safePath")
	}

	pSetCred := emptyTestPaths(rootCred)
	mustWriteFile(t, filepath.Join(pSetCred.AntigravityBrainDir, "c1", "transcript_full.jsonl"),
		`{"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-12-15T14:03:00Z","input_tokens":10,"output_tokens":5}`+"\n")
	pSetCred.AntigravitySettingsFile = filepath.Join(rootCred, "auth.json")
	if _, _, _, err := scan(pSetCred, &State{Version: 1}); err == nil {
		t.Fatalf("expected credential antigravity settings path to fail safePath")
	}

	// Symlinked transcript inside CodexSessionsDir must be skipped without reading.
	rootLink := t.TempDir()
	pLink := emptyTestPaths(rootLink)
	if err := os.MkdirAll(pLink.CodexSessionsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(rootLink, "outside.jsonl")
	mustWriteFile(t, target, `{"timestamp":"2026-12-15T14:01:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":5000,"output_tokens":500}}}}`+"\n")
	linkPath := filepath.Join(pLink.CodexSessionsDir, "rollout-symlink.jsonl")
	if err := os.Symlink(target, linkPath); err != nil {
		t.Skipf("symlinks unavailable on this platform/privilege level: %v", err)
	}

	turns, _, _, err := scan(pLink, &State{Version: 1})
	if err != nil {
		t.Fatalf("scan with symlinked rollout should skip symlink, got err: %v", err)
	}
	if len(turns) != 0 {
		t.Fatalf("expected symlinked rollout to be ignored, got %d turns", len(turns))
	}
}

func TestScanSettleValidReportAndLowMemory(t *testing.T) {
	t.Setenv("PATH", "")
	root := t.TempDir()
	p := emptyTestPaths(root)
	rollout := filepath.Join(p.CodexSessionsDir, "rollout-large.jsonl")

	// Write ~16 MB of irrelevant response_item padding + 2 settled token_count lines.
	padding := `{"type":"response_item","payload":{"content":"` + strings.Repeat("x", 4000) + `"}}` + "\n"
	if err := os.MkdirAll(filepath.Dir(rollout), 0o755); err != nil {
		t.Fatal(err)
	}
	out, err := os.Create(rollout)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = out.WriteString(`{"timestamp":"2026-12-15T14:00:00Z","type":"session_meta","payload":{"cli_version":"0.173.0"}}` + "\n")
	_, _ = out.WriteString(`{"timestamp":"2026-12-15T14:00:01Z","type":"turn_context","payload":{"model":"gpt-5.3-codex","effort":"high"}}` + "\n")
	_, _ = out.WriteString(`{"timestamp":"2026-12-15T14:01:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":10000,"output_tokens":200}},"rate_limits":{"plan_type":"pro","primary":{"used_percent":10,"window_minutes":300,"resets_at":1797361200}}}}` + "\n")
	for i := 0; i < 4096; i++ {
		_, _ = out.WriteString(padding)
	}
	_, _ = out.WriteString(`{"timestamp":"2026-12-15T14:05:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":25000,"cached_input_tokens":15000,"output_tokens":1200,"reasoning_output_tokens":400}},"rate_limits":{"plan_type":"pro","primary":{"used_percent":17,"window_minutes":300,"resets_at":1797361200}}}}` + "\n")
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}

	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)

	state := &State{Version: 1, Cursors: []Cursor{}, ClaudeWatermarks: []Watermark{}, EmittedBurstKeys: []string{}, PendingUploads: []Entry{}}
	turns, quotas, _, err := scan(p, state)
	if err != nil {
		t.Fatalf("large scan failed: %v", err)
	}
	runtime.ReadMemStats(&after)
	if after.HeapAlloc > 12<<20 {
		t.Fatalf("active heap exceeded 12 MiB target: %d bytes", after.HeapAlloc)
	}

	cfg := Config{Version: 1, MachineID: "a1b2c3d4-e5f6-4789-abcd-ef0123456789"}
	state.settle(cfg, turns, quotas)
	if len(state.PendingUploads) != 1 {
		t.Fatalf("expected 1 settled burst, got %d", len(state.PendingUploads))
	}
	rep := state.PendingUploads[0].Payload
	if !rep.valid() {
		t.Fatalf("produced invalid report: %+v", rep)
	}
	if rep.DeltaPct != 7 || rep.DeltaInputTokens != 10000 || rep.DeltaCachedTokens != 15000 || rep.DeltaOutputTokens != 800 || rep.DeltaReasoningTokens != 400 || rep.PlanTier != "pro_200" {
		t.Fatalf("unexpected settled report: %+v", rep)
	}
}

func TestScanOmpCodexTurnsOnly(t *testing.T) {
	t.Setenv("PATH", "")
	root := t.TempDir()
	p := emptyTestPaths(root)
	sessions := filepath.Join(root, "omp", "agent", "sessions")
	p.AgentSessionDirs = []string{sessions}
	p.OmpQuotaFile = filepath.Join(root, "data", "quota-omp.jsonl")

	codexTurn := `{"type":"message","id":"a1b2c3d4","parentId":null,"timestamp":"2026-12-15T14:00:00.000Z","message":{"role":"assistant","api":"openai-codex-responses","provider":"openai-codex","model":"gpt-5.3-codex","usage":{"input":1000,"output":500,"cacheRead":3000,"cacheWrite":0,"reasoningTokens":200,"totalTokens":4500}}}` + "\n"
	lines := `{"type":"session","version":3,"id":"s1","timestamp":"2026-12-15T13:59:00.000Z","cwd":"/x"}` + "\n" +
		codexTurn +
		`{"type":"model_usage","id":"b1b2c3d4","parentId":"a1b2c3d4","timestamp":"2026-12-15T14:01:00.000Z","purpose":"title","api":"openai-codex-responses","provider":"openai-codex","model":"gpt-5.3-codex-mini","usage":{"input":50,"output":10,"cacheRead":0,"cacheWrite":0}}` + "\n" +
		`{"type":"message","id":"c1","parentId":null,"timestamp":"2026-12-15T14:02:00.000Z","message":{"role":"assistant","provider":"openai","model":"gpt-5.3-codex","usage":{"input":900,"output":90}}}` + "\n" +
		`{"type":"message","id":"c2","parentId":null,"timestamp":"2026-12-15T14:02:00.000Z","message":{"role":"assistant","provider":"anthropic","model":"claude-fable-5-2","usage":{"input":900,"output":90}}}` + "\n" +
		`{"type":"message","id":"c3","parentId":null,"timestamp":"2026-12-15T14:02:00.000Z","message":{"role":"assistant","provider":"antigravity-cli","model":"gemini-4-neon","usage":{"input":900,"output":90}}}` + "\n" +
		`{"type":"message","id":"c4","parentId":null,"timestamp":"2026-12-15T14:02:00.000Z","message":{"role":"assistant","provider":"openai-codex","model":"gpt-5.3-codex","usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0}}}` + "\n" +
		`{"type":"message","id":"c5","parentId":null,"timestamp":"2026-12-15T14:02:00.000Z","message":{"role":"toolResult","toolName":"task","provider":"openai-codex","details":{"usage":{"input":900,"output":90}}}}` + "\n" +
		`{"type":"custom","customType":"foreign_session_import","id":"c6","parentId":null,"timestamp":"2026-12-15T14:02:00.000Z","data":{"source":"codex"}}` + "\n"
	main := filepath.Join(sessions, "--x--", "2026-12-15T13-59-00-000Z_s1.jsonl")
	mustWriteFile(t, main, lines)
	// Subagent sessions sit in the session's artifact folder; forks copy entries verbatim.
	mustWriteFile(t, filepath.Join(sessions, "--x--", "2026-12-15T13-59-00-000Z_s1", "0-task.jsonl"),
		`{"type":"message","id":"d1","parentId":null,"timestamp":"2026-12-15T14:03:00.000Z","message":{"role":"assistant","provider":"openai-codex","model":"gpt-5.3-codex","usage":{"input":10,"output":20,"cacheRead":30,"cacheWrite":0}}}`+"\n")
	mustWriteFile(t, filepath.Join(sessions, "--x--", "2026-12-15T14-10-00-000Z_s2.jsonl"), codexTurn)

	state := &State{Version: 1}
	turns, _, _, err := scan(p, state)
	if err != nil {
		t.Fatal(err)
	}
	if len(turns) != 3 {
		t.Fatalf("expected 3 openai-codex turns, got %d: %+v", len(turns), turns)
	}
	var first Turn
	for _, turn := range turns {
		if turn.Provider != "codex" {
			t.Fatalf("OMP turn must feed the codex stream: %+v", turn)
		}
		if turn.TimestampIso == "2026-12-15T14:00:00Z" {
			first = turn
		}
	}
	if first.InputTokens != 1000 || first.CachedTokens != 3000 || first.OutputTokens != 300 || first.ReasoningTokens != 200 || first.Model != "gpt-5.3-codex" {
		t.Fatalf("reasoning must be split out of output: %+v", first)
	}

	// OMP rewrites files in place (here a longer first line shifts every offset).
	// Only the newly appended entry may count.
	rewritten := `{"type":"title","v":1,"title":"a much longer title than before","pad":"          "}` + "\n" + lines +
		`{"type":"message","id":"e1","parentId":null,"timestamp":"2026-12-15T14:20:00.000Z","message":{"role":"assistant","provider":"openai-codex","model":"gpt-5.3-codex","usage":{"input":7,"output":0}}}` + "\n"
	mustWriteFile(t, main, rewritten)
	turns, _, _, err = scan(p, state)
	if err != nil {
		t.Fatal(err)
	}
	if len(turns) != 1 || turns[0].InputTokens != 7 {
		t.Fatalf("rewrite must only add the new entry, got %+v", turns)
	}
	if turns, _, _, _ = scan(p, state); len(turns) != 0 {
		t.Fatalf("rescan recounted %d turns", len(turns))
	}
}

func TestAgentSessionDirs(t *testing.T) {
	home := t.TempDir()
	custom := filepath.Join(t.TempDir(), "omp-config")
	mustWriteFile(t, filepath.Join(custom, "profiles", "work", "agent", "sessions", "x.jsonl"), "")
	t.Setenv("PI_CODING_AGENT_DIR", "")
	t.Setenv("XDG_DATA_HOME", "")
	t.Setenv("PI_CONFIG_DIR", custom)
	got := agentSessionDirs(home)
	want := []string{
		filepath.Join(custom, "agent", "sessions"),
		filepath.Join(custom, "profiles", "work", "agent", "sessions"),
		filepath.Join(home, ".pi", "agent", "sessions"),
	}
	if runtime.GOOS != "windows" {
		want = append(want, filepath.Join(home, ".local", "share", "omp", "sessions"))
	}
	for _, dir := range want {
		if !slices.Contains(got, dir) {
			t.Fatalf("missing %s in %v", dir, got)
		}
	}
	if slices.ContainsFunc(got, func(dir string) bool { return strings.HasPrefix(dir, filepath.Join(home, custom)) }) {
		t.Fatalf("absolute PI_CONFIG_DIR was joined onto home: %v", got)
	}

	t.Setenv("PI_CONFIG_DIR", "")
	t.Setenv("PI_CODING_AGENT_DIR", filepath.Join(home, "shared-agent"))
	if got := agentSessionDirs(home); !slices.Contains(got, filepath.Join(home, "shared-agent", "sessions")) ||
		slices.Contains(got, filepath.Join(home, ".pi", "agent", "sessions")) {
		t.Fatalf("PI_CODING_AGENT_DIR must replace both default agent dirs: %v", got)
	}
}

func TestScanPiCodexTurnsAndQuota(t *testing.T) {
	t.Setenv("PATH", "")
	root := t.TempDir()
	p := emptyTestPaths(root)
	sessions := filepath.Join(root, ".pi", "agent", "sessions")
	p.AgentSessionDirs = []string{sessions}
	p.PiQuotaFile = filepath.Join(root, "data", "quota-pi.jsonl")
	// Pi 0.73 session entries: Usage has no reasoningTokens, so output stays whole.
	mustWriteFile(t, filepath.Join(sessions, "--x--", "2026-12-15T13-59-00-000Z_s1.jsonl"),
		`{"type":"session","version":3,"id":"s1","timestamp":"2026-12-15T13:59:00.000Z","cwd":"/x"}`+"\n"+
			`{"type":"message","id":"p1","parentId":null,"timestamp":"2026-12-15T14:00:00.000Z","message":{"role":"assistant","api":"openai-codex-responses","provider":"openai-codex","model":"gpt-5.3-codex","usage":{"input":800,"output":120,"cacheRead":2000,"cacheWrite":0,"totalTokens":2920}}}`+"\n"+
			`{"type":"message","id":"p2","parentId":"p1","timestamp":"2026-12-15T14:01:00.000Z","message":{"role":"assistant","provider":"openai","model":"gpt-5.3-codex","usage":{"input":900,"output":90,"cacheRead":0,"cacheWrite":0}}}`+"\n"+
			`{"type":"message","id":"p3","parentId":"p2","timestamp":"2026-12-15T14:02:00.000Z","message":{"role":"assistant","provider":"anthropic","model":"claude-fable-5-2","usage":{"input":900,"output":90,"cacheRead":0,"cacheWrite":0}}}`+"\n")
	mustWriteFile(t, p.PiQuotaFile, `{"ts":"2026-12-15T14:00:05Z","window_type":"5h","used_percent":12.5,"resets_at":"2026-12-15T19:00:00Z"}`+"\n")

	turns, quotas, _, err := scan(p, &State{Version: 1})
	if err != nil {
		t.Fatal(err)
	}
	if len(turns) != 1 || turns[0].Provider != "codex" || turns[0].InputTokens != 800 || turns[0].CachedTokens != 2000 || turns[0].OutputTokens != 120 || turns[0].ReasoningTokens != 0 {
		t.Fatalf("only the openai-codex Pi turn may count: %+v", turns)
	}
	if len(quotas) != 1 || quotas[0].Provider != "codex" || quotas[0].WindowType != "5h" || quotas[0].UsedPercent != 12.5 {
		t.Fatalf("quota-pi.jsonl must join the codex quota stream: %+v", quotas)
	}
}

func TestOmpSeenStoreFloor(t *testing.T) {
	s := newOmpSeenStore(nil, 0)
	for i := range ompSeenLimit + 10 {
		s.add(OmpMark{ID: fmt.Sprint(i), TimestampMs: int64(ompSeenLimit + 10 - i)})
	}
	s.trim()
	if len(s.items) != ompSeenLimit || s.floorMs != 10 {
		t.Fatalf("kept %d marks with floor %d", len(s.items), s.floorMs)
	}
	if s.add(OmpMark{ID: "old", TimestampMs: 10}) || s.add(OmpMark{ID: "0", TimestampMs: ompSeenLimit + 10}) || !s.add(OmpMark{ID: "new", TimestampMs: 11}) {
		t.Fatal("floor or dedupe broken")
	}
}

func TestParseOmpUsageOutput(t *testing.T) {
	sample := `{"generatedAt":1797350400000,"reports":[{"provider":"openai-codex","fetchedAt":1797350400000,"limits":[
		{"id":"openai-codex:primary","label":"5 hours","scope":{"provider":"openai-codex","windowId":"5h","shared":true},"window":{"id":"5h","label":"5 hours","durationMs":18000000,"resetsAt":1797361200000},"amount":{"used":42,"limit":100,"usedFraction":0.42,"unit":"percent"},"status":"ok"},
		{"id":"openai-codex:secondary","label":"7 days","scope":{"provider":"openai-codex","windowId":"7d","shared":true},"window":{"id":"7d","label":"7 days","durationMs":604800000,"resetsAt":1797800000000},"amount":{"used":13.5,"limit":100,"usedFraction":0.135,"unit":"percent"}},
		{"id":"openai-codex:spark:primary","label":"5 hours (Spark)","scope":{"provider":"openai-codex","windowId":"5h","tier":"spark"},"window":{"id":"5h","durationMs":18000000,"resetsAt":1797361200000},"amount":{"usedFraction":0.9,"unit":"percent"}},
		{"id":"openai-codex:spend-cap","label":"Spend cap","scope":{"provider":"openai-codex","windowId":"spend-cap"},"window":{"id":"spend-cap","label":"Spend cap"},"amount":{"usedFraction":0.5,"unit":"credits"}}
	],"metadata":{"planType":"pro","email":"x@example.com","accountId":"acct"}},
	{"provider":"anthropic","fetchedAt":1797350400000,"limits":[],"metadata":{}}],"accountsWithoutUsage":[],"disabledCredentials":[],"capacity":{}}`
	got := parseOmpUsageOutput([]byte(sample))
	if len(got) != 2 || got[0].WindowType != "5h" || got[0].UsedPercent != 42 || got[0].DetectedPlanTier != "pro_200" ||
		got[0].ResetsAtIso != "2026-12-15T19:00:00Z" || got[0].TimestampIso != "2026-12-15T16:00:00Z" ||
		got[1].WindowType != "7d" || got[1].UsedPercent != 13.5 || got[0].Provider != "codex" {
		t.Fatalf("unexpected omp quotas: %+v", got)
	}
	twoAccounts := strings.Replace(sample, `{"provider":"anthropic"`, `{"provider":"openai-codex"`, 1)
	if parseOmpUsageOutput([]byte(twoAccounts)) != nil {
		t.Fatal("several Codex accounts must not record quotas")
	}

	root := t.TempDir()
	p := emptyTestPaths(root)
	p.OmpQuotaFile = filepath.Join(root, "data", "quota-omp.jsonl")
	t.Setenv("PATH", "")
	if err := appendQuotaLog(p.OmpQuotaFile, got); err != nil {
		t.Fatal(err)
	}
	_, quotas, _, err := scan(p, &State{Version: 1})
	if err != nil || len(quotas) != 2 || quotas[0].Provider != "codex" || quotas[0].DetectedPlanTier != "pro_200" {
		t.Fatalf("stored omp quotas not read back as codex: %v %+v", err, quotas)
	}
}
