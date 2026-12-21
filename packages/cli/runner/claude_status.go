package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"
)

// Claude Code runs this mode on every status line refresh. It mirrors
// runClaudeHookCommand and recordClaudeStatusLineSnapshot in the TypeScript CLI.
// Keep these rules in sync. It runs the installed launcher's own code and never
// launches a downloaded release or resolves a package from the network.

type claudeStatusWindow struct {
	UsedPercentage *float64 `json:"used_percentage"`
	ResetsAt       *float64 `json:"resets_at"`
}

type claudeStatusInput struct {
	Version *string `json:"version"`
	Model   *struct {
		ID          *string `json:"id"`
		DisplayName *string `json:"display_name"`
	} `json:"model"`
	RateLimits *struct {
		FiveHour *claudeStatusWindow `json:"five_hour"`
		SevenDay *claudeStatusWindow `json:"seven_day"`
	} `json:"rate_limits"`
}

type claudeStatusLine struct {
	Ts         string  `json:"ts"`
	WindowType string  `json:"window_type"`
	Used       float64 `json:"used_percent"`
	ResetsAt   string  `json:"resets_at"`
	Model      string  `json:"model"`
	CliVersion string  `json:"cli_version"`
	Plan       string  `json:"detected_plan_tier,omitempty"`
	AccountTag string  `json:"account_tag,omitempty"`
}

// The hook passes both directories on every platform, so it works without the
// scheduler's settings file and never changes Claude Code's PATH.
func hookDirectories(dirs []string) (string, string, error) {
	if len(dirs) != 2 || !filepath.IsAbs(dirs[0]) || !filepath.IsAbs(dirs[1]) {
		return "", "", errors.New("expected absolute configuration and data directories")
	}
	return dirs[0], dirs[1], nil
}

// claudeStatusArgs splits `--claude-status [dirs...] [--chain command]`.
func claudeStatusArgs(args []string) (dirs []string, chain string) {
	for i := 0; i < len(args); i++ {
		if args[i] == "--chain" && i+1 < len(args) {
			chain = args[i+1]
			i++
			continue
		}
		dirs = append(dirs, args[i])
	}
	return dirs, chain
}

func recordClaudeStatus(input []byte, quotaFile string, now time.Time, plan func() string, identifier ...func() []string) int {
	var data claudeStatusInput
	if json.Unmarshal(input, &data) != nil || data.RateLimits == nil {
		return 0
	}
	windows := []struct {
		kind string
		win  *claudeStatusWindow
	}{{"5h", data.RateLimits.FiveHour}, {"7d", data.RateLimits.SevenDay}}
	usable := false
	for _, w := range windows {
		// A present window needs both numbers, like the TypeScript schema.
		if w.win != nil && (w.win.UsedPercentage == nil || w.win.ResetsAt == nil) {
			return 0
		}
		usable = usable || (w.win != nil && *w.win.ResetsAt > 0)
	}
	if !usable {
		return 0
	}
	ts := formatUtcIsoMs(now.UnixMilli())
	tier := plan()
	tag := ""
	if data.RateLimits.SevenDay != nil && *data.RateLimits.SevenDay.ResetsAt > 0 && len(identifier) > 0 && identifier[0] != nil {
		tag = accountTag("claude", unixSecondsToIsoUtc(*data.RateLimits.SevenDay.ResetsAt), identifier[0]())
	}
	model := ""
	if data.Model != nil && data.Model.ID != nil {
		model = *data.Model.ID
	}
	version := "unknown"
	if data.Version != nil {
		version = normalizeCliVersion(*data.Version)
	}
	var lines []byte
	count := 0
	for _, w := range windows {
		if w.win == nil || *w.win.ResetsAt <= 0 {
			continue
		}
		line, err := json.Marshal(claudeStatusLine{ts, w.kind, clampRoundPercent(*w.win.UsedPercentage),
			unixSecondsToIsoUtc(*w.win.ResetsAt), normalizeModelID(model, "unknown"), version, tier, tag})
		if err != nil {
			return 0
		}
		lines = append(append(lines, line...), '\n')
		count++
	}
	if os.MkdirAll(filepath.Dir(quotaFile), 0700) != nil || safePath(quotaFile) != nil {
		return 0
	}
	f, err := os.OpenFile(quotaFile, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return 0
	}
	_, err = f.Write(lines)
	if f.Close() != nil || err != nil {
		return 0
	}
	return count
}

func readClaudeAuthStatus() (claudeStatus, bool) {
	exe, err := exec.LookPath("claude")
	if err != nil {
		return claudeStatus{}, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	output, err := backgroundCommand(ctx, exe, "auth", "status", "--json").Output()
	var status claudeStatus
	// Status can contain account details. Never log the response or error.
	if err != nil || json.Unmarshal(output, &status) != nil || !status.LoggedIn {
		return claudeStatus{}, false
	}
	return status, true
}

// claudeStatusPlan returns a detected plan only when no explicit override exists.
func claudeStatusPlan(conf string) string {
	var c Config
	if readJSON(filepath.Join(conf, "config.json"), &c) == nil && c.PlanTiers["claude"] != "" {
		return ""
	}
	status, ok := readClaudeAuthStatus()
	if !ok {
		return ""
	}
	return status.tier()
}

func claudeStatusHook(args []string, stdin io.Reader, stdout, stderr io.Writer) {
	dirs, chain := claudeStatusArgs(args)
	input, _ := io.ReadAll(io.LimitReader(stdin, 16<<20))
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		conf, data, err := hookDirectories(dirs)
		if err == nil {
			// One status call serves both the plan and the account tag. Its output stays in memory.
			var loaded bool
			var status claudeStatus
			var ok bool
			getStatus := func() (claudeStatus, bool) {
				if !loaded {
					status, ok = readClaudeAuthStatus()
					loaded = true
				}
				return status, ok
			}
			recordClaudeStatus(
				input,
				filepath.Join(data, "quota-claude.jsonl"),
				time.Now(),
				func() string {
					var c Config
					if readJSON(filepath.Join(conf, "config.json"), &c) == nil && c.PlanTiers["claude"] != "" {
						return ""
					}
					if st, valid := getStatus(); valid {
						return st.tier()
					}
					return ""
				},
				func() []string {
					if st, valid := getStatus(); valid {
						return claudeAccountIdentifier(st.Subscription, st.OrgID, st.Email)
					}
					return nil
				},
			)
		}
	}()
	if chain != "" {
		cmd := shellCommand(chain)
		cmd.Stdout, cmd.Stderr = stdout, stderr
		if pipe, err := cmd.StdinPipe(); err == nil {
			if cmd.Start() == nil {
				// Static status lines can exit before reading stdin. Still wait for their output.
				pipe.Write(input)
				pipe.Close()
				cmd.Wait()
			} else {
				pipe.Close()
			}
		}
	}
	wg.Wait()
}
