package main

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	_ "embed"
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
	"strings"
	"time"
)

//go:embed release.pub
var releaseKey string
var releaseVersion = "0.0.0"

const updateOrigin = "https://quotanerf.micr.dev/updates/"
const target = runtime.GOOS + "-" + runtime.GOARCH
const maxCollector = 24 << 20
const deliveryFailed = 3

type release struct {
	Version   string
	SHA256    string
	Signature string
}

type updateState struct {
	Checked          time.Time
	Active, Previous release
	Highest          string
}

var stableVersion = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$`)

func newer(a, b string) bool {
	if !stableVersion.MatchString(a) {
		return false
	}
	if b == "" {
		return true
	}
	if !stableVersion.MatchString(b) {
		return false
	}
	parts := strings.Split(b, ".")
	for i, x := range strings.Split(a, ".") {
		y := parts[i]
		if len(x) != len(y) {
			return len(x) > len(y)
		}
		if x != y {
			return x > y
		}
	}
	return false
}

func (r release) trusted() bool {
	key, _ := hex.DecodeString(strings.TrimSpace(releaseKey))
	sig, _ := hex.DecodeString(r.Signature)
	digest, err := hex.DecodeString(r.SHA256)
	msg := "quotanerf-v1:" + target + ":" + r.Version + ":" + r.SHA256
	return len(key) == ed25519.PublicKeySize && err == nil && len(digest) == sha256.Size && stableVersion.MatchString(r.Version) && ed25519.Verify(key, []byte(msg), sig)
}

func (r release) path(dir string) string {
	suffix := ""
	if runtime.GOOS == "windows" {
		suffix = ".exe"
	}
	return filepath.Join(dir, "collector-"+r.SHA256+suffix)
}

func (r release) matches(reader io.Reader, dst io.Writer) bool {
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(dst, h), io.LimitReader(reader, maxCollector+1))
	return err == nil && n > 0 && n <= maxCollector && hex.EncodeToString(h.Sum(nil)) == r.SHA256
}

func fetch(client *http.Client, url string) (io.ReadCloser, error) {
	resp, err := client.Get(url)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, errors.New(resp.Status)
	}
	return resp.Body, nil
}

func updatesOff(c Config) bool {
	return c.AutoUpdates != nil && !*c.AutoUpdates
}

func (s *updateState) check(dir, origin string, c Config) release {
	if !c.SharingEnabled || updatesOff(c) || time.Since(s.Checked) < 24*time.Hour {
		return release{}
	}
	s.Checked = time.Now().UTC()
	client := &http.Client{Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	body, err := fetch(client, origin+target+".json")
	if err != nil {
		return release{}
	}
	defer body.Close()
	var r release
	if json.NewDecoder(io.LimitReader(body, 2048)).Decode(&r) != nil || !r.trusted() || !newer(r.Version, releaseVersion) || !newer(r.Version, s.Highest) {
		return release{}
	}
	binary, err := fetch(client, origin+r.SHA256+".bin")
	if err != nil {
		return release{}
	}
	defer binary.Close()
	f, err := os.CreateTemp(dir, ".download-*")
	if err != nil {
		return release{}
	}
	defer os.Remove(f.Name())
	ok := r.matches(binary, f)
	if f.Close() != nil || !ok || os.Chmod(f.Name(), 0700) != nil || os.Rename(f.Name(), r.path(dir)) != nil {
		return release{}
	}
	return r
}

// A successful local scan commits state before upload. Network errors must
// never cause a second scan or a rollback.
func (r release) launch(dir string) (bool, error) {
	if !r.trusted() || !newer(r.Version, releaseVersion) {
		return false, nil
	}
	name := r.path(dir)
	f, err := os.Open(name)
	if err != nil {
		return false, nil
	}
	ok := r.matches(f, io.Discard)
	f.Close()
	if !ok {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	cmd := backgroundCommand(ctx, name, append([]string{"--collect"}, os.Args[1:]...)...)
	cmd.Stderr = os.Stderr
	err = cmd.Run()
	var exit *exec.ExitError
	return err == nil || (errors.As(err, &exit) && exit.ExitCode() == deliveryFailed), err
}

// The scheduler always starts the original executable, even on Windows where
// a running binary cannot be overwritten. Activate by replacing one state file.
//
// With updates off, run the installed launcher's own collector and ignore any
// release activated earlier. Keep updates.json untouched: clearing Active would
// also need clearing Highest, which guards against replayed older releases.
// Turning updates back on resumes the same signed release.
func scheduled(dir, origin string, c Config, collect func() error) error {
	if updatesOff(c) {
		return collect()
	}
	file := filepath.Join(dir, "updates.json")
	var s updateState
	if readJSON(file, &s) != nil {
		s = updateState{}
	}
	before := s
	candidate := s.check(dir, origin, c)
	if candidate.Version != "" {
		s.Highest = candidate.Version
		s.Active = candidate
	}
	var err error
	for s.Active.Version != "" {
		var ok bool
		ok, err = s.Active.launch(dir)
		if ok {
			if s.Active == candidate {
				s.Previous = before.Active
			}
			break
		}
		if s.Active == candidate {
			s.Active = before.Active
			continue
		}
		s.Active, s.Previous = s.Previous, release{}
	}
	if s != before {
		if saveErr := saveJSON(file, s); saveErr != nil {
			fmt.Fprintln(os.Stderr, "Could not save update selection:", saveErr)
		} else {
			for _, old := range []release{before.Active, before.Previous, candidate} {
				if old.SHA256 != s.Active.SHA256 && old.SHA256 != s.Previous.SHA256 && old.trusted() {
					os.Remove(old.path(dir))
				}
			}
		}
	}
	if s.Active.Version == "" {
		return collect()
	}
	return err
}
