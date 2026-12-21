package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

type Paths struct {
	HomeDir                                                                                                                  string
	CodexSessionsDir, ClaudeProjectsDir, ClaudeQuotaFile, AntigravityBrainDir, AntigravitySettingsFile, AntigravityQuotaFile string
	AgentSessionDirs                                                                                                         []string
	OmpQuotaFile, PiQuotaFile                                                                                                string
}

type Cursor struct {
	Path               string `json:"path"`
	Offset             int64  `json:"offset"`
	InodeSize          int64  `json:"inode_size"`
	CliVersion         string `json:"cli_version,omitempty"`
	Model              string `json:"model,omitempty"`
	ReasoningEffort    string `json:"reasoning_effort,omitempty"`
	LastTotalInput     int64  `json:"last_total_input,omitempty"`
	LastTotalCached    int64  `json:"last_total_cached,omitempty"`
	LastTotalOutput    int64  `json:"last_total_output,omitempty"`
	LastTotalReasoning int64  `json:"last_total_reasoning,omitempty"`
	AccountTag         string `json:"account_tag,omitempty"`
	AccountTagResetMs  int64  `json:"account_tag_reset_ms,omitempty"`
}

type Watermark struct {
	MessageID        string `json:"message_id"`
	InputTokens      int64  `json:"input_tokens"`
	CachedTokens     int64  `json:"cached_tokens"`
	CacheWriteTokens int64  `json:"cache_write_tokens"`
	OutputTokens     int64  `json:"output_tokens"`
}

type Turn struct {
	AccountTag       string `json:"account_tag,omitempty"`
	Provider         string `json:"provider"`
	TimestampMs      int64  `json:"timestamp_ms"`
	TimestampIso     string `json:"timestamp_iso"`
	Model            string `json:"model"`
	ReasoningEffort  string `json:"reasoning_effort"`
	CliVersion       string `json:"cli_version"`
	InputTokens      int64  `json:"input_tokens"`
	CachedTokens     int64  `json:"cached_tokens"`
	CacheWriteTokens int64  `json:"cache_write_tokens"`
	OutputTokens     int64  `json:"output_tokens"`
	ReasoningTokens  int64  `json:"reasoning_tokens"`
	Turns            int64  `json:"turns"`
}

type Quota struct {
	Provider         string  `json:"provider"`
	TimestampMs      int64   `json:"timestamp_ms"`
	TimestampIso     string  `json:"timestamp_iso"`
	WindowType       string  `json:"window_type"`
	UsedPercent      float64 `json:"used_percent"`
	ResetsAtIso      string  `json:"resets_at_iso"`
	DetectedPlanTier string  `json:"detected_plan_tier,omitempty"`
	Model            string  `json:"model,omitempty"`
	CliVersion       string  `json:"cli_version,omitempty"`
	AccountTag       string  `json:"account_tag,omitempty"`
}

type Report struct {
	SchemaVersion         int     `json:"schema_version"`
	Provider              string  `json:"provider"`
	PlanTier              string  `json:"plan_tier"`
	Model                 string  `json:"model"`
	ReasoningEffort       string  `json:"reasoning_effort"`
	CliVersion            string  `json:"cli_version"`
	WindowType            string  `json:"window_type"`
	WindowResetsAtBucket  string  `json:"window_resets_at_bucket"`
	BucketUtc             string  `json:"bucket_utc"`
	StartTs               string  `json:"start_ts"`
	EndTs                 string  `json:"end_ts"`
	MachineID             string  `json:"machine_id"`
	DeltaPct              float64 `json:"delta_pct"`
	DeltaInputTokens      int64   `json:"delta_input_tokens"`
	DeltaCachedTokens     int64   `json:"delta_cached_tokens"`
	DeltaCacheWriteTokens int64   `json:"delta_cache_write_tokens,omitempty"`
	DeltaOutputTokens     int64   `json:"delta_output_tokens"`
	DeltaReasoningTokens  int64   `json:"delta_reasoning_tokens"`
	Turns                 int64   `json:"turns"`
	AccountTag            string  `json:"account_tag,omitempty"`
}

type Entry struct {
	Key     string `json:"key"`
	Payload Report `json:"payload"`
}

type proxyConfig struct {
	LockProtocol json.RawMessage   `json:"lock_protocol,omitempty"`
	ClaudePlans  map[string]string `json:"claude_plans,omitempty"`
	EnabledAt    int64             `json:"enabled_at"`
	URL          string            `json:"url"`
	KeyFile      string            `json:"key_file"`
	Retention    int64             `json:"retention_seconds"`
}

