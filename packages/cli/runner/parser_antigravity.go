package main

import (
	"bytes"
	"cmp"
	"context"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aymanbagabas/go-pty"
)

var (
	bufPlannerResponse = []byte("PLANNER_RESPONSE")
	bufModel           = []byte("MODEL")
)

func isRelevantAgyLineBytes(lineBytes []byte) bool {
	return bytes.Contains(lineBytes, bufPlannerResponse) || bytes.Contains(lineBytes, bufModel)
}

type agyTranscriptLine struct {
	Source          string   `json:"source"`
	Type            string   `json:"type"`
	CreatedAt       *string  `json:"created_at"`
	Model           *string  `json:"model"`
	InputTokens     *float64 `json:"input_tokens"`
	CacheReadTokens *float64 `json:"cache_read_tokens"`
	OutputTokens    *float64 `json:"output_tokens"`
	ThinkingTokens  *float64 `json:"thinking_tokens"`
}

type agySettings struct {
	Model *string `json:"model"`
}

type agyUsageBucket struct {
	CamelFraction     *float64 `json:"remainingFraction"`
	CamelReset        *string  `json:"resetTime"`
	ID                *string  `json:"id"`
	RemainingFraction *float64 `json:"remaining_fraction"`
	ResetTime         *string  `json:"reset_time"`
}

type agyUsageGroup struct {
	Buckets []agyUsageBucket `json:"buckets"`
}

type agyUsageData struct {
	Plan   *string         `json:"plan"`
	Tier   *string         `json:"tier"`
	Groups []agyUsageGroup `json:"groups"`
}

type agyUsageCommand struct {
	Name string        `json:"name"`
	Data *agyUsageData `json:"data"`
}

type agyUsageOutput struct {
	Status  string           `json:"status"`
	Command *agyUsageCommand `json:"command"`
}

type agyQuotaLogEntry struct {
	DetectedPlanTier string  `json:"detected_plan_tier,omitempty"`
	Ts               string  `json:"ts"`
	WindowType       string  `json:"window_type"`
	UsedPercent      float64 `json:"used_percent"`
	ResetsAt         string  `json:"resets_at"`
	CliVersion       string  `json:"cli_version,omitempty"`
	AccountTag       string  `json:"account_tag,omitempty"`
}

func mapAgyBucketWindow(lowerBucketID string) string {
	if lowerBucketID == "gemini-5h" || strings.HasSuffix(lowerBucketID, "-5h") {
		return "5h"
	}
	if lowerBucketID == "gemini-weekly" || strings.HasSuffix(lowerBucketID, "-weekly") || strings.HasSuffix(lowerBucketID, "-7d") {
		return "7d"
	}
	return ""
}

const agyAmbiguousUltra = "google_ai_ultra_ambiguous"

func agyTier(label string) string {
	normalized := strings.Join(strings.Fields(strings.NewReplacer("-", " ", "_", " ").Replace(strings.ToLower(strings.TrimSpace(label)))), " ")
	switch normalized {
	case "pro", "google ai pro", "g1 pro", "g1 pro tier":
		return "google_ai_pro_20"
	case "ultra 100", "ultra 5x", "ultra lite", "google ai ultra 100", "google ai ultra 5x", "google ai ultra lite", "g1 ultra lite", "g1 ultra lite tier":
		return "google_ai_ultra_100"
	case "ultra 200", "ultra 20x", "google ai ultra 200", "google ai ultra 20x", "g1 ultra", "g1 ultra tier":
		return "google_ai_ultra_200"
	}
	return ""
}

func isAmbiguousAgyUltra(label string) bool {
	normalized := strings.Join(strings.Fields(strings.NewReplacer("-", " ", "_", " ").Replace(strings.ToLower(strings.TrimSpace(label)))), " ")
	return normalized == "ultra" || normalized == "google ai ultra"
}

