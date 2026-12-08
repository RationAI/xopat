// ── xOpat Element system types — ambient globals ─────────────────────────────
// Types shared between loader.ts, app.ts, and any code that deals with
// xOpat plugins, modules, and viewer singletons.
// Note: no top-level import/export — this file must remain an ambient script.


// ── Viewer ID types ───────────────────────────────────────────────────────────

/**
 * Unique ID per viewer data-session. Accessed as `viewer.uniqueId`.
 * Related to any data-like function and logics.
 * Do not mix with {@link ViewerId} (`viewer.id`).
 */
type UniqueViewerId = string;

/**
 * ID per viewer container slot. Accessed as `viewer.id`.
 * Related to UI-like functions where we don't care about the particular
 * viewer instance, but its screen position.
 */
type ViewerId = string;

/**
 * Syntax sugar for methods that accept either a viewer instance or its
 * unique session ID.
 */
type ViewerLikeItem = OpenSeadragon.Viewer | UniqueViewerId;

// ── Element identity types ────────────────────────────────────────────────────

/** Element ID unique to instance — either a plugin ID or a module ID. */
type XOpatElementID = string;

/** Execution context of an xOpat element. `"core"` is the synthetic
 *  owner registered by the loader so APPLICATION_CONTEXT.AppCache /
 *  AppCookies / sessionStorage flows route through the IO pipeline on
 *  the same axis as plugins/modules. */
type XOpatExecutionContext = "plugin" | "module" | "core";

// ── Error / event types ───────────────────────────────────────────────────────

/**
 * Error event object passed to `element.error()` / `element.warn()`.
 */
type XOpatErrorEvent = {
    code: string;
    message: string;
    error?: any;
    /** Handlers for `<a data-action="key">` links in `message` (user-facing events only). */
    actions?: Record<string, (ev: Event, dialogs: unknown) => void>;
};

// ── Store options ─────────────────────────────────────────────────────────────

/** Getter that returns a named UI item for a viewer menu tab. */
type UINamedItemGetter = (viewer: OpenSeadragon.Viewer) => any;


/** Options of `openServerSocket` / `this.server().$socket.<route>`: the `SocketClient.connect` options. */
type XOpatServerSocketOptions = XOpatSocketConnectOptions & {
    /** Client to connect with. @default APPLICATION_CONTEXT.socketClient */
    socketClient?: any;
};

type XOpatServerCallOptions = {
    viewerId?: string;
    contextId?: string;
    httpClient?: any;
    silent?: boolean;
    /** Caller-owned abort signal — cancels the underlying request/stream. */
    signal?: AbortSignal;
    /**
     * Per-call HTTP timeout override (buffered calls only — streams use the
     * runtime's stall detection). `0` disables the client timer so a caller's
     * `signal` is the sole deadline.
     */
    timeoutMs?: number;
    /**
     * Connection-pool priority — background RPCs yield to interactive tile loads;
     * `"interactive"` is the bounded lane for RPCs the user waits on. See
     * `src/HTTP_CLIENT.md` → *Scheduling priority*. Honoured by buffered calls
     * (`callServer`, `this.server().method`) only; streaming calls
     * (`callServerStream`, `$stream`) ignore it and bypass the scheduler.
     */
    priority?: "high" | "normal" | "interactive" | "background" | "background-urgent" | string;
};

/**
 * Handle over a live streaming RPC call (see XOpatElement.callServerStream).
 * `events` yields module-defined payloads in order; `result` resolves with the
 * method's terminal return value (settles even when `events` is not consumed)
 * and rejects on any failure — a stream that dies without a terminal record is
 * an error, never a partial success.
 */
type XOpatServerStreamHandle<TEvent = any, TResult = any> = {
    events: AsyncGenerator<TEvent, void, unknown>;
    result: Promise<TResult>;
    abort(reason?: any): void;
};

type XOpatServerErrorPayload = {
    kind: "plugin" | "module";
    id: string;
    method: string;
    args: any[];
    error: any;
};


// ── Base element interfaces ───────────────────────────────────────────────────


/**
 * Base interface for all xOpat elements (plugins and modules).
 * Extends OpenSeadragon.EventSource with xOpat-specific lifecycle and I/O API.
 *
 * @interface IXOpatElement
 * @extends OpenSeadragon.EventSource
 */
interface IXOpatElement extends OpenSeadragon.EventSource {
    __id: string;
    __uid: string;
    __xoContext: XOpatExecutionContext;

    /** Element ID as defined in `include.json` */
    readonly id: XOpatElementID;
    /** Unique runtime instance ID */
    readonly uid: string;
    /** Execution context: 'plugin' | 'module' */
    readonly xoContext: XOpatExecutionContext;
    /** Per-element synchronous cache (`kv:cache`, default driver: localStorage). */
    readonly cache: InstanceType<typeof XOpatStorage.Cache>;
    /** Per-element synchronous cookies façade (`kv:cookies`). */
    readonly cookies: InstanceType<typeof XOpatStorage.Cookies>;
    /** Per-element async data store (`kv:data`, default driver: post-data). */
    readonly data: InstanceType<typeof XOpatStorage.Data>;

