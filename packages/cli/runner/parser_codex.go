package main

import (
	"bufio"
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"strings"
)

var (
	bufTokenCount  = []byte("token_count")
	bufTurnContext = []byte("turn_context")
	bufSessionMeta = []byte("session_meta")
)

func isRelevantCodexLineBytes(lineBytes []byte) bool {
	return bytes.Contains(lineBytes, bufTokenCount) ||
		bytes.Contains(lineBytes, bufTurnContext) ||
		bytes.Contains(lineBytes, bufSessionMeta)
}

type codexTokenUsage struct {
	CacheRead             *float64 `json:"cache_read_input_tokens"`
	InputTokens           *float64 `json:"input_tokens"`
	CachedInputTokens     *float64 `json:"cached_input_tokens"`
	OutputTokens          *float64 `json:"output_tokens"`
	ReasoningOutputTokens *float64 `json:"reasoning_output_tokens"`
	TotalTokens           *float64 `json:"total_tokens"`
}

type codexRateWindow struct {
	UsedPercent   *float64 `json:"used_percent"`
	WindowMinutes *float64 `json:"window_minutes"`
	ResetsAt      *float64 `json:"resets_at"`
}

type codexRateLimits struct {
	Primary   *codexRateWindow `json:"primary"`
	Secondary *codexRateWindow `json:"secondary"`
	PlanType  *string          `json:"plan_type"`
}

type codexTokenInfo struct {
	ModelName       *string          `json:"model_name"`
	Model           *string          `json:"model"`
	LastTokenUsage  *codexTokenUsage `json:"last_token_usage"`
	TotalTokenUsage *codexTokenUsage `json:"total_token_usage"`
}

type codexCollabSettings struct {
	Model           *string `json:"model"`
	ReasoningEffort *string `json:"reasoning_effort"`
}

type codexCollabMode struct {
	Settings *codexCollabSettings `json:"settings"`
}

type codexPayload struct {
	ModelName         *string          `json:"model_name"`
	Type              string           `json:"type"`
	CliVersion        *string          `json:"cli_version"`
	CreatorUserID     *string          `json:"creator_user_id"`
	Model             *string          `json:"model"`
	Effort            *string          `json:"effort"`
	CollaborationMode *codexCollabMode `json:"collaboration_mode"`
	Info              *codexTokenInfo  `json:"info"`
	RateLimits        *codexRateLimits `json:"rate_limits"`
}

type codexLine struct {
	Timestamp *string       `json:"timestamp"`
	Type      string        `json:"type"`
	Payload   *codexPayload `json:"payload"`
}

type codexFileState struct {
	cliVersion           string
	normalizedCliVersion string
	model                string
	normalizedModel      string
	effort               string
	normalizedEffort     string
	lastTotalInput       int64
	lastTotalCached      int64
	lastTotalOutput      int64
	lastTotalReasoning   int64
	// Held in memory for this scan only. Only the derived account tag is stored or sent.
	userID            string
	accountTag        string
	accountTagResetMs int64
}

type rawTokenCounts struct {
	input     int64
	cached    int64
	output    int64
	reasoning int64
}

func initialCodexFileState(prev Cursor, hasPrev bool) *codexFileState {
	cliVersion := "unknown"
	model := "unknown"
	effort := "unknown"
	if hasPrev {
		if prev.CliVersion != "" {
			cliVersion = prev.CliVersion
		}
		if prev.Model != "" {
			model = prev.Model
		}
		if prev.ReasoningEffort != "" {
			effort = prev.ReasoningEffort
		}
	}
	return &codexFileState{
		cliVersion:           cliVersion,
		normalizedCliVersion: normalizeCliVersion(cliVersion),
		model:                model,
		normalizedModel:      normalizeModelID(model, "unknown"),
		effort:               effort,
		normalizedEffort:     normalizeReasoningEffort(effort),
		lastTotalInput:       prev.LastTotalInput,
		lastTotalCached:      prev.LastTotalCached,
		lastTotalOutput:      prev.LastTotalOutput,
		lastTotalReasoning:   prev.LastTotalReasoning,
		accountTag:           validAccountTag(prev.AccountTag),
		accountTagResetMs:    prev.AccountTagResetMs,
	}
}

