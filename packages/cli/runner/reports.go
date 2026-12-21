package main

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"regexp"
	"slices"
	"sort"
	"time"
)

// Keep these rules in sync with report-builder.ts. The benchmark compares both
// implementations on the same input.

// Data from the current minute and the one before stays local until the next sync,
// so each uploaded minute is complete and late log lines still land in it.
const reportHoldBackMs = 60_000

// Without a recognized plan, local data waits at most this long for one.
const maxUnplannedAgeMs = 48 * 60 * 60 * 1000

const maxReportReadings = 100
const maxReportBins = 500
const maxIngestBatchSize = 32
const maxIngestBatchBytes = 512 * 1024
const maxEmittedBinAgeMs = 4 * 60 * 60 * 1000
const maxEmittedBins = 500
const maxTokenCount = 500_000_000
const maxTurnCount = 10_000
const batchWrapperBytes = len(`{"bursts":[]}`)

var minutePattern = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$`)

// Reading is one absolute quota reading. PlanTier is nil when no plan was recognized.
type Reading struct {
	Ts         string  `json:"ts"`
	WindowType string  `json:"window_type"`
	UsedPct    float64 `json:"used_pct"`
	ResetsAt   string  `json:"resets_at"`
	PlanTier   *string `json:"plan_tier"`
}

// Bin holds the tokens of one active UTC minute, model, effort and CLI version.
type Bin struct {
	MinuteUtc        string `json:"minute_utc"`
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

// ReportV2 is the schema v2 payload. The server builds bursts from it.
type ReportV2 struct {
	AccountTag    string    `json:"account_tag,omitempty"`
	SchemaVersion int       `json:"schema_version"`
	Provider      string    `json:"provider"`
	MachineID     string    `json:"machine_id"`
	Restart       bool      `json:"restart,omitempty"`
	Readings      []Reading `json:"readings"`
	Bins          []Bin     `json:"bins"`
}

type EntryV2 struct {
	Key     string   `json:"key"`
	Payload ReportV2 `json:"payload"`
}

func floorMinuteMs(ms int64) int64 {
	return int64(math.Floor(float64(ms)/60000)) * 60000
}

func minuteUtcIso(ms int64) string {
	return time.UnixMilli(floorMinuteMs(ms)).UTC().Format("2006-01-02T15:04:05Z")
}

func toReading(provider, override string, q Quota) (Reading, bool) {
	reset, err := time.Parse(time.RFC3339Nano, q.ResetsAtIso)
	if err != nil || math.IsNaN(q.UsedPercent) || math.IsInf(q.UsedPercent, 0) {
		return Reading{}, false
	}
	r := Reading{Ts: formatUtcIsoMs(q.TimestampMs), WindowType: q.WindowType, UsedPct: min(100, max(0, q.UsedPercent)), ResetsAt: formatUtcIsoMs(reset.UnixMilli())}
	if tier := cmp.Or(override, q.DetectedPlanTier); slices.Contains(providerPlans[provider], tier) {
		r.PlanTier = &tier
	}
	return r, true
}

func planOf(r Reading) string {
	if r.PlanTier == nil {
		return ""
	}
	return *r.PlanTier
}

func clampToken(n int64) int64 {
	if n < 0 {
		return 0
	}
	if n > maxTokenCount {
		return maxTokenCount
	}
	return n
}

func clampTurns(n int64) int64 {
	if n < 0 {
		return 0
	}
	if n > maxTurnCount {
		return maxTurnCount
	}
	return n
}

func sortBins(bins []Bin) {
	slices.SortFunc(bins, func(a, b Bin) int {
		return cmp.Or(cmp.Compare(a.MinuteUtc, b.MinuteUtc), cmp.Compare(a.Model, b.Model),
			cmp.Compare(a.ReasoningEffort, b.ReasoningEffort), cmp.Compare(a.CliVersion, b.CliVersion))
	})
}

func pruneEmittedBins(bins []Bin, nowMs int64) []Bin {
	floorMs := floorMinuteMs(nowMs) - maxEmittedBinAgeMs
	type key struct{ minute, model, effort, cli string }
	byKey := map[key]Bin{}
	for _, b := range bins {
		ts, err := time.Parse(time.RFC3339, b.MinuteUtc)
		if err != nil || ts.UnixMilli() < floorMs {
			continue
		}
		byKey[key{b.MinuteUtc, b.Model, b.ReasoningEffort, b.CliVersion}] = b
	}
	out := make([]Bin, 0, len(byKey))
	for _, b := range byKey {
		out = append(out, b)
	}
	sortBins(out)
	if len(out) > maxEmittedBins {
		out = out[len(out)-maxEmittedBins:]
	}
	return out
}

func binTurns(turns []Turn, priorBins []Bin) []Bin {
	type key struct{ minute, model, effort, cli string }
	priorByKey := map[key]Bin{}
	for _, b := range priorBins {
		priorByKey[key{b.MinuteUtc, b.Model, b.ReasoningEffort, b.CliVersion}] = b
	}
	byKey := map[key]*Bin{}
	for _, t := range turns {
		if len(t.CliVersion) > 128 {
			t.CliVersion = "unknown"
		}
		k := key{minuteUtcIso(t.TimestampMs), t.Model, t.ReasoningEffort, t.CliVersion}
		b := byKey[k]
		if b == nil {
			if prior, ok := priorByKey[k]; ok {
				copyBin := prior
				b = &copyBin
			} else {
				b = &Bin{MinuteUtc: k.minute, Model: k.model, ReasoningEffort: k.effort, CliVersion: k.cli}
			}
			byKey[k] = b
		}
		b.InputTokens = clampToken(b.InputTokens + t.InputTokens)
		b.CachedTokens = clampToken(b.CachedTokens + t.CachedTokens)
		b.CacheWriteTokens = clampToken(b.CacheWriteTokens + t.CacheWriteTokens)
		b.OutputTokens = clampToken(b.OutputTokens + t.OutputTokens)
		b.ReasoningTokens = clampToken(b.ReasoningTokens + t.ReasoningTokens)
		b.Turns = clampTurns(b.Turns + t.Turns)
	}
	bins := make([]Bin, 0, len(byKey))
	for _, b := range byKey {
		bins = append(bins, *b)
	}
	sortBins(bins)
	return bins
}

func reportKey(r ReportV2) string {
	body, _ := json.Marshal(r)
	sum := sha256.Sum256(body)
	return "v2:" + r.Provider + ":" + hex.EncodeToString(sum[:16])
}

func reportBatchBytes(r ReportV2) int {
	body, _ := json.Marshal(r)
	return batchWrapperBytes + len(body)
}

const weekMs = 7 * 24 * 60 * 60 * 1000

func validActiveAccountTag(active ActiveAccountTag) (ActiveAccountTag, bool) {
	tag := validAccountTag(active.Tag)
	if tag == "" || active.ResetMs <= 0 {
		return ActiveAccountTag{}, false
	}
	return ActiveAccountTag{Tag: tag, ResetMs: active.ResetMs}, true
}

func nextActiveAccountTag(provider, override string, quotas []Quota, nowMs int64, prior ActiveAccountTag) (ActiveAccountTag, bool) {
	validPrior, hasPrior := validActiveAccountTag(prior)
	if len(quotas) == 0 {
		if hasPrior && validPrior.ResetMs > nowMs {
			return validPrior, true
		}
		return ActiveAccountTag{}, false
	}
	tags := map[string]bool{}
	for _, q := range quotas {
		tags[validAccountTag(q.AccountTag)] = true
	}
	if len(tags) != 1 {
		return ActiveAccountTag{}, false
	}
	tag := ""
	for t := range tags {
		tag = t
	}
	if tag == "" {
		return ActiveAccountTag{}, false
	}
	planned := hasPrior && validPrior.Tag == tag
	var weeklyResetMs int64 = math.MaxInt64
	var latestMs int64
	for _, q := range quotas {
		latestMs = max(latestMs, q.TimestampMs)
		if r, ok := toReading(provider, override, q); ok && r.PlanTier != nil {
			planned = true
		}
		if q.WindowType == "7d" {
			if reset, err := time.Parse(time.RFC3339Nano, q.ResetsAtIso); err == nil {
				weeklyResetMs = min(weeklyResetMs, reset.UnixMilli())
			}
		}
	}
	if !planned {
		return ActiveAccountTag{}, false
	}
	resetMs := weeklyResetMs
	if resetMs == math.MaxInt64 {
		if hasPrior && validPrior.Tag == tag {
			resetMs = validPrior.ResetMs
		} else {
			resetMs = latestMs + weekMs
		}
	}
	return ActiveAccountTag{Tag: tag, ResetMs: resetMs}, true
}

// buildReports turns local turns and readings into v2 reports. Each report covers
// whole minutes in time order, and a minute's bins always travel with or before
// that minute's readings. Without a server chain (streaming false) the first report
// is marked restart, and nothing leaves until a reading has a recognized plan.
func buildReports(provider, override, machineID string, turns []Turn, quotas []Quota, nowMs int64, streaming bool, priorBins []Bin) (reports []EntryV2, heldTurns []Turn, heldQuotas []Quota, emittedBins []Bin) {
	priorByTag := map[string][]Bin{}
	if len(priorBins) > 0 {
		priorByTag[""] = priorBins
	}
	reports, heldTurns, heldQuotas, taggedBins, _ := buildReportsWithState(provider, override, machineID, turns, quotas, nowMs, streaming, priorByTag, ActiveAccountTag{})
	emittedBins = taggedBins[""]
	return
}

func buildReportsWithState(
	provider, override, machineID string,
	turns []Turn,
	quotas []Quota,
	nowMs int64,
	streaming bool,
	priorByTag map[string][]Bin,
	priorActive ActiveAccountTag,
) (reports []EntryV2, heldTurns []Turn, heldQuotas []Quota, taggedEmitted map[string][]Bin, nextActive ActiveAccountTag) {
	taggedEmitted = map[string][]Bin{}
	for tag, bins := range priorByTag {
		if pruned := pruneEmittedBins(bins, nowMs); len(pruned) > 0 {
			taggedEmitted[tag] = pruned
		}
	}
	validPrior, hasPrior := validActiveAccountTag(priorActive)
	type group struct {
		turns  []Turn
		quotas []Quota
	}
	groups := map[string]*group{}
	var tags []string
	get := func(tag string) *group {
		if groups[tag] == nil {
			groups[tag] = &group{}
			tags = append(tags, tag)
		}
		return groups[tag]
	}
	for _, q := range quotas {
		g := get(validAccountTag(q.AccountTag))
		g.quotas = append(g.quotas, q)
	}
	sampled := ""
	if provider != "codex" && len(tags) == 1 {
		sampled = tags[0]
	}
	useFallback := provider != "codex" && len(tags) == 0 && hasPrior
	for _, t := range turns {
		fallback := ""
		if useFallback && t.TimestampMs < validPrior.ResetMs {
			fallback = validPrior.Tag
		}
		t.AccountTag = validAccountTag(cmp.Or(t.AccountTag, sampled, fallback))
		g := get(t.AccountTag)
		g.turns = append(g.turns, t)
	}
	nextActive, _ = nextActiveAccountTag(provider, override, quotas, nowMs, validPrior)
	slices.Sort(tags)
	for _, tag := range tags {
		g := groups[tag]
		streamActive := streaming
		if tag != "" && hasPrior && validPrior.Tag == tag {
			streamActive = true
		}
		r, t, q, eb := buildStream(provider, override, machineID, tag, g.turns, g.quotas, nowMs, streamActive, taggedEmitted[tag])
		reports = append(reports, r...)
		heldTurns = append(heldTurns, t...)
		heldQuotas = append(heldQuotas, q...)
		if len(eb) > 0 {
			taggedEmitted[tag] = eb
		} else {
			delete(taggedEmitted, tag)
		}
	}
	return
}

func buildStream(provider, override, machineID, tag string, turns []Turn, quotas []Quota, nowMs int64, streaming bool, priorBins []Bin) (reports []EntryV2, heldTurns []Turn, heldQuotas []Quota, emittedBins []Bin) {
	holdFrom := floorMinuteMs(nowMs) - reportHoldBackMs
	sendable := func(ms int64) bool { return floorMinuteMs(ms) < holdFrom }
	var sendTurns []Turn
	for _, t := range turns {
		if sendable(t.TimestampMs) {
			sendTurns = append(sendTurns, t)
		} else {
			heldTurns = append(heldTurns, t)
		}
	}
	type stamped struct {
		Reading
		ms int64
	}
	type readingID struct {
		window, ts, resets, plan string
		used                     float64
	}
	seen := map[readingID]bool{}
	var readings []stamped
	planned := false
	for _, q := range quotas {
		if !sendable(q.TimestampMs) {
			heldQuotas = append(heldQuotas, q)
			continue
		}
		r, ok := toReading(provider, override, q)
		if !ok {
			continue
		}
		id := readingID{r.WindowType, r.Ts, r.ResetsAt, planOf(r), r.UsedPct}
		if seen[id] {
			continue
		}
		seen[id] = true
		planned = planned || r.PlanTier != nil
		ts, _ := time.Parse(time.RFC3339Nano, r.Ts)
		readings = append(readings, stamped{r, ts.UnixMilli()})
	}
	if !streaming && !planned {
		var latest int64
		for _, t := range turns {
			latest = max(latest, t.TimestampMs)
		}
		for _, q := range quotas {
			latest = max(latest, q.TimestampMs)
		}
		floor := latest - maxUnplannedAgeMs
		heldTurns = slices.DeleteFunc(slices.Clone(turns), func(t Turn) bool { return t.TimestampMs <= floor })
		heldQuotas = slices.DeleteFunc(slices.Clone(quotas), func(q Quota) bool { return q.TimestampMs <= floor })
		return nil, heldTurns, heldQuotas, pruneEmittedBins(priorBins, nowMs)
	}
	sort.SliceStable(readings, func(i, j int) bool {
		a, b := readings[i], readings[j]
		return cmp.Or(cmp.Compare(a.ms, b.ms), cmp.Compare(a.WindowType, b.WindowType), cmp.Compare(a.UsedPct, b.UsedPct),
			cmp.Compare(a.ResetsAt, b.ResetsAt), cmp.Compare(planOf(a.Reading), planOf(b.Reading))) < 0
	})
	bins := binTurns(sendTurns, priorBins)
	var weekly *Reading
	if tag != "" {
		for i := range readings {
			if readings[i].WindowType == "7d" {
				weekly = &readings[i].Reading
				break
			}
		}
	}
	limit := maxReportReadings
	if weekly != nil {
		limit--
	}

	current := ReportV2{AccountTag: tag, SchemaVersion: 2, Provider: provider, MachineID: machineID, Readings: []Reading{}, Bins: []Bin{}}
	// Tagged streams replay from account_inputs on the server; restart applies only to untagged streams.
	restartPending := tag == "" && !streaming
	flush := func() {
		if len(current.Readings) == 0 && len(current.Bins) == 0 {
			return
		}
		if weekly != nil && !slices.ContainsFunc(current.Readings, func(r Reading) bool { return r.WindowType == "7d" }) {
			current.Readings = append(current.Readings, *weekly)
		}
		restart := restartPending && len(current.Readings) > 0
		if restart {
			restartPending = false
		}
		current.Restart = restart
		reports = append(reports, EntryV2{reportKey(current), current})
		current = ReportV2{AccountTag: tag, SchemaVersion: 2, Provider: provider, MachineID: machineID, Readings: []Reading{}, Bins: []Bin{}}
	}
	r, b := 0, 0
	for r < len(readings) || b < len(bins) {
		binMinute, readingMinute := int64(math.MaxInt64), int64(math.MaxInt64)
		if b < len(bins) {
			minute, _ := time.Parse(time.RFC3339, bins[b].MinuteUtc)
			binMinute = minute.UnixMilli()
		}
		if r < len(readings) {
			readingMinute = floorMinuteMs(readings[r].ms)
		}
		if binMinute <= readingMinute {
			if len(current.Bins) >= maxReportBins {
				flush()
			}
			nextBin := bins[b]
			b++
			current.Bins = append(current.Bins, nextBin)
		} else {
			if len(current.Readings) >= limit {
				flush()
			}
			nextReading := readings[r].Reading
			r++
			current.Readings = append(current.Readings, nextReading)
		}
	}
	flush()
	combined := make([]Bin, 0, len(priorBins)+len(bins))
	combined = append(combined, priorBins...)
	combined = append(combined, bins...)
	return reports, heldTurns, heldQuotas, pruneEmittedBins(combined, nowMs)
}

// collectReports queues v2 reports for every provider with local data. Pending
// turns and readings were never uploaded: before schema v2 they were the burst
// anchors and unconsumed turns, so the first v2 report continues from them.
func (s *State) collectReports(c Config, fresh []Turn, readings []Quota, nowMs int64) {
	turns := map[string][]Turn{}
	quotas := map[string][]Quota{}
	priorBins := map[string]map[string][]Bin{}
	for _, t := range append(s.PendingTurns, fresh...) {
		turns[t.Provider] = append(turns[t.Provider], t)
	}
	if s.LastQuotaMs == nil {
		s.LastQuotaMs = make(map[string]int64)
	}
	for _, q := range readings {
		s.LastQuotaMs[q.Provider] = max(s.LastQuotaMs[q.Provider], q.TimestampMs)
	}
	for _, q := range append(s.PendingAnchors, readings...) {
		quotas[q.Provider] = append(quotas[q.Provider], q)
	}
	for _, eb := range s.EmittedBins {
		if priorBins[eb.Provider] == nil {
			priorBins[eb.Provider] = map[string][]Bin{}
		}
		tag := validAccountTag(eb.AccountTag)
		priorBins[eb.Provider][tag] = append(priorBins[eb.Provider][tag], eb.Bin)
	}
	s.PendingTurns = []Turn{}
	s.PendingAnchors = []Quota{}
	s.EmittedBins = nil
	streams := map[string]bool{}
	for _, p := range s.V2Streams {
		streams[p] = true
	}
	nextActive := map[string]ActiveAccountTag{}
	for _, provider := range []string{"codex", "claude", "antigravity"} {
		built, heldTurns, heldQuotas, taggedBins, active := buildReportsWithState(
			provider, c.PlanTiers[provider], c.MachineID, turns[provider], quotas[provider],
			nowMs, streams[provider], priorBins[provider], s.ActiveAccountTags[provider],
		)
		for _, entry := range built {
			if entry.Payload.AccountTag == "" {
				streams[provider] = true
				break
			}
		}
		if active.Tag != "" {
			nextActive[provider] = active
		}
		s.PendingReports = append(s.PendingReports, built...)
		s.PendingTurns = append(s.PendingTurns, heldTurns...)
		s.PendingAnchors = append(s.PendingAnchors, heldQuotas...)
		var providerBins []EmittedMinuteBin
		var binTags []string
		for tag := range taggedBins {
			binTags = append(binTags, tag)
		}
		slices.Sort(binTags)
		for _, tag := range binTags {
			for _, b := range taggedBins[tag] {
				providerBins = append(providerBins, EmittedMinuteBin{Provider: provider, AccountTag: tag, Bin: b})
			}
		}
		if len(providerBins) > maxEmittedBins {
			slices.SortStableFunc(providerBins, func(a, b EmittedMinuteBin) int {
				return cmp.Compare(a.Bin.MinuteUtc, b.Bin.MinuteUtc)
			})
			providerBins = providerBins[len(providerBins)-maxEmittedBins:]
		}
		s.EmittedBins = append(s.EmittedBins, providerBins...)
	}
	if len(nextActive) > 0 {
		s.ActiveAccountTags = nextActive
	} else {
		s.ActiveAccountTags = nil
	}
	s.V2Streams = []string{}
	for p := range streams {
		s.V2Streams = append(s.V2Streams, p)
	}
	slices.Sort(s.V2Streams)
	s.trim()
}

func (r ReportV2) valid() bool {
	if validAccountTag(r.AccountTag) != r.AccountTag || r.SchemaVersion != 2 || providerPlans[r.Provider] == nil || !machinePattern.MatchString(r.MachineID) ||
		len(r.Readings) > maxReportReadings || len(r.Bins) > maxReportBins || len(r.Readings)+len(r.Bins) == 0 {
		return false
	}
	type readingID struct {
		window, ts, resets, plan string
		used                     float64
	}
	readings := map[readingID]bool{}
	for _, q := range r.Readings {
		id := readingID{q.WindowType, q.Ts, q.ResetsAt, planOf(q), q.UsedPct}
		if readings[id] || !timestampPattern.MatchString(q.Ts) || !timestampPattern.MatchString(q.ResetsAt) ||
			(q.WindowType != "5h" && q.WindowType != "7d") || !(q.UsedPct >= 0 && q.UsedPct <= 100) ||
			(q.PlanTier != nil && !slices.Contains(providerPlans[r.Provider], *q.PlanTier)) {
			return false
		}
		if _, err := time.Parse(time.RFC3339Nano, q.Ts); err != nil {
			return false
		}
		if _, err := time.Parse(time.RFC3339Nano, q.ResetsAt); err != nil {
			return false
		}
		readings[id] = true
	}
	bins := map[[4]string]bool{}
	for _, b := range r.Bins {
		id := [4]string{b.MinuteUtc, b.Model, b.ReasoningEffort, b.CliVersion}
		if bins[id] || !minutePattern.MatchString(b.MinuteUtc) || !modelPattern.MatchString(b.Model) || len(b.CliVersion) > 128 || !versionPattern.MatchString(b.CliVersion) ||
			!slices.Contains([]string{"none", "low", "medium", "high", "xhigh", "unknown"}, b.ReasoningEffort) || b.Turns < 0 || b.Turns > maxTurnCount {
			return false
		}
		if _, err := time.Parse(time.RFC3339, b.MinuteUtc); err != nil {
			return false
		}
		for _, n := range []int64{b.InputTokens, b.CachedTokens, b.CacheWriteTokens, b.OutputTokens, b.ReasoningTokens} {
			if n < 0 || n > maxTokenCount {
				return false
			}
		}
		bins[id] = true
	}
	return reportBatchBytes(r) <= maxIngestBatchBytes
}