    /** Return localisation file URL for the given locale. */
    getLocaleFile(locale: string): string;
    /** Translate a key using the element's locale bundle. */
    t(key: string, options?: Record<string, any>): any;

    /** Call a server RPC method of this element (`*.server.ts` + its `policy`). */
    callServer<TResult = any>(method: string, payload?: any, options?: XOpatServerCallOptions): Promise<TResult>;
    /** Call a streaming server RPC method (`policy.<method>.runtime.streaming`). */
    callServerStream<TEvent = any, TResult = any>(
        method: string, payload?: any, options?: XOpatServerCallOptions
    ): XOpatServerStreamHandle<TEvent, TResult>;
    /**
     * Ergonomic proxy over {@link callServer} / {@link callServerStream}:
     * `await this.server().myMethod(payload)` — `this.server().$stream.myMethod(payload)`
     * for streaming ones.
     */
    server(defaultOptions?: XOpatServerCallOptions): Record<string, (payload?: any, callOptions?: XOpatServerCallOptions) => Promise<any>> & {
        $stream: Record<string, (payload?: any, callOptions?: XOpatServerCallOptions) => XOpatServerStreamHandle>;
        $socket: Record<string, (options?: XOpatServerSocketOptions) => Promise<XOpatSocketChannel>>;
    };
    /**
     * Open a socket route of this element (`registerSocketRoute` server-side).
     * Resolves once the server accepted the handshake. See `src/TRANSPORT.md`.
     */
    openServerSocket(route: string, options?: XOpatServerSocketOptions): Promise<XOpatSocketChannel>;
    /** Auth context of this element (`authContext` static meta; `"core"` by default). */
    readonly authContextId: string;
    /** Whether this element demands a login (`authMode` static meta other than `"none"`). */
    readonly authRequiresLogin: boolean;
    /** Declare the element's auth context to the core auth broker. See src/AUTH.md. */
    requireAuthContext(): boolean;
    /**
     * `HttpClient` for an entry of the element's `upstreams` static meta, bound to
     * its auth context. Cached per name unless `overrides` are given.
     * See src/HTTP_CLIENT.md → "From a plugin or module".
     */
    httpClient(name?: string, overrides?: ElementUpstreamOverrides): XOpatHttpClientLike;
    /** `SocketClient` for the same `upstreams` entry. See src/TRANSPORT.md. */
    socketClient(name?: string, overrides?: ElementUpstreamOverrides): XOpatSocketClientLike;

    /**
     * Report an error to the user.
     * @param e - Error details
     * @param notifyUser - If true, shows a user-facing error dialog
     */
    error(e: XOpatErrorEvent, notifyUser?: boolean): void;
    /**
     * Report a warning to the user.
     * @param e - Warning details
     * @param notifyUser - If true, shows a user-facing warning dialog
     */
    warn(e: XOpatErrorEvent, notifyUser: boolean): void;

    /**
     * Register this element with the generic IO/persistence pipeline.
     * Optional. Pass `exportBundle`/`importBundle` hooks to participate
     * in bundle-level export/import; declare additional capabilities here
     * or in include.json's `io.capabilities`. See src/IO_PIPELINE.md.
     */
    initIO(options?: {
        capabilities?: IOCapability[];
        exportBundle?: (ctx: IOContext) => Promise<unknown> | unknown;
        importBundle?: (ctx: IOContext, data: unknown) => Promise<void> | void;
        /**
         *  - `global` (default) — exportBundle/importBundle called once with no viewer key.
         *  - `per-viewer` — called once per open viewer; ctx.viewerId set.
         *  - `per-viewer-background` — called once per (open viewer, current background)
         *    pair; ctx.viewerId and ctx.backgroundId set. Slide-change in any viewer
         *    triggers an automatic flush for the previous (viewer, background) and a
         *    restore for the new one via `viewer-open-pipeline`. Owners with other
         *    scopes are NOT touched on slide change — they stay loaded for the
         *    viewer's lifetime. See src/IO_PIPELINE.md.
         *  - `both` — global + per-viewer (legacy).
         *  - `all` — global + per-viewer + per-viewer-background.
         */
        bundleScope?: "global" | "per-viewer" | "per-viewer-background" | "both" | "all";
        /**
         * Set when the bundle state lives per VIEWPORT (a canvas, an overlay)
         * and not per document. `ctx.viewerId` is derived from the slide, so two
         * viewports showing the same slide share it and `ctx.key`: with this set,
         * a restore is delivered to each of them (`ctx.viewportId` names which),
         * each hydrated once. Leave it unset when the state is keyed by
         * `ctx.key` / `ctx.viewerId` — one copy serves every viewport, and a
         * second delivery would overwrite what the user changed since the first.
         * See src/IO_PIPELINE.md.
         */
        perViewport?: boolean;
        /** See `IOOwnerBundleHooks.defaultFormat`. */
        defaultFormat?: (ctx?: IOContext) => string | undefined;
        ignore?: boolean;
    }): Promise<void>;

