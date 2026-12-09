import { ANTHROPIC_OAUTH_ADAPTER } from "./constants";
import type { PluginClient } from "./types";
import { redactValue, scrub } from "opencode-multi-account-core";

export interface LogDeliveryEntry {
  level: "debug" | "info" | "warn" | "error";
  message: string;
  extra?: Record<string, unknown>;
}

// B-W7-124: a log delivery must not vanish. client.app.log is a single
// sink; when its delivery rejects, the same line is re-emitted to
// process.stderr - a channel that cannot be the failing sink. Only the
// level and the message travel to stderr: extras stay on the primary
// sink, where some of them carry user-adjacent content.
export function deliverLogWithStderrFallback(
  client: PluginClient,
  entry: LogDeliveryEntry,
): Promise<void> {
  return client.app
    .log(redactValue({
      body: {
        service: ANTHROPIC_OAUTH_ADAPTER.serviceLogName,
        level: entry.level,
        message: entry.message,
        extra: entry.extra,
      },
    }))
    .catch(() => {
      process.stderr.write(scrub(`[anthropic-multi-account] ${entry.level}: ${entry.message}\n`));
    });
}
