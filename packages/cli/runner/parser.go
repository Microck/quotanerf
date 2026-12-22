package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	streamChunkBytes = 64 * 1024
	maxRetainedLine  = 256 * 1024
)

var (
	utf8BOM           = []byte{0xEF, 0xBB, 0xBF}
	cliVersionExtract = regexp.MustCompile(`(?i)^v?([0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]{1,32})?)`)
)

// scan incrementally collects new token turns, quota snapshots, and detected plan
// tiers across Codex, Claude Code, OMP, Pi, and Antigravity logs, mutating
// state.Cursors, state.ClaudeWatermarks, and the OMP dedupe state in place.
func scan(p Paths, state *State) ([]Turn, []Quota, map[string]string, error) {
	return scanSources(p, state, false)
}

func scanSources(p Paths, state *State, proxy bool) ([]Turn, []Quota, map[string]string, error) {
	var initCursors []Cursor
	var initWatermarks []Watermark
	var initOmpSeen []OmpMark
	var initOmpFloor int64
	if state != nil {
		initCursors = state.Cursors
		initWatermarks = state.ClaudeWatermarks
		initOmpSeen = state.OmpSeen
		initOmpFloor = state.OmpFloorMs
	}
	cursors := newCursorStore(initCursors)
	watermarks := newWatermarkStore(initWatermarks)
	ompSeen := newOmpSeenStore(initOmpSeen, initOmpFloor)

	chunkBuf := make([]byte, streamChunkBytes)

	var turns []Turn
	var quotas []Quota
	plans := make(map[string]string)

	if !proxy {
		codexTurns, codexQuotas, codexPlan, err := scanCodexLogs(p.CodexSessionsDir, cursors, chunkBuf)
		if err != nil {
			return nil, nil, nil, err
		}
		turns = append(turns, codexTurns...)
		quotas = append(quotas, codexQuotas...)
		if codexPlan != "" {
			plans["codex"] = codexPlan
		}

		// OMP and Pi openai-codex turns, `omp usage` windows, and the Pi extension's
		// rate-limit log all join the codex stream.
		if err := pollOmpUsageCli(p.OmpQuotaFile); err != nil {
			return nil, nil, nil, err
		}
		ompTurns, err := scanOmpLogs(p.AgentSessionDirs, cursors, ompSeen, chunkBuf)
		if err != nil {
			return nil, nil, nil, err
		}
		turns = append(turns, ompTurns...)
		for _, quotaFile := range []string{p.OmpQuotaFile, p.PiQuotaFile} {
			agentQuotas, err := readStoredQuotaFile("codex", quotaFile, cursors, chunkBuf)
			if err != nil {
				return nil, nil, nil, err
			}
			quotas = append(quotas, agentQuotas...)
		}

		claudeTurns, claudeQuotas, err := scanClaudeLogs(p.ClaudeProjectsDir, p.ClaudeQuotaFile, cursors, watermarks, chunkBuf)
		if err != nil {
			return nil, nil, nil, err
		}
		turns = append(turns, claudeTurns...)
		quotas = append(quotas, claudeQuotas...)
	}

	// A file can first appear after disable, so byte offsets alone cannot fence old records.
	if state != nil && state.LocalSinceMs > 0 {
		turns = slices.DeleteFunc(turns, func(t Turn) bool { return t.TimestampMs <= state.LocalSinceMs })
		quotas = slices.DeleteFunc(quotas, func(q Quota) bool { return q.TimestampMs <= state.LocalSinceMs })
	}

	logins, err := pollAgyUsageCli(p.AntigravityQuotaFile, p.HomeDir)
	if err != nil {
		return nil, nil, nil, err
	}
	// Turns and readings held from a previous account must not join the new one's stream.
	if state != nil {
		since := logins.quotaSinceMs()
		state.PendingTurns = slices.DeleteFunc(state.PendingTurns, func(t Turn) bool { return t.Provider == "antigravity" && t.TimestampMs <= since })
		state.PendingAnchors = slices.DeleteFunc(state.PendingAnchors, func(q Quota) bool { return q.Provider == "antigravity" && q.TimestampMs < since })
	}
	agyTurns, agyQuotas, err := scanAntigravityLogs(p, cursors, chunkBuf, logins)
	if err != nil {
		return nil, nil, nil, err
	}
	turns = append(turns, agyTurns...)
	quotas = append(quotas, agyQuotas...)

	// Also fence records from before an explicit share pause/resume across all providers.
	if state != nil && state.ShareSinceMs > 0 {
		turns = slices.DeleteFunc(turns, func(t Turn) bool { return t.TimestampMs <= state.ShareSinceMs })
		quotas = slices.DeleteFunc(quotas, func(q Quota) bool { return q.TimestampMs <= state.ShareSinceMs })
	}

	if state != nil {
		state.Cursors = cursors.items
		state.ClaudeWatermarks = watermarks.items
		state.OmpSeen = ompSeen.items
		state.OmpFloorMs = ompSeen.floorMs
	}
	return turns, quotas, plans, nil
}

