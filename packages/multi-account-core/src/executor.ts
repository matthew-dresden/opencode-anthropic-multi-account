import { createHash } from "node:crypto";
import type { DiskCredentials } from "./account-store";
import {
  captureRateLimitRevision,
  type RateLimitRevision,
} from "./account-manager";
import {
  isTokenRefreshError,
  type ManagedAccount,
  type PluginClient,
  type TokenRefreshResult,
} from "./types";
import type { SupervisedTurnResponse, TurnResponseSupervisor } from "./turn-supervisor";

const MIN_MAX_RETRIES = 6;
const RETRIES_PER_ACCOUNT = 3;
const MAX_SERVER_RETRIES_PER_ATTEMPT = 2;
const MAX_RESOLVE_ATTEMPTS = 10;
const SERVER_RETRY_BASE_MS = 1_000;
const SERVER_RETRY_MAX_MS = 4_000;
export interface ExecutorAccountManager {
  getAccountCount(): number;
  refresh(): Promise<void>;
  selectAccount(stickyKey?: string): Promise<ManagedAccount | null>;
  markAuthFailure(uuid: string, result: TokenRefreshResult, expected?: DiskCredentials): Promise<void>;
  markRevoked(uuid: string): Promise<void>;
  markSuccess(uuid: string, requestStartedAt?: number): Promise<void>;
  markSuccessAtRevision?(
    uuid: string,
    expectedRateLimitRevision: RateLimitRevision | null,
  ): Promise<void>;
  hasAnyUsableAccount(): boolean;
  getMinWaitTime(): number;
}

export interface ExecutorRuntimeFactory {
  getRuntime(uuid: string): Promise<{ fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> }>;
  invalidate(uuid: string): void;
}

export interface ExecutorDependencies {
  handleRateLimitResponse: (
    manager: unknown,
    client: PluginClient,
    account: ManagedAccount,
    response: Response,
  ) => Promise<void>;
  formatWaitTime: (ms: number) => string;
  sleep: (ms: number) => Promise<void>;
  showToast: (
    client: PluginClient,
    message: string,
    variant: "info" | "warning" | "success" | "error",
  ) => Promise<void>;
  getAccountLabel: (account: ManagedAccount) => string;
  responseSupervisor?: TurnResponseSupervisor;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function readStickyHeaderFromInit(headers: HeadersInit | undefined): string | undefined {
  if (!headers) {
    return undefined;
  }

  if (headers instanceof Headers) {
    return headers.get("x-claude-code-session-id") ?? undefined;
  }

  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      if (String(key).toLowerCase() === "x-claude-code-session-id") {
        return String(value);
      }
    }
    return undefined;
  }

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "x-claude-code-session-id" && value !== undefined) {
      return String(value);
    }
  }

  return undefined;
}

function extractFirstUserTextFromBody(
  body: BodyInit | null | undefined,
  onParseFailure?: (error: unknown, bodyByteLength: number) => void,
): string | undefined {
  if (typeof body !== "string") {
    return undefined;
  }

  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (!Array.isArray(parsed.messages)) {
      return undefined;
    }

    const firstUser = parsed.messages.find((message) => (
      typeof message === "object"
      && message !== null
      && (message as Record<string, unknown>).role === "user"
    )) as Record<string, unknown> | undefined;

    if (!firstUser) {
      return undefined;
    }

    const content = firstUser.content;
    if (typeof content === "string") {
      return content.trim() || undefined;
    }

    if (!Array.isArray(content)) {
      return undefined;
    }

    const text = content
      .filter((block) => typeof block === "object" && block !== null)
      .filter((block) => (block as Record<string, unknown>).type === "text")
      .map((block) => (block as Record<string, unknown>).text)
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .join("\n\n")
      .trim();

    return text || undefined;
  } catch (error) {
    // B-W7-143: the parse failure is named before the header fallback -
    // the fallback priority stays (pinned), the silence does not.
    // Regulated bar: only the error NAME and the body byte-length go to
    // the callback - error.message from JSON.parse embeds fragments of
    // the serialized payload (user prompts) on some V8 versions.
    onParseFailure?.(error, Buffer.byteLength(body, "utf-8"));
    return undefined;
  }
}

