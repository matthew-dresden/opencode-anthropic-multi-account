export {
  createMinimalClient,
  formatWaitTime,
  getAccountLabel,
  getConfigDir,
  getErrorCode,
  sleep,
} from "opencode-multi-account-core";
import type { PluginClient } from "./types";
import { ANTHROPIC_OAUTH_ADAPTER } from "./constants";
import { getConfig } from "./config";
import { deliverLogWithStderrFallback } from "./log-delivery";
import { errorMessage } from "opencode-multi-account-core";

export async function showToast(
  client: PluginClient,
  message: string,
  variant: "info" | "warning" | "success" | "error",
): Promise<void> {
  if (getConfig().quiet_mode) return;
  try {
    await client.tui.showToast({ body: { message, variant } });
  } catch (error) {
    // B-W7-142: the toast DELIVERY failure is never invisible - the
    // quiet_mode gate above stays (pinned contract), but the failure
    // itself is named on the app log channel. The record's own delivery
    // cannot vanish either (B-W7-124): a rejected sink re-emits the line
    // to stderr.
    const failure = errorMessage(error);
    await deliverLogWithStderrFallback(client, {
      level: "error",
      message: `Toast delivery failed (TUI may be unavailable): ${failure}`,
      extra: { toastMessage: message, variant },
    });
  }
}

export function debugLog(
  client: PluginClient,
  message: string,
  extra?: Record<string, unknown>,
): void {
  if (!getConfig().debug) return;
  // B-W7-124: the delivery rejection now re-emits to stderr - the debug
  // log cannot vanish.
  void deliverLogWithStderrFallback(client, {
    level: "debug",
    message,
    extra,
  });
}