type agyPlan struct {
	Tier       string `json:"tier"`
	Reset      string `json:"reset"`
	AccountTag string `json:"account_tag,omitempty"`
}

// The status payload also contains personal data. Only persist this allowlist.
// The email is read only to derive the account tag and is never stored.
func recordAgyPlan(dir string, input io.Reader) {
	var status struct {
		Plan  string                    `json:"plan_tier"`
		Email string                    `json:"email"`
		Quota map[string]agyUsageBucket `json:"quota"`
	}
	if json.NewDecoder(io.LimitReader(input, 1<<20)).Decode(&status) != nil {
		return
	}
	file := filepath.Join(dir, "agy-plan.json")
	if safePath(file) != nil {
		return
	}
	tier := agyTier(status.Plan)
	if tier == "" && isAmbiguousAgyUltra(status.Plan) {
		tier = agyAmbiguousUltra
	}
	weekly := status.Quota["gemini-weekly"]
	reset := cmp.Or(weekly.ResetTime, weekly.CamelReset)
	if tier == "" || reset == nil {
		os.Remove(file)
		return
	}
	when, err := time.Parse(time.RFC3339, *reset)
	if err != nil {
		os.Remove(file)
		return
	}
	weeklyReset := when.UTC().Format(time.RFC3339Nano)
	next := agyPlan{tier, weeklyReset, accountTag("antigravity", weeklyReset, []string{normalizeEmail(status.Email)})}
	var prev agyPlan
	if readJSON(file, &prev) == nil && prev == next {
		return
	}
	tmp, err := os.CreateTemp(dir, ".agy-plan-*")
	if err != nil {
		return
	}
	defer os.Remove(tmp.Name())
	encoded, _ := json.Marshal(next)
	_, err = tmp.Write(encoded)
	if tmp.Close() == nil && err == nil {
		os.Rename(tmp.Name(), file)
	}
}

// matchingAgyPlan applies the status-line plan only while its weekly reset matches
// this usage reading.
func matchingAgyPlan(dir string, groups []agyUsageGroup, now int64) agyPlan {
	var plan agyPlan
	if dir == "" || readJSON(filepath.Join(dir, "agy-plan.json"), &plan) != nil {
		return agyPlan{}
	}
	if plan.Tier == agyAmbiguousUltra {
		plan.Tier = ""
	} else if !slices.Contains(providerPlans["antigravity"], plan.Tier) {
		return agyPlan{}
	}
	reset, ok := parseTimestampMs(plan.Reset)
	if !ok || reset <= now {
		return agyPlan{}
	}
	for _, g := range groups {
		for _, b := range g.Buckets {
			if b.ID != nil && *b.ID == "gemini-weekly" {
				if until, valid := parseTimestampMs(derefStr(cmp.Or(b.ResetTime, b.CamelReset))); valid && until == reset {
					plan.AccountTag = validAccountTag(plan.AccountTag)
					return plan
				}
			}
		}
	}
	return agyPlan{}
}

