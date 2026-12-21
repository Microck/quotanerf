package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

// The TypeScript hook checks the same fixture in packages/cli/test/cli.test.ts.
func TestClaudeStatusMatchesFixture(t *testing.T) {
	var fixture struct {
		Now   time.Time
		Cases []struct {
			Name  string
			Plan  string
			Input json.RawMessage
			Lines []map[string]any
		}
	}
	if err := readJSON("../test/claude-status.json", &fixture); err != nil {
		t.Fatal(err)
	}
	for _, c := range fixture.Cases {
		file := filepath.Join(t.TempDir(), "data", "quota-claude.jsonl")
		asked := 0
		n := recordClaudeStatus(c.Input, file, fixture.Now, func() string { asked++; return c.Plan })
		var got []map[string]any
		raw, _ := os.ReadFile(file)
		for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
			if line == "" {
				continue
			}
			var row map[string]any
			if err := json.Unmarshal([]byte(line), &row); err != nil {
				t.Fatal(c.Name, err)
			}
			got = append(got, row)
		}
		if len(c.Lines) == 0 {
			if n != 0 || len(got) != 0 || asked != 0 {
				t.Fatalf("%s: wrote %d lines, asked for plan %d times", c.Name, n, asked)
			}
			continue
		}
		if n != len(c.Lines) || !reflect.DeepEqual(got, c.Lines) {
			t.Fatalf("%s: got %v, want %v", c.Name, got, c.Lines)
		}
	}
	if recordClaudeStatus([]byte("{"), filepath.Join(t.TempDir(), "q.jsonl"), fixture.Now, func() string { return "" }) != 0 {
		t.Fatal("accepted invalid JSON")
	}
}

func TestClaudeStatusArgs(t *testing.T) {
	dirs, chain := claudeStatusArgs([]string{"/conf dir", "/data", "--chain", "my-status --flag"})
	if !reflect.DeepEqual(dirs, []string{"/conf dir", "/data"}) || chain != "my-status --flag" {
		t.Fatal(dirs, chain)
	}
	if dirs, chain = claudeStatusArgs(nil); dirs != nil || chain != "" {
		t.Fatal(dirs, chain)
	}
}

func TestClaudeStatusHookChainsAndRecords(t *testing.T) {
	dir := t.TempDir()
	// An explicit plan skips the local claude status check.
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"plan_tiers":{"claude":"claude_pro_20"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", "")
	input := `{"version":"2.1.312","model":{"id":"claude-sonnet-4-6"},"rate_limits":{"five_hour":{"used_percentage":14.5,"resets_at":1797361200}}}`
	chain, static := "/bin/cat; echo ' done'", "echo static"
	forwarded := func(s string) bool { return s == input+" done\n" }
	if runtime.GOOS == "windows" {
		// PATH is cleared above so LookPath("claude") stays empty; invoke findstr by full path like /bin/cat on Unix.
		findstr := filepath.Join(cmp.Or(os.Getenv("SystemRoot"), `C:\Windows`), "System32", "findstr.exe")
		chain = `"` + findstr + `" "^" & echo done`
		forwarded = func(s string) bool { return strings.Contains(s, input) && strings.Contains(s, "done") }
	}
	var out bytes.Buffer
	claudeStatusHook([]string{dir, dir, "--chain", chain}, strings.NewReader(input), &out, &out)
	if !forwarded(out.String()) {
		t.Fatalf("chained status line got %q", out.String())
	}
	raw, err := os.ReadFile(filepath.Join(dir, "quota-claude.jsonl"))
	if err != nil || !strings.Contains(string(raw), `"used_percent":14.5`) || strings.Contains(string(raw), "detected_plan_tier") {
		t.Fatalf("quota line %q, %v", raw, err)
	}

	// A static status line can exit before reading a large input.
	out.Reset()
	big := `{"ignored":"` + strings.Repeat("x", 1<<20) + `"}`
	claudeStatusHook([]string{dir, dir, "--chain", static}, strings.NewReader(big), &out, &out)
	if strings.TrimSpace(out.String()) != "static" {
		t.Fatalf("static status line got %q", out.String())
	}

	// Without directories the hook still runs the chained status line.
	out.Reset()
	claudeStatusHook([]string{"--chain", static}, strings.NewReader(input), &out, &out)
	if strings.TrimSpace(out.String()) != "static" {
		t.Fatalf("chain without directories got %q", out.String())
	}
}

func TestClaudeStatusPlanDetection(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a shell script as a fake claude command")
	}
	dir := t.TempDir()
	status := `{"loggedIn":true,"subscriptionType":"max","planTier":"max_5x"}`
	if err := os.WriteFile(filepath.Join(dir, "claude"), []byte("#!/bin/sh\necho '"+status+"'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	if got := claudeStatusPlan(dir); got != "claude_max_100" {
		t.Fatalf("detected %q", got)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"plan_tiers":{"claude":"claude_team_premium"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if got := claudeStatusPlan(dir); got != "" {
		t.Fatalf("override still detected %q", got)
	}

	// Hook emits weekly account_tag on both 5h and 7d lines even with an explicit plan override, without storing orgId/email.
	teamStatus := `{"loggedIn":true,"subscriptionType":"team","orgId":"00000000-0000-4000-8000-0000000007ea","email":"dev@example.com"}`
	if err := os.WriteFile(filepath.Join(dir, "claude"), []byte("#!/bin/sh\necho '"+teamStatus+"'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	input := `{"version":"2.1.312","model":{"id":"claude-sonnet-4-6"},"rate_limits":{"five_hour":{"used_percentage":20,"resets_at":1797361200},"seven_day":{"used_percentage":10,"resets_at":1797960000}}}`
	var out bytes.Buffer
	claudeStatusHook([]string{dir, dir}, strings.NewReader(input), &out, &out)
	raw, err := os.ReadFile(filepath.Join(dir, "quota-claude.jsonl"))
	wantTag := accountTag("claude", unixSecondsToIsoUtc(1797960000), claudeAccountIdentifier("team", "00000000-0000-4000-8000-0000000007ea", "dev@example.com"))
	if err != nil || strings.Count(string(raw), `"account_tag":"`+wantTag+`"`) != 2 || strings.Contains(string(raw), "example.com") || strings.Contains(string(raw), "0000000007ea") {
		t.Fatalf("unexpected tagged hook output: %s %v", raw, err)
	}
}
