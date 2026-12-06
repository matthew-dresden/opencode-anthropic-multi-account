import { deliverLogWithStderrFallback } from "../shared/log-delivery";
import type { PluginClient } from "../shared/types";
import { HostContractError } from "./errors";
import { INTEGRATION_ID } from "./integration-registration";

/**
 * An API-key credential on the anthropic integration alongside the multi-account
 * pool means paid billing can silently replace the subscription lane. The adapter
 * warns once at setup, naming the condition and the remediation. Only the
 * connection's METHOD is read - never any key material.
 */

export interface IntegrationConnectionSnapshot {
  method?: string;
}

export interface IntegrationSnapshot {
  id: string;
  connections?: ReadonlyArray<IntegrationConnectionSnapshot>;
}

export interface CoexistenceLogEntry {
  level: "warn" | "error" | "info";
  message: string;
  extra?: Record<string, unknown>;
}

export interface CoexistenceDeps {
  /** Enumerates integrations with their connections (host API; method field per Connection.CredentialInfo). */
  listIntegrations: () => Promise<ReadonlyArray<IntegrationSnapshot>>;
  /** The structured log channel (client.app.log). */
  log: (entry: CoexistenceLogEntry) => Promise<void>;
}

/** Rejects when the integration listing fails: a failed listing must never read as "no key credential". */
export function createCoexistenceCheck(deps: CoexistenceDeps): () => Promise<void> {
  return async () => {
    const integrations = await deps.listIntegrations();

    const anthropic = integrations.find((integration) => integration.id === INTEGRATION_ID);
    const hasKeyConnection = (anthropic?.connections ?? []).some(
      (connection) => connection.method === "key",
    );
    if (!hasKeyConnection) return;

    await deps.log({
      level: "warn",
      message:
        "An API-key credential exists on the anthropic integration alongside the multi-account pool. Remove the key credential so the pool serves the lane: a key path invites paid billing instead of the subscription. (Run `opencode auth logout anthropic` and pick the API-key credential in the account picker.)",
      extra: { integrationID: INTEGRATION_ID, condition: "api-key coexistence" },
    });
  };
}

const LISTING_COMPONENT = "v241 coexistence check";
const LISTING_REMEDIATION =
  "the host's ctx.integration.list() no longer matches the shape this plugin was written against (opencode 2.4.x, verified against 2.4.5); "
  + "upgrade the plugin or the host, because until the listing matches the API-key coexistence check cannot run";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseConnections(
  integrationID: string,
  value: unknown,
): ReadonlyArray<IntegrationConnectionSnapshot> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new HostContractError(
      LISTING_COMPONENT,
      `integration "${integrationID}" has a non-array connections value (${typeof value})`,
      LISTING_REMEDIATION,
    );
  }
  return value.map((connection): IntegrationConnectionSnapshot => {
    if (!isRecord(connection)) {
      throw new HostContractError(
        LISTING_COMPONENT,
        `integration "${integrationID}" has a connection that is not an object (${typeof connection})`,
        LISTING_REMEDIATION,
      );
    }
    // Only the method is read: the label can carry key material and is never copied.
    return { method: typeof connection.method === "string" ? connection.method : undefined };
  });
}

/**
 * Default enumeration over the host's promise context integration domain. The declared
 * PluginContext subset only types `transform`; the runtime object carries the full client
 * API (`list` included). The listing is validated, not cast: a missing `list`, a
 * non-array result, or a malformed record fails typed (HostContractError).
 */
export function defaultListIntegrations(ctx: { integration: unknown }): () => Promise<ReadonlyArray<IntegrationSnapshot>> {
  return async () => {
    const domain = ctx.integration as { list?: unknown } | null;
    if (typeof domain?.list !== "function") {
      throw new HostContractError(LISTING_COMPONENT, "ctx.integration.list is not a function", LISTING_REMEDIATION);
    }
    const raw: unknown = await (domain.list as () => Promise<unknown>).call(domain);
    if (!Array.isArray(raw)) {
      throw new HostContractError(
        LISTING_COMPONENT,
        `ctx.integration.list() resolved a non-array (${typeof raw})`,
        LISTING_REMEDIATION,
      );
    }
    return raw.map((record): IntegrationSnapshot => {
      if (!isRecord(record) || typeof record.id !== "string" || record.id.length === 0) {
        throw new HostContractError(
          LISTING_COMPONENT,
          "ctx.integration.list() returned a record without a non-empty string id",
          LISTING_REMEDIATION,
        );
      }
      return { id: record.id, connections: parseConnections(record.id, record.connections) };
    });
  };
}

/**
 * Logs through the client channel (client.app.log) under the adapter's service name.
 * A rejecting sink re-emits the line to stderr (deliverLogWithStderrFallback), so the
 * line never vanishes.
 */
export function clientLog(
  client: PluginClient,
): (entry: CoexistenceLogEntry) => Promise<void> {
  return (entry) => deliverLogWithStderrFallback(client, entry);
}
