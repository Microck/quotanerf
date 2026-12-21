package main

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aymanbagabas/go-pty"
	"github.com/hinshun/vt10x"
)

type claudeProbe struct {
	Checked int64  `json:"checked_ms"`
	Outcome string `json:"outcome"`
}

type claudeStatus struct {
	LoggedIn     bool   `json:"loggedIn"`
	Subscription string `json:"subscriptionType"`
	Plan         string `json:"planTier"`
	// Identity behind the account tag. Kept in memory only, never stored or sent.
	OrgID string `json:"orgId"`
	Email string `json:"email"`
}

// tagSamples tags every reading of one probe with the weekly window's reset.
func (a claudeStatus) tagSamples(samples []Quota) {
	if !a.LoggedIn {
		return
	}
	for _, q := range samples {
		if q.WindowType != "7d" {
			continue
		}
		tag := accountTag("claude", q.ResetsAtIso, claudeAccountIdentifier(a.Subscription, a.OrgID, a.Email))
		for i := range samples {
			samples[i].AccountTag = tag
		}
		return
	}
}

// tier maps signed-in status to a plan. Team seats come back as "team" with
// planTier "other" for both Standard and Premium, so they stay unmapped and
// need an explicit claude_team_standard or claude_team_premium override.
func (a claudeStatus) tier() string {
	switch strings.ToLower(a.Subscription) {
	case "pro":
		return "claude_pro_20"
	case "ultra":
		return "claude_max_200"
	case "max":
		switch a.Plan {
		case "max_5x":
			return "claude_max_100"
		case "max_20x":
			return "claude_max_200"
		}
	}
	return ""
}

func (s *State) checkClaude(paths Paths, c Config, readings []Quota) []Quota {
	now := time.Now().UTC()
	for _, q := range readings {
		if q.Provider == "claude" && now.UnixMilli()-q.TimestampMs < 15*60*1000 {
			s.ClaudeProbe = nil
			return nil
		}
	}
	if now.Sub(time.UnixMilli(s.LastQuotaMs["claude"])) < 15*time.Minute {
		return nil
	}
	if prev := s.ClaudeProbe; prev != nil {
		interval := 15 * time.Minute
		if prev.Outcome != "read" {
			interval = time.Hour
		}
		if now.Sub(time.UnixMilli(prev.Checked)) < interval {
			return nil
		}
	}
	exe, err := exec.LookPath("claude")
	if err != nil {
		return nil
	}
	probe := &claudeProbe{now.UnixMilli(), "launch_failed"}
	s.ClaudeProbe = probe
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	output, err := backgroundCommand(ctx, exe, "auth", "status", "--json").Output()
	var status claudeStatus
	if json.Unmarshal(output, &status) != nil {
		return nil
	}
	if !status.LoggedIn {
		probe.Outcome = "signed_out"
		return nil
	}
	if err != nil {
		return nil
	}
	tier := c.PlanTiers["claude"]
	if tier == "" {
		tier = status.tier()
	}
	if tier == "" {
		probe.Outcome = "unknown_plan"
		return nil
	}
	dir := filepath.Join(filepath.Dir(paths.ClaudeQuotaFile), "claude-usage")
	samples, outcome := probeUsage(exe, dir, tier)
	probe.Outcome = outcome
	status.tagSamples(samples)
	return samples
}

func emptyProbeDir(dir string) bool {
	real, err := filepath.EvalSymlinks(dir)
	if err != nil || real != dir || !privateUsageDir(dir) {
		return false
	}
	entries, err := os.ReadDir(dir)
	return err == nil && len(entries) == 0
}

func trustKey(screen, dir string, moved bool) string {
	var lines []string
	for _, line := range strings.Split(screen, "\n") {
		if l := strings.TrimSpace(line); l != "" {
			lines = append(lines, l)
		}
	}
	n := len(lines)
	if n < 6 || strings.Count(screen, "Accessing workspace:") != 1 || strings.Count(screen, "Quick safety check:") != 1 ||
		!strings.EqualFold(lines[n-1], "Enter to confirm · Esc to cancel") {
		return ""
	}
	start := slices.Index(lines, "Accessing workspace:")
	if start < 0 || start+2 >= n-3 || lines[start+1] != dir || !strings.HasPrefix(lines[start+2], "Quick safety check:") {
		return ""
	}
	no, yes := lines[n-3], lines[n-2]
	if no == "No, exit" && (yes == "> Yes, I trust this folder" || yes == "❯ Yes, I trust this folder") {
		return "\r"
	}
	if !moved && (no == "> No, exit" || no == "❯ No, exit") && yes == "Yes, I trust this folder" {
		return "\x1b[B"
	}
	return ""
}

func onboardingKey(screen string) string {
	lower := strings.ToLower(screen)
	if strings.Contains(lower, "choose the text style") && strings.Contains(lower, "enter to continue") {
		return "\r"
	}
	return ""
}

func sameUsageSamples(a, b []Quota) bool {
	if len(a) == 0 || len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].WindowType != b[i].WindowType || a[i].UsedPercent != b[i].UsedPercent || a[i].ResetsAtIso != b[i].ResetsAtIso {
			return false
		}
	}
	return true
}