// parseAgyUsageOutput parses JSON from `agy usage --json` or
// `agy -p "/usage" --output-format json`, ignoring unused pools with epoch 1970 resets.
func parseAgyUsageOutput(jsonBytes []byte, observedAtIso, cliVersion, dir string) []Quota {
	var parsed agyUsageOutput
	if err := json.Unmarshal(jsonBytes, &parsed); err != nil {
		return nil
	}
	if parsed.Command == nil || parsed.Command.Data == nil {
		return nil
	}

	tsMs, ok := parseTimestampMs(observedAtIso)
	if !ok {
		return nil
	}
	label := parsed.Command.Data.Plan
	if label == nil {
		label = parsed.Command.Data.Tier
	}
	matched := matchingAgyPlan(dir, parsed.Command.Data.Groups, tsMs)
	plan := matched.Tier
	if label != nil {
		plan = agyTier(*label)
	}
	normVer := normalizeCliVersion(cliVersion)
	seenWindow := make(map[string]bool, 2)
	var snapshots []Quota

	for _, group := range parsed.Command.Data.Groups {
		for _, bucket := range group.Buckets {
			bucket.RemainingFraction = cmp.Or(bucket.RemainingFraction, bucket.CamelFraction)
			bucket.ResetTime = cmp.Or(bucket.ResetTime, bucket.CamelReset)
			if bucket.ID == nil || bucket.RemainingFraction == nil || bucket.ResetTime == nil {
				continue
			}
			if *bucket.RemainingFraction < 0 || *bucket.RemainingFraction > 1 {
				continue
			}
			lowerID := strings.ToLower(*bucket.ID)
			isPrimaryGemini := strings.HasPrefix(lowerID, "gemini-")
			windowType := mapAgyBucketWindow(lowerID)
			if windowType == "" {
				continue
			}
			if !isPrimaryGemini && seenWindow[windowType] {
				continue
			}

			resetMs, ok := parseTimestampMs(*bucket.ResetTime)
			if !ok || resetMs <= 0 {
				continue
			}

			usedPercent := clampRoundPercent((1 - *bucket.RemainingFraction) * 100)
			snapshots = append(snapshots, Quota{
				Provider:         "antigravity",
				TimestampMs:      tsMs,
				TimestampIso:     observedAtIso,
				WindowType:       windowType,
				UsedPercent:      usedPercent,
				ResetsAtIso:      formatUtcIsoMs(resetMs),
				CliVersion:       normVer,
				DetectedPlanTier: plan,
				AccountTag:       matched.AccountTag,
			})
			if isPrimaryGemini {
				seenWindow[windowType] = true
			}
		}
	}
	return snapshots
}

func agyToolRoot(home string) string {
	platform, arch := runtime.GOOS, runtime.GOARCH
	if platform == "windows" {
		platform = "win32"
	}
	if arch == "amd64" {
		arch = "x64"
	}
	return filepath.Join(home, ".t3", "tools", "antigravity-acp", platform+"-"+arch)
}

