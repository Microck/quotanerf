package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

type proxyFixture struct {
	InvalidLatest, Later proxyAccount
	LaterRow, LocalQuota json.RawMessage
	Rejections           []json.RawMessage
	BeforeBaseline       []json.RawMessage
	Plans                []struct {
		Organization string `json:"organization_type"`
		Rate         string `json:"rate_limit_tier"`
		Expected     string
	}
	Counters []struct {
		Name    string
		Success int64
		Reports int
	}
	Usage         json.RawMessage
	Rejected      []json.RawMessage
	Before, After []proxyAccount
	Rows          []json.RawMessage
	Cases         []struct {
		Name                                            string
		Bursts, Snapshots, Trailing, Dropped, PlusInput int
		Enabled                                         int64 `json:"enabled_at"`
		Rows, Files, Prior                              []json.RawMessage
		Models                                          json.RawMessage
	}
}

func loadProxyFixture(t *testing.T) (Config, proxyFixture) {
	t.Helper()
	var f proxyFixture
	if err := readJSON("../test/proxy.json", &f); err != nil {
		t.Fatal(err)
	}
	c := Config{MachineID: "0123456789abcdef", Proxy: &proxyConfig{Retention: 900}, PlanTiers: map[string]string{"claude": "claude_max_100", "codex": "pro_500"}}
	return c, f
}

func TestProxyIntervals(t *testing.T) {
	c, f := loadProxyFixture(t)
	start := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	first := settleProxy(c, nil, f.Before, nil, start)
	end := start + 900000
	next := settleProxy(c, first, f.After, f.Rows, end)
	early := settleProxy(c, nil, f.Before, f.Rows, end)
	settled := settleProxy(c, early, f.After, nil, end+1000)
	if len(early.Preview) != 0 || len(settled.Preview) != 3 || len(settleProxy(c, settled, f.After, nil, end+2000).Preview) != 0 {
		t.Fatal("lost or repeated a request popped after the quota observation")
	}
	if len(next.Preview) != 3 {
		t.Fatalf("unexpected reports: %+v", next.Preview)
	}
	a, b, d := next.Preview[0].Payload, next.Preview[1].Payload, next.Preview[2].Payload
	if a.MachineID != c.MachineID || a.PlanTier != "pro_200" || a.WindowType != "7d" || a.DeltaPct != 4 || a.Turns != 2 || a.Model != "gpt-5.5" || a.ReasoningEffort != "high" || a.DeltaInputTokens != 90 || a.DeltaCachedTokens != 30 || a.DeltaOutputTokens != 34 || a.DeltaReasoningTokens != 10 {
		t.Fatalf("codex: %+v", a)
	}
	if b.PlanTier != "claude_max_100" || b.WindowType != "5h" || b.DeltaPct != 3 || b.DeltaInputTokens != 50 || b.DeltaCachedTokens != 9 || b.DeltaCacheWriteTokens != 7 {
		t.Fatalf("claude: %+v", b)
	}
	if d.PlanTier != "plus_20" || d.WindowType != "7d" || d.DeltaPct != 6 || d.DeltaInputTokens != 63 {
		t.Fatalf("second codex: %+v", d)
	}
	if len(settleProxy(c, first, f.After, nil, end).Preview) != 0 || len(settleProxy(c, first, f.After, f.Rows, end+1).Preview) != 0 {
		t.Fatal("reported across a drained or expired queue")
	}
	c.PlanTiers = nil
	f.After[0].Disabled = true
	f.After[2].Disabled = true
	if len(settleProxy(c, first, f.After, f.Rows, end).Preview) != 0 {
		t.Fatal("reported a disabled account or unknown plan")
	}
}

