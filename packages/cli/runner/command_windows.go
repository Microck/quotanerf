package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

func lockFile(f *os.File) (bool, error) {
	err := windows.LockFileEx(windows.Handle(f.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &windows.Overlapped{})
	if errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
		return false, nil
	}
	return err == nil, err
}

func usageDirectoryACL() string {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return ""
	}
	return "D:P(A;OICI;FA;;;" + user.User.Sid.String() + ")"
}

func createUsageDir(dir string) error {
	p, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return err
	}
	sd, err := windows.SecurityDescriptorFromString(usageDirectoryACL())
	if err != nil {
		return err
	}
	return windows.CreateDirectory(p, &windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd})
}

func privateUsageDir(dir string) bool {
	sd, err := windows.GetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	// Windows can serialize a well-known account SID as an SDDL alias.
	expected, err := windows.SecurityDescriptorFromString(usageDirectoryACL())
	return err == nil && sd.String() != "" && strings.Replace(sd.String(), "D:PAI(", "D:P(", 1) == expected.String()
}

const createNoWindow = 0x08000000

func backgroundCommand(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	return cmd
}

func runnerDirectories() (string, string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", "", err
	}
	data := filepath.Dir(exe)
	var settings struct {
		ConfigDir string `json:"configDir"`
		EnvPath   string `json:"envPath"`
	}
	if err := readJSON(filepath.Join(data, "quotanerf-sync.json"), &settings); err != nil {
		return "", "", err
	}
	if !filepath.IsAbs(settings.ConfigDir) {
		return "", "", errors.New("expected absolute configuration directory")
	}
	if err := os.Setenv("PATH", settings.EnvPath); err != nil {
		return "", "", err
	}
	return settings.ConfigDir, data, nil
}

func isWindowsSystemBash(candidate string) bool {
	norm := strings.ToLower(filepath.Clean(candidate))
	return strings.HasSuffix(norm, `\system32\bash.exe`)
}

// findGitBash resolves Git Bash for POSIX statusLine hooks on Windows:
// first an explicit CLAUDE_CODE_GIT_BASH_PATH, and otherwise Git Bash when the
// hook itself was launched from a POSIX shell (Claude Code's Git Bash sets
// SHLVL, MSYSTEM, or SHELL) so chained POSIX commands do not fall back to cmd.exe.
func findGitBash() string {
	if bash := os.Getenv("CLAUDE_CODE_GIT_BASH_PATH"); filepath.IsAbs(bash) {
		return bash
	}
	inPosixShell := os.Getenv("MSYSTEM") != "" || os.Getenv("SHLVL") != "" ||
		strings.Contains(strings.ToLower(os.Getenv("SHELL")), "bash")
	if !inPosixShell {
		return ""
	}
	if sh := os.Getenv("SHELL"); filepath.IsAbs(sh) {
		if info, err := os.Stat(sh); err == nil && !info.IsDir() {
			return sh
		}
	}
	if bash, err := exec.LookPath("bash.exe"); err == nil && !isWindowsSystemBash(bash) {
		return bash
	}
	if git, err := exec.LookPath("git.exe"); err == nil {
		root := filepath.Dir(filepath.Dir(git))
		for _, candidate := range []string{
			filepath.Join(root, "bin", "bash.exe"),
			filepath.Join(root, "usr", "bin", "bash.exe"),
		} {
			if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
				return candidate
			}
		}
	}
	return ""
}

// shellCommand matches Node's spawn(command, { shell: true, windowsHide: true }).
func shellCommand(command string) *exec.Cmd {
	if bash := findGitBash(); bash != "" {
		cmd := exec.Command(bash, "-c", command)
		cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
		return cmd
	}
	shell := strings.Trim(os.Getenv("ComSpec"), `"`)
	if shell == "" {
		shell = "cmd.exe"
	}
	cmd := exec.Command(shell)
	cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: `"` + shell + `" /d /s /c "` + command + `"`, CreationFlags: createNoWindow}
	return cmd
}