func resolveAgy() string {
	if bin, err := exec.LookPath("agy"); err == nil {
		return bin
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	root := agyToolRoot(home)
	var active struct {
		ReleaseID string `json:"releaseId"`
	}
	if readJSON(filepath.Join(root, "active.json"), &active) != nil || len(active.ReleaseID) != 64 {
		return ""
	}
	if _, err := hex.DecodeString(active.ReleaseID); err != nil {
		return ""
	}
	name := "agy"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	binary := filepath.Join(root, "versions", active.ReleaseID, name)
	if safePath(binary) != nil {
		return ""
	}
	bin, err := exec.LookPath(binary)
	if err != nil {
		return ""
	}
	return bin
}

var (
	csrfFlagRe     = regexp.MustCompile(`--csrf_token(?:=|\s+)([^\s"']+)`)
	listenPortRe   = regexp.MustCompile(`(?:127\.0\.0\.1|localhost|\[::1\]|\*):(\d+)\b`)
	antigravityRe  = regexp.MustCompile(`(?i)antigravity`)
)

// parseAgyUserStatusTier extracts only userStatus.userTier.id from a local
// Antigravity language_server GetUserStatus response. All personal fields are ignored.
func parseAgyUserStatusTier(body []byte) string {
	var resp struct {
		UserStatus *struct {
			UserTier *struct {
				ID string `json:"id"`
			} `json:"userTier"`
		} `json:"userStatus"`
	}
	if json.Unmarshal(body, &resp) != nil || resp.UserStatus == nil || resp.UserStatus.UserTier == nil {
		return ""
	}
	return agyTier(resp.UserStatus.UserTier.ID)
}

type localAgyServer struct {
	pid  int
	csrf string
}

func discoverLocalAgyServers(ctx context.Context) []localAgyServer {
	var out []byte
	var err error
	if runtime.GOOS == "windows" {
		ps := `Get-CimInstance Win32_Process -Filter "Name LIKE 'language_server%'" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`
		out, err = backgroundCommand(ctx, "powershell", "-NoProfile", "-NonInteractive", "-Command", ps).Output()
	} else {
		out, err = backgroundCommand(ctx, "ps", "-ax", "-o", "pid=,command=").Output()
	}
	if err != nil {
		return nil
	}
	var servers []localAgyServer
	for _, line := range strings.Split(string(out), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || !strings.Contains(strings.ToLower(trimmed), "language_server") || !antigravityRe.MatchString(trimmed) {
			continue
		}
		m := csrfFlagRe.FindStringSubmatch(trimmed)
		if m == nil {
			continue
		}
		fields := strings.Fields(trimmed)
		if len(fields) < 2 {
			continue
		}
		pid, err := strconv.Atoi(fields[0])
		if err != nil || pid <= 0 {
			continue
		}
		servers = append(servers, localAgyServer{pid: pid, csrf: m[1]})
	}
	return servers
}

func listeningLocalPorts(ctx context.Context, pid int) []int {
	var out []byte
	var err error
	if runtime.GOOS == "windows" {
		ps := fmt.Sprintf(`Get-NetTCPConnection -OwningProcess %d -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort`, pid)
		out, err = backgroundCommand(ctx, "powershell", "-NoProfile", "-NonInteractive", "-Command", ps).Output()
		if err != nil {
			return nil
		}
		var ports []int
		for _, line := range strings.Split(string(out), "\n") {
			if p, err := strconv.Atoi(strings.TrimSpace(line)); err == nil && p > 0 && p < 65536 && !slices.Contains(ports, p) {
				ports = append(ports, p)
			}
		}
		return ports
	}
	out, err = backgroundCommand(ctx, "lsof", "-nP", "-a", "-p", strconv.Itoa(pid), "-iTCP", "-sTCP:LISTEN").Output()
	if err != nil && runtime.GOOS == "linux" {
		out, err = backgroundCommand(ctx, "ss", "-tlnp").Output()
		if err == nil {
			pidTag := fmt.Sprintf("pid=%d,", pid)
			var filtered []string
			for _, line := range strings.Split(string(out), "\n") {
				if strings.Contains(line, pidTag) {
					filtered = append(filtered, line)
				}
			}
			out = []byte(strings.Join(filtered, "\n"))
		}
	}
	if err != nil {
		return nil
	}
	var ports []int
	for _, m := range listenPortRe.FindAllStringSubmatch(string(out), -1) {
		if p, err := strconv.Atoi(m[1]); err == nil && p > 0 && p < 65536 && !slices.Contains(ports, p) {
			ports = append(ports, p)
		}
	}
	return ports
}

func queryLocalAgyUserStatus(ctx context.Context, client *http.Client, scheme string, port int, csrf string) string {
	url := fmt.Sprintf("%s://127.0.0.1:%d/exa.language_server_pb.LanguageServerService/GetUserStatus", scheme, port)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, strings.NewReader(`{"metadata":{"ideName":"antigravity","extensionName":"antigravity","locale":"en"}}`))
	if err != nil {
		return ""
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Connect-Protocol-Version", "1")
	req.Header.Set("X-Codeium-Csrf-Token", csrf)
	resp, err := client.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return ""
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return ""
	}
	return parseAgyUserStatusTier(body)
}

