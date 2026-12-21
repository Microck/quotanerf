package main

import (
	"bytes"
	"cmp"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"slices"
	"strings"
	"time"
)

// Use the same closed outbound schema as packages/shared/src/schemas.ts.
// Only Report values are serialized, never log lines or arbitrary maps.
var (
	modelPattern     = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,63}$`)
	versionPattern   = regexp.MustCompile(`^(unknown|[0-9]+\.[0-9]+\.[0-9]+(-[a-z0-9.-]{1,32})?)$`)
	machinePattern   = regexp.MustCompile(`^[a-f0-9-]{16,64}$`)
	timestampPattern = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$`)
)

func (r Report) valid() bool {
	if r.SchemaVersion != 1 || !modelPattern.MatchString(r.Model) || !versionPattern.MatchString(r.CliVersion) || !machinePattern.MatchString(r.MachineID) {
		return false
	}
	if r.AccountTag != "" && !accountTagPattern.MatchString(r.AccountTag) {
		return false
	}
	if !slices.Contains(providerPlans[r.Provider], r.PlanTier) ||
		!slices.Contains([]string{"none", "low", "medium", "high", "xhigh", "unknown"}, r.ReasoningEffort) ||
		(r.WindowType != "5h" && r.WindowType != "7d") {
		return false
	}
	for _, stamp := range []string{r.StartTs, r.EndTs, r.WindowResetsAtBucket, r.BucketUtc} {
		if !timestampPattern.MatchString(stamp) {
			return false
		}
		if _, err := time.Parse(time.RFC3339Nano, stamp); err != nil {
			return false
		}
	}
	for _, n := range []int64{r.DeltaInputTokens, r.DeltaOutputTokens, r.DeltaCachedTokens, r.DeltaCacheWriteTokens, r.DeltaReasoningTokens} {
		if n < 0 || n > maxTokenCount {
			return false
		}
	}
	if !(r.DeltaPct >= 0 && r.DeltaPct <= 100 && r.Turns >= 0 && r.Turns <= maxTurnCount) {
		return false
	}
	body, err := json.Marshal(r)
	return err == nil && batchWrapperBytes+len(body) <= maxIngestBatchBytes
}

// post sends v1 bursts and v2 reports. The array keeps its v1 name.
func post(client *http.Client, endpoint, token string, reports []any) (int, error) {
	body, err := json.Marshal(struct {
		Bursts []any `json:"bursts"`
	}{reports})
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	der, err := hex.DecodeString(token)
	if err != nil {
		return 0, err
	}
	parsed, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return 0, err
	}
	key, ok := parsed.(ed25519.PrivateKey)
	if !ok {
		return 0, fmt.Errorf("invalid reporter key")
	}
	now := time.Now().UnixMilli()
	sig := ed25519.Sign(key, append([]byte(fmt.Sprintf("qn-v1:%d:", now)), body...))
	req.Header.Set("Authorization", fmt.Sprintf("Ed25519 %x.%d.%x", []byte(key.Public().(ed25519.PublicKey)), now, sig))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return 0, fmt.Errorf("report upload failed (HTTP %d)", resp.StatusCode)
	}
	var reply struct {
		Accepted, Diagnostics, Excluded *int
		Outcomes                        []struct {
			Index  *int
			Status string
		}
	}
	err = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&reply)
	invalid := errors.New("incomplete acknowledgment, keeping batch for retry")
	if err != nil || reply.Accepted == nil || reply.Diagnostics == nil || reply.Excluded == nil || len(reply.Outcomes) != len(reports) {
		return 0, invalid
	}
	for i, o := range reply.Outcomes {
		if o.Index == nil || *o.Index != i || !slices.Contains([]string{"accepted", "web_bleed_diagnostic", "overlap_excluded", "outlier_excluded", "monotonicity_rejected"}, o.Status) {
			return 0, invalid
		}
	}
	return resp.StatusCode, nil
}