    /** Declare a capability (alternative to passing it through initIO). */
    defineCapability(cap: IOCapability): void;

    /**
     * Declare a per-element CRUD resource. Returns a façade with
     * create/read/update/delete that dispatch through the pipeline. CRUD
     * is inert (success no-op) until an admin binds the matching
     * `crud:<name>` capability to a sink.
     */
    defineResource<T>(def: IOResourceDef<T>): IOResource<T>;

    /** IO façade for triggering exports / introspecting bindings. */
    readonly io: {
        flush(scope?: { capabilityId?: string; viewerId?: string; backgroundId?: string }): Promise<IOResult[]>;
        capabilities(): IOCapability[];
        isEnabled(capabilityId?: string): boolean;
        /**
         * Mark this element's state unsaved for one document (a viewer, its
         * current slide) or globally. Owners whose persistence needs an
         * explicit Save call it on every user edit; the pipeline clears it when
         * the bundle reaches a persisting sink. See "Dirty state" in
         * src/IO_PIPELINE.md.
         */
        markDirty(where?: IODirtyWhere): void;
        markClean(where?: IODirtyWhere): void;
        isDirty(where?: IODirtyScope): boolean;
    };

    /** Get the viewer-specific context map for the given viewer session ID. */
    getViewerContext(id: UniqueViewerId): Record<string, any> | undefined;

    /**
     * Register a callback to run when a singleton module is available for the given viewer.
     * @param moduleId - Module ID to integrate with
     * @param callback - Called with the module instance once available
     * @param viewer - Optional viewer scope (defaults to all viewers)
     * @returns true if synchronously resolved
     */
    integrateWithSingletonModule(
        moduleId: string,
        callback: (module: IXOpatModuleSingleton) => void,
    ): boolean;

    /**
     * Register a callback to run when a singleton module is available for the given viewer.
     * @param className - The class name of the viewer singleton. Unlike singleton modules, viewer singletons are recognized by unique class name.
     * @param callback - Called with the module instance once available
     * @param viewer - Optional viewer scope (defaults to all viewers)
     * @returns true if synchronously resolved
     */
    integrateWithViewerSingletonModule(
        className: string,
        viewer: ViewerLikeItem,
        callback: (module: IXOpatViewerSingletonModule) => void,
    ): boolean;

    /** Register a named tab getter for the viewer right-side menu. */
    registerViewerMenu(getter: UINamedItemGetter): void;

    getOption(key: string, defaultValue?: any, cache?: boolean): any;
    setOption(key: string, value: any, cache?: boolean): void;

    /**
     * Roles & capabilities sugar over `XOpatUser.instance().can(...)`.
     * Returns `true` when the current user is granted the capability.
     * Unknown/undeclared capability ids default to allow. See `src/USER_ROLES.md`.
     */
    can(capabilityId: string): boolean;
    /**
     * Subscribe to a capability's effective value. The handler fires immediately
     * with the current value and again whenever it changes. Returns a disposer.
     * See `src/USER_ROLES.md`.
     */
    onCapabilityChange(capabilityId: string, handler: (enabled: boolean) => void): () => void;
}

// ── Module interfaces ─────────────────────────────────────────────────────────

/**
 * Interface for xOpat modules (shared, non-instanced components).
 * @interface IXOpatModule
 * @extends IXOpatElement
 */
interface IXOpatModule extends IXOpatElement {
    /** Load a locale bundle for the given locale string. */
    loadLocale(locale?: string, data?: any): Promise<void>;
    /** Get a static metadata value (from `include.json`). */
    getStaticMeta(metaKey: string, defaultValue?: any): any;
    /** Get a module option from cache or config. */
    getOption(optionKey: string, defaultValue: any, cache?: boolean): any;
    /** Runtime option (getOption) if set, else static config (getStaticMeta). */
    getOptionOrConfiguration(optKey: string, staticKey: string, defaultValue?: any, cache?: boolean): any;
    /** Set a module option, optionally caching it. */
    setOption(key: string, value: any, cache?: boolean): void;

    /** Absolute root path for this module's files. */
    readonly MODULE_ROOT: string;
}

/**
 * Interface for singleton modules (loaded once, shared across all viewers).
 * @interface IXOpatModuleSingleton
 * @extends IXOpatModule
 */
