package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

func isKnownProxyModel(provider, model string) bool {
	switch provider {
	case "codex":
		return strings.HasPrefix(model, "gpt-") ||
			strings.HasPrefix(model, "codex-") ||
			model == "o1" || strings.HasPrefix(model, "o1-") ||
			model == "o3" || strings.HasPrefix(model, "o3-") ||
			model == "o4" || strings.HasPrefix(model, "o4-")
	case "claude":
		return strings.HasPrefix(model, "claude-")
	default:
		return false
	}
}

type proxyAccount struct {
	Organization string `json:"organization_type"`
	Rate         string `json:"rate_limit_tier"`
	Success      *int64 `json:"success"`
	AuthIndex    string `json:"auth_index"`
	Type         string
	Provider     string
	Disabled     bool
	IDToken      struct {
		Plan string `json:"plan_type"`
	} `json:"id_token"`
	Models map[string]json.RawMessage `json:"model_quotas"`
}

type proxyModel struct {
	Observed string `json:"observed_at"`
	Signals  map[string]string
}

type proxyUsage struct {
	AuthIndex string `json:"auth_index"`
	Timestamp string
	Model     string
	Failed    bool
	Effort    string `json:"reasoning_effort"`
	Tokens    *struct {
		Input     *int64 `json:"input_tokens"`
		Output    *int64 `json:"output_tokens"`
		Reasoning int64  `json:"reasoning_tokens"`
		Cached    int64  `json:"cached_tokens"`
		Read      *int64 `json:"cache_read_tokens"`
		Write     int64  `json:"cache_creation_tokens"`
	}
	Breakdown *struct {
		Version      *int   `json:"schema_version"`
		Unclassified *int64 `json:"unclassified_tokens"`
		Input        struct {
			Uncached *int64 `json:"uncached_tokens"`
			Read     *int64 `json:"cache_read_tokens"`
			Write    *int64 `json:"cache_write_tokens"`
		}
		Output struct {
			Visible   *int64 `json:"non_reasoning_tokens"`
			Reasoning *int64 `json:"reasoning_tokens"`
		}
	} `json:"token_breakdown"`
}

func (a proxyAccount) provider() string {
	if a.Type != "" {
		return a.Type
	}
	return a.Provider
}

func (a proxyAccount) claudePlan(fallback string) string {
	switch a.Organization {
	case "claude_team":
		if fallback == "claude_team_standard" || fallback == "claude_team_premium" {
			return fallback
		}
		return ""
	case "claude_pro":
		return "claude_pro_20"
	case "", "claude_max":
		switch a.Rate {
		case "default_claude_pro":
			return "claude_pro_20"
		case "default_claude_max_5x":
			return "claude_max_100"
		case "default_claude_max_20x":
			return "claude_max_200"
		case "":
			if a.Organization == "" {
				return fallback
			}
		}
	}
	return ""
}

func (a proxyAccount) snapshots(enabledAt int64, fallback string) map[string]Quota {
	latest := map[string]Quota{}
	observed := map[string]int64{}
	provider := a.provider()
	if provider != "codex" && provider != "claude" {
		return latest
	}
	// Equal timestamps keep the lexicographically first model.
	names := make([]string, 0, len(a.Models))
	for name := range a.Models {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		var model proxyModel
		if json.Unmarshal(a.Models[name], &model) != nil {
			continue
		}
		ms, ok := parseTimestampMs(model.Observed)
		if !ok || ms < enabledAt {
			continue
		}
		h := map[string]string{}
		for k, v := range model.Signals {
			h[strings.ToLower(k)] = strings.TrimSpace(v)
		}
		slots := []string{"5h", "7d"}
		tier := a.claudePlan(fallback)
		if provider == "codex" {
			slots = []string{"primary", "secondary"}
			plan := h["x-codex-plan-type"]
			if plan == "" {
				plan = a.IDToken.Plan
			}
			tier = mapCodexPlanType(&plan)
		}
		for _, slot := range slots {
			window := slot
			prefix := "anthropic-ratelimit-unified-" + slot
			used, reset, scale := prefix+"-utilization", prefix+"-reset", 100.0
			if provider == "codex" {
				prefix = "x-codex-" + slot
				minutes, _ := strconv.ParseFloat(h[prefix+"-window-minutes"], 64)
				window = classifyWindowMinutes(minutes)
				used, reset, scale = prefix+"-used-percent", prefix+"-reset-at", 1
			}
			_, hasUsed := h[used]
			_, hasReset := h[reset]
			if window == "" || observed[window] >= ms || (provider == "claude" && !hasUsed && !hasReset) {
				continue
			}
			observed[window] = ms
			delete(latest, window)
			if !slices.Contains(providerPlans[provider], tier) {
				continue
			}
			pct, e1 := strconv.ParseFloat(h[used], 64)
			pct *= scale
			seconds, e2 := strconv.ParseInt(h[reset], 10, 64)
			if e1 != nil || e2 != nil || !(pct >= 0 && pct <= 100) || seconds >= 1e10 || seconds <= ms/1000 {
				continue
			}
			latest[window] = Quota{Provider: provider, WindowType: window, DetectedPlanTier: tier, UsedPercent: pct, TimestampMs: ms, TimestampIso: formatUtcIsoMs(ms), ResetsAtIso: formatUtcIsoMs(seconds * 1000)}
		}
	}
	return latest
}