func (s *State) deliver(endpoint, token, statePath, logPath string) error {
	if err := safePath(logPath); err != nil {
		return err
	}
	client := &http.Client{
		Timeout: 30 * time.Second,
		CheckRedirect: func(next *http.Request, via []*http.Request) error {
			first := via[0]
			if len(via) > 3 || next.URL.Scheme != first.URL.Scheme || next.URL.Host != first.URL.Host {
				return http.ErrUseLastResponse
			}
			switch next.Response.StatusCode {
			case 307, 308:
				return nil
			case 301:
				// Go normally converts this POST to a GET.
				next.Method, next.ContentLength, next.GetBody = first.Method, first.ContentLength, first.GetBody
				var err error
				next.Body, err = first.GetBody()
				return err
			default:
				return http.ErrUseLastResponse
			}
		},
	}
	// Drop permanently invalid queued entries (for example retired plan tiers from
	// an older collector version) so one bad report cannot wedge later uploads.
	validUploads := s.PendingUploads[:0]
	for _, item := range s.PendingUploads {
		if item.Payload.valid() {
			validUploads = append(validUploads, item)
		}
	}
	validReports := make([]EntryV2, 0, len(s.PendingReports))
	droppedProviders := map[string]bool{}
	for _, item := range s.PendingReports {
		if item.Payload.valid() {
			validReports = append(validReports, item)
		} else if item.Payload.Provider != "" && item.Payload.AccountTag == "" {
			droppedProviders[item.Payload.Provider] = true
		}
	}
	if len(validUploads) != len(s.PendingUploads) || len(validReports) != len(s.PendingReports) {
		s.PendingUploads, s.PendingReports = validUploads, validReports
		s.markDroppedReportRestarts(droppedProviders)
		if err := s.save(statePath); err != nil {
			return err
		}
	}
	// v1 bursts go first, then v2 reports, split so every batch stays within all shared limits:
	// <= 32 entries, <= 100 readings, <= 500 bins, and <= 512 KiB JSON body.
	for len(s.PendingUploads)+len(s.PendingReports) > 0 {
		reports := make([]any, 0, min(maxIngestBatchSize, len(s.PendingUploads)+len(s.PendingReports)))
		v1, v2 := 0, 0
		batchBytes := batchWrapperBytes
		batchReadings, batchBins := 0, 0

		for v1 < len(s.PendingUploads) && len(reports) < maxIngestBatchSize {
			item := s.PendingUploads[v1].Payload
			encoded, err := json.Marshal(item)
			if err != nil {
				return err
			}
			sep := 0
			if len(reports) > 0 {
				sep = 1
			}
			if len(reports) > 0 && batchBytes+sep+len(encoded) > maxIngestBatchBytes {
				break
			}
			reports = append(reports, item)
			batchBytes += sep + len(encoded)
			v1++
		}
		for v2 < len(s.PendingReports) && len(reports) < maxIngestBatchSize {
			item := s.PendingReports[v2].Payload
			encoded, err := json.Marshal(item)
			if err != nil {
				return err
			}
			sep := 0
			if len(reports) > 0 {
				sep = 1
			}
			if len(reports) > 0 && (batchReadings+len(item.Readings) > maxReportReadings ||
				batchBins+len(item.Bins) > maxReportBins ||
				batchBytes+sep+len(encoded) > maxIngestBatchBytes) {
				break
			}
			reports = append(reports, item)
			batchBytes += sep + len(encoded)
			batchReadings += len(item.Readings)
			batchBins += len(item.Bins)
			v2++
		}
		status, err := post(client, endpoint, token, reports)
		if err != nil {
			return err
		}
		f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		encoder := json.NewEncoder(f)
		for _, report := range reports {
			err = encoder.Encode(map[string]any{"sent_at": time.Now().UTC().Format(time.RFC3339), "endpoint": endpoint, "status": status, "payload": report})
			if err != nil {
				break
			}
		}
		closeErr := f.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
		s.PendingUploads = s.PendingUploads[v1:]
		s.PendingReports = s.PendingReports[v2:]
		if err := s.save(statePath); err != nil {
			return err
		}
	}
	return nil
}

type uploadError struct{ error }

func run(child bool) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	home = cmp.Or(os.Getenv("HOME"), home)
	conf, data, err := runnerDirectories()
	if err != nil {
		return err
	}
	agy := cmp.Or(os.Getenv("AGY_HOME"), filepath.Join(home, ".gemini", "antigravity-cli"))
	paths := Paths{
		HomeDir:           home,
		CodexSessionsDir:  filepath.Join(cmp.Or(os.Getenv("CODEX_HOME"), filepath.Join(home, ".codex")), "sessions"),
		ClaudeProjectsDir: filepath.Join(cmp.Or(os.Getenv("CLAUDE_CONFIG_DIR"), filepath.Join(home, ".claude")), "projects"),
		ClaudeQuotaFile:   filepath.Join(data, "quota-claude.jsonl"), AntigravityQuotaFile: filepath.Join(data, "quota-antigravity.jsonl"),
		AntigravityBrainDir: filepath.Join(agy, "brain"), AntigravitySettingsFile: filepath.Join(agy, "settings.json"),
		AgentSessionDirs: agentSessionDirs(home), OmpQuotaFile: filepath.Join(data, "quota-omp.jsonl"),
		PiQuotaFile: filepath.Join(data, "quota-pi.jsonl")}
	load := func() (Config, error) {
		var c Config
		err := readJSON(filepath.Join(conf, "config.json"), &c)
		if err == nil && (c.Version != 1 || !machinePattern.MatchString(c.MachineID)) {
			err = errors.New("invalid configuration, rerun quotanerf init")
		}
		return c, err
	}
	collect := func() error {
		lock, err := trySyncLock(data)
		if err != nil || lock == nil {
			return err
		}
		defer lock.Close()
		// A source switch may have completed during update selection.
		c, err := load()
		if err != nil {
			return err
		}
		return collectUsage(conf, data, paths, c)
	}
	if child {
		return collect()
	}
	// Never hold the collection lock while launching a child collector.
	c, err := load()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(data, 0700); err != nil {
		return err
	}
	return scheduled(data, updateOrigin, c, collect)
}