type proxyCursor struct {
	Incomplete  map[string][]int64 `json:"incomplete,omitempty"`
	Success     map[string]int64   `json:"success"`
	DroppedRows int                `json:"dropped_rows"`
	Checked     int64              `json:"checked_ms"`
	Snapshots   map[string]Quota   `json:"snapshots"`
	Trailing    map[string][]Turn  `json:"trailing"`
	Preview     []Entry            `json:"preview"`
}

type EmittedMinuteBin struct {
	Provider   string `json:"provider"`
	AccountTag string `json:"account_tag,omitempty"`
	Bin        Bin    `json:"bin"`
}

type ActiveAccountTag struct {
	Tag     string `json:"tag"`
	ResetMs int64  `json:"reset_ms"`
}

type State struct {
	LocalSinceMs     int64            `json:"local_since_ms,omitempty"`
	ShareSinceMs     int64            `json:"share_since_ms,omitempty"`
	ProxyError       string           `json:"proxy_error,omitempty"`
	Proxy            *proxyCursor     `json:"proxy,omitempty"`
	ClaudeProbe      *claudeProbe     `json:"claude_probe,omitempty"`
	LastQuotaMs      map[string]int64 `json:"last_quota_ms,omitempty"`
	Version          int              `json:"version"`
	Cursors          []Cursor         `json:"cursors"`
	ClaudeWatermarks []Watermark      `json:"claude_watermarks"`
	OmpSeen          []OmpMark        `json:"omp_seen,omitempty"`
	OmpFloorMs       int64            `json:"omp_floor_ms,omitempty"`
	EmittedBurstKeys []string         `json:"emitted_burst_keys"`
	// Readings and turns not uploaded yet. Before schema v2 these were the burst
	// anchors and unconsumed turns, which were not uploaded either.
	PendingAnchors []Quota `json:"pending_anchors"`
	PendingTurns   []Turn  `json:"pending_turns"`
	// v1 bursts: CLIProxyAPI reports and reports queued before schema v2.
	PendingUploads []Entry `json:"pending_uploads"`
	// v2 reports. Older collectors drop both fields below, so the next v2 report
	// restarts the server's burst chain.
	PendingReports    []EntryV2                   `json:"pending_reports,omitempty"`
	V2Streams         []string                    `json:"v2_streams,omitempty"`
	EmittedBins       []EmittedMinuteBin          `json:"emitted_bins,omitempty"`
	ActiveAccountTags map[string]ActiveAccountTag `json:"active_account_tags,omitempty"`
	LastSyncAt        string                      `json:"last_sync_at,omitempty"`
}

type Config struct {
	Proxy          *proxyConfig      `json:"proxy,omitempty"`
	AutoUpdates    *bool             `json:"auto_updates"`
	Version        int               `json:"version"`
	MachineID      string            `json:"machine_id"`
	ApiBaseUrl     string            `json:"api_base_url"`
	SharingEnabled bool              `json:"sharing_enabled"`
	SharePaused    bool              `json:"share_paused,omitempty"`
	PlanTiers      map[string]string `json:"plan_tiers"`
}

var forbidden = regexp.MustCompile(`(?i)^(auth\.json$|\.credentials\.json$|\.claude\.json$|credentials\.json$|antigravity-oauth-token$|oauth[_-]?token|\.netrc$|agent\.db(-wal|-shm)?$)`)

func safePath(path string) error {
	if forbidden.MatchString(filepath.Base(path)) {
		return errors.New("refusing credential path")
	}
	resolved, err := filepath.EvalSymlinks(path)
	if errors.Is(err, os.ErrNotExist) {
		if _, lerr := os.Lstat(path); lerr == nil {
			return errors.New("refusing dangling link")
		}
		return nil
	}
	if err != nil {
		return err
	}
	if forbidden.MatchString(filepath.Base(resolved)) {
		return errors.New("refusing credential link")
	}
	return nil
}

func readJSON(path string, value any) error {
	if err := safePath(path); err != nil {
		return err
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return json.NewDecoder(f).Decode(value)
}

func (s *State) save(path string) error {
	s.LastSyncAt = time.Now().UTC().Format(time.RFC3339)
	return saveJSON(path, s)
}

func saveJSON(path string, value any) error {
	if err := safePath(path); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".state-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(value)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}
