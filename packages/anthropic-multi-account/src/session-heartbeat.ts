import { getUpstreamSessionId } from "./request/upstream-request";
import { claudeCodeIntegration } from "./claude-code";
import { getAnthropicVersion } from "./request/headers";
import { ANTHROPIC_OAUTH_ADAPTER } from "./shared/constants";
import type { PluginClient } from "./shared/types";
import { bearerAuthorization, errorMessage, redactValue } from "opencode-multi-account-core";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const CLIENT_PLATFORM = "cli";
// The heartbeat never propagates failures to callers (the presence endpoint
// is fire-and-forget), but persistent failures are never silent: once the
// streak reaches this threshold the failure surfaces loud, and it resurfaces
// on every REPEAT_EVERY-th additional consecutive failure while the outage
// lasts. A single success resets the streak.
const HEARTBEAT_PERSISTENT_FAILURE_THRESHOLD = 3;
const HEARTBEAT_PERSISTENT_FAILURE_REPEAT_EVERY = 10;

interface HeartbeatOptions {
  sessionId: string;
  deviceId: string;
  accessToken: string;
  intervalMs?: number;
  client?: PluginClient;
}

interface HeartbeatHandle {
  stop(): void;
}

interface HeartbeatTestOverrides {
  fetch?: typeof globalThis.fetch;
  onStart?: (options: HeartbeatOptions) => void;
}

let testOverrides: HeartbeatTestOverrides = {};

function presenceUrl(sessionId: string): string {
  return `${claudeCodeIntegration.loadRequestProfile().baseApiUrl}/v1/code/sessions/${sessionId}/client/presence`;
}

function fetchFn(): typeof globalThis.fetch {
  return testOverrides.fetch ?? globalThis.fetch;
}

function shouldReportPersistentFailure(consecutiveFailures: number): boolean {
  return consecutiveFailures === HEARTBEAT_PERSISTENT_FAILURE_THRESHOLD
    || (consecutiveFailures > HEARTBEAT_PERSISTENT_FAILURE_THRESHOLD
      && (consecutiveFailures - HEARTBEAT_PERSISTENT_FAILURE_THRESHOLD) % HEARTBEAT_PERSISTENT_FAILURE_REPEAT_EVERY === 0);
}

export function startHeartbeat(options: HeartbeatOptions): HeartbeatHandle {
  testOverrides.onStart?.(options);

  const {
    sessionId,
    deviceId,
    accessToken,
    intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    client,
  } = options;

  let activeController: AbortController | null = null;
  let stopped = false;
  let consecutiveFailures = 0;

  const reportPersistentFailure = (detail: { status?: number; error?: string }): void => {
    if (!client) return;
    client.app.log(redactValue({
      body: {
        service: ANTHROPIC_OAUTH_ADAPTER.serviceLogName,
        level: "error",
        message: `session heartbeat persistently failing (${consecutiveFailures} consecutive attempts${
          detail.status !== undefined ? `, last status ${detail.status}` : ""
        }${detail.error !== undefined ? `, last error: ${detail.error}` : ""})`,
        extra: {
          sessionId,
          consecutiveFailures,
          ...detail,
        },
      },
    })).catch(() => {});
  };

  const sendPresence = async (): Promise<void> => {
    if (stopped) return;

    const controller = new AbortController();
    activeController = controller;

    try {
      const response = await fetchFn()(presenceUrl(sessionId), {
        method: "POST",
        headers: {
          Authorization: bearerAuthorization(accessToken, "anthropic session heartbeat"),
          "anthropic-version": getAnthropicVersion(),
          "anthropic-client-platform": CLIENT_PLATFORM,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          client_id: deviceId,
          connected_at: new Date().toISOString(),
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        // A resolved non-OK response (e.g. a post-revocation 401) is a
        // heartbeat failure just like a network error - the endpoint is
        // telling us the presence write was rejected.
        consecutiveFailures += 1;
        if (shouldReportPersistentFailure(consecutiveFailures)) {
          reportPersistentFailure({ status: response.status });
        }
        return;
      }

      consecutiveFailures = 0;
    } catch (error) {
      if (stopped) {
        // A stop()-triggered abort is shutdown, not a heartbeat failure.
        return;
      }
      consecutiveFailures += 1;
      if (shouldReportPersistentFailure(consecutiveFailures)) {
        reportPersistentFailure({
          error: errorMessage(error),
        });
      }
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
    }
  };

  const timer = setInterval(sendPresence, intervalMs);

  if (typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      activeController?.abort();
      activeController = null;
    },
  };
}

export function getSessionId(): string {
  return getUpstreamSessionId();
}

export { DEFAULT_HEARTBEAT_INTERVAL_MS };

export function setHeartbeatTestOverridesForTest(overrides: HeartbeatTestOverrides | null): void {
  testOverrides = overrides ?? {};
}

export function resetHeartbeatForTest(): void {
  testOverrides = {};
}