func collectUsage(conf, data string, paths Paths, c Config) error {
	statePath := filepath.Join(data, "state.json")
	s := State{Version: 1, Cursors: []Cursor{}, ClaudeWatermarks: []Watermark{}, PendingUploads: []Entry{}, EmittedBurstKeys: []string{}}
	if err := readJSON(statePath, &s); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if s.Version != 1 {
		return errors.New("unsupported state version")
	}
	paused := !c.SharingEnabled && c.SharePaused
	if paused {
		s.PendingAnchors = []Quota{}
		s.PendingTurns = []Turn{}
		s.PendingUploads = []Entry{}
		s.PendingReports = []EntryV2{}
		s.V2Streams = []string{}
		s.EmittedBins = nil
		s.ActiveAccountTags = nil
		s.Proxy = nil
		s.ProxyError = ""
		return s.save(statePath)
	}
	turns, quotas, _, err := scanSources(paths, &s, c.Proxy != nil)
	if err != nil {
		return err
	}
	if c.SharingEnabled && c.Proxy == nil {
		quotas = append(quotas, s.checkClaude(paths, c, quotas)...)
	}
	if c.Proxy != nil {
		// Never settle old local anchors against proxy usage.
		s.PendingTurns = slices.DeleteFunc(s.PendingTurns, func(t Turn) bool { return t.Provider != "antigravity" })
		s.PendingAnchors = slices.DeleteFunc(s.PendingAnchors, func(q Quota) bool { return q.Provider != "antigravity" })
		// Local Codex and Claude data resumes after a gap, so their server chains restart.
		s.V2Streams = slices.DeleteFunc(s.V2Streams, func(p string) bool { return p != "antigravity" })
		s.EmittedBins = slices.DeleteFunc(s.EmittedBins, func(b EmittedMinuteBin) bool { return b.Provider != "antigravity" })
		if active, ok := s.ActiveAccountTags["antigravity"]; ok {
			s.ActiveAccountTags = map[string]ActiveAccountTag{"antigravity": active}
		} else {
			s.ActiveAccountTags = nil
		}
	}
	s.collectReports(c, turns, quotas, time.Now().UnixMilli())
	s.ProxyError = ""
	if c.Proxy != nil {
		if err := s.collectProxy(c, statePath); err != nil {
			s.ProxyError = err.Error()
			fmt.Fprintln(os.Stderr, "QuotaNerf:", err)
		}
		s.trim()
	}
	if err := s.save(statePath); err != nil {
		return err
	}
	if !c.SharingEnabled || len(s.PendingUploads)+len(s.PendingReports) == 0 {
		return nil
	}
	tokenPath := filepath.Join(conf, "reporter.key")
	if err := safePath(tokenPath); err != nil {
		return uploadError{err}
	}
	token, err := os.ReadFile(tokenPath)
	if err != nil || len(bytes.TrimSpace(token)) == 0 {
		return uploadError{errors.New("run quotanerf share enable to reconnect")}
	}
	if err := s.deliver(strings.TrimRight(c.ApiBaseUrl, "/")+"/api/v1/ingest", strings.TrimSpace(string(token)), statePath, filepath.Join(data, "sent-log.jsonl")); err != nil {
		return uploadError{err}
	}
	return nil
}

func main() {
	if len(os.Args) == 3 && os.Args[1] == "--sync-lock" {
		if err := holdSyncLock(os.Args[2]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "--claude-status" {
		claudeStatusHook(os.Args[2:], os.Stdin, os.Stdout, os.Stderr)
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "--agy-status" {
		if exe, err := os.Executable(); err == nil {
			recordAgyPlan(filepath.Dir(exe), os.Stdin)
		}
		return
	}
	// A soft heap target allows larger valid reports to finish without truncation.
	debug.SetMemoryLimit(12 << 20)
	child := len(os.Args) > 1 && os.Args[1] == "--collect"
	if child {
		os.Args = append(os.Args[:1], os.Args[2:]...)
	}
	if err := run(child); err != nil {
		fmt.Fprintln(os.Stderr, "QuotaNerf:", err)
		if _, ok := err.(uploadError); ok {
			os.Exit(deliveryFailed)
		}
		os.Exit(1)
	}
}