func TestProxySync(t *testing.T) {
	c, f := loadProxyFixture(t)
	dir := t.TempDir()
	const key = "synthetic-management-example"
	c.Proxy.KeyFile = filepath.Join(dir, "management")
	if err := os.WriteFile(c.Proxy.KeyFile, []byte(key), 0600); err != nil {
		t.Fatal(err)
	}
	f.Before[1].Organization, f.After[1].Organization = "claude_pro", "claude_pro"
	pops := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+key {
			w.WriteHeader(401)
			return
		}
		switch r.URL.RequestURI() {
		case "/v8/management/config/observability/usage":
			w.Write(f.Usage)
		case "/v8/management/credentials":
			files := f.Before
			if pops > 0 {
				files = f.After
			}
			json.NewEncoder(w).Encode(map[string][]proxyAccount{"files": files})
		case "/v8/management/observability/usage/queue?count=10000":
			pops++
			if pops == 1 {
				w.Write([]byte("[]"))
				return
			}
			json.NewEncoder(w).Encode(f.Rows)
		default:
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	c.Proxy.URL = server.URL
	for _, name := range []string{"reporter.key", "auth.json"} {
		blocked := *c.Proxy
		blocked.KeyFile = filepath.Join(dir, name)
		if err := os.WriteFile(blocked.KeyFile, []byte(key), 0600); err != nil {
			t.Fatal(err)
		}
		if err := (&State{}).collectProxy(Config{Proxy: &blocked}, filepath.Join(dir, "state.json")); err != errProxy {
			t.Fatal("accepted protected key file")
		}
	}
	s := State{LastQuotaMs: map[string]int64{}}
	for i := 0; i < 2; i++ {
		if err := s.collectProxy(c, filepath.Join(dir, "state.json")); err != nil {
			t.Fatal(err)
		}
	}
	data, err := json.Marshal(s)
	if err != nil || bytes.Contains(data, []byte(key)) || bytes.Contains(data, []byte("sample-")) || len(s.PendingUploads) != 3 {
		t.Fatal("invalid proxy sync or private data in state")
	}
	if s.PendingUploads[1].Payload.PlanTier != "claude_pro_20" {
		t.Fatal("ignored v8 account tier")
	}
}

func TestProxyCases(t *testing.T) {
	c, f := loadProxyFixture(t)
	for _, tc := range f.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			dir := t.TempDir()
			p := proxyConfig{Retention: 900, KeyFile: filepath.Join(dir, "management")}
			p.EnabledAt = tc.Enabled
			c.Proxy = &p
			if err := os.WriteFile(p.KeyFile, []byte("synthetic-management-example"), 0600); err != nil {
				t.Fatal(err)
			}
			var raw struct{ After, Rows []json.RawMessage }
			if err := readJSON("../test/proxy.json", &raw); err != nil {
				t.Fatal(err)
			}
			if tc.Models != nil {
				raw.After[1] = json.RawMessage(fmt.Sprintf(`{"success":10,"auth_index":"sample-b","provider":"claude","model_quotas":%s}`, tc.Models))
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.RequestURI() {
				case "/v8/management/credentials":
					w.WriteHeader(404)
					return
				case "/v0/management/config":
					w.Write(f.Usage)
					return
				case "/v0/management/usage-queue?count=10000":
				case "/v0/management/auth-files":
					json.NewEncoder(w).Encode(map[string]any{"files": append(raw.After, tc.Files...)})
					return
				default:
					w.WriteHeader(404)
					return
				}
				if tc.Name == "brokenBody" {
					w.Write([]byte("["))
					return
				}
				json.NewEncoder(w).Encode(append(raw.Rows, tc.Rows...))
			}))
			defer server.Close()
			p.URL = server.URL
			previous := settleProxy(c, nil, f.Before, tc.Prior, time.Now().UnixMilli())
			if tc.Enabled > 0 && len(previous.Snapshots) != 0 {
				t.Errorf("pre-enable snapshots: %d", len(previous.Snapshots))
			}
			s := State{Proxy: previous, LastQuotaMs: map[string]int64{}}
			if err := s.collectProxy(c, filepath.Join(dir, "state.json")); (err != nil) != (tc.Snapshots == 0) {
				t.Fatalf("unexpected queue outcome: %v", err)
			}
			if len(s.PendingUploads) != tc.Bursts {
				t.Fatalf("bursts: %d want %d", len(s.PendingUploads), tc.Bursts)
			}
			if tc.Snapshots == 0 {
				if s.Proxy != nil {
					t.Fatal("cursor retained")
				}
				return
			}
			if len(s.Proxy.Snapshots) != tc.Snapshots {
				t.Fatalf("snapshots: %d want %d", len(s.Proxy.Snapshots), tc.Snapshots)
			}
			n := 0
			for _, turns := range s.Proxy.Trailing {
				n += len(turns)
			}
			if n != tc.Trailing {
				t.Fatalf("trailing: %d", n)
			}
			if s.Proxy.DroppedRows != tc.Dropped {
				t.Fatalf("dropped: %d", s.Proxy.DroppedRows)
			}
			if tc.PlusInput > 0 && s.PendingUploads[tc.Bursts-1].Payload.DeltaInputTokens != int64(tc.PlusInput) {
				t.Fatal("valid usage lost")
			}
			if tc.Models != nil && s.PendingUploads[1].Payload.DeltaPct != 3 {
				t.Fatalf("tie delta: %v", s.PendingUploads[1].Payload.DeltaPct)
			}
		})
	}
}