func mapCodexPlanType(raw *string) string {
	if raw == nil {
		return ""
	}
	switch strings.ToLower(strings.TrimSpace(*raw)) {
	case "prolite", "pro_lite", "pro-lite", "pro lite", "self_serve_business_prolite", "business_prolite":
		return "pro_100"
	case "pro_500", "pro-500", "pro 500", "pro500", "pro_max", "promax":
		return "pro_500"
	case "pro", "self_serve_business_pro":
		return "pro_200"
	case "team", "business", "self_serve_business":
		return "plus_20"
	case "plus":
		return "plus_20"
	}
	return ""
}

// classifyWindowMinutes identifies 5h vs 7d strictly by window_minutes, never by
// primary/secondary position (Codex Pro accounts report 7d in primary).
func classifyWindowMinutes(windowMinutes float64) string {
	if math.IsNaN(windowMinutes) || math.IsInf(windowMinutes, 0) {
		return ""
	}
	if windowMinutes > 0 && windowMinutes <= 360 {
		return "5h"
	}
	if windowMinutes >= 1440 {
		return "7d"
	}
	return ""
}

func readCodexTokenCounts(u *codexTokenUsage) rawTokenCounts {
	return rawTokenCounts{
		input:     roundNonNegInt64(u.InputTokens),
		cached:    roundNonNegInt64(cmp.Or(u.CachedInputTokens, u.CacheRead)),
		output:    roundNonNegInt64(u.OutputTokens),
		reasoning: roundNonNegInt64(u.ReasoningOutputTokens),
	}
}

func isUnchangedCumulativeTotal(total rawTokenCounts, st *codexFileState) bool {
	hasPrior := st.lastTotalInput > 0 || st.lastTotalOutput > 0
	return hasPrior &&
		total.input == st.lastTotalInput &&
		total.cached == st.lastTotalCached &&
		total.output == st.lastTotalOutput &&
		total.reasoning == st.lastTotalReasoning
}

func advanceCumulativeWatermarks(total rawTokenCounts, st *codexFileState) {
	st.lastTotalInput = max(st.lastTotalInput, total.input)
	st.lastTotalCached = max(st.lastTotalCached, total.cached)
	st.lastTotalOutput = max(st.lastTotalOutput, total.output)
	st.lastTotalReasoning = max(st.lastTotalReasoning, total.reasoning)
}

func resolveCodexDelta(info *codexTokenInfo, st *codexFileState) (rawTokenCounts, bool) {
	var totalCounts rawTokenCounts
	hasTotal := info.TotalTokenUsage != nil
	if hasTotal {
		totalCounts = readCodexTokenCounts(info.TotalTokenUsage)
	}

	var delta rawTokenCounts
	hasDelta := false
	if info.LastTokenUsage != nil {
		if hasTotal && isUnchangedCumulativeTotal(totalCounts, st) {
			return rawTokenCounts{}, false
		}
		delta = readCodexTokenCounts(info.LastTokenUsage)
		hasDelta = true
	} else if hasTotal {
		delta = rawTokenCounts{
			input:     max(0, totalCounts.input-st.lastTotalInput),
			cached:    max(0, totalCounts.cached-st.lastTotalCached),
			output:    max(0, totalCounts.output-st.lastTotalOutput),
			reasoning: max(0, totalCounts.reasoning-st.lastTotalReasoning),
		}
		hasDelta = true
	}

	// Always advance cumulative watermarks when total_token_usage is present so a
	// subsequent total-only line never recounts tokens emitted via last_token_usage.
	if hasTotal {
		advanceCumulativeWatermarks(totalCounts, st)
	}
	return delta, hasDelta
}

func extractCodexTurn(payload *codexPayload, st *codexFileState, tsIso string, tsMs int64) (Turn, bool) {
	info := payload.Info
	delta, ok := resolveCodexDelta(info, st)
	if !ok {
		return Turn{}, false
	}

	// Codex reports input_tokens inclusive of cached_input_tokens and output_tokens
	// inclusive of reasoning_output_tokens; convert to mutually exclusive counts.
	uncachedInput := max(0, delta.input-delta.cached)
	nonReasoningOutput := max(0, delta.output-delta.reasoning)
	cached := min(delta.cached, delta.input)
	reasoning := min(delta.reasoning, delta.output)
	model := st.normalizedModel
	if eventModel := cmp.Or(info.Model, info.ModelName, payload.Model, payload.ModelName); eventModel != nil {
		model = normalizeModelID(*eventModel, "unknown")
	}
	if uncachedInput+cached+nonReasoningOutput+reasoning <= 0 {
		return Turn{}, false
	}

	return Turn{
		Provider:         "codex",
		TimestampMs:      tsMs,
		TimestampIso:     tsIso,
		Model:            model,
		ReasoningEffort:  st.normalizedEffort,
		CliVersion:       st.normalizedCliVersion,
		InputTokens:      uncachedInput,
		CachedTokens:     cached,
		CacheWriteTokens: 0,
		OutputTokens:     nonReasoningOutput,
		ReasoningTokens:  reasoning,
		Turns:            1,
	}, true
}

