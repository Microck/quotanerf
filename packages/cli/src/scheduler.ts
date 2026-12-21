import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, createReadStream, constants as fsConstants } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Option, Schema } from "effect";
import type { CliPaths } from "./paths.ts";
import { CLI_VERSION } from "./version.ts";

const execFileAsync = promisify(execFile);

export type SchedulerPlatform = "darwin" | "linux" | "win32";

export interface SchedulerInvocation {
  readonly argv: ReadonlyArray<string>;
  readonly envPath: string;
  readonly bundle?: { source: string; destination: string };
}

export interface SchedulerArtifact {
  readonly platform: SchedulerPlatform;
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
  readonly enableCommand: ReadonlyArray<string>;
  readonly startCommand?: readonly [string, ...string[]];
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
  readonly source?: string;
  readonly envPath?: string | undefined;
}

function stripEphemeralPathEntries(envPath: string): string {
  const sep = process.platform === "win32" ? ";" : ":";
  return envPath
    .split(sep)
    .filter((dir) => dir.trim().length > 0 && !isEphemeralNpxPath(dir))
    .join(sep);
}

/** The installed scheduled launcher, the trust anchor for signed collector updates. */
export function launcherPath(paths: CliPaths): string {
  return path.join(paths.dataDir, "quotanerf-sync" + (process.platform === "win32" ? ".exe" : ""));
}

/** Status line hooks pass both directories on every platform. See runner/claude_status.go. */
export function hookInvocation(paths: CliPaths): ReadonlyArray<string> {
  return [launcherPath(paths), paths.configDir, paths.dataDir];
}

/**
 * Resolve a self-contained runnable command for OS schedulers (launchd, systemd --user,
 * Windows Task Scheduler) that do not inherit interactive shell profiles or temporary npx PATHs.
 */
export function resolveSchedulerInvocation(paths: CliPaths, options?: ResolveSchedulerOptions): SchedulerInvocation {
  const rawEnvPath =
    options?.envPath ??
    process.env["PATH"] ??
    (process.platform === "win32"
      ? "C:\\Windows\\System32"
      : "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin");
  const cleanEnvPath = stripEphemeralPathEntries(rawEnvPath);
  const ext = process.platform === "win32" ? ".exe" : "";
  const name = `sync-${process.platform}-${process.arch}${ext}`;
  const source = options?.source ?? fileURLToPath(new URL(name, import.meta.url));
  const destination = launcherPath(paths);
  return {
    argv: process.platform === "win32" ? [destination] : [destination, paths.configDir, paths.dataDir],
    envPath: cleanEnvPath,
    bundle: { source, destination },
  };
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function quoteSystemdArg(raw: string): string {
  const value = raw.replaceAll("%", "%%");
  if (/^[a-zA-Z0-9_./:-]+$/.test(value)) return value;
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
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
  const resolved = invocation ?? resolveSchedulerInvocation(paths);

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
    // Task Scheduler limits /TR to 261 characters. Keep the arguments beside the GUI executable.
    const executable = resolved.argv[0];
    if (!executable) throw new Error("Missing Windows sync executable.");
    return {
      platform,
      files: [{
        path: path.join(paths.dataDir, "quotanerf-sync.json"),
        content: JSON.stringify({ configDir: paths.configDir, envPath: resolved.envPath }),
      }],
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
        `"${executable}"`,
        "/F",
      ],
      startCommand: ["schtasks", "/Run", "/TN", WINDOWS_TASK_NAME],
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
AccuracySec=1s
OnActiveSec=1s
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
    enableCommand: ["systemctl", "--user", "enable", `${SYSTEMD_UNIT}.timer`],
    startCommand: ["systemctl", "--user", "restart", `${SYSTEMD_UNIT}.timer`],
    disableCommand: ["systemctl", "--user", "disable", "--now", `${SYSTEMD_UNIT}.timer`],
  };
}

export function detectSchedulerPlatform(): SchedulerPlatform {
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "win32") return "win32";
  if (process.platform === "linux") return "linux";
  throw new Error("Automatic checks require macOS, Windows, or Linux with systemd. Run npx quotanerf sync for a single check.");
}

export async function writeSchedulerFiles(
  paths: CliPaths,
  invocation: SchedulerInvocation,
  artifact: SchedulerArtifact,
  options?: { readonly keepRunner?: boolean },
): Promise<void> {
  if (options?.keepRunner !== true) {
    await refreshScheduledRunner(paths, invocation);
  }
  for (const file of artifact.files) {
    await mkdir(path.dirname(file.path), { recursive: true });
    await writeFile(file.path, file.content, "utf8");
  }
}

export async function refreshScheduledRunner(paths: CliPaths, invocation: SchedulerInvocation): Promise<void> {
  await mkdir(paths.dataDir, { recursive: true });
  if (invocation.bundle) {
    const { source, destination } = invocation.bundle;
    if (!isReadableFile(source)) {
      throw new Error(`QuotaNerf has no native runner for ${process.platform}/${process.arch}. Reinstall the CLI or run quotanerf sync manually.`);
    }
    const staging = destination + "." + randomUUID();
    try {
      await copyFile(source, staging);
      await chmod(staging, 0o700);
      const sha256 = await sha256File(staging);
      await rename(staging, destination);
      if (sha256 !== undefined) await writeLauncherManifest(paths, { version: CLI_VERSION, sha256 });
    } finally {
      await rm(staging, { force: true });
    }
  }
}

const LauncherManifest = Schema.fromJsonString(Schema.Struct({ version: Schema.String, sha256: Schema.String }));

function launcherManifestFile(paths: CliPaths) {
  return path.join(paths.dataDir, "quotanerf-sync.version.json");
}