func TestProxyClaudePlans(t *testing.T) {
	c, f := loadProxyFixture(t)
	var files []proxyAccount
	var expected []string
	for i, plan := range f.Plans {
		file := f.After[1]
		file.AuthIndex = fmt.Sprintf("account-%d", i)
		file.Organization, file.Rate = plan.Organization, plan.Rate
		files = append(files, file)
		if plan.Expected != "" {
			expected = append(expected, plan.Expected)
		}
	}
	check := func(files []proxyAccount, want []string) {
		t.Helper()
		var tiers []string
		for _, q := range settleProxy(c, nil, files, nil, 0).Snapshots {
			tiers = append(tiers, q.DetectedPlanTier)
		}
		slices.Sort(tiers)
		slices.Sort(want)
		if !slices.Equal(tiers, want) {
			t.Fatalf("plans %v want %v", tiers, want)
		}
	}
	check(files, expected)
	team := files[4]
	check([]proxyAccount{team}, nil)
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte("claude:"+team.AuthIndex)))
	for _, seat := range []string{"claude_team_standard", "claude_team_premium"} {
		c.Proxy.ClaudePlans = map[string]string{hash: seat}
		check(files, append(slices.Clone(expected), seat))
		c.Proxy.ClaudePlans = nil
		c.PlanTiers["claude"] = seat
		check([]proxyAccount{team}, []string{seat})
	}
}

func TestProxyCounters(t *testing.T) {
	c, f := loadProxyFixture(t)
	first := settleProxy(c, nil, f.Before, nil, 0)
	for _, tc := range f.Counters {
		t.Run(tc.Name, func(t *testing.T) {
			file := f.After[0]
			file.Success = &tc.Success
			rows := append(slices.Clone(f.Rows[:3]), json.RawMessage(`{"auth_index":"sample-a","timestamp":"2030-01-01T00:02:00Z","model":"gpt-5.5","tokens":{"input_tokens":1,"output_tokens":2},"failed":true}`))
			next := settleProxy(c, first, []proxyAccount{file}, rows, 900000)
			if len(next.Preview) != tc.Reports || len(next.Success) != 1 || len(next.Snapshots) != 2 {
				t.Fatalf("unexpected cursor: %+v", next)
			}
			for _, n := range next.Success {
				if n != tc.Success {
					t.Fatal("counter not advanced")
				}
			}
			for _, q := range next.Snapshots {
				if q.TimestampIso != "2030-01-01T00:15:00Z" {
					t.Fatal("stale quota")
				}
			}
		})
	}
}