func activeCodexTag(st *codexFileState, tsMs int64) string {
	if st.accountTag != "" && tsMs < st.accountTagResetMs {
		return st.accountTag
	}
	return ""
}

func appendCodexRateSnapshots(
	rl *codexRateLimits,
	st *codexFileState,
	tsIso string,
	tsMs int64,
	quotas *[]Quota,
) string {
	tier := mapCodexPlanType(rl.PlanType)
	// Every reading of this event, 5h included, is tagged with the weekly reset.
	tag := ""
	hasWeekly := false
	for _, win := range []*codexRateWindow{rl.Primary, rl.Secondary} {
		if !hasWeekly && win != nil && win.WindowMinutes != nil && win.ResetsAt != nil &&
			!math.IsNaN(*win.ResetsAt) && !math.IsInf(*win.ResetsAt, 0) && *win.ResetsAt > 0 &&
			classifyWindowMinutes(*win.WindowMinutes) == "7d" {
			hasWeekly = true
			tag = accountTag("codex", unixSecondsToIsoUtc(*win.ResetsAt), []string{st.userID})
			st.accountTag = tag
			if tag != "" {
				st.accountTagResetMs = int64(math.Round(*win.ResetsAt * 1000))
			} else {
				st.accountTagResetMs = 0
			}
		}
	}
	if !hasWeekly {
		tag = activeCodexTag(st, tsMs)
	}
	for _, win := range []*codexRateWindow{rl.Primary, rl.Secondary} {
		if win == nil || win.UsedPercent == nil || win.WindowMinutes == nil || win.ResetsAt == nil {
			continue
		}
		if math.IsNaN(*win.UsedPercent) || math.IsInf(*win.UsedPercent, 0) ||
			math.IsNaN(*win.ResetsAt) || math.IsInf(*win.ResetsAt, 0) || *win.ResetsAt <= 0 {
			continue
		}
		windowType := classifyWindowMinutes(*win.WindowMinutes)
		if windowType == "" {
			continue
		}
		*quotas = append(*quotas, Quota{
			Provider:         "codex",
			TimestampMs:      tsMs,
			TimestampIso:     tsIso,
			WindowType:       windowType,
			UsedPercent:      clampRoundPercent(*win.UsedPercent),
			ResetsAtIso:      unixSecondsToIsoUtc(*win.ResetsAt),
			DetectedPlanTier: tier,
			Model:            st.normalizedModel,
			CliVersion:       st.normalizedCliVersion,
			AccountTag:       tag,
		})
	}
	return tier
}

func applyCodexTurnContext(payload *codexPayload, st *codexFileState) {
	var settings *codexCollabSettings
	if payload.CollaborationMode != nil {
		settings = payload.CollaborationMode.Settings
	}

	nextModel := cmp.Or(payload.Model, payload.ModelName)
	if nextModel == nil && settings != nil {
		nextModel = settings.Model
	}
	if nextModel != nil {
		st.model = *nextModel
		st.normalizedModel = normalizeModelID(*nextModel, "unknown")
	}

	nextEffort := payload.Effort
	if nextEffort == nil && settings != nil {
		nextEffort = settings.ReasoningEffort
	}
	if nextEffort != nil {
		st.effort = *nextEffort
		st.normalizedEffort = normalizeReasoningEffort(*nextEffort)
	}
}

