package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "--collect" {
		main()
		return
	}
	os.Exit(m.Run())
}

func TestSignedUpdates(t *testing.T) {
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	good, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	oldKey, args := releaseKey, os.Args
	defer func() { releaseKey, os.Args = oldKey, args }()
	key, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	releaseKey = hex.EncodeToString(key)
	os.Args = []string{exe, dir, dir}
	for _, k := range []string{"HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGY_HOME"} {
		t.Setenv(k, dir)
	}
	t.Setenv("PATH", "")
	write := func(name string, v any) {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(filepath.Join(dir, name), b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("quotanerf-sync.json", map[string]string{"configDir": dir})
	write("config.json", Config{Version: 1, MachineID: "0123456789abcdef", ApiBaseUrl: "http://127.0.0.1:1"})
	signed := func(version string, content []byte) release {
		r := release{Version: version, SHA256: fmt.Sprintf("%x", sha256.Sum256(content))}
		r.Signature = hex.EncodeToString(ed25519.Sign(private, []byte("quotanerf-v1:"+target+":"+version+":"+r.SHA256)))
		return r
	}
	var requests int
	current := signed("0.1.10", good)
	files := http.NewServeMux()
	files.HandleFunc("/"+target+".json", func(w http.ResponseWriter, _ *http.Request) { requests++; json.NewEncoder(w).Encode(current) })
	files.HandleFunc("/"+current.SHA256+".bin", func(w http.ResponseWriter, _ *http.Request) { w.Write(good) })
	server := httptest.NewServer(files)
	defer server.Close()
	off := false
	cfg := Config{SharingEnabled: true, AutoUpdates: &off}
	fallback := 0
	check := func() updateState {
		t.Helper()
		if err := scheduled(dir, server.URL+"/", cfg, func() error { fallback++; return nil }); err != nil {
			t.Fatal(err)
		}
		var s updateState
		if err := readJSON(filepath.Join(dir, "updates.json"), &s); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		return s
	}
	check()
	cfg = Config{}
	check()
	if requests != 0 {
		t.Fatal("contacted server while opted out or paused")
	}
	cfg.SharingEnabled = true
	s := check()
	if s.Active != current || fallback != 2 {
		t.Fatalf("activation failed: %+v", s)
	}
	if _, err := os.Stat(filepath.Join(dir, "state.json")); err != nil {
		t.Fatal(err)
	}
	check()
	if requests != 1 {
		t.Fatal("daily limit ignored")
	}
	// Updates off runs the launcher's own collector, not the activated release,
	// and keeps the selection so turning updates on resumes it.
	selection, _ := os.ReadFile(filepath.Join(dir, "updates.json"))
	cfg.AutoUpdates = &off
	check()
	if kept, _ := os.ReadFile(filepath.Join(dir, "updates.json")); fallback != 3 || !bytes.Equal(kept, selection) {
		t.Fatalf("launched a downloaded release with updates off: fallback %d", fallback)
	}
	cfg.AutoUpdates = nil
	if check().Active != current || fallback != 3 {
		t.Fatal("did not resume the activated release")
	}
	advance := func() { s.Checked = time.Now().Add(-25 * time.Hour); write("updates.json", s) }
	advance()
	broken := []byte("invalid executable")
	current = signed("0.1.11", broken)
	files.HandleFunc("/"+current.SHA256+".bin", func(w http.ResponseWriter, _ *http.Request) { w.Write(broken) })
	s = check()
	if s.Active.Version != "0.1.10" || fallback != 3 || s.Highest != "0.1.11" {
		t.Fatalf("rollback failed: %+v", s)
	}
	advance()
	current = signed("0.1.9", good)
	if check().Active != s.Active || !newer("0.1.10", "0.1.9") || newer("0.2.0-beta", "0.1.9") {
		t.Fatal("accepted downgrade or unstable version")
	}
	advance()
	current = signed("0.2.0", good)
	current.Version = "0.2.1"
	if check().Active != s.Active {
		t.Fatal("accepted forged version")
	}
	advance()
	current = signed("0.2.2", []byte("wrong hash"))
	files.HandleFunc("/"+current.SHA256+".bin", func(w http.ResponseWriter, _ *http.Request) { w.Write(good) })
	if check().Active != s.Active {
		t.Fatal("accepted wrong binary")
	}
	// Linux refuses to rewrite an executable in place while it may still be mapped.
	os.Remove(s.Active.path(dir))
	if err := os.WriteFile(s.Active.path(dir), broken, 0700); err != nil {
		t.Fatal(err)
	}
	if check().Active.Version != "" || fallback != 4 {
		t.Fatal("did not recover from damaged collector")
	}
}