func (u proxyUsage) hasRequiredFields() bool {
	t, b := u.Tokens, u.Breakdown
	if u.Timestamp == "" || u.Model == "" || t == nil || t.Input == nil || t.Output == nil {
		return false
	}
	return b == nil || (b.Version != nil && b.Unclassified != nil && b.Input.Uncached != nil &&
		b.Input.Read != nil && b.Input.Write != nil && b.Output.Visible != nil && b.Output.Reasoning != nil)
}

func (u proxyUsage) turn(provider string) (Turn, bool) {
	t, b := u.Tokens, u.Breakdown
	ms, ok := parseTimestampMs(u.Timestamp)
	if !ok || !u.hasRequiredFields() {
		return Turn{}, false
	}
	cached, write, reasoning := t.Cached, t.Write, t.Reasoning
	if t.Read != nil {
		cached = *t.Read
	}
	input, output := *t.Input, *t.Output-reasoning
	if provider == "codex" {
		input -= cached + write
	}
	if b != nil && *b.Version == 2 {
		if *b.Unclassified > 0 {
			return Turn{}, false
		}
		input, cached, write = *b.Input.Uncached, *b.Input.Read, *b.Input.Write
		output, reasoning = *b.Output.Visible, *b.Output.Reasoning
	}
	if min(input, cached, write, output, reasoning) < 0 || input+cached+write+output+reasoning <= 0 {
		return Turn{}, false
	}

	model := normalizeModelID(u.Model, "unknown")
	if !isKnownProxyModel(provider, model) {
		model = "unknown"
	}
	return Turn{Provider: provider, TimestampMs: ms, TimestampIso: formatUtcIsoMs(ms), Model: model, ReasoningEffort: normalizeReasoningEffort(u.Effort), CliVersion: "unknown", Turns: 1, InputTokens: input, CachedTokens: cached, CacheWriteTokens: write, OutputTokens: output, ReasoningTokens: reasoning}, true
}

