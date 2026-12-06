import { Plugin } from '@opencode-ai/plugin';

interface PluginClient {
    auth: {
        set: (params: {
            path: {
                id: string;
            };
            body: {
                type: string;
                refresh: string;
                access: string;
                expires: number;
            };
        }) => Promise<void>;
    };
    tui: {
        showToast: (params: {
            body: {
                title?: string;
                message: string;
                variant: "info" | "warning" | "success" | "error";
            };
        }) => Promise<void>;
    };
    app: {
        log: (params: {
            body: {
                service: string;
                level: "debug" | "info" | "warn" | "error";
                message: string;
                extra?: Record<string, unknown>;
            };
        }) => Promise<void>;
    };
}

/**
 * Structural types for the opencode 2.4.x plugin host contract (verified against 2.4.5).
 *
 * Mirrored read-only from the host sources; this plugin does not depend on the
 * host packages:
 * - opencode-core/src/plugin/module.ts: the default export must be `{ id, effect? } | { id, setup? }`.
 * - opencode-plugin/plugin/src/promise/integration.ts: integration editor and OAuth authorization shapes.
 * - opencode-plugin/plugin/src/promise/registration.ts: session hook options (`{ providerID }`).
 * - opencode-plugin/plugin/src/promise/adapter.ts: promise plugin context domains.
 * - @opencode/schema/credential: `Credential.OAuth`.
 */
/** opencode 2.4.x `Credential.OAuth`; `expires` is epoch milliseconds. */
interface CredentialOAuth {
    type: "oauth";
    /**
     * Required by the 2.4.x schema (@opencode/schema/credential.ts: `methodID` is part of
     * Credential.OAuth) and by core's credential decode: the host brands the value with
     * `MethodID.make(value.methodID)` without validation, and every later row read decodes
     * via CredentialLegacy.Value, which throws when methodID is missing. The auto-refresh
     * lookup also keys on `credential.value.methodID` (core/src/integration.ts).
     */
    methodID: string;
    access: string;
    refresh: string;
    /** Epoch milliseconds, non-negative integer (core convention: Date.now()-based ms). */
    expires: number;
}
interface IntegrationOAuthMethod {
    id: string;
    type: "oauth";
    label: string;
}
/** promise/integration.ts `IntegrationOAuthAuthorization`; this plugin uses "code" mode. */
type IntegrationOAuthAuthorization = {
    url: string;
    instructions: string;
    expiresAt?: number;
} & ({
    mode: "auto";
    callback: Promise<CredentialOAuth>;
    submit?: (redirect: string) => Promise<void>;
} | {
    mode: "code";
    callback: (code: string) => Promise<CredentialOAuth>;
});
interface OAuthMethodRegistration {
    integrationID: string;
    method: IntegrationOAuthMethod;
    authorize: (answer?: Record<string, unknown>) => Promise<IntegrationOAuthAuthorization>;
    refresh?: (credential: CredentialOAuth) => Promise<CredentialOAuth>;
}
interface IntegrationEditor {
    method: {
        list(integrationID: string): unknown[];
        update(input: OAuthMethodRegistration): void;
        remove(integrationID: string, method: {
            id: string;
            type: string;
        }): void;
    };
}
interface IntegrationDomain {
    transform(callback: (editor: IntegrationEditor) => void): Promise<unknown>;
}
/** promise/registration.ts `SessionModelRequest` (subset used by the adapter). */
interface ModelRequestEvent {
    sessionID: string;
    agent: string;
    model: {
        providerID: string;
        modelID: string;
    };
    kind: string;
    baseURL?: string;
    headers: Record<string, string>;
}
/** promise/session.ts `SessionHttpResponse` (subset used by the adapter). */
interface HttpResponseEvent {
    sessionID: string;
    agent: string;
    model: {
        providerID: string;
        modelID: string;
    };
    kind: string;
    request: Request;
    response: Response;
}
interface SessionHookOptions {
    providerID?: string;
}
interface SessionDomain {
    hook(name: "model.request", callback: (event: ModelRequestEvent) => void | Promise<void>, options?: SessionHookOptions): Promise<unknown>;
    hook(name: "http.response", callback: (event: HttpResponseEvent) => void | Promise<void>, options?: SessionHookOptions): Promise<unknown>;
    hook(name: string, callback: (event: never) => void | Promise<void>, options?: SessionHookOptions): Promise<unknown>;
}
/** Subset of the 2.4.x promise plugin context (promise/adapter.ts `PromiseContext`). */
interface PluginContext {
    integration: IntegrationDomain;
    session: SessionDomain;
    /** The host client, when the context exposes one; the plane falls back to a stderr-backed client otherwise. */
    client?: PluginClient;
}

/**
 * opencode 2.4.x plugin definition (verified against 2.4.5).
 *
 * The loader validates exactly this shape (opencode-core/src/plugin/module.ts):
 * `{ id: string, setup: function }`. The promise adapter ignores v1-style hooks
 * objects returned from `setup` (only a returned function is treated as cleanup;
 * opencode-plugin/plugin/src/promise/adapter.ts), so `setup` wires everything through
 * the ctx domains instead of returning hooks.
 */
declare const v241Definition: {
    id: string;
    setup: (ctx: PluginContext) => Promise<void>;
};

declare const ClaudeMultiAuthPlugin: Plugin;

export { ClaudeMultiAuthPlugin, v241Definition as default };
