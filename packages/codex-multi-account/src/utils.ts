export {
  createMinimalClient,
  formatWaitTime,
  getAccountLabel,
  getConfigDir,
  getErrorCode,
  sleep,
} from "opencode-multi-account-core";
import type { PluginClient } from "./types";
import { OPENAI_OAUTH_ADAPTER } from "./constants";
import { getConfig } from "./config";
import { errorMessage, redactValue } from "opencode-multi-account-core";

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
    // itself is named on the app log channel.
    const failure = errorMessage(error);
    await client.app.log(redactValue({
      body: {
        service: OPENAI_OAUTH_ADAPTER.serviceLogName,
        level: "error",
        message: `Toast delivery failed (TUI may be unavailable): ${failure}`,
        extra: { toastMessage: message, variant },
      },
    })).catch(() => {});
  }
}

export function debugLog(
  client: PluginClient,
  message: string,
  extra?: Record<string, unknown>,
): void {
  if (!getConfig().debug) return;
  client.app.log(redactValue({
    body: { service: OPENAI_OAUTH_ADAPTER.serviceLogName, level: "debug", message, extra },
  })).catch(() => {});
}