func settleProxy(c Config, prev *proxyCursor, files []proxyAccount, rows []json.RawMessage, now int64) *proxyCursor {
	next := &proxyCursor{Incomplete: map[string][]int64{}, Checked: now, Success: map[string]int64{}, Snapshots: map[string]Quota{}, Trailing: map[string][]Turn{}, Preview: []Entry{}}
	continuous := prev != nil && now >= prev.Checked && now-prev.Checked <= c.Proxy.Retention*1000
	usage := map[string][]proxyUsage{}
	incomplete := map[string][]int64{}
	for _, raw := range rows {
		// Unmarshal may partially fill a struct on type errors. Recover the
		// routing fields separately so a bad row still marks its account.
		var u proxyUsage
		err := json.Unmarshal(raw, &u)
		if err != nil {
			var route struct {
				AuthIndex string `json:"auth_index"`
				Timestamp string
			}
			_ = json.Unmarshal(raw, &route)
			u.AuthIndex, u.Timestamp = route.AuthIndex, route.Timestamp
		}
		if ms, ok := parseTimestampMs(u.Timestamp); ok && ms < c.Proxy.EnabledAt {
			continue
		}
		if u.AuthIndex == "" {
			next.DroppedRows++
			continue
		}
		if err != nil || !u.hasRequiredFields() {
			ms, _ := parseTimestampMs(u.Timestamp)
			incomplete[u.AuthIndex] = append(incomplete[u.AuthIndex], ms)
			continue
		}
		if !u.Failed {
			usage[u.AuthIndex] = append(usage[u.AuthIndex], u)
		}
	}
	claudeCount := 0
	for _, file := range files {
		if !file.Disabled && file.provider() == "claude" {
			claudeCount++
		}
	}
	for _, file := range files {
		provider := file.provider()
		if file.Disabled || file.AuthIndex == "" || (provider != "claude" && provider != "codex") {
			continue
		}
		account := fmt.Sprintf("%x", sha256.Sum256([]byte(provider+":"+file.AuthIndex)))
		fallback, explicit := c.Proxy.ClaudePlans[account]
		if !explicit && claudeCount == 1 {
			fallback = c.PlanTiers["claude"]
		}
		next.Success[account] = *file.Success
		gap := true
		if continuous {
			prior, ok := prev.Success[account]
			gap = !ok || *file.Success < prior || *file.Success-prior > int64(len(usage[file.AuthIndex]))
		}
		rejected := incomplete[file.AuthIndex]
		fresh := make([]Turn, 0, len(usage[file.AuthIndex]))
		for _, row := range usage[file.AuthIndex] {
			t, ok := row.turn(provider)
			if !ok {
				ms, _ := parseTimestampMs(row.Timestamp)
				rejected = append(rejected, ms)
				continue
			}
			fresh = append(fresh, t)
		}
		windows := file.snapshots(c.Proxy.EnabledAt, fallback)
		for _, window := range []string{"5h", "7d"} {
			q := windows[window]
			id := fmt.Sprintf("%x", sha256.Sum256([]byte(provider+":"+file.AuthIndex+":"+window)))
			var old Quota
			var turns []Turn
			missing := slices.Clone(rejected)
			if continuous {
				missing = append(missing, prev.Incomplete[id]...)
				old = prev.Snapshots[id]
				turns = prev.Trailing[id]
			}
			if q.TimestampMs < old.TimestampMs {
				q = old
			}
			partial := gap
			// Zero marks an unknown time until this window advances.
			slices.Sort(missing)
			for _, ms := range slices.Compact(missing) {
				if ms > q.TimestampMs || (ms == 0 && (old.Provider == "" || q.TimestampMs <= old.TimestampMs)) {
					next.Incomplete[id] = append(next.Incomplete[id], ms)
				} else if ms == 0 || ms > old.TimestampMs {
					partial = true
				}
			}
			if q.Provider == "" {
				continue
			}
			turns = append(turns, fresh...)
			next.Snapshots[id] = q
			interval := []Turn{}
			for _, t := range turns {
				if t.TimestampMs > q.TimestampMs {
					if t.TimestampMs >= now-(3*time.Hour).Milliseconds() {
						next.Trailing[id] = append(next.Trailing[id], t)
					}
				} else if t.TimestampMs > old.TimestampMs {
					interval = append(interval, t)
				}
			}
			if partial || old.TimestampMs < c.Proxy.EnabledAt || old.Provider == "" || old.TimestampMs >= q.TimestampMs || len(interval) == 0 {
				continue
			}
			// Keep plan overrides from replacing the account's observed Codex tier.
			batch := State{}
			batch.settle(Config{MachineID: c.MachineID}, interval, []Quota{old, q})
			for _, entry := range batch.PendingUploads {
				if !entry.Payload.valid() {
					continue
				}
				entry.Key = "proxy:" + id + ":" + entry.Key
				next.Preview = append(next.Preview, entry)
			}
		}
	}
	return next
}

var errNoCredentialsRoute = errors.New("CLIProxyAPI v8 credentials route unavailable")
var errQueueSettings = errors.New("Enable CLIProxyAPI usage statistics and set queue retention to at least 900 seconds.")
var errProxy = errors.New("CLIProxyAPI collection failed. Check management access and queue settings.")