// cursorStore preserves insertion order matching JS Map semantics so serialized
// state stays deterministic across sync wakeups.
type cursorStore struct {
	items []Cursor
	index map[string]int
}

func newCursorStore(initial []Cursor) *cursorStore {
	s := &cursorStore{
		items: make([]Cursor, 0, len(initial)),
		index: make(map[string]int, len(initial)),
	}
	for _, c := range initial {
		s.set(c)
	}
	return s
}

func (s *cursorStore) get(path string) (Cursor, bool) {
	idx, ok := s.index[path]
	if !ok {
		return Cursor{}, false
	}
	return s.items[idx], true
}

func (s *cursorStore) set(c Cursor) {
	if idx, ok := s.index[c.Path]; ok {
		s.items[idx] = c
		return
	}
	s.index[c.Path] = len(s.items)
	s.items = append(s.items, c)
}

// watermarkStore preserves insertion order so trailing-window trimming
// (last 500 watermarks in State.settle) retains the newest Claude messages.
type watermarkStore struct {
	items []Watermark
	index map[string]int
}

func newWatermarkStore(initial []Watermark) *watermarkStore {
	s := &watermarkStore{
		items: make([]Watermark, 0, len(initial)),
		index: make(map[string]int, len(initial)),
	}
	for _, w := range initial {
		s.set(w)
	}
	return s
}

func (s *watermarkStore) get(msgID string) (Watermark, bool) {
	idx, ok := s.index[msgID]
	if !ok {
		return Watermark{}, false
	}
	return s.items[idx], true
}

func (s *watermarkStore) set(w Watermark) {
	if idx, ok := s.index[w.MessageID]; ok {
		s.items[idx] = w
		return
	}
	s.index[w.MessageID] = len(s.items)
	s.items = append(s.items, w)
}

type streamScanResult struct {
	bytesRead  int64
	nextOffset int64
	fileSize   int64
	truncated  bool
}

