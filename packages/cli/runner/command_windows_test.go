package main

import (
	"context"
	"os"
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
	t.Setenv("CLAUDE_CODE_GIT_BASH_PATH", "")
	t.Setenv("ComSpec", `"C:\Windows\System32\cmd.exe"`)
	cmd = shellCommand(`"C:\Program Files\tool.exe" --flag "a b"`)
	if cmd.SysProcAttr.CmdLine != `"C:\Windows\System32\cmd.exe" /d /s /c ""C:\Program Files\tool.exe" --flag "a b""` {
		t.Fatal(cmd.SysProcAttr.CmdLine)
	}
}