func TestProxySettings(t *testing.T) {
	c, f := loadProxyFixture(t)
	dir := t.TempDir()
	c.Proxy.KeyFile = filepath.Join(dir, "management")
	if err := os.WriteFile(c.Proxy.KeyFile, []byte("test-management-secret"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, settings := range append(f.Rejected, nil) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v8/management/credentials":
				if settings == nil {
					http.Redirect(w, r, "/private", 302)
					return
				}
				w.Write([]byte(`{"files":[]}`))
			case "/v8/management/config/observability/usage":
				w.Write(settings)
			default:
				t.Error("unexpected redirect or queue pop")
				w.WriteHeader(400)
			}
		}))
		c.Proxy.URL = server.URL + "/v0/management/"
		want := errQueueSettings
		if settings == nil {
			want = errProxy
		}
		err := (&State{}).collectProxy(c, filepath.Join(dir, "state.json"))
		server.Close()
		if err != want {
			t.Fatalf("got %v want %v", err, want)
		}
	}
}

func TestProxyInvalidLatest(t *testing.T) {
	c, f := loadProxyFixture(t)
	const start = 1893456000000
	prior := settleProxy(c, nil, f.After, nil, start+900000)
	for _, account := range []proxyAccount{f.InvalidLatest, f.Before[1]} {
		skipped := settleProxy(c, prior, []proxyAccount{account}, []json.RawMessage{f.LaterRow}, start+1200000)
		next := settleProxy(c, skipped, []proxyAccount{f.Later}, nil, start+1800000)
		if len(next.Preview) != 1 || next.Preview[0].Payload.DeltaPct != 6 {
			t.Fatalf("wrong movement after invalid reading: %+v", next.Preview)
		}
	}
	if len(f.InvalidLatest.snapshots(0, "claude_max_100")) != 0 {
		t.Fatal("invalid latest reading exposed an older model")
	}
}

func TestProxyRejectedCarryover(t *testing.T) {
	c, f := loadProxyFixture(t)
	const start = 1893456000000
	for _, row := range f.Rejections {
		early := settleProxy(c, nil, f.After, []json.RawMessage{row}, start+1000000)
		same := settleProxy(c, early, f.After, nil, start+1100000)
		next := settleProxy(c, same, []proxyAccount{f.Later}, []json.RawMessage{f.LaterRow}, start+1800000)
		if len(next.Preview) != 0 || len(next.Incomplete) != 1 {
			t.Errorf("did not skip exactly the affected interval for %s", row)
		}
	}
}

func TestProxyLocalCutoff(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	_, f := loadProxyFixture(t)
	p := emptyTestPaths(t.TempDir())
	p.PiQuotaFile = filepath.Join(filepath.Dir(p.ClaudeQuotaFile), "quota-pi.jsonl")
	for _, file := range []string{p.ClaudeQuotaFile, p.PiQuotaFile, p.AntigravityQuotaFile} {
		mustWriteFile(t, file, string(f.LocalQuota)+"\n")
	}
	var s State
	if err := json.Unmarshal([]byte(`{"local_since_ms":1893456000000}`), &s); err != nil {
		t.Fatal(err)
	}
	_, quotas, _, err := scanSources(p, &s, false)
	if err != nil || len(quotas) != 1 || quotas[0].Provider != "antigravity" {
		t.Fatalf("cutoff: %v %v", quotas, err)
	}
}

