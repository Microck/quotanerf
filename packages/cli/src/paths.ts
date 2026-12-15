import { homedir } from "node:os";
import path from "node:path";

/**
 * Credential files that QuotaNerf is structurally prohibited from ever opening.
 * Checked on every file read in the CLI so an accidental bug or symlink cannot
 * violate the zero-credential-access privacy rule.
 */
const FORBIDDEN_CREDENTIAL_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|[\\/])auth\.json$/i,
  /(?:^|[\\/])\.credentials\.json$/i,
  /(?:^|[\\/])\.claude\.json$/i,
  /(?:^|[\\/])credentials\.json$/i,
  /(?:^|[\\/])antigravity-oauth-token$/i,
  /(?:^|[\\/])oauth[_-]?token/i,
  /(?:^|[\\/])\.netrc$/i,
];

export interface CliPaths {
  readonly homeDir: string;
  readonly configDir: string;
  readonly dataDir: string;
  readonly configFile: string;
  readonly tokenFile: string;
  readonly stateFile: string;
  readonly sentLogFile: string;
  readonly claudeQuotaFile: string;
  readonly antigravityQuotaFile: string;
  readonly codexSessionsDir: string;
  readonly claudeConfigDir: string;
  readonly claudeProjectsDir: string;
  readonly claudeSettingsFile: string;
  readonly antigravityHomeDir: string;
  readonly antigravityBrainDir: string;
  readonly antigravitySettingsFile: string;
}

export interface PathOverrides {
  readonly homeDir?: string;
  readonly configDir?: string;
  readonly dataDir?: string;
  readonly codexHome?: string;
  readonly claudeConfigDir?: string;
  readonly antigravityHome?: string;
}

function firstDefined(a: string | undefined, b: string | undefined, fallback: string): string {
  if (a !== undefined && a.length > 0) return a;
  if (b !== undefined && b.length > 0) return b;
  return fallback;
}

export function resolveCliPaths(overrides?: PathOverrides): CliPaths {
  const homeDir = firstDefined(overrides?.homeDir, process.env["HOME"], homedir());
  const xdgConfig = firstDefined(process.env["XDG_CONFIG_HOME"], undefined, path.join(homeDir, ".config"));
  const xdgData = firstDefined(process.env["XDG_DATA_HOME"], undefined, path.join(homeDir, ".local", "share"));

  const configDir = firstDefined(
    overrides?.configDir,
    process.env["QUOTANERF_CONFIG_DIR"],
    path.join(xdgConfig, "quotanerf"),
  );
  const dataDir = firstDefined(
    overrides?.dataDir,
    process.env["QUOTANERF_DATA_DIR"],
    path.join(xdgData, "quotanerf"),
  );
  const codexHome = firstDefined(overrides?.codexHome, process.env["CODEX_HOME"], path.join(homeDir, ".codex"));
  const claudeConfigDir = firstDefined(
    overrides?.claudeConfigDir,
    process.env["CLAUDE_CONFIG_DIR"],
    path.join(homeDir, ".claude"),
  );
  const antigravityHomeDir = firstDefined(
    overrides?.antigravityHome,
    process.env["AGY_HOME"],
    path.join(homeDir, ".gemini", "antigravity-cli"),
  );

  return {
    homeDir,
    configDir,
    dataDir,
    configFile: path.join(configDir, "config.json"),
    tokenFile: path.join(configDir, "contributor.token"),
    stateFile: path.join(dataDir, "state.json"),
    sentLogFile: path.join(dataDir, "sent-log.jsonl"),
    claudeQuotaFile: path.join(dataDir, "quota-claude.jsonl"),
    antigravityQuotaFile: path.join(dataDir, "quota-antigravity.jsonl"),
    codexSessionsDir: path.join(codexHome, "sessions"),
    claudeConfigDir,
    claudeProjectsDir: path.join(claudeConfigDir, "projects"),
    claudeSettingsFile: path.join(claudeConfigDir, "settings.json"),
    antigravityHomeDir,
    antigravityBrainDir: path.join(antigravityHomeDir, "brain"),
    antigravitySettingsFile: path.join(antigravityHomeDir, "settings.json"),
  };
}

export function assertPathNotCredential(filePath: string): void {
  const normalized = path.resolve(filePath);
  for (const pattern of FORBIDDEN_CREDENTIAL_PATTERNS) {
    if (pattern.test(normalized)) {
      throw new Error(`Privacy violation blocked: QuotaNerf never opens credential file ${normalized}`);
    }
  }
}
