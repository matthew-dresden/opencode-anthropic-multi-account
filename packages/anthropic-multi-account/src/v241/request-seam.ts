import { AccountManager } from "../accounts/manager";
import { AccountStore } from "../accounts/store";
import { getBetaHeader, getPerRequestHeaders, getStaticHeaders } from "../request/headers";
import { getUpstreamSessionId } from "../request/upstream-request";
import { detectOAuthConfig } from "../oauth/anthropic-oauth";
import { deliverLogWithStderrFallback } from "../shared/log-delivery";
import type { PluginClient } from "../shared/types";
import { createEmptyPoolAuth } from "./empty-auth";
import { HostContractError } from "./errors";
import { INTEGRATION_ID } from "./integration-registration";
import type {
  HttpResponseEvent,
  ModelRequestEvent,
  PluginContext,
  SessionHookOptions,
} from "./types";
import { bearerAuthorization } from "opencode-multi-account-core";

/**
 * Decision on the 2.4.x "retry" hook: NOT registered. The fork's rotation/retry
 * semantics live inside executeWithAccountRotation (the fetch executor wrapping each
 * request; src/runtime/executor.ts), and the built-in claude provider's
 * `decision.retry = false` rationale (Claude Code retries internally; core
 * src/plugin/provider/claude-agent/session.ts) does not apply to this plugin. The
 * http.response seam below is the narrow rotation hook.
 */

export interface RequestSeamDeps {
  /** Pool active access token; null when no account is usable (fail-soft). */
  getActiveAccessToken: () => Promise<string | null>;
  /** Called for 401/429 responses; swaps the pool active account. */
  rotateOnFailure?: (status: number) => Promise<void>;
  /** Auth-independent, fork-owned headers (static + per-request + beta). */
  buildHeaders?: () => Record<string, string>;
  /** The Anthropic API base URL whose origin (https scheme, host and port) may receive the Bearer token; defaults to the detected OAuth config's baseApiUrl. */
  resolveBaseApiUrl?: () => Promise<string>;
}

async function detectedBaseApiUrl(): Promise<string> {
  return (await detectOAuthConfig()).baseApiUrl;
}

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * The trusted origin (scheme + host + port) the Bearer token may be sent to: the origin
 * of the configured baseApiUrl. The configuration is untrusted input, so one that does
 * not parse or is not https fails typed (never echoed, it may carry userinfo) rather
 * than widening or silently disabling the gate.
 */
function trustedOrigin(configured: string): string {
  const parsed = parseUrl(configured);
  if (parsed === null) {
    throw new HostContractError(
      "v241 request seam",
      "the detected OAuth config's baseApiUrl is not a valid URL, so no origin can be trusted with the Bearer token",
      "repair the Claude Code OAuth config override (baseApiUrl) or re-run detection",
    );
  }
  if (parsed.protocol !== "https:") {
    throw new HostContractError(
      "v241 request seam",
      `the detected OAuth config's baseApiUrl must use https (found scheme "${parsed.protocol}"), so no origin can be trusted with the Bearer token`,
      "repair the Claude Code OAuth config override (baseApiUrl) to an https:// URL or re-run detection",
    );
  }
  return parsed.origin;
}

/**
 * True only when the event's base URL is https and has exactly the origin (scheme, host
 * and port) of the detected baseApiUrl. Comparing the full origin (not just the host)
 * denies a scheme downgrade, another port, userinfo that smuggles another host, a
 * trailing-dot host and punycode look-alikes. A base URL that does not parse is not the
 * Anthropic origin: the token is withheld (the safe side of a security gate), never sent.
 */
async function isAnthropicBaseURL(baseURL: string, resolveBaseApiUrl: () => Promise<string>): Promise<boolean> {
  const allowedOrigin = trustedOrigin(await resolveBaseApiUrl());
  const candidate = parseUrl(baseURL);
  return candidate !== null && candidate.protocol === "https:" && candidate.origin === allowedOrigin;
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === name.toLowerCase()) {
      delete headers[existing];
    }
  }
}

/**
 * Sets each addition after removing case-variant keys already present, so the outbound
 * header map never carries two keys that differ only by case (e.g. the fork's
 * `user-agent` colliding with a base `User-Agent`).
 */
function overrideHeadersCaseInsensitive(headers: Record<string, string>, additions: Record<string, string>): void {
  for (const [key, value] of Object.entries(additions)) {
    deleteHeaderCaseInsensitive(headers, key);
    headers[key] = value;
  }
}

function defaultForkHeaders(): Record<string, string> {
  const sessionId = getUpstreamSessionId();
  return {
    ...getStaticHeaders(),
    ...getPerRequestHeaders(sessionId),
    "anthropic-beta": getBetaHeader(),
  };
}