// probeAgyLocalServerTier queries an already-running local Antigravity
// language_server on 127.0.0.1 to resolve userTier.id (e.g. g1-ultra-lite-tier
// vs g1-ultra-tier) without reading OAuth tokens or making external network calls.
func probeAgyLocalServerTier() string {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	servers := discoverLocalAgyServers(ctx)
	if len(servers) == 0 {
		return ""
	}
	// Localhost-only transport: Antigravity's local language_server uses a self-signed cert on 127.0.0.1.
	client := &http.Client{
		Timeout: 1200 * time.Millisecond,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // 127.0.0.1 loopback only
		},
	}
	for _, srv := range servers {
		for _, port := range listeningLocalPorts(ctx, srv.pid) {
			if tier := queryLocalAgyUserStatus(ctx, client, "https", port, srv.csrf); tier != "" {
				return tier
			}
			if tier := queryLocalAgyUserStatus(ctx, client, "http", port, srv.csrf); tier != "" {
				return tier
			}
		}
	}
	return ""
}

// probeAgyStatusLinePlan runs agy briefly in a background PTY with a temporary
// --settings statusLine pointing at this binary (--agy-status), so T3 Code and
// headless agy users get agy-plan.json populated without opening agy manually
// or modifying their settings.json. Throttled to once per 6 hours.
func probeAgyStatusLinePlan(agyBin, dir string) {
	if agyBin == "" || dir == "" {
		return
	}
	stampFile := filepath.Join(dir, "agy-plan-probe.ts")
	if info, err := os.Stat(stampFile); err == nil && time.Since(info.ModTime()) < 6*time.Hour {
		return
	}
	_ = os.WriteFile(stampFile, []byte(time.Now().UTC().Format(time.RFC3339)), 0600)

	exe, err := os.Executable()
	if err != nil || exe == "" {
		return
	}
	var cmdStr string
	if runtime.GOOS == "windows" {
		cmdStr = fmt.Sprintf(`"%s" --agy-status`, exe)
	} else {
		cmdStr = fmt.Sprintf("'%s' --agy-status", strings.ReplaceAll(exe, "'", "'\\''"))
	}
	settingsJSON, err := json.Marshal(map[string]any{
		"statusLine": map[string]any{
			"type":    "command",
			"command": cmdStr,
		},
	})
	if err != nil {
		return
	}
	terminal, err := pty.New()
	if err != nil {
		return
	}
	defer terminal.Close()
	_ = terminal.Resize(120, 30)
	cmd := terminal.Command(agyBin, "--settings", string(settingsJSON))
	cmd.Dir = dir
	if cmd.Start() != nil {
		return
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}()
	go func() { _, _ = io.Copy(io.Discard, terminal) }()

	planFile := filepath.Join(dir, "agy-plan.json")
	var beforeMod time.Time
	if info, err := os.Stat(planFile); err == nil {
		beforeMod = info.ModTime()
	}
	deadline := time.After(8 * time.Second)
	tick := time.NewTicker(300 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-deadline:
			return
		case <-tick.C:
			if info, err := os.Stat(planFile); err == nil && info.ModTime().After(beforeMod) {
				return
			}
		}
	}
}

// pollAgyUsageCli queries the local agy CLI for current quota usage and appends
// settled samples to quotaFilePath. Absent or failing CLIs are ignored cleanly;
// only safePath violations are returned as errors.
func pollAgyUsageCli(quotaFilePath string) error {
	if quotaFilePath == "" || strings.TrimSpace(os.Getenv("PATH")) == "" {
		return nil
	}
	if err := safePath(quotaFilePath); err != nil {
		return err
	}

	agyBin := resolveAgy()
	if agyBin == "" {
		return nil
	}

	nowIso := formatUtcIsoMs(time.Now().UnixMilli())

	var (
		verOut   []byte
		verErr   error
		usageOut []byte
		usageErr error
		wg       sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		verOut, verErr = backgroundCommand(ctx, agyBin, "--version").Output()
	}()
	go func() {
		defer wg.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		usageOut, usageErr = backgroundCommand(ctx, agyBin, "usage", "--json").Output()
	}()
	wg.Wait()

	cliVersion := "unknown"
	if verErr == nil {
		cliVersion = normalizeCliVersion(string(verOut))
	}

	stdout := usageOut
	if usageErr != nil {
		if errors.Is(usageErr, exec.ErrNotFound) || errors.Is(usageErr, os.ErrNotExist) {
			return nil
		}
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		fallbackOut, fallbackErr := backgroundCommand(ctx, agyBin, "-p", "/usage", "--output-format", "json").Output()
		cancel()
		if fallbackErr != nil {
			return nil
		}
		stdout = fallbackOut
	}

	dataDir := filepath.Dir(quotaFilePath)
	quotas := parseAgyUsageOutput(stdout, nowIso, cliVersion, dataDir)
	if len(quotas) > 0 && quotas[0].DetectedPlanTier == "" {
		tier := probeAgyLocalServerTier()
		if tier == "" {
			probeAgyStatusLinePlan(agyBin, dataDir)
			if reparsed := parseAgyUsageOutput(stdout, nowIso, cliVersion, dataDir); len(reparsed) > 0 && reparsed[0].DetectedPlanTier != "" {
				quotas = reparsed
			}
		} else {
			for i := range quotas {
				quotas[i].DetectedPlanTier = tier
			}
		}
	}
	return appendQuotaLog(quotaFilePath, quotas)
}

