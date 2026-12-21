import packageJson from "../package.json" with { type: "json" };

/** The QuotaNerf version of this CLI and of the native runner it bundles. */
export const CLI_VERSION: string = packageJson.version;