func (s *State) collectProxy(c Config, statePath string) error {
	p := c.Proxy
	var protocol float64
	if p.LockProtocol != nil && (json.Unmarshal(p.LockProtocol, &protocol) != nil || protocol != 1) {
		return errors.New("Unsupported proxy lock protocol. Update the native runner.")
	}
	base, err := url.Parse(p.URL)
	if err != nil || base.Hostname() == "" || base.User != nil || strings.ContainsAny(p.URL, "?#@\\") {
		return errProxy
	}
	if !slices.Contains([]string{"", "/v0/management", "/v8/management"}, strings.TrimSuffix(base.EscapedPath(), "/")) || p.Retention < 900 || p.Retention > 3600 {
		return errProxy
	}
	local := slices.Contains([]string{"127.0.0.1", "localhost", "::1"}, base.Hostname())
	if base.Scheme != "https" && !(local && base.Scheme == "http") {
		return errProxy
	}
	if !filepath.IsAbs(p.KeyFile) || strings.HasPrefix(filepath.ToSlash(p.KeyFile), "//") || strings.EqualFold(filepath.Base(p.KeyFile), "reporter.key") || safePath(p.KeyFile) != nil {
		return errProxy
	}
	info, err := os.Lstat(p.KeyFile)
	if err != nil || !info.Mode().IsRegular() {
		return errProxy
	}
	data, err := os.ReadFile(p.KeyFile)
	key := bytes.TrimSpace(data)
	if err != nil || len(key) == 0 || bytes.ContainsAny(key, "\r\n") {
		return errProxy
	}
	client := http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	root := base.Scheme + "://" + base.Host
	management := root + "/v8/management"
	get := func(endpoint string, target any) error {
		req, err := http.NewRequest("GET", management+endpoint, nil)
		if err != nil {
			return errProxy
		}
		req.Header.Set("Authorization", "Bearer "+string(key))
		res, err := client.Do(req)
		if err != nil {
			return errProxy
		}
		defer res.Body.Close()
		if res.StatusCode == 404 && endpoint == "/credentials" {
			return errNoCredentialsRoute
		}
		if res.StatusCode != 200 {
			return errProxy
		}
		body, err := io.ReadAll(res.Body)
		if err != nil || bytes.Contains(body, key) || json.Unmarshal(body, target) != nil {
			return errProxy
		}
		return nil
	}
	var auth struct{ Files []json.RawMessage }
	settingsPath, queue := "/config/observability/usage", "/observability/usage/queue"
	err = get("/credentials", &auth)
	if err == errNoCredentialsRoute {
		management = root + "/v0/management"
		settingsPath, queue = "/config", "/usage-queue"
		err = get("/auth-files", &auth)
	}
	if err != nil || auth.Files == nil {
		return errProxy
	}
	files := make([]proxyAccount, 0, len(auth.Files))
	for _, raw := range auth.Files {
		var file proxyAccount
		if json.Unmarshal(raw, &file) == nil && file.Success != nil && *file.Success >= 0 && *file.Success <= 1<<53-1 {
			files = append(files, file)
		} else if file.Type == "claude" || file.Provider == "claude" {
			// A malformed Claude credential can still make the global tier ambiguous.
			c.PlanTiers = nil
		}
	}
	var settings struct {
		Enabled   bool  `json:"usage-statistics-enabled"`
		Retention int64 `json:"redis-usage-queue-retention-seconds"`
	}
	if err := get(settingsPath, &settings); err != nil {
		return err
	}
	if !settings.Enabled || settings.Retention < 900 {
		return errQueueSettings
	}
	effective := *p
	effective.Retention = min(p.Retention, settings.Retention)
	c.Proxy = &effective
	// Invalidate before the destructive read, even if saving the new cursor later fails.
	prev := s.Proxy
	s.Proxy = nil
	if prev != nil {
		if err := saveJSON(statePath, s); err != nil {
			// No queue request was made. A later local checkpoint can retry.
			s.Proxy = prev
			return errProxy
		}
	}
	started := time.Now().UnixMilli()
	var rows []json.RawMessage
	if get(queue+"?count=10000", &rows) != nil || rows == nil || len(rows) >= 10000 {
		return errors.New("CLIProxyAPI queue response incomplete. Starting a new baseline.")
	}
	// Bound the gap from the previous request's start through this response.
	s.Proxy = settleProxy(c, prev, files, rows, time.Now().UnixMilli())
	s.Proxy.Checked = started
	for _, q := range s.Proxy.Snapshots {
		s.LastQuotaMs[q.Provider] = max(s.LastQuotaMs[q.Provider], q.TimestampMs)
	}
	for _, entry := range s.Proxy.Preview {
		if !slices.Contains(s.EmittedBurstKeys, entry.Key) {
			s.PendingUploads = append(s.PendingUploads, entry)
			s.EmittedBurstKeys = append(s.EmittedBurstKeys, entry.Key)
		}
	}
	return nil
}