// appendQuotaLog appends polled quota windows (agy or omp) to a QuotaNerf quota log.
func appendQuotaLog(quotaFilePath string, snapshots []Quota) error {
	if len(snapshots) == 0 {
		return nil
	}

	if err := safePath(quotaFilePath); err != nil {
		return err
	}
	if info, lerr := os.Lstat(quotaFilePath); lerr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(quotaFilePath), 0o755); err != nil {
		return nil
	}

	f, err := os.OpenFile(quotaFilePath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil
	}
	defer f.Close()

	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, s := range snapshots {
		if err := enc.Encode(agyQuotaLogEntry{
			Ts:               s.TimestampIso,
			WindowType:       s.WindowType,
			UsedPercent:      s.UsedPercent,
			ResetsAt:         s.ResetsAtIso,
			CliVersion:       s.CliVersion,
			DetectedPlanTier: s.DetectedPlanTier,
			AccountTag:       s.AccountTag,
		}); err != nil {
			return nil
		}
	}
	_, _ = f.Write(buf.Bytes())
	return nil
}

func readDefaultAgyModel(settingsFilePath string) (string, error) {
	if settingsFilePath == "" {
		return "unknown", nil
	}
	if err := safePath(settingsFilePath); err != nil {
		return "unknown", err
	}
	info, err := os.Lstat(settingsFilePath)
	if err != nil {
		return "unknown", nil
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return "unknown", nil
	}

	f, err := os.Open(settingsFilePath)
	if err != nil {
		return "unknown", nil
	}
	defer f.Close()

	raw, err := io.ReadAll(io.LimitReader(f, 1<<20))
	if err != nil {
		return "unknown", nil
	}
	var settings agySettings
	if err := json.Unmarshal(raw, &settings); err != nil || settings.Model == nil {
		return "unknown", nil
	}
	return normalizeModelID(*settings.Model, "unknown"), nil
}

func processAgyTranscriptLine(line []byte, defaultModel string, turns *[]Turn) {
	var step agyTranscriptLine
	if err := json.Unmarshal(line, &step); err != nil {
		return
	}
	if (step.Type != "PLANNER_RESPONSE" && step.Source != "MODEL") || step.CreatedAt == nil {
		return
	}
	tsMs, ok := parseTimestampMs(*step.CreatedAt)
	if !ok {
		return
	}

	inputTokens := roundNonNegInt64(step.InputTokens)
	cachedTokens := roundNonNegInt64(step.CacheReadTokens)
	rawOutput := roundNonNegInt64(step.OutputTokens)
	reasoningTokens := roundNonNegInt64(step.ThinkingTokens)
	nonReasoningOutput := max(0, rawOutput-reasoningTokens)
	if inputTokens+cachedTokens+nonReasoningOutput+reasoningTokens <= 0 {
		return
	}

	*turns = append(*turns, Turn{
		Provider:         "antigravity",
		TimestampMs:      tsMs,
		TimestampIso:     formatUtcIsoMs(tsMs),
		Model:            normalizeModelID(derefStr(step.Model), defaultModel),
		ReasoningEffort:  "unknown",
		CliVersion:       "unknown",
		InputTokens:      inputTokens,
		CachedTokens:     cachedTokens,
		CacheWriteTokens: 0,
		OutputTokens:     nonReasoningOutput,
		ReasoningTokens:  reasoningTokens,
		Turns:            1,
	})
}