func TestProxyAccessFailure(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	dir := t.TempDir()
	c, f := loadProxyFixture(t)
	p := emptyTestPaths(dir)
	mustWriteFile(t, p.AntigravityQuotaFile, string(f.LocalQuota)+"\n")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v8/management/credentials":
			w.WriteHeader(404)
		case "/v0/management/auth-files":
			w.WriteHeader(401)
		case "/api/v1/ingest":
			fmt.Fprint(w, `{"accepted":1,"excluded":0,"diagnostics":0,"outcomes":[{"index":0,"status":"accepted"}]}`)
		default:
			t.Error("unexpected request", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	c.SharingEnabled, c.ApiBaseUrl, c.Proxy.URL = true, server.URL, server.URL
	c.Proxy.KeyFile = filepath.Join(dir, "management")
	mustWriteFile(t, c.Proxy.KeyFile, "example-management")
	mustWriteFile(t, filepath.Join(dir, "reporter.key"), "302e020100300506032b6570042204200101010101010101010101010101010101010101010101010101010101010101")
	first := settleProxy(c, nil, f.Before, nil, 1)
	path := filepath.Join(dir, "state.json")
	if err := saveJSON(path, State{Version: 1, Proxy: first, PendingUploads: settleProxy(c, first, f.After, f.Rows, 2).Preview[:1]}); err != nil {
		t.Fatal(err)
	}
	collectionErr := collectUsage(dir, dir, p, c)
	var saved State
	if err := readJSON(path, &saved); err != nil || len(saved.PendingUploads) != 0 || len(saved.Cursors) != 1 || saved.Proxy == nil || saved.Proxy.Checked != 1 || saved.ProxyError != errProxy.Error() {
		t.Fatalf("checkpoint or delivery failed: %v %v pending=%d cursors=%d", err, collectionErr, len(saved.PendingUploads), len(saved.Cursors))
	}
}

func TestRejectedBeforeBaseline(t *testing.T) {
	c, f := loadProxyFixture(t)
	for _, row := range f.BeforeBaseline {
		early := settleProxy(c, nil, []proxyAccount{f.InvalidLatest}, []json.RawMessage{row}, 1200000)
		baseline := settleProxy(c, early, f.After, nil, 1300000)
		next := settleProxy(c, baseline, []proxyAccount{f.Later}, []json.RawMessage{f.LaterRow}, 1800000)
		if len(next.Preview) != 0 || len(next.Incomplete) != 1 {
			t.Errorf("reports=%d pending windows=%d for %s", len(next.Preview), len(next.Incomplete), row)
		}
	}
}

func TestUnknownLockProtocol(t *testing.T) {
	c, f := loadProxyFixture(t)
	dir := t.TempDir()
	c.Proxy.KeyFile = filepath.Join(dir, "management")
	mustWriteFile(t, c.Proxy.KeyFile, "synthetic-key")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v8/management/credentials":
			json.NewEncoder(w).Encode(map[string][]proxyAccount{"files": f.Before})
		case "/v8/management/config/observability/usage":
			w.Write(f.Usage)
		default:
			t.Error("drained queue with unknown protocol")
			w.Write([]byte("[]"))
		}
	}))
	defer server.Close()
	c.Proxy.URL = server.URL
	if err := json.Unmarshal([]byte(`{"lock_protocol":2}`), c.Proxy); err != nil {
		t.Fatal(err)
	}
	if err := (&State{LastQuotaMs: map[string]int64{}}).collectProxy(c, filepath.Join(dir, "state.json")); err == nil {
		t.Fatal("unknown protocol accepted")
	}
}

func TestSharedLockProtocols(t *testing.T) {
	var fixture struct {
		Protocols []struct {
			Config    json.RawMessage
			Supported bool
		}
	}
	if err := readJSON("../test/proxy.json", &fixture); err != nil {
		t.Fatal(err)
	}
	for _, row := range fixture.Protocols {
		p := &proxyConfig{}
		if err := json.Unmarshal(row.Config, p); err != nil {
			t.Errorf("%s: %v", row.Config, err)
			continue
		}
		// An empty URL stops supported protocols before any HTTP request.
		err := (&State{}).collectProxy(Config{Proxy: p}, "")
		if (err == errProxy) != row.Supported {
			t.Errorf("%s: %v", row.Config, err)
		}
	}
}
