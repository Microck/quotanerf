import { Effect, Layer, Option, Schema } from "effect";
import {
  bytesToHex,
  formatUtcIso,
  GitHubDeviceStartResponse,
  sha256Hex,
  type GitHubDevicePollResponse,
} from "@quotanerf/shared";
import { ApiSecrets, AuthError, BurstStore, GitHubAuth } from "../services/storage.ts";

const GitHubDeviceStartJson = Schema.fromJsonString(GitHubDeviceStartResponse);

const GitHubAccessTokenResponse = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.optionalKey(Schema.String),
    error: Schema.optionalKey(Schema.String),
    error_description: Schema.optionalKey(Schema.String),
  }),
);

const GitHubUserResponse = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Int,
    created_at: Schema.String,
  }),
);

function generateOpaqueToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return `qn_${bytesToHex(bytes)}`;
}

export interface GitHubOAuthLiveConfig {
  readonly clientId: string | undefined;
  readonly apiBase?: string;
  readonly oauthBase?: string;
}

/**
 * Live GitHub OAuth Device Flow Sybil verifier.
 * Verifies account age >= minGitHubAccountAgeDays, hashes the GitHub numeric ID
 * with a server-side salt, discards the raw ID and OAuth access token immediately,
 * and mints an anonymous contributor bearer token.
 */
export function liveGitHubAuthLayer(
  config: GitHubOAuthLiveConfig,
): Layer.Layer<GitHubAuth, never, BurstStore | ApiSecrets> {
  const oauthBase = (config.oauthBase ?? "https://github.com").replace(/\/+$/, "");
  const apiBase = (config.apiBase ?? "https://api.github.com").replace(/\/+$/, "");

  return Layer.effect(
    GitHubAuth,
    Effect.gen(function* () {
      const store = yield* BurstStore;
      const secrets = yield* ApiSecrets;

      const requireClientId = (): Effect.Effect<string, AuthError> =>
        config.clientId !== undefined && config.clientId.trim().length > 0
          ? Effect.succeed(config.clientId.trim())
          : Effect.fail(
              new AuthError({
                code: "not_configured",
                message: "GITHUB_CLIENT_ID is not configured on this server.",
              }),
            );

      const startDeviceFlow = Effect.fn("GitHubAuth.startDeviceFlow")(function* () {
        const clientId = yield* requireClientId();
        const body = new URLSearchParams({ client_id: clientId, scope: "read:user" });
        const text = yield* Effect.tryPromise({
          try: async () => {
            const res = await fetch(`${oauthBase}/login/device/code`, {
              method: "POST",
              headers: {
                accept: "application/json",
                "content-type": "application/x-www-form-urlencoded",
              },
              body: body.toString(),
            });
            if (!res.ok) throw new Error(`GitHub device start returned ${res.status}`);
            return res.text();
          },
          catch: (cause) =>
            new AuthError({
              code: "upstream_failed",
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        });

        return yield* Schema.decodeUnknownEffect(GitHubDeviceStartJson)(text).pipe(
          Effect.mapError((err) => new AuthError({ code: "upstream_failed", message: err.message })),
        );
      });

      const pollDeviceFlow = Effect.fn("GitHubAuth.pollDeviceFlow")(function* (deviceCode: string) {
        const clientId = yield* requireClientId();
        const body = new URLSearchParams({
          client_id: clientId,
          device_code: deviceCode,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        });

        const tokenText = yield* Effect.tryPromise({
          try: async () => {
            const res = await fetch(`${oauthBase}/login/oauth/access_token`, {
              method: "POST",
              headers: {
                accept: "application/json",
                "content-type": "application/x-www-form-urlencoded",
              },
              body: body.toString(),
            });
            return res.text();
          },
          catch: (cause) =>
            new AuthError({
              code: "upstream_failed",
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        });

        const parsed = Schema.decodeUnknownOption(GitHubAccessTokenResponse)(tokenText);
        if (Option.isNone(parsed)) {
          return yield* Effect.fail(
            new AuthError({ code: "upstream_failed", message: "Unreadable GitHub token response" }),
          );
        }

        const data = parsed.value;
        if (data.error === "authorization_pending") {
          return { status: "pending" } satisfies GitHubDevicePollResponse;
        }
        if (data.error === "slow_down") {
          return { status: "slow_down" } satisfies GitHubDevicePollResponse;
        }
        if (data.error === "expired_token") {
          return { status: "expired", message: "Device code expired." } satisfies GitHubDevicePollResponse;
        }
        if (data.error !== undefined || data.access_token === undefined) {
          return {
            status: "denied",
            message: data.error_description ?? data.error ?? "Authorization denied.",
          } satisfies GitHubDevicePollResponse;
        }

        const accessToken = data.access_token;
        const userText = yield* Effect.tryPromise({
          try: async () => {
            const res = await fetch(`${apiBase}/user`, {
              headers: {
                accept: "application/vnd.github+json",
                authorization: `Bearer ${accessToken}`,
                "user-agent": "QuotaNerf/0.1",
              },
            });
            if (!res.ok) throw new Error(`GitHub user lookup failed (${res.status})`);
            return res.text();
          },
          catch: (cause) =>
            new AuthError({
              code: "upstream_failed",
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        });

        const user = yield* Schema.decodeUnknownEffect(GitHubUserResponse)(userText).pipe(
          Effect.mapError((err) => new AuthError({ code: "upstream_failed", message: err.message })),
        );

        const createdMs = Date.parse(user.created_at);
        const ageDays = Number.isNaN(createdMs)
          ? 0
          : Math.floor((Date.now() - createdMs) / (24 * 60 * 60 * 1000));

        if (ageDays < secrets.minGitHubAccountAgeDays) {
          return {
            status: "denied",
            account_age_days: ageDays,
            message: `GitHub account must be at least ${secrets.minGitHubAccountAgeDays} days old for Sybil resistance (current: ${ageDays}d).`,
          } satisfies GitHubDevicePollResponse;
        }

        const contributorHash = yield* Effect.promise(() =>
          sha256Hex(`${secrets.githubTokenSalt}:gh:${user.id}`),
        );
        const rawToken = generateOpaqueToken();
        const tokenHash = yield* Effect.promise(() => sha256Hex(rawToken));

        yield* store
          .upsertContributor({
            contributor_hash: contributorHash,
            token_hash: tokenHash,
            account_age_days: ageDays,
            created_at: formatUtcIso(),
          })
          .pipe(
            Effect.mapError(
              (err) => new AuthError({ code: "upstream_failed", message: err.message }),
            ),
          );

        return {
          status: "authorized",
          contributor_token: rawToken,
          account_age_days: ageDays,
        } satisfies GitHubDevicePollResponse;
      });

      return GitHubAuth.of({ startDeviceFlow, pollDeviceFlow });
    }),
  );
}