// T3 stores ACP transcripts separately. Never combine multiple managed profiles.
func managedBrain(home string) string {
	if home == "" {
		return ""
	}
	root := filepath.Join(home, ".t3", "userdata", "providers", "antigravity")
	entries, err := os.ReadDir(root)
	if err != nil {
		return ""
	}
	var brain string
	for _, e := range entries {
		if !e.IsDir() || len(e.Name()) != 64 {
			continue
		}
		if _, err := hex.DecodeString(e.Name()); err != nil {
			continue
		}
		if brain != "" {
			return ""
		}
		brain = filepath.Join(root, e.Name(), "antigravity-acp", "brain")
	}
	if resolved, err := filepath.EvalSymlinks(brain); err != nil || resolved != brain {
		return ""
	}
	return brain
}

// scanAntigravityLogs incrementally scans Antigravity conversation transcripts,
// preferring transcript_full.jsonl over transcript.jsonl per directory, and
// reads stored Antigravity quota snapshots.
func scanAntigravityLogs(
	p Paths,
	cursors *cursorStore,
	chunkBuf []byte,
) ([]Turn, []Quota, error) {
	var allTranscripts []string
	appBrain := ""
	if p.HomeDir != "" {
		appBrain = filepath.Join(p.HomeDir, ".gemini", "antigravity", "brain")
	}
	for _, root := range slices.Compact([]string{p.AntigravityBrainDir, appBrain, managedBrain(p.HomeDir)}) {
		files, err := walkMatchingFiles(root, func(_ string, name string) bool { return name == "transcript_full.jsonl" || name == "transcript.jsonl" })
		if err != nil {
			return nil, nil, err
		}
		allTranscripts = append(allTranscripts, files...)
	}

	// Deduplicate per parent directory, preferring transcript_full.jsonl.
	byDir := make(map[string]string, len(allTranscripts))
	for _, fp := range allTranscripts {
		dir := filepath.Dir(fp)
		if _, exists := byDir[dir]; !exists || filepath.Base(fp) == "transcript_full.jsonl" {
			byDir[dir] = fp
		}
	}
	files := make([]string, 0, len(byDir))
	for _, fp := range byDir {
		files = append(files, fp)
	}
	slices.Sort(files)

	defaultModel := "unknown"
	if len(files) > 0 {
		var err error
		defaultModel, err = readDefaultAgyModel(p.AntigravitySettingsFile)
		if err != nil {
			return nil, nil, err
		}
	}

	var turns []Turn
	for _, filePath := range files {
		prev, _ := cursors.get(filePath)
		res, err := streamAppendedLines(
			filePath,
			prev.Offset,
			chunkBuf,
			nil,
			isRelevantAgyLineBytes,
			func(line []byte) {
				processAgyTranscriptLine(line, defaultModel, &turns)
			},
		)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, nil, err
		}
		if res.bytesRead == 0 {
			continue
		}

		cursors.set(Cursor{
			Path:      filePath,
			Offset:    res.nextOffset,
			InodeSize: res.fileSize,
		})
	}

	quotas, err := readStoredQuotaFile("antigravity", p.AntigravityQuotaFile, cursors, chunkBuf)
	if err != nil {
		return nil, nil, err
	}
	return turns, quotas, nil
}
