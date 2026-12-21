package main

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestBackgroundCommandHasNoConsole(t *testing.T) {
	if os.Getenv("QN_CONSOLE_CHECK") == "child" {
		window, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetConsoleWindow").Call()
		if window != 0 {
			t.Fatal("background child has a console window")
		}
		return
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := backgroundCommand(context.Background(), exe, "-test.run=^TestBackgroundCommandHasNoConsole$")
	cmd.Env = append(os.Environ(), "QN_CONSOLE_CHECK=child")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
}

func TestWindowsHookShell(t *testing.T) {
	const bash = `C:\Program Files\Git\bin\bash.exe`
	t.Setenv("CLAUDE_CODE_GIT_BASH_PATH", bash)
	const chain = `jq '.model' | cat`
	cmd := shellCommand(chain)
	if cmd.Path != bash || len(cmd.Args) != 3 || cmd.Args[1] != "-c" || cmd.Args[2] != chain {
		t.Fatal(cmd.Args)
	}
	// Auto-detect Git Bash beside git.exe when invoked from a POSIX shell without CLAUDE_CODE_GIT_BASH_PATH.
	gitRoot := t.TempDir()
	gitCmdDir := filepath.Join(gitRoot, "cmd")
	gitBinDir := filepath.Join(gitRoot, "bin")
	if err := os.MkdirAll(gitCmdDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(gitBinDir, 0700); err != nil {
		t.Fatal(err)
	}
	gitExe := filepath.Join(gitCmdDir, "git.exe")
	gitBash := filepath.Join(gitBinDir, "bash.exe")
	if err := os.WriteFile(gitExe, nil, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(gitBash, nil, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLAUDE_CODE_GIT_BASH_PATH", "")
	t.Setenv("SHELL", "")
	t.Setenv("MSYSTEM", "")
	t.Setenv("SHLVL", "1")
	t.Setenv("PATH", gitCmdDir)
	cmd = shellCommand(chain)
	if cmd.Path != gitBash || len(cmd.Args) != 3 || cmd.Args[1] != "-c" || cmd.Args[2] != chain {
		t.Fatalf("expected auto-detected Git Bash %q, got %q %v", gitBash, cmd.Path, cmd.Args)
	}

	t.Setenv("SHLVL", "")
	t.Setenv("ComSpec", `"C:\Windows\System32\cmd.exe"`)
	cmd = shellCommand(`"C:\Program Files\tool.exe" --flag "a b"`)
	if cmd.SysProcAttr.CmdLine != `"C:\Windows\System32\cmd.exe" /d /s /c ""C:\Program Files\tool.exe" --flag "a b""` {
		t.Fatal(cmd.SysProcAttr.CmdLine)
	}
}
