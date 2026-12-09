import { TOKEN_EXPIRY_BUFFER_MS } from "../shared/constants";
import { deliverLogWithStderrFallback } from "../shared/log-delivery";
import { refreshWithOAuth } from "./anthropic-oauth";
import type {
  ManagedAccount,
  PluginClient,
  TokenRefreshResult,
} from "../shared/types";
import { errorMessage } from "opencode-multi-account-core";

const PERMANENT_FAILURE_MESSAGE_PATTERNS = [
  /\binvalid_grant\b/i,
  /\binvalid_scope\b/i,
  /\bunauthorized_client\b/i,
  /\brefresh token\b.*\b(invalid|expired|revoked|no longer valid)\b/i,
  /\bauth(?:entication)?(?:[_\s-]+)?invalid\b/i,
];
const refreshMutexByAccountId = new Map<string, Promise<TokenRefreshResult>>();

export function isTokenExpired(account: Pick<ManagedAccount, "accessToken" | "expiresAt">): boolean {
  if (!account.accessToken || !account.expiresAt) return true;
  return account.expiresAt <= Date.now() + TOKEN_EXPIRY_BUFFER_MS;
}

export async function refreshToken(
  currentRefreshToken: string,
  accountId: string,
  client: PluginClient,
): Promise<TokenRefreshResult> {
  if (!currentRefreshToken) return { ok: false, permanent: true };

  const inFlightRefresh = refreshMutexByAccountId.get(accountId);
  if (inFlightRefresh) return inFlightRefresh;

  const refreshPromise = (async (): Promise<TokenRefreshResult> => {
    try {
      const patch = await refreshWithOAuth(currentRefreshToken);
      return { ok: true, patch };
    } catch (error) {
      const message = errorMessage(error);
      const isPermanent = PERMANENT_FAILURE_MESSAGE_PATTERNS
        .some((pattern) => pattern.test(message));

      // B-W7-124: the refresh-failure log cannot vanish - the mirror of
      // the codex logRefreshFailure fix. The app-log sink is the primary
      // channel; a rejected delivery re-emits the same line to stderr.
      await deliverLogWithStderrFallback(client, {
        level: isPermanent ? "error" : "warn",
        message: `Token refresh failed: ${message}${isPermanent ? " (permanent)" : ""}`,
        extra: { accountId },
      });

      return { ok: false, permanent: isPermanent };
    } finally {
      refreshMutexByAccountId.delete(accountId);
    }
  })();

  refreshMutexByAccountId.set(accountId, refreshPromise);
  return refreshPromise;
}

export function clearRefreshMutex(accountId?: string): void {
  if (accountId) {
    refreshMutexByAccountId.delete(accountId);
    return;
  }

  refreshMutexByAccountId.clear();
}