/**
 * model.request handler. The hook result's headers REPLACE the request headers
 * (opencode-core/src/session/model-request.ts), and `event.headers` starts as the
 * base headers: mutate it, overriding only the keys this plugin owns, so base keys
 * survive. No active pool account -> leave headers untouched (API key path keeps working).
 * Only the anthropic provider, and only requests to the https Anthropic API origin
 * (scheme, host and port; an absent baseURL is the provider default), ever receive the
 * pool's Bearer token.
 */
export function createModelRequestHandler(
  deps: RequestSeamDeps,
): (event: ModelRequestEvent) => Promise<void> {
  const resolveBaseApiUrl = deps.resolveBaseApiUrl ?? detectedBaseApiUrl;
  return async (event) => {
    if (event.model.providerID !== INTEGRATION_ID) return;
    if (event.baseURL !== undefined && !(await isAnthropicBaseURL(event.baseURL, resolveBaseApiUrl))) return;

    const token = await deps.getActiveAccessToken();
    if (!token) return;

    // Symmetric with the x-api-key removal - a case-variant base
    // Authorization would otherwise survive alongside the injected Bearer.
    deleteHeaderCaseInsensitive(event.headers, "authorization");
    event.headers.authorization = bearerAuthorization(token, "anthropic request seam");
    // Bearer and API-key auth must never travel together on the same request.
    deleteHeaderCaseInsensitive(event.headers, "x-api-key");
    overrideHeadersCaseInsensitive(event.headers, deps.buildHeaders?.() ?? defaultForkHeaders());
  };
}

/** http.response handler: rotate on auth/rate-limit failures; other statuses pass through. */
export function createHttpResponseHandler(
  deps: RequestSeamDeps,
): (event: HttpResponseEvent) => Promise<void> {
  return async (event) => {
    const status = event.response.status;
    if (status !== 401 && status !== 429) return;
    await deps.rotateOnFailure?.(status);
  };
}

/** Registers both session hooks on the plugin's provider, matching the built-in claude provider. */
export function registerRequestSeam(ctx: PluginContext, deps: RequestSeamDeps): Promise<void> {
  const options: SessionHookOptions = { providerID: INTEGRATION_ID };
  return Promise.all([
    ctx.session.hook("model.request", createModelRequestHandler(deps), options),
    ctx.session.hook("http.response", createHttpResponseHandler(deps), options),
  ]).then(() => undefined);
}

export interface PoolAccessors {
  getActiveAccessToken: () => Promise<string | null>;
  rotateOnFailure: (status: number) => Promise<void>;
}

export interface PoolAccessorDeps {
  /** The log and auth-sync channel; required so no channel is a silent no-op. */
  client: PluginClient;
}

/**
 * Default RequestSeamDeps over the fork's real pool machinery (AccountStore +
 * AccountManager). The manager is created lazily and reloaded from the store on each
 * use, so accounts added later (e.g. via the 2.4.x authorize flow) are picked up.
 */
export function createPoolAccessors(deps: PoolAccessorDeps): PoolAccessors {
  const client = deps.client;
  let managerPromise: Promise<AccountManager> | null = null;

  async function loadManager(): Promise<AccountManager> {
    const pending = managerPromise ?? AccountManager.create(new AccountStore(), createEmptyPoolAuth(), client);
    managerPromise = pending;
    try {
      return await pending;
    } catch (error) {
      // A rejected create is never cached: reset so the next call retries (a repaired
      // store recovers) while this call's caller still receives the rejection.
      if (managerPromise === pending) managerPromise = null;
      throw error;
    }
  }

  return {
    getActiveAccessToken: async () => {
      const manager = await loadManager();
      await manager.refresh();
      const active = manager.getActiveAccount();
      // An auth-disabled account must not inject a dead Bearer - the
      // documented API-key fallback only survives when the seam leaves headers untouched.
      if (!active || active.isAuthDisabled) return null;
      return active.accessToken ?? null;
    },

    rotateOnFailure: async (status) => {
      const manager = await loadManager();
      await manager.refresh();
      const active = manager.getActiveAccount();
      if (!active?.uuid) {
        // Surfaced, not swallowed: the upstream failure is real but the pool has no
        // active account to mark or swap, so the operator must know nothing rotated.
        await deliverLogWithStderrFallback(client, {
          level: "warn",
          message: `Upstream responded ${status} but the pool has no active account, so no rotation happened. Add or re-enable an account with \`opencode auth login\`.`,
          extra: { status },
        });
        return;
      }

      if (status === 401) {
        // Count the auth failure (fork semantics: the account is disabled after
        // max_consecutive_auth_failures) and add a rate-limit cooldown so the
        // selection below moves to another account immediately.
        await manager.markAuthFailure(active.uuid, { ok: false, permanent: false });
        await manager.markRateLimited(active.uuid);
      } else if (status === 429) {
        await manager.markRateLimited(active.uuid);
      } else {
        return;
      }

      await manager.selectAccount();
    },
  };
}
