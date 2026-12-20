package main

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"slices"
	"strings"
	"time"
)

// Keep in sync with packages/cli/src/account-tag.ts; ../test/account-tag.json checks both.
const accountTagDomain = "quotanerf/account-tag/v1"

var accountTagPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

// accountTag links machines that use the same account during one weekly window:
// SHA-256 over a fixed domain string, the provider, the weekly (7d) reset floored to
// the UTC hour, and the user identifier, separated by NUL bytes. Every report of the
// account, 5h ones included, uses the weekly reset. Only the tag leaves this function;
// callers must not store or upload the identifier. Missing input returns "".
func accountTag(provider, weeklyReset string, identifier []string) string {
	reset, err := time.Parse(time.RFC3339Nano, weeklyReset)
	if err != nil || reset.UnixMilli() <= 0 || len(identifier) == 0 {
		return ""
	}
	parts := []string{accountTagDomain, provider, reset.UTC().Truncate(time.Hour).Format(time.RFC3339)}
	for _, raw := range identifier {
		part := strings.TrimSpace(raw)
		if part == "" || strings.ContainsRune(part, 0) {
			return ""
		}
		parts = append(parts, part)
	}
	sum := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(sum[:])
}

// normalizeEmail compares emails case-insensitively. Opaque IDs are used as printed.
func normalizeEmail(raw string) string {
	email := strings.ToLower(strings.TrimSpace(raw))
	if !strings.Contains(email, "@") {
		return ""
	}
	return email
}

// claudeAccountIdentifier uses the organization ID alone for individual plans. A Team
// (or any other shared) organization has one ID for every member, so the member's
// email is added to keep colleagues apart.
func claudeAccountIdentifier(subscription, orgID, email string) []string {
	if slices.Contains([]string{"pro", "max", "ultra"}, strings.ToLower(strings.TrimSpace(subscription))) {
		return []string{orgID}
	}
	return []string{orgID, normalizeEmail(email)}
}

// intervalAccountTag returns the tag shared by both readings of a report. A reading
// without one (for example from a source that cannot derive it) defers to the other;
// conflicting tags send none.
func intervalAccountTag(a, b Quota) string {
	if a.AccountTag != "" && b.AccountTag != "" && a.AccountTag != b.AccountTag {
		return ""
	}
	if b.AccountTag != "" {
		return b.AccountTag
	}
	return a.AccountTag
}

// validAccountTag drops anything that is not a tag, such as a hand-edited quota log.
func validAccountTag(tag string) string {
	if accountTagPattern.MatchString(tag) {
		return tag
	}
	return ""
}