async function writeLauncherManifest(paths: CliPaths, manifest: { readonly version: string; readonly sha256: string }) {
  const file = launcherManifestFile(paths);
  const staging = file + "." + randomUUID();
  try {
    await writeFile(staging, JSON.stringify(manifest) + "\n", { mode: 0o600 });
    await rename(staging, file);
  } finally {
    await rm(staging, { force: true });
  }
}

export async function sha256File(file: string): Promise<string | undefined> {
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk);
  } catch {
    return undefined;
  }
  return hash.digest("hex");
}

export interface InstalledLauncher {
  readonly path: string;
  readonly installed: boolean;
  readonly sha256?: string | undefined;
  /** Known only when this CLI's installer recorded the exact file that is installed. */
  readonly version?: string | undefined;
}

/**
 * Describe the scheduled launcher without running it. Installs from QuotaNerf 0.1.23
 * and earlier have no manifest, and a replaced file no longer matches its manifest.
 */
export async function readInstalledLauncher(paths: CliPaths): Promise<InstalledLauncher> {
  const file = launcherPath(paths);
  const sha256 = await sha256File(file);
  if (sha256 === undefined) return { path: file, installed: false };
  const manifest = Schema.decodeUnknownOption(LauncherManifest)(await readFile(launcherManifestFile(paths), "utf8").catch(() => ""));
  const version = Option.isSome(manifest) && manifest.value.sha256 === sha256 ? manifest.value.version : undefined;
  return { path: file, installed: true, sha256, version };
}

const UpdateSelection = Schema.fromJsonString(Schema.Struct({
  Active: Schema.optionalKey(Schema.Struct({ Version: Schema.String })),
}));

/** The signed release the scheduled launcher activated, if any. See runner/update.go. */
export async function readActiveRelease(paths: CliPaths): Promise<string | undefined> {
  const raw = await readFile(path.join(paths.dataDir, "updates.json"), "utf8").catch(() => "");
  const selection = Schema.decodeUnknownOption(UpdateSelection)(raw);
  const version = Option.isSome(selection) ? selection.value.Active?.Version : undefined;
  return version === undefined || version === "" ? undefined : version;
}

export async function installScheduledRunner(
  paths: CliPaths,
  options?: {
    readonly dryRun?: boolean;
    readonly platform?: SchedulerPlatform;
    readonly invocation?: SchedulerInvocation;
    readonly keepRunner?: boolean;
  },
): Promise<{ readonly artifact: SchedulerArtifact; readonly activated: boolean }> {
  const platform = options?.platform ?? detectSchedulerPlatform();
  const invocation = options?.invocation ?? resolveSchedulerInvocation(paths);
  const artifact = buildSchedulerArtifacts(platform, paths, invocation);

  if (options?.dryRun === true) {
    return { artifact, activated: false };
  }

  await writeSchedulerFiles(paths, invocation, artifact, { keepRunner: options?.keepRunner === true });

  const [cmd, ...args] = artifact.enableCommand;
  if (cmd === undefined) return { artifact, activated: false };

  try {
    if (platform === "linux") {
      await execFileAsync("systemctl", ["--user", "daemon-reload"], { timeout: 5_000 });
    }
    await execFileAsync(cmd, args, { timeout: 10_000, windowsHide: true });
    if (artifact.startCommand) {
      const [start, ...startArgs] = artifact.startCommand;
      await execFileAsync(start, startArgs, { timeout: 5_000, windowsHide: true });
    }
    if (platform === "darwin") {
      await execFileAsync("launchctl", ["print", `gui/${process.getuid?.()}/${LAUNCHD_LABEL}`], { timeout: 5_000 });
    }
    if (platform === "linux") {
      await execFileAsync("systemctl", ["--user", "is-active", `${SYSTEMD_UNIT}.timer`], { timeout: 5_000 });
    }
    if (platform === "win32") {
      // The old batch file is no longer referenced, even if Windows still has it open.
      await rm(path.join(paths.dataDir, "quotanerf-sync.cmd"), { force: true }).catch(() => {
        process.emitWarning("The old QuotaNerf batch file could not be removed. It is no longer scheduled.");
      });
    }
    return { artifact, activated: true };
  } catch {
    return { artifact, activated: false };
  }
}

const schedulerInventory = {
  darwin: [["list"], LAUNCHD_LABEL],
  linux: [["--user", "list-unit-files", "--type=timer", "--no-legend"], `${SYSTEMD_UNIT}.timer`],
  win32: [["/Query", "/FO", "CSV", "/NH"], WINDOWS_TASK_NAME],
} as const;

export async function uninstallScheduledRunner(
  paths: CliPaths,
  platform = detectSchedulerPlatform(),
  registered = false,
): Promise<boolean> {
  // The OS may have accepted the job even if the activation check timed out.
  const artifact = buildSchedulerArtifacts(platform, paths);
  if (!registered && !artifact.files.some((file) => isReadableFile(file.path))) return false;
  const [cmd, ...args] = artifact.disableCommand;
  if (cmd !== undefined) {
    try {
      await execFileAsync(cmd, args, { timeout: 5_000, windowsHide: true });
    } catch {
      // Only treat an absent job as removed if the scheduler confirms it.
      const [listArgs, name] = schedulerInventory[platform];
      const listing = await execFileAsync(cmd, listArgs, { timeout: 5_000, windowsHide: true }).catch(() => null);
      if (!listing || listing.stdout.includes(name)) {
        throw new Error(`Couldn’t remove automatic checks with ${cmd}. Check your user session and retry npx quotanerf uninstall.`);
      }
    }
  }
  for (const file of artifact.files) {
    await rm(file.path, { force: true });
  }
  return true;
}