// streamAppendedLines streams complete '\n'-terminated lines appended after
// previousOffset using a reusable chunk buffer. Trailing bytes without a final
// newline remain unconsumed so half-written lines retry cleanly on the next scan.
// Always validates paths through safePath and refuses symlinks.
func streamAppendedLines(
	filePath string,
	previousOffset int64,
	chunkBuf []byte,
	onTruncate func(),
	shouldDecode func(lineBytes []byte) bool,
	onLine func(lineBytes []byte),
) (streamScanResult, error) {
	if err := safePath(filePath); err != nil {
		return streamScanResult{}, err
	}
	info, err := os.Lstat(filePath)
	if err != nil {
		return streamScanResult{}, err
	}
	// Avoid following symlinks or reading special files.
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return streamScanResult{}, nil
	}

	fileSize := info.Size()
	startOffset := previousOffset
	truncated := false
	if startOffset < 0 {
		startOffset = 0
	} else if startOffset > fileSize {
		startOffset = 0
		truncated = true
		if onTruncate != nil {
			onTruncate()
		}
	}
	if fileSize-startOffset <= 0 {
		return streamScanResult{
			bytesRead:  0,
			nextOffset: fileSize,
			fileSize:   fileSize,
			truncated:  truncated,
		}, nil
	}

	if len(chunkBuf) == 0 {
		chunkBuf = make([]byte, streamChunkBytes)
	}

	f, err := os.Open(filePath)
	if err != nil {
		return streamScanResult{}, err
	}
	defer f.Close()

	var readPos = startOffset
	var consumedBytes int64
	var pending []byte

	dispatch := func(raw []byte) {
		if shouldDecode != nil && !shouldDecode(raw) {
			return
		}
		trimmed := trimLineBytes(raw)
		if len(trimmed) > 0 {
			onLine(trimmed)
		}
	}

	for readPos < fileSize {
		toRead := int64(len(chunkBuf))
		if remaining := fileSize - readPos; remaining < toRead {
			toRead = remaining
		}
		n, readErr := f.ReadAt(chunkBuf[:toRead], readPos)
		if n > 0 {
			readPos += int64(n)
			chunk := chunkBuf[:n]
			cursor := 0
			for cursor < len(chunk) {
				nlRel := bytes.IndexByte(chunk[cursor:], '\n')
				if nlRel == -1 {
					pending = append(pending, chunk[cursor:]...)
					break
				}
				segment := chunk[cursor : cursor+nlRel]
				consumedBytes += int64(len(pending)+len(segment)) + 1

				if len(pending) == 0 {
					dispatch(segment)
				} else {
					pending = append(pending, segment...)
					dispatch(pending)
					if cap(pending) > maxRetainedLine {
						// Release multi-hundred-KB backing arrays immediately for GC.
						pending = nil
					} else {
						pending = pending[:0]
					}
				}
				cursor += nlRel + 1
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return streamScanResult{}, readErr
		}
		if n == 0 {
			break
		}
	}

	return streamScanResult{
		bytesRead:  consumedBytes,
		nextOffset: startOffset + consumedBytes,
		fileSize:   fileSize,
		truncated:  truncated,
	}, nil
}

// trimLineBytes strips surrounding ASCII/Unicode whitespace and a leading UTF-8
// BOM so BOM-prefixed CRLF lines parse identically to JS String.prototype.trim().
func trimLineBytes(raw []byte) []byte {
	trimmed := bytes.TrimSpace(raw)
	if bytes.HasPrefix(trimmed, utf8BOM) {
		trimmed = bytes.TrimSpace(trimmed[len(utf8BOM):])
	}
	return trimmed
}

// walkMatchingFiles traverses rootDir iteratively without following symlinks and
// returns matching regular file paths in lexicographical order.
func walkMatchingFiles(rootDir string, predicate func(fullPath, name string) bool) ([]string, error) {
	if rootDir == "" {
		return nil, nil
	}
	if err := safePath(rootDir); err != nil {
		return nil, err
	}
	rootInfo, err := os.Lstat(rootDir)
	if err != nil {
		return nil, nil
	}
	if rootInfo.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 || !rootInfo.IsDir() {
		return nil, nil
	}

	var results []string
	stack := []string{rootDir}
	for len(stack) > 0 {
		current := stack[len(stack)-1]
		stack = stack[:len(stack)-1]

		entries, err := os.ReadDir(current)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			mode := entry.Type()
			if mode&(os.ModeSymlink|os.ModeIrregular) != 0 {
				continue
			}
			name := entry.Name()
			fullPath := filepath.Join(current, name)
			if mode.IsDir() {
				stack = append(stack, fullPath)
			} else if mode.IsRegular() && predicate(fullPath, name) {
				results = append(results, fullPath)
			}
		}
	}

	slices.Sort(results)
	return results, nil
}

type storedQuotaLine struct {
	DetectedPlanTier string   `json:"detected_plan_tier"`
	Ts               *string  `json:"ts"`
	WindowType       *string  `json:"window_type"`
	UsedPercent      *float64 `json:"used_percent"`
	ResetsAt         *string  `json:"resets_at"`
	Model            string   `json:"model"`
	CliVersion       string   `json:"cli_version"`
	AccountTag       string   `json:"account_tag"`
}

