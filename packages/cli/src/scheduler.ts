import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { CliPaths } from "./paths.ts";

const execFileAsync = promisify(execFile);

export type SchedulerPlatform = "darwin" | "linux" | "win32";

export interface SchedulerInvocation {
  readonly argv: ReadonlyArray<string>;
  readonly envPath: string;
}

export interface SchedulerArtifact {
  readonly platform: SchedulerPlatform;
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
  readonly enableCommand: ReadonlyArray<string>;
  readonly disableCommand: ReadonlyArray<string>;
}

const LAUNCHD_LABEL = "dev.micr.quotanerf.sync";
const SYSTEMD_UNIT = "quotanerf-sync";
const WINDOWS_TASK_NAME = "QuotaNerfSync";

function isReadableFile(candidate: string): boolean {
  try {
    accessSync(candidate, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function isEphemeralNpxPath(candidate: string): boolean {
  const normalized = candidate.replaceAll("\\", "/").toLowerCase();
  return normalized.includes("/_npx/") || normalized.includes("/npm-cache/");
}

export interface ResolveSchedulerOptions {
  readonly entryScript?: string | undefined;
  readonly envPath?: string | undefined;
  readonly execPath?: string | undefined;
}

function stripEphemeralPathEntries(envPath: string): string {
  const sep = process.platform === "win32" ? ";" : ":";
  return envPath
    .split(sep)
    .filter((dir) => dir.trim().length > 0 && !isEphemeralNpxPath(dir))
    .join(sep);
}

function findExecutableOnPath(
  binary: string,
  envPath: string,
  skipEphemeral = false,
): string | null {
  const sep = process.platform === "win32" ? ";" : ":";
  const exts = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const dir of envPath.split(sep)) {
    if (dir.trim().length === 0) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, binary + ext);
      if (skipEphemeral && isEphemeralNpxPath(candidate)) continue;
      if (isReadableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolve a self-contained runnable command for OS schedulers (launchd, systemd --user,
 * Windows Task Scheduler) that do not inherit interactive shell profiles or temporary npx PATHs.
 */
export function resolveSchedulerInvocation(options?: ResolveSchedulerOptions): SchedulerInvocation {
  const rawEnvPath =
    options?.envPath ??
    process.env["PATH"] ??
    (process.platform === "win32"
      ? "C:\\Windows\\System32"
      : "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin");
  const cleanEnvPath = stripEphemeralPathEntries(rawEnvPath);
  const execPath = options?.execPath ?? process.execPath;
  const entryScript = options?.entryScript ?? process.argv[1];

  if (
    entryScript !== undefined &&
    entryScript.length > 0 &&
    !isEphemeralNpxPath(entryScript) &&
    isReadableFile(entryScript)
  ) {
    return {
      argv: [execPath, path.resolve(entryScript), "sync"],
      envPath: cleanEnvPath,
    };
  }

  const globalBin = findExecutableOnPath("quotanerf", rawEnvPath, true);
  if (globalBin !== null && !isEphemeralNpxPath(globalBin)) {
    return { argv: [globalBin, "sync"], envPath: cleanEnvPath };
  }

  const npxBin = findExecutableOnPath("npx", rawEnvPath, true);
  if (npxBin !== null) {
    return { argv: [npxBin, "--yes", "quotanerf", "sync"], envPath: cleanEnvPath };
  }

  return { argv: [execPath, "quotanerf", "sync"], envPath: cleanEnvPath };
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function quoteSystemdArg(value: string): string {
  if (/^[a-zA-Z0-9_./:-]+$/.test(value)) return value;
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function quoteWindowsArg(value: string): string {
  if (/^[a-zA-Z0-9_./:\\-]+$/.test(value)) return value;
  return `"${value.replaceAll('"', '""')}"`;
}

/**
 * Generate zero-idle-RAM OS scheduled runner artifacts (wakes every 15 minutes,
 * runs `quotanerf sync`, and exits immediately) with explicit executable paths and PATH.
 */
export function buildSchedulerArtifacts(
  platform: SchedulerPlatform,
  paths: CliPaths,
  invocation?: SchedulerInvocation,
): SchedulerArtifact {
  const resolved = invocation ?? resolveSchedulerInvocation();

  if (platform === "darwin") {
    const plistPath = path.join(paths.homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    const logPath = path.join(paths.dataDir, "scheduler.log");
    const argXml = resolved.argv.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join("\n");
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(resolved.envPath)}</string>
  </dict>
  <key>StartInterval</key>
  <integer>900</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
    return {
      platform,
      files: [{ path: plistPath, content: plist }],
      enableCommand: ["launchctl", "load", "-w", plistPath],
      disableCommand: ["launchctl", "unload", "-w", plistPath],
    };
  }

  if (platform === "win32") {
    const scriptPath = path.join(paths.dataDir, "quotanerf-sync.cmd");
    const cmdLine = resolved.argv.map(quoteWindowsArg).join(" ");
    const content = `@echo off\r\nset "PATH=${resolved.envPath}"\r\n${cmdLine}\r\n`;
    return {
      platform,
      files: [{ path: scriptPath, content }],
      enableCommand: [
        "schtasks",
        "/Create",
        "/SC",
        "MINUTE",
        "/MO",
        "15",
        "/TN",
        WINDOWS_TASK_NAME,
        "/TR",
        scriptPath,
        "/F",
      ],
      disableCommand: ["schtasks", "/Delete", "/TN", WINDOWS_TASK_NAME, "/F"],
    };
  }

  const systemdDir = path.join(paths.homeDir, ".config", "systemd", "user");
  const servicePath = path.join(systemdDir, `${SYSTEMD_UNIT}.service`);
  const timerPath = path.join(systemdDir, `${SYSTEMD_UNIT}.timer`);
  const execStart = resolved.argv.map(quoteSystemdArg).join(" ");

  const service = `[Unit]
Description=QuotaNerf 15-minute quota sync

[Service]
Type=oneshot
Environment=${quoteSystemdArg(`PATH=${resolved.envPath}`)}
ExecStart=${execStart}
`;

  const timer = `[Unit]
Description=Run QuotaNerf sync every 15 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=15min
Persistent=true

[Install]
WantedBy=timers.target
`;

  return {
    platform: "linux",
    files: [
      { path: servicePath, content: service },
      { path: timerPath, content: timer },
    ],
    enableCommand: ["systemctl", "--user", "enable", "--now", `${SYSTEMD_UNIT}.timer`],
    disableCommand: ["systemctl", "--user", "disable", "--now", `${SYSTEMD_UNIT}.timer`],
  };
}

export function detectSchedulerPlatform(): SchedulerPlatform {
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "win32") return "win32";
  return "linux";
}

export async function installScheduledRunner(
  paths: CliPaths,
  options?: {
    readonly dryRun?: boolean;
    readonly platform?: SchedulerPlatform;
    readonly invocation?: SchedulerInvocation;
  },
): Promise<{ readonly artifact: SchedulerArtifact; readonly activated: boolean }> {
  const platform = options?.platform ?? detectSchedulerPlatform();
  const artifact = buildSchedulerArtifacts(platform, paths, options?.invocation);

  if (options?.dryRun === true) {
    return { artifact, activated: false };
  }

  for (const file of artifact.files) {
    await mkdir(path.dirname(file.path), { recursive: true });
    await writeFile(file.path, file.content, "utf8");
  }

  const [cmd, ...args] = artifact.enableCommand;
  if (cmd === undefined) return { artifact, activated: false };

  try {
    await execFileAsync(cmd, args, { timeout: 5_000 });
    return { artifact, activated: true };
  } catch {
    return { artifact, activated: false };
  }
}

export async function uninstallScheduledRunner(
  paths: CliPaths,
  platform?: SchedulerPlatform,
): Promise<boolean> {
  const resolved = platform ?? detectSchedulerPlatform();
  const artifact = buildSchedulerArtifacts(resolved, paths);
  const [cmd, ...args] = artifact.disableCommand;
  if (cmd !== undefined) {
    await execFileAsync(cmd, args, { timeout: 5_000 }).catch(() => undefined);
  }
  for (const file of artifact.files) {
    await rm(file.path, { force: true });
  }
  return true;
}
