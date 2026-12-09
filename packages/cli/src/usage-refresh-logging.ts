import type { UsageRefreshErrorEvent } from "@kyoli-gam/core";
import type { LogLevel } from "./config";
import { scrub } from "@kyoli-gam/core";

/**
 * The logger is a pure formatter: it names whatever provider label the event
 * carries. Core emits `UsageRefreshErrorEvent` (provider: ProviderId, a
 * subtype of string); the wider string label keeps the formatter honest for
 * any caller while remaining assignable to core's `onError` contract.
 */
type UsageRefreshErrorLogEvent = Omit<UsageRefreshErrorEvent, "provider"> & { provider: string };

/**
 * Serve-mode usage-refresh failure logging (B-W7-84): a refresh failure is a
 * real failure and surfaces on the warn channel at the default (info) level —
 * the previous debug-only gate meant a serve-mode refresh failure was logged
 * nowhere at the level the gateway actually runs at. The core package's own
 * default wiring (usage-refresh.ts, B-W7-34) emits failures on a real channel;
 * the cli's handler must not downgrade that doctrine. `silent` opts out.
 */
export function createUsageRefreshErrorLogger(
  logLevel: LogLevel | undefined,
): (event: UsageRefreshErrorLogEvent) => void {
  return (event) => {
    if (logLevel === "silent") return;
    console.warn(
      `usage refresh failed account=${event.accountId} provider=${event.provider}` +
        `${event.status !== undefined ? ` status=${event.status}` : ""}: ${scrub(event.message)}`,
    );
  };
}
