import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { CliPaths } from "./paths.ts";

const execFileAsync = promisify(execFile);

export type SchedulerPlatform = "darwin" | "linux" | "win32";

export interface SchedulerArtifact {
  readonly platform: SchedulerPlatform;
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
  readonly enableCommand: ReadonlyArray<string>;
  readonly disableCommand: ReadonlyArray<string>;
}

const LAUNCHD_LABEL = "dev.micr.quotanerf.sync";
const SYSTEMD_UNIT = "quotanerf-sync";
const WINDOWS_TASK_NAME = "QuotaNerfSync";

/**
 * Generate zero-idle-RAM OS scheduled runner artifacts (wakes every 15 minutes,
 * runs `quotanerf sync`, and exits immediately).
 */
export function buildSchedulerArtifacts(
  platform: SchedulerPlatform,
  paths: CliPaths,
  executableCommand = "quotanerf",
): SchedulerArtifact {
  if (platform === "darwin") {
    const plistPath = path.join(paths.homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    const logPath = path.join(paths.dataDir, "scheduler.log");
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string>
    <string>${executableCommand}</string>
    <string>sync</string>
  </array>
  <key>StartInterval</key>
  <integer>900</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${logPath}</string>
  <key>StandardErrorPath</key>
  <string>${logPath}</string>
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
    return {
      platform,
      files: [{ path: scriptPath, content: `@echo off\r\n${executableCommand} sync\r\n` }],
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

  const service = `[Unit]
Description=QuotaNerf 15-minute quota sync

[Service]
Type=oneshot
ExecStart=/usr/bin/env ${executableCommand} sync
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
  options?: { readonly dryRun?: boolean; readonly platform?: SchedulerPlatform },
): Promise<{ readonly artifact: SchedulerArtifact; readonly activated: boolean }> {
  const platform = options?.platform ?? detectSchedulerPlatform();
  const artifact = buildSchedulerArtifacts(platform, paths);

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
    // Headless or container environments without systemd/launchd still get the unit files on disk.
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