// readStoredQuotaFile incrementally parses QuotaNerf's local quota JSONL log for
// Claude Code, Antigravity, OMP, or Pi and advances its byte cursor when complete lines are read.
func readStoredQuotaFile(provider, quotaFilePath string, cursors *cursorStore, chunkBuf []byte) ([]Quota, error) {
	if quotaFilePath == "" {
		return nil, nil
	}

	var prevOffset int64
	if prev, ok := cursors.get(quotaFilePath); ok {
		prevOffset = prev.Offset
	}

	var quotas []Quota
	res, err := streamAppendedLines(quotaFilePath, prevOffset, chunkBuf, nil, nil, func(line []byte) {
		var q storedQuotaLine
		if err := json.Unmarshal(line, &q); err != nil {
			return
		}
		if q.Ts == nil || q.WindowType == nil || q.UsedPercent == nil || q.ResetsAt == nil {
			return
		}
		if *q.WindowType != "5h" && *q.WindowType != "7d" {
			return
		}
		if math.IsNaN(*q.UsedPercent) || math.IsInf(*q.UsedPercent, 0) {
			return
		}
		tsMs, ok := parseTimestampMs(*q.Ts)
		if !ok {
			return
		}
		tsIso := *q.Ts
		if !timestampPattern.MatchString(tsIso) {
			tsIso = formatUtcIsoMs(tsMs)
		}
		quotas = append(quotas, Quota{
			Provider:         provider,
			TimestampMs:      tsMs,
			TimestampIso:     tsIso,
			WindowType:       *q.WindowType,
			UsedPercent:      *q.UsedPercent,
			ResetsAtIso:      *q.ResetsAt,
			Model:            q.Model,
			CliVersion:       q.CliVersion,
			DetectedPlanTier: q.DetectedPlanTier,
			AccountTag:       validAccountTag(q.AccountTag),
		})
	})
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}

	if res.bytesRead > 0 {
		cursors.set(Cursor{
			Path:      quotaFilePath,
			Offset:    res.nextOffset,
			InodeSize: res.fileSize,
		})
	}
	return quotas, nil
}

func normalizeModelID(raw, fallback string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fallback
	}
	cleaned := strings.ToLower(trimmed)
	if !modelPattern.MatchString(cleaned) {
		return "unknown"
	}
	return cleaned
}

func normalizeCliVersion(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "unknown"
	}
	m := cliVersionExtract.FindStringSubmatch(trimmed)
	if len(m) < 2 {
		return "unknown"
	}
	return strings.ToLower(m[1])
}

func normalizeReasoningEffort(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "none", "off", "0":
		return "none"
	case "low", "minimal":
		return "low"
	case "medium", "med":
		return "medium"
	case "high":
		return "high"
	case "xhigh", "max", "very_high":
		return "xhigh"
	default:
		return "unknown"
	}
}

func parseTimestampMs(raw string) (int64, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, false
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UnixMilli(), true
	}
	for _, layout := range []string{
		"2006-01-02T15:04:05.999999999Z0700",
		"2006-01-02 15:04:05.999999999Z07:00",
		"2006-01-02",
	} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UnixMilli(), true
		}
	}
	return 0, false
}

func formatUtcIsoMs(ms int64) string {
	t := time.UnixMilli(ms).UTC()
	if t.Nanosecond() == 0 {
		return t.Format("2006-01-02T15:04:05Z")
	}
	return t.Format("2006-01-02T15:04:05.000Z")
}

func unixSecondsToIsoUtc(seconds float64) string {
	return formatUtcIsoMs(int64(math.Trunc(seconds * 1000)))
}

func clampRoundPercent(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	// JS toFixed(4) rounds the original binary value. Multiplying first
	// can round a value just below a half step up to an exact tie.
	v = min(100, max(0, v))
	scaled := float64(v * 10000) // Force rounding before subtraction on FMA-capable CPUs.
	if scaled-math.Floor(scaled) == 0.5 && math.FMA(v, 10000, -scaled) < 0 {
		return math.Floor(scaled) / 10000
	}
	return math.Round(scaled) / 10000
}

func roundNonNegInt64(v *float64) int64 {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) || *v <= 0 {
		return 0
	}
	return int64(math.Round(*v))
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