interface IXOpatModuleSingleton extends IXOpatModule {
    /** Module singleton identifier string. */
    readonly THIS: string;
}

// ── Viewer singleton interfaces ───────────────────────────────────────────────

/**
 * Interface for viewer-scoped singletons (one instance per viewer).
 * These are registered via `VIEWER_MANAGER` and destroyed when the viewer is destroyed.
 *
 * @interface IXOpatViewerSingleton
 * @extends OpenSeadragon.EventSource
 */
interface IXOpatViewerSingleton extends OpenSeadragon.EventSource {
    /** The viewer this singleton is bound to. */
    readonly viewer: OpenSeadragon.Viewer;
    /** Singleton identifier string. */
    readonly THIS: string;
    /** All instances of this singleton class across all active viewers. */
    readonly instances: IXOpatViewerSingleton[];

    /** Clean up and release this singleton. Called automatically on viewer destroy. */
    destroy(): void;
}

/**
 * Interface for modules that are also viewer-scoped singletons.
 * Combines module functionality with per-viewer lifecycle management.
 *
 * @interface IXOpatViewerSingletonModule
 * @extends IXOpatModule
 * @extends IXOpatViewerSingleton
 */
interface IXOpatViewerSingletonModule extends IXOpatModule, IXOpatViewerSingleton {
    destroy(): void;
}

// ── Plugin interfaces ─────────────────────────────────────────────────────────

/**
 * Interface for xOpat plugins (user-facing, instanced components).
 * Plugins are loaded dynamically and registered with `VIEWER_MANAGER`.
 *
 * @interface IXOpatPlugin
 * @extends IXOpatElement
 */
interface IXOpatPlugin extends IXOpatElement {
    /** Called after all plugins have been loaded and initialized. */
    pluginReady(): Promise<void> | void;
    /** Load a locale bundle for the given locale string. */
    loadLocale(locale?: string, data?: any): Promise<void>;
    /** Get a static metadata value (from `include.json`). */
    getStaticMeta(metaKey: string, defaultValue?: any): any;

    /** Set a plugin option, optionally caching it. */
    setOption(key: string, value: any, cache?: boolean): void;
    /** Get a plugin option from cache or config. */
    getOption(key: string, defaultValue?: any, cache?: boolean): any;
    /**
     * Get a value first from plugin options, then from static metadata, then from default.
     */
    getOptionOrConfiguration(optKey: string, staticKey: string, defaultValue?: any, cache?: boolean): any;

    /** Plugin class identifier string. */
    readonly THIS: string;
    /** Absolute root path for this plugin's files. */
    readonly PLUGIN_ROOT: string;

    /**
     * Register a callback to run when another plugin is active.
     * @returns true if synchronously resolved (other plugin already active)
     */
    integrateWithPlugin(pluginId: string, callback: (plugin: IXOpatPlugin) => void): boolean;
}

// ── Static class shapes ───────────────────────────────────────────────────────

/**
 * Constructor shape for XOpatViewerSingleton subclasses.
 * Used internally by the loader to manage singleton lifecycle.
 */
interface XOpatViewerSingletonClass extends IXOpatViewerSingleton {
    new (viewer: OpenSeadragon.Viewer): IXOpatViewerSingleton;
    /** Unique identifier for this singleton class. Used as the registry key. */
    readonly IID: string;
    /** Get or create the singleton instance for the given viewer. */
    instance(viewer: ViewerLikeItem): IXOpatViewerSingleton | undefined;
    instantiated(viewer: ViewerLikeItem): boolean;
    instances(): IXOpatViewerSingleton[];
    broadcastHandler(eventName: string, handler: Function, ...args: any[]): void;
    cancelBroadcast(eventName: string, handler: Function): void;
}

interface XOpatViewerSingletonModuleClass extends IXOpatViewerSingletonModule {
    new (id: string, viewer: OpenSeadragon.Viewer): IXOpatViewerSingletonModule;
    readonly IID: string;
    instance(viewer: ViewerLikeItem): IXOpatViewerSingletonModule | undefined;
    instantiated(viewer: ViewerLikeItem): boolean;
    instances(): IXOpatViewerSingletonModule[];
    broadcastHandler(eventName: string, handler: Function, ...args: any[]): void;
    cancelBroadcast(eventName: string, handler: Function): void;
}

/**
 * Constructor shape for generic xOpat element classes.
 */
interface XOpatElementClass extends IXOpatElement {
    new(...args: any[]): IXOpatElement;
    readonly id?: string;
}

/**
 * Constructor shape for xOpat plugin classes.
 */
interface XOpatPluginClass extends IXOpatPlugin {
    new(id: string): IXOpatPlugin;
    /** Plugin ID as declared in `include.json`. */
    readonly id: string;
    /** Absolute root path for this plugin's files. */
    readonly ROOT: string;
}
