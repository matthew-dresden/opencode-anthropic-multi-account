import { randomUUID } from "node:crypto";
import { resolveClaudeCodeModelAlias } from "@kyoli-gam/provider-claude-code/opencode";
import { getJsonErrorPosition } from "../shared/error-utils";
import { ensureOauthBeta, filterModelBetas, getModelBetas } from "./betas";
import { claudeCodeIntegration } from "../claude-code";
import { ANTHROPIC_OAUTH_ADAPTER } from "../shared/constants";
import {
  createStreamingReverseMapper,
  buildUpstreamRequest,
} from "./upstream-request";
import {
  applyOutboundToolFlow,
  type ReverseLookup,
} from "../tools/flow";
import {
  filterBillableBetas,
  getPerRequestHeaders,
  getStaticHeaders,
  orderHeadersForOutbound,
} from "./headers";
import { bearerAuthorization, errorMessage } from "opencode-multi-account-core";

type JsonRecord = Record<string, unknown>;
type ToolEntry = { name?: string; [key: string]: unknown };
type RequestPayload = {
  model?: string;
  tools?: ToolEntry[];
  messages?: Array<Record<string, unknown>>;
  tool_choice?: Record<string, unknown>;
  [key: string]: unknown;
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null;
}

// Fail typed (B-W7-127): the "unknown" attribution contract stays, but a
// degraded attribution is never silent - the warn names why the model could
// not be attributed so the diagnosability gap closes. Absent bodies (GET
// requests) attribute "unknown" silently: that is the expected attribution,
// not a degradation.
function warnModelAttributionDegraded(cause: string): void {
  console.warn(`[anthropic-multi-account] model attribution degraded to "unknown": ${errorMessage(cause)}`);
}

// Security redaction (shared/error-utils.ts doctrine): the V8 SyntaxError
// message embeds a content snippet of the parsed input verbatim - the live
// proxy request body (user prompts, potentially keys preceding valid JSON) -
// and spans newlines (a log-injection vector). The cause carries the
// tail-anchored parse position or a fixed class, never error.message.
function jsonParseCause(error: unknown): string {
  const position = getJsonErrorPosition(error);
  return position === "unknown"
    ? "not valid JSON (parse position unavailable)"
    : `not valid JSON (at position ${position})`;
}

function mergeHeaders(target: Record<string, string>, headers: HeadersInit | undefined): void {
  if (!headers) {
    return;
  }

  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      target[key.toLowerCase()] = value;
    });
    return;
  }

  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      target[String(key).toLowerCase()] = String(value);
    }
    return;
  }

  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) {
      target[key.toLowerCase()] = String(value);
    }
  }
}

function getMergedIncomingHeaders(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};

  if (input instanceof Request) {
    mergeHeaders(headers, input.headers);
  }

  mergeHeaders(headers, init?.headers);
  return headers;
}

function splitHeaderValues(value: string | undefined): string[] {
  if (!value) {
    return [];
  }

  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function dedupeHeaderValues(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function excludeBetas(values: string[], excluded?: Set<string>): string[] {
  if (!excluded || excluded.size === 0) {
    return values;
  }

  return values.filter((value) => !excluded.has(value));
}

function resolveSessionId(headers: Record<string, string>): string {
  return headers["x-claude-code-session-id"] ?? randomUUID();
}

function invertLookup(forwardLookup: ReadonlyMap<string, string>): ReverseLookup {
  const reverseLookup: ReverseLookup = new Map();

  for (const [originalName, upstreamName] of forwardLookup) {
    reverseLookup.set(upstreamName, originalName);
  }

  return reverseLookup;
}

export function applyRequestToolMasking(
  parsed: RequestPayload,
  claudeToolNames: readonly string[],
): { body: string; reverseLookup: ReverseLookup } {
  return applyOutboundToolFlow(parsed, claudeToolNames);
}

export function buildRequestHeaders(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  accessToken: string,
  modelId = "unknown",
  excludedBetas?: Set<string>,
): HeadersInit {
  const incomingHeaders = getMergedIncomingHeaders(input, init);
  const sessionId = resolveSessionId(incomingHeaders);
  const mergedBetas = dedupeHeaderValues(ensureOauthBeta(filterModelBetas(modelId, [
    ...getModelBetas(modelId, excludedBetas),
    ...excludeBetas(splitHeaderValues(incomingHeaders["anthropic-beta"]), excludedBetas),
  ]))).join(",");

  const outboundHeaders: Record<string, string> = {
    ...incomingHeaders,
    ...getStaticHeaders(),
    ...getPerRequestHeaders(sessionId),
    authorization: bearerAuthorization(accessToken, "anthropic upstream request"),
    "anthropic-beta": filterBillableBetas(mergedBetas),
  };

  delete outboundHeaders["x-api-key"];

  return orderHeadersForOutbound(outboundHeaders);
}

export function extractModelIdFromBody(body: BodyInit | null | undefined): string {
  if (typeof body !== "string") {
    // B-W7-127: a DEFINED non-string body (binary/multipart) cannot carry a
    // JSON model field - that degradation warns. An absent body (GET
    // requests) attributes "unknown" legitimately and stays silent.
    if (body !== null && body !== undefined) {
      warnModelAttributionDegraded(`request body is ${typeof body}, not a JSON string`);
    }
    return "unknown";
  }

  try {
    const parsed = JSON.parse(body) as RequestPayload;
    if (typeof parsed.model !== "string") {
      // B-W7-127: the "unknown" contract stays; the missing-model attribution
      // is loud.
      warnModelAttributionDegraded("parsed request body carries no string \"model\" field");
      return "unknown";
    }
    return resolveClaudeCodeModelAlias(parsed.model);
  } catch (error) {
    // B-W7-127: the "unknown" contract stays; the parse failure is loud but
    // never echoes body content (see jsonParseCause).
    warnModelAttributionDegraded(`request body is ${jsonParseCause(error)}`);
    return "unknown";
  }
}

export function transformRequestUrl(input: RequestInfo | URL): RequestInfo | URL {
  let url: URL | null = null;
  try {
    if (typeof input === "string" || input instanceof URL) {
      url = new URL(input.toString());
    } else if (input instanceof Request) {
      url = new URL(input.url);
    }
  } catch {
    return input;
  }

  if (
    ANTHROPIC_OAUTH_ADAPTER.transform.enableMessagesBetaQuery
    && url
    && url.pathname === "/v1/messages"
    && !url.searchParams.has("beta")
  ) {
    url.searchParams.set("beta", "true");
    return input instanceof Request ? new Request(url.toString(), input) : url;
  }

  return input;
}

export function extractToolNamesFromRequestBody(body: string | undefined): string[] {
  if (!body) {
    return [];
  }

  try {
    const parsed = JSON.parse(body) as RequestPayload;
    if (!Array.isArray(parsed.tools)) {
      return [];
    }

    return parsed.tools
      .map((tool) => (typeof tool.name === "string" ? tool.name : null))
      .filter((toolName): toolName is string => Boolean(toolName));
  } catch (error) {
    // Fail typed (B-W7-125): the [] contract stays - the observation
    // degrades, never throws - but a lost parse is never silent: the warn
    // names the lost tool-name observation with a redacted cause (never
    // error.message; see jsonParseCause).
    console.warn(`[anthropic-multi-account] tool-name observation lost: request body is ${jsonParseCause(error)}`);
    return [];
  }
}

export function createResponseStreamTransform(
  response: Response,
  reverseLookup: ReadonlyMap<string, string> = new Map(),
): Response {
  return createStreamingReverseMapper(response, invertLookup(reverseLookup));
}