function buildStickyKeyFromFirstUserText(text: string | undefined): string | undefined {
  if (!text) {
    return undefined;
  }

  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function extractStickyKey(
  input: RequestInfo | URL,
  init?: RequestInit,
  onParseFailure?: (error: unknown, bodyByteLength: number) => void,
): string | undefined {
  const bodyText = init?.body ?? (input instanceof Request ? input.body : undefined);
  const firstUserStickyKey = buildStickyKeyFromFirstUserText(
    extractFirstUserTextFromBody(bodyText, onParseFailure),
  );
  if (firstUserStickyKey) {
    return firstUserStickyKey;
  }

  const requestHeader = input instanceof Request
    ? input.headers.get("x-claude-code-session-id") ?? undefined
    : undefined;

  return readStickyHeaderFromInit(init?.headers) ?? requestHeader;
}

type FetchArguments = readonly [input: RequestInfo | URL, init?: RequestInit];

async function createFetchArgumentsFactory(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<() => FetchArguments> {
  if (!(input instanceof Request)) {
    if (!(init?.body instanceof ReadableStream)) return () => [input, init];

    const body = new Uint8Array(await new Response(init.body).arrayBuffer());
    return () => [input, {
      ...init,
      body: body.slice(),
    }];
  }

  const request = new Request(input, init);
  const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined;
  return () => [new Request(request, { body: body?.slice() })];
}

export function createExecutorForProvider(
  providerName: string,
  dependencies: ExecutorDependencies,
): {
  executeWithAccountRotation: (
    manager: ExecutorAccountManager,
    runtimeFactory: ExecutorRuntimeFactory,
    client: PluginClient,
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
} {
  const {
    handleRateLimitResponse,
    formatWaitTime,
    sleep,
    showToast,
    getAccountLabel,
    responseSupervisor,
  } = dependencies;

  async function executeWithAccountRotation(
    manager: ExecutorAccountManager,
    runtimeFactory: ExecutorRuntimeFactory,
    client: PluginClient,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const maxRetries = Math.max(MIN_MAX_RETRIES, manager.getAccountCount() * RETRIES_PER_ACCOUNT);
    let previousAccountUuid: string | undefined;
    let lastStartupFailure: Response | undefined;
    let networkErrorCount = 0;
    let corruptAccountSkips = 0;
    const startupFailureAccounts = new Set<string>();
    const stickyKey = extractStickyKey(input, init, (error, bodyByteLength) => {
      // B-W7-143: the sticky-key parse failure announces itself on the
      // loud channel before the session-id header fallback applies.
      // Regulated bar (B-W7-143): V8 SyntaxError messages embed
      // fragments of the serialized payload (user prompts) - only the
      // error NAME and the body byte-length are named, never
      // error.message from JSON.parse.
      console.error(
        `[multi-account-core] sticky-key extraction: the request body (${bodyByteLength} bytes) failed to parse (${error instanceof Error ? error.name : "unknown"}); falling back to the session-id header`,
      );
    });
    const createFetchArguments = responseSupervisor
      ? await createFetchArgumentsFactory(input, init)
      : () => [input, init] as FetchArguments;

    type StatusTransition =
      | { type: "success"; response: Response }
      | { type: "handled"; response?: Response }
      | { type: "retryOuter" };

    async function retryServerErrors(
      account: ManagedAccount,
      runtime: Awaited<ReturnType<ExecutorRuntimeFactory["getRuntime"]>>,
    ): Promise<SupervisedTurnResponse | null> {
      let lastResult: SupervisedTurnResponse | undefined;
      for (let attempt = 0; attempt < MAX_SERVER_RETRIES_PER_ATTEMPT; attempt++) {
        const backoff = Math.min(SERVER_RETRY_BASE_MS * 2 ** attempt, SERVER_RETRY_MAX_MS);
        const jitteredBackoff = backoff * (0.5 + Math.random() * 0.5);
        await sleep(jitteredBackoff);

        try {
          lastResult = await fetchAndSupervise(runtime);
        } catch (error) {
          if (isAbortError(error)) throw error;
          if (await handleRuntimeFetchFailure(manager, runtimeFactory, client, account, error)) {
            return null;
          }
          // Fail loud (B-W7-29): the server-retry network error is never
          // invisible either.
          console.error(
            `[multi-account-core] ${getAccountLabel(account)} network error during server-retry; switching accounts: ${error instanceof Error ? error.message : String(error)}`,
          );
          void showToast(client, `${getAccountLabel(account)} network error — switching`, "warning");
          return null;
        }

        if (lastResult.response.status < 500) return lastResult;
      }

      return lastResult?.failure?.retryScope === "same_account" ? lastResult : null;
    }

    async function fetchAndSupervise(
      runtime: Awaited<ReturnType<ExecutorRuntimeFactory["getRuntime"]>>,
    ): Promise<SupervisedTurnResponse> {
      const [attemptInput, attemptInit] = createFetchArguments();
      const response = await runtime.fetch(attemptInput, attemptInit);
      return responseSupervisor ? responseSupervisor(response) : { response };
    }

    const dispatchResponseStatus = async (
      account: ManagedAccount,
      accountUuid: string,
      runtime: Awaited<ReturnType<ExecutorRuntimeFactory["getRuntime"]>>,
      initialResult: SupervisedTurnResponse,
      allow401Retry: boolean,
      from401RefreshRetry: boolean,
    ): Promise<StatusTransition> => {
      let result = initialResult;
      let response = result.response;
      if (result.failure && (result.downstreamVisible || result.failure.retryScope === "none")) {
        return { type: "handled", response };
      }

      if (response.status >= 500) {
        const recovered = await retryServerErrors(account, runtime);
        if (recovered === null) {
          return { type: "retryOuter" };
        }
        result = recovered;
        response = result.response;
        if (result.failure?.retryScope === "same_account" && response.status >= 500) {
          return { type: "handled", response };
        }
      }

      if (response.status === 401) {
        if (allow401Retry) {
          runtimeFactory.invalidate(accountUuid);
          try {
            const retryRuntime = await runtimeFactory.getRuntime(accountUuid);
            const retryResult = await fetchAndSupervise(retryRuntime);
            return dispatchResponseStatus(account, accountUuid, retryRuntime, retryResult, false, true);
          } catch (error) {
            if (isAbortError(error)) throw error;
            await handleRuntimeFetchFailure(manager, runtimeFactory, client, account, error);
            return { type: "retryOuter" };
          }
        }

        await manager.markAuthFailure(accountUuid, { ok: false, permanent: false }, account);
        await manager.refresh();

        if (!manager.hasAnyUsableAccount()) {
          void showToast(client, "All accounts have auth failures.", "error");
          throw new Error(
            `All ${providerName} accounts have authentication failures. Re-authenticate with \`opencode auth login\`.`,
          );
        }

        void showToast(client, `${getAccountLabel(account)} auth failed — switching to next account.`, "warning");
        return { type: "retryOuter" };
      }

      if (response.status === 403) {
        let revoked: boolean;
        try {
          revoked = await isRevokedTokenResponse(response);
        } catch (error) {
          if (isAbortError(error)) throw error;
          // Fail loud (B-W7-64): the revocation check itself failed - the
          // response is never recorded as success and never silently
          // treated as "not revoked"; the attempt fails over like a 401.
          console.error(
            `[multi-account-core] ${getAccountLabel(account)} revocation check failed on a 403; the response is NOT recorded as success and the account is treated as auth-failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          void showToast(client, `${getAccountLabel(account)} 403 revocation check failed — treating as auth failure`, "warning");
          await manager.markAuthFailure(accountUuid, { ok: false, permanent: false }, account);
          await manager.refresh();

          if (!manager.hasAnyUsableAccount()) {
            void showToast(client, "All accounts have auth failures.", "error");
            throw new Error(
              `All ${providerName} accounts have authentication failures. Re-authenticate with \`opencode auth login\`.`,
            );
          }

          void showToast(client, `${getAccountLabel(account)} auth failed — switching to next account.`, "warning");
          return { type: "retryOuter" };
        }

        if (revoked) {
          await manager.markRevoked(accountUuid);
          await manager.refresh();
          void showToast(
            client,
            `${getAccountLabel(account)} disabled: OAuth token revoked.`,
            "error",
          );

          if (!manager.hasAnyUsableAccount()) {
            throw new Error(
              `All ${providerName} accounts have been revoked or disabled. Re-authenticate with \`opencode auth login\`.`,
            );
          }
          return { type: "retryOuter" };
        }

        if (from401RefreshRetry) {
          return { type: "handled", response };
        }

        // Loud (B-W7-64): a first-pass 403 that is not recognized as a
        // revocation must never slide into success bookkeeping unseen.
        // The success contract here is pinned by the dependent executor
        // suites; this surface makes the record honest (no body content
        // is echoed).
        console.error(
          `[multi-account-core] ${getAccountLabel(account)} got a 403 not recognized as a revocation; recording it via success bookkeeping - inspect this response's body before trusting the account state`,
        );
      }

      if (response.status === 429) {
        await handleRateLimitResponse(manager, client, account, response);
        if (result.failure?.retryScope === "next_account") {
          startupFailureAccounts.add(accountUuid);
          lastStartupFailure = response;
          if (startupFailureAccounts.size >= manager.getAccountCount()) {
            return { type: "handled", response };
          }
        }
        return { type: "handled" };
      }

      return { type: "success", response };
    };

    for (let retries = 1; retries <= maxRetries; retries++) {
      await manager.refresh();
      const account = await resolveAccount(manager, client, stickyKey);
      const accountUuid = account.uuid;
      if (!accountUuid) {
        // Fail loud (B-W7-65): a uuid-less row is a corrupt account
        // record; skipping it still consumes a retry iteration - the
        // silent continue hid that cost and poisoned the exhausted
        // summary.
        corruptAccountSkips += 1;
        console.error(
          `[multi-account-core] skipped a uuid-less (corrupt) account row during rotation (skip ${corruptAccountSkips}); the attempt still consumes a retry iteration`,
        );
        void showToast(client, "A corrupt account row (missing uuid) was skipped during rotation", "warning");
        continue;
      }
      const expectedRateLimitRevision = captureRateLimitRevision(account);

      if (previousAccountUuid && accountUuid !== previousAccountUuid && manager.getAccountCount() > 1) {
        void showToast(client, `Switched to ${getAccountLabel(account)}`, "info");
      }
      previousAccountUuid = accountUuid;

      let runtime: Awaited<ReturnType<ExecutorRuntimeFactory["getRuntime"]>>;
      let result: SupervisedTurnResponse;
      const requestStartedAt = Date.now();
      try {
        runtime = await runtimeFactory.getRuntime(accountUuid);
        result = await fetchAndSupervise(runtime);
      } catch (error) {
        if (isAbortError(error)) throw error;
        if (await handleRuntimeFetchFailure(manager, runtimeFactory, client, account, error)) {
          continue;
        }
        // Fail loud (B-W7-29): a network error is never invisible - the TUI
        // toast respects quiet_mode, the error channel does not.
        networkErrorCount += 1;
        console.error(
          `[multi-account-core] ${getAccountLabel(account)} network error after ${networkErrorCount} network failure(s); switching accounts: ${error instanceof Error ? error.message : String(error)}`,
        );
        void showToast(client, `${getAccountLabel(account)} network error — switching`, "warning");
        continue;
      }

      const transition = await dispatchResponseStatus(account, accountUuid, runtime, result, true, false);
      if (transition.type === "retryOuter" || transition.type === "handled") {
        if (transition.type === "handled" && transition.response) {
          return transition.response;
        }
        continue;
      }

      if (manager.markSuccessAtRevision) {
        await manager.markSuccessAtRevision(accountUuid, expectedRateLimitRevision);
      } else {
        await manager.markSuccess(accountUuid, requestStartedAt);
      }
      return transition.response;
    }

    if (lastStartupFailure) return lastStartupFailure;
    // Fail honest (B-W7-29, extended by B-W7-65): the exhausted message
    // names the observed causes - network failures and corrupt (uuid-less)
    // account rows are not "auth errors, rate limits, or token issues".
    const observedCauses: string[] = [];
    if (networkErrorCount > 0) {
      observedCauses.push(`${networkErrorCount} network error(s)`);
    }
    if (corruptAccountSkips > 0) {
      observedCauses.push(`${corruptAccountSkips} corrupt account row(s) (missing uuid) skipped`);
    }
    const causeSummary = observedCauses.length > 0
      ? `Observed causes include ${observedCauses.join(" and ")}.`
      : "All attempts failed due to auth errors, rate limits, or token issues.";
    throw new Error(
      `Exhausted ${maxRetries} retries across all accounts. ${causeSummary}`,
    );
  }

  async function handleRuntimeFetchFailure(
    manager: ExecutorAccountManager,
    runtimeFactory: ExecutorRuntimeFactory,
    client: PluginClient,
    account: ManagedAccount,
    error: unknown,
  ): Promise<boolean> {
    if (!isTokenRefreshError(error)) return false;
    if (!account.uuid) return false;

    const accountUuid = account.uuid;
    runtimeFactory.invalidate(accountUuid);
    await manager.markAuthFailure(accountUuid, {
      ok: false,
      permanent: error.permanent,
    }, account);
    await manager.refresh();

    if (!manager.hasAnyUsableAccount()) {
      void showToast(client, "All accounts have auth failures.", "error");
      throw new Error(
        `All ${providerName} accounts have authentication failures. Re-authenticate with \`opencode auth login\`.`,
      );
    }

    void showToast(client, `${getAccountLabel(account)} auth failed — switching to next account.`, "warning");
    return true;
  }

  async function resolveAccount(
    manager: ExecutorAccountManager,
    client: PluginClient,
    stickyKey?: string,
  ): Promise<ManagedAccount> {
    let attempts = 0;

    while (true) {
      if (++attempts > MAX_RESOLVE_ATTEMPTS) {
        throw new Error(
          `Failed to resolve an available account after ${MAX_RESOLVE_ATTEMPTS} attempts. All accounts may be rate-limited or disabled.`,
        );
      }

      const account = await manager.selectAccount(stickyKey);
      if (account) return account;

      if (!manager.hasAnyUsableAccount()) {
        throw new Error(
          `All ${providerName} accounts are disabled. Re-authenticate with \`opencode auth login\`.`,
        );
      }

      const waitMs = manager.getMinWaitTime();
      if (waitMs <= 0) {
        throw new Error(
          `All ${providerName} accounts are rate-limited. Add more accounts with \`opencode auth login\` or wait.`,
        );
      }

      await showToast(
        client,
        `All ${manager.getAccountCount()} account(s) rate-limited. Waiting ${formatWaitTime(waitMs)}...`,
        "warning",
      );
      await sleep(waitMs);
    }
  }

  return {
    executeWithAccountRotation,
  };
}

async function isRevokedTokenResponse(response: Response): Promise<boolean> {
  // Fail loud (B-W7-64): a body that cannot be read is NEVER "not
  // revoked" - the caller surfaces the failed check instead of recording
  // the response via success bookkeeping.
  const cloned = response.clone();
  const body = await cloned.text();
  return body.includes("revoked");
}