func processCodexLine(line []byte, st *codexFileState, turns *[]Turn, quotas *[]Quota) string {
	var record codexLine
	if err := json.Unmarshal(line, &record); err != nil {
		return ""
	}
	if record.Payload == nil {
		return ""
	}
	payload := record.Payload

	switch record.Type {
	case "session_meta":
		if st.cliVersion == "unknown" && payload.CliVersion != nil && *payload.CliVersion != "" {
			st.cliVersion = *payload.CliVersion
			st.normalizedCliVersion = normalizeCliVersion(*payload.CliVersion)
		}
		if payload.CreatorUserID != nil && *payload.CreatorUserID != "" {
			st.userID = *payload.CreatorUserID
		}
		return ""
	case "turn_context":
		applyCodexTurnContext(payload, st)
		return ""
	case "event_msg":
		if payload.Type != "token_count" || record.Timestamp == nil {
			return ""
		}
	default:
		return ""
	}

	tsMs, ok := parseTimestampMs(*record.Timestamp)
	if !ok {
		return ""
	}
	tsIso := formatUtcIsoMs(tsMs)

	before := len(*quotas)
	tier := ""
	if payload.RateLimits != nil {
		tier = appendCodexRateSnapshots(payload.RateLimits, st, tsIso, tsMs, quotas)
	}
	if payload.Info != nil {
		if turn, ok := extractCodexTurn(payload, st, tsIso, tsMs); ok {
			if len(*quotas) > before {
				turn.AccountTag = (*quotas)[before].AccountTag
			} else {
				turn.AccountTag = activeCodexTag(st, tsMs)
			}
			*turns = append(*turns, turn)
		}
	}
	return tier
}

func scanCodexLogs(sessionsDir string, cursors *cursorStore, chunkBuf []byte) ([]Turn, []Quota, string, error) {
	files, err := walkMatchingFiles(sessionsDir, func(_ string, name string) bool {
		return strings.HasPrefix(name, "rollout-") && strings.HasSuffix(name, ".jsonl")
	})
	if err != nil {
		return nil, nil, "", err
	}

	var turns []Turn
	var quotas []Quota
	detectedPlanTier := ""

	for _, filePath := range files {
		prev, hasPrev := cursors.get(filePath)
		st := initialCodexFileState(prev, hasPrev)
		if info, err := os.Lstat(filePath); err == nil && prev.Offset > 0 && info.Size() > prev.Offset {
			st.userID = readSessionMetaUserID(filePath)
		}

		res, err := streamAppendedLines(
			filePath,
			prev.Offset,
			chunkBuf,
			func() {
				// File was truncated/rewritten from byte 0; reset cumulative totals so
				// new total-only records are not suppressed by old watermarks.
				st.lastTotalInput = 0
				st.lastTotalCached = 0
				st.lastTotalOutput = 0
				st.lastTotalReasoning = 0
				st.accountTag = ""
				st.accountTagResetMs = 0
			},
			isRelevantCodexLineBytes,
			func(line []byte) {
				if tier := processCodexLine(line, st, &turns, &quotas); tier != "" {
					detectedPlanTier = tier
				}
			},
		)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, nil, "", err
		}
		if res.bytesRead == 0 {
			continue
		}

		cursors.set(Cursor{
			Path:               filePath,
			Offset:             res.nextOffset,
			InodeSize:          res.fileSize,
			CliVersion:         st.cliVersion,
			Model:              st.model,
			ReasoningEffort:    st.effort,
			LastTotalInput:     st.lastTotalInput,
			LastTotalCached:    st.lastTotalCached,
			LastTotalOutput:    st.lastTotalOutput,
			LastTotalReasoning: st.lastTotalReasoning,
			AccountTag:         st.accountTag,
			AccountTagResetMs:  st.accountTagResetMs,
		})
	}

	return turns, quotas, detectedPlanTier, nil
}

const maxSessionMetaBytes = 1 << 20

// readSessionMetaUserID rereads the first line of a rollout file, its session_meta,
// when a scan resumes past it, instead of storing the user ID in the cursor.
func readSessionMetaUserID(filePath string) string {
	if safePath(filePath) != nil {
		return ""
	}
	f, err := os.Open(filePath)
	if err != nil {
		return ""
	}
	defer f.Close()
	line, err := bufio.NewReaderSize(io.LimitReader(f, maxSessionMetaBytes), 64*1024).ReadBytes('\n')
	if err != nil {
		return ""
	}
	var record codexLine
	if json.Unmarshal(trimLineBytes(line), &record) != nil || record.Type != "session_meta" ||
		record.Payload == nil || record.Payload.CreatorUserID == nil {
		return ""
	}
	return *record.Payload.CreatorUserID
}