// Only the built-in /usage command is supplied. Never answer prompts outside
// a verified empty probe folder. Keep terminal output in memory.
func probeUsage(exe, dir, tier string) ([]Quota, string) {
	err := createUsageDir(dir)
	if (err != nil && !os.IsExist(err)) || !emptyProbeDir(dir) {
		return nil, "unsafe_folder"
	}
	terminal, err := pty.New()
	if err != nil {
		return nil, "launch_failed"
	}
	defer terminal.Close()
	const width, height = 155, 50
	if terminal.Resize(width, height) != nil {
		return nil, "launch_failed"
	}
	cmd := terminal.Command(exe, "--safe-mode", "/usage")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1", "TZ=UTC", "LANG=en_US.UTF-8", "PWD="+dir)
	if cmd.Start() != nil {
		return nil, "launch_failed"
	}
	defer func() { cmd.Process.Kill(); cmd.Wait() }()
	view := vt10x.New(vt10x.WithSize(width, height))
	finished := make(chan struct{})
	go func() { io.Copy(view, io.LimitReader(terminal, 1<<20)); close(finished); io.Copy(io.Discard, terminal) }()
	tick := time.NewTicker(300 * time.Millisecond)
	defer tick.Stop()
	deadline := time.After(16 * time.Second)
	moved, confirmed, onboarded := false, false, false
	outcome := "unavailable"
	var stableSamples []Quota
	for {
		select {
		case <-finished:
			return nil, outcome
		case <-deadline:
			return nil, outcome
		case <-tick.C:
			screen := view.String()
			if !onboarded {
				if key := onboardingKey(screen); key != "" {
					if !emptyProbeDir(dir) {
						return nil, "unsafe_folder"
					}
					if _, err := terminal.Write([]byte(key)); err != nil {
						return nil, outcome
					}
					onboarded = true
					continue
				}
			}
			if strings.Contains(strings.ToLower(screen), "quick safety check:") {
				outcome = "trust_required"
				if confirmed {
					continue
				}
				if !emptyProbeDir(dir) {
					return nil, outcome
				}
				key := trustKey(screen, dir, moved)
				if key != "" {
					if _, err := terminal.Write([]byte(key)); err != nil {
						return nil, outcome
					}
					moved = true
					confirmed = key == "\r"
				}
				continue
			}
			samples := parseClaudeUsage(screen, tier, time.Now().UTC())
			if len(samples) == 0 {
				stableSamples = nil
				continue
			}
			// Compare parsed usage values rather than the raw terminal buffer so
			// unrelated animated spinners (e.g. "Scanning local sessions...") do
			// not prevent convergence.
			if sameUsageSamples(stableSamples, samples) {
				return samples, "read"
			}
			stableSamples = samples
		}
	}
}

var usagePct = regexp.MustCompile(`\b([0-9]{1,3}(?:\.[0-9]+)?)%\s+(used|left)\b`)
var usageReset = regexp.MustCompile(`(?i)resets\s+(?:([a-z]{3})\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\((?:UTC|Etc/UTC|GMT)\)`)

func claudeReset(text string, now time.Time, window string) (time.Time, bool) {
	m := usageReset.FindStringSubmatch(text)
	if m == nil {
		return time.Time{}, false
	}
	hour, _ := strconv.Atoi(m[3])
	minute, _ := strconv.Atoi(m[4])
	if hour < 1 || hour > 12 || minute >= 60 {
		return time.Time{}, false
	}
	hour %= 12
	if strings.EqualFold(m[5], "pm") {
		hour += 12
	}
	year, month, day := now.Date()
	if m[1] != "" {
		mon, err := time.Parse("Jan", m[1])
		if err != nil {
			return time.Time{}, false
		}
		month = mon.Month()
		day, _ = strconv.Atoi(m[2])
		if now.Month() == 12 && month == 1 {
			year++
		}
	}
	reset := time.Date(year, month, day, hour, minute, 0, 0, time.UTC)
	if reset.Day() != day {
		return time.Time{}, false
	}
	if !reset.After(now) && m[1] == "" {
		reset = reset.AddDate(0, 0, 1)
	}
	limit := 7 * 24 * time.Hour
	if window == "5h" {
		limit = 5 * time.Hour
	}
	return reset, reset.After(now) && reset.Sub(now) <= limit+time.Minute
}

func parseClaudeUsage(screen, tier string, now time.Time) []Quota {
	var samples []Quota
	var window string
	var pct *float64
	for _, line := range strings.Split(screen, "\n") {
		text := strings.ToLower(strings.Join(strings.Fields(line), " "))
		if strings.HasPrefix(text, "current ") {
			window = ""
			pct = nil
			switch text {
			case "current session":
				window = "5h"
			case "current week (all models)", "current week":
				window = "7d"
			}
			continue
		}
		if window == "" {
			continue
		}
		if m := usagePct.FindStringSubmatch(text); m != nil {
			value, _ := strconv.ParseFloat(m[1], 64)
			if value > 100 {
				window = ""
				continue
			}
			if m[2] == "left" {
				value = 100 - value
			}
			pct = &value
		}
		if !strings.Contains(text, "resets ") {
			continue
		}
		if reset, ok := claudeReset(text, now, window); ok && pct != nil {
			samples = append(samples, Quota{Provider: "claude", TimestampMs: now.UnixMilli(), TimestampIso: formatUtcIsoMs(now.UnixMilli()), WindowType: window, UsedPercent: *pct, ResetsAtIso: formatUtcIsoMs(reset.UnixMilli()), DetectedPlanTier: tier, CliVersion: "unknown", Model: "unknown"})
		}
		window = ""
	}
	return samples
}
