/**
 * Element upstream clients — the logic behind `XOpatElement.httpClient(name)` and
 * `XOpatElement.socketClient(name)`.
 *
 * An element declares its upstreams once, in static meta:
 *
 *     "upstreams": { "default": { "proxy": "my-alias", "baseURL": "/api/v1" } }
 *
 * and this module turns an entry into a client bound to the element's auth
 * context, declaring that context to the auth broker on the way. The entry is
 * transport-neutral: the same one backs an `HttpClient` and a `SocketClient`.
 *
 * Read through `getStaticMeta` only (deployment-trusted, AGENTS.md §7): which
 * upstream a credential goes to, and whether one is demanded, must never be
 * settable from a session bundle. For the same reason the credential SHAPE
 * (`auth.types`, handlers) is not accepted from meta at all — the auth module
 * owning the context decides it.
 *
 * Kept out of `loader.ts` so it can be unit tested without booting the loader.
 */

export type UpstreamTransport = "http" | "socket";

/** What this module needs of an element. */
export interface UpstreamHost {
    readonly uid: string;
    readonly authContextId: string;
    readonly authRequiresLogin: boolean;
    requireAuthContext(): boolean;
    getStaticMeta(key: string, defaultValue?: any): any;
}

export interface ResolvedUpstream {
    /** Constructor options for the transport's client. */
    options: Record<string, any>;
    contextId: string;
    required: boolean;
}

/** Fields an `upstreams` entry may carry in static meta. Anything else is dropped. */
const ENTRY_FIELDS = ["proxy", "baseURL", "timeoutMs", "maxRetries", "maxMessageBytes", "auth"];
const ENTRY_AUTH_FIELDS = ["contextId", "required", "refreshOnStatuses"];
/**
 * Options handed to the client, from the entry or a call-site override. Each
 * constructor takes what it knows (`maxMessageBytes` is the socket's alone).
 */
const CLIENT_FIELDS = ["proxy", "baseURL", "timeoutMs", "maxRetries", "maxMessageBytes"];

interface HostState {
    clients: Map<string, any>;
    warned: Set<string>;
    /** Auth contexts this element already declared to the auth broker. */
    declared: Set<string>;
}
const STATE = new WeakMap<object, HostState>();
function stateOf(host: UpstreamHost): HostState {
    let state = STATE.get(host);
    if (!state) STATE.set(host, state = { clients: new Map(), warned: new Set(), declared: new Set() });
    return state;
}

function warn(host: UpstreamHost, message: string): void {
    const log = (globalThis as any).APPLICATION_CONTEXT?.log?.(host.uid);
    if (log && typeof log.warn === "function") log.warn(message);
    else console.warn(`${host.uid}: ${message}`);
}

const isRecord = (value: any): value is Record<string, any> =>
    !!value && typeof value === "object" && !Array.isArray(value);

/**
 * Resolve one `upstreams` entry into constructor options.
 * @throws when the entry is not declared
 */
export function resolveElementUpstream(host: UpstreamHost, name: string, overrides?: any): ResolvedUpstream {
    const map = host.getStaticMeta("upstreams", null);
    const entry = isRecord(map) ? map[name] : undefined;
    if (!isRecord(entry)) {
        throw new Error(
            `${host.uid}: no upstream '${name}' is declared. Add "upstreams": {"${name}": ` +
            `{"proxy": "<alias>", "baseURL": "/..."}} to this element's include.json (or its ENV block).`);
    }
    const entryAuth: Record<string, any> = isRecord(entry.auth) ? entry.auth : {};

    const dropped = Object.keys(entry).filter(k => !ENTRY_FIELDS.includes(k))
        .concat(Object.keys(entryAuth).filter(k => !ENTRY_AUTH_FIELDS.includes(k)).map(k => `auth.${k}`));
    const state = stateOf(host);
    if (dropped.length && !state.warned.has(name)) {
        state.warned.add(name);
        warn(host, `upstreams.${name}: ignoring ${dropped.join(", ")} — not configurable from static meta.`);
    }

    const contextId = (typeof entryAuth.contextId === "string" && entryAuth.contextId) || host.authContextId;
    const required = typeof entryAuth.required === "boolean" ? entryAuth.required : host.authRequiresLogin;

    const options: Record<string, any> = {};
    for (const field of CLIENT_FIELDS) {
        // Auth is the deployment's to decide: an override reaches these fields only.
        const value = (isRecord(overrides) ? overrides[field] : undefined) ?? entry[field];
        if (value !== undefined && value !== null) options[field] = value;
    }
    options.auth = { contextId, required };
    if (Array.isArray(entryAuth.refreshOnStatuses)) options.auth.refreshOnStatuses = entryAuth.refreshOnStatuses;
    return { options, contextId, required };
}

/**
 * Tell the auth broker this element needs `contextId`, once per element and
 * context. The element's own context goes through its `requireAuthContext()`,
 * which carries the inline back-compat config; any other is declared directly.
 */
function declareContext(host: UpstreamHost, contextId: string): void {
    const state = stateOf(host);
    if (state.declared.has(contextId)) return;
    state.declared.add(contextId);
    if (contextId === host.authContextId && host.authRequiresLogin) {
        host.requireAuthContext();
        return;
    }
    const auth = (globalThis as any).APPLICATION_CONTEXT?.auth;
    if (!auth || typeof auth.requireContext !== "function") return;
    try {
        auth.requireContext({ contextId, serviceName: host.getStaticMeta("name", undefined), requiresLogin: true });
    } catch (e) {
        console.error(`${host.uid}: failed to require auth context '${contextId}'`, e);
    }
}

/**
 * Build the client of one transport for an `upstreams` entry, or return the
 * cached one. A call with overrides always builds a new, uncached client.
 */
export function elementUpstreamClient(
    host: UpstreamHost, transport: UpstreamTransport, name: string = "default", overrides?: any,
): any {
    const state = stateOf(host);
    const key = `${transport}:${name}`;
    if (!overrides && state.clients.has(key)) return state.clients.get(key);

    const Ctor = (globalThis as any)[transport === "http" ? "HttpClient" : "SocketClient"];
    if (typeof Ctor !== "function") throw new Error(`${host.uid}: the ${transport} client is not available yet.`);

    const { options, contextId, required } = resolveElementUpstream(host, name, overrides);
    if (required) declareContext(host, contextId);
    const client = new Ctor(options);
    if (!overrides) state.clients.set(key, client);
    return client;
}
