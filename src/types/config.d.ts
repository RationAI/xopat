type XOpatClientConfig = {
    domain: string | null;
    path: string | null;
    /**
     * Identity of this deployment for browser-local boot state — the session
     * cache (`xoSessionCache`, `__xopat_session__`) and the plugin-autoload
     * cookie. Browsers scope those by ORIGIN, and one origin routinely serves
     * several deployments (every env file on localhost), so without a key a
     * session captured under one env replays under another.
     *
     * Pin it in production: the key then never changes and users keep their
     * state across unrelated config edits. Leave it unset in development and
     * each env file gets its own automatically derived key (fingerprint of the
     * configuration that decides whether data references still resolve — see
     * `src/classes/app/deployment-key.ts`).
     *
     * Does NOT scope `kv:*` storage (AppCache/AppCookies/plugin caches); those
     * remain keyed by `<ownerUid>::<key>` only.
     */
    cacheKey?: string | null;
    /** @deprecated Use `cacheKey`. Kept as a backwards-compatible alias. */
    sessionCacheKey?: string | null;
    /**
     * Named slide-protocol registry. Each entry is either a backtick-template
     * URL string with `data` (scalar DataID) in scope — the server URL embedded
     * in the template — or an object
     * `{ url, tileSourceClass?, tileSourceOptions?, proxy?, baseURL?, auth?, … }`
     * whose *remaining* fields are forwarded verbatim to `new HttpClient({…})`.
     * Both forms route every request issued by this protocol's TileSource
     * (metadata + tiles) through an HttpClient — gaining proxy routing, CSRF
     * injection, and JWT/auth headers uniformly. The string form has no options
     * to configure one from, so its transport is INFERRED: the origin its
     * template resolves to becomes the `baseURL` and the main auth context
     * supplies the credential. The object form is how a deployment overrides
     * that (`proxy`, a different `auth.contextId`, `auth.types: []` for none) —
     * and it is required when the template is relative or when the upstream
     * varies per slide, since neither yields a single origin to bind. And
     * `tileSourceClass` names the TileSource class to construct directly,
     * skipping OSD autodetection so per-slide `options` can shape the metadata
     * request (operator-only — see `SlideProtocolUrlTemplateEntry`).
     * Referenced by name from
     * `BackgroundItem.protocol` / `DataOverride.protocol`. Plugins may add
     * entries at runtime via `window.SLIDE_PROTOCOLS.register(...)`. Safe in
     * secure mode (no eval of user-controlled strings).
     */
    slide_protocols?: Record<string, string | SlideProtocolEnvEntry>;
    /** Name of the protocol used by default for background slides. */
    default_background_protocol?: string;
    /** Name of the protocol used by default for visualization slides. */
    default_visualization_protocol?: string;
    /** @deprecated use `slide_protocols` + `default_background_protocol`. Auto-synthesized into the `__legacy_bg` registry entry on load. */
    image_group_server?: string;
    /** @deprecated use `slide_protocols` + `default_background_protocol`. Auto-synthesized into the `__legacy_bg` registry entry on load. */
    image_group_protocol?: string;
    /** @deprecated use `slide_protocols` + `default_visualization_protocol`. Auto-synthesized into the `__legacy_viz` registry entry on load. */
    data_group_server?: string;
    /** @deprecated use `slide_protocols` + `default_visualization_protocol`. Auto-synthesized into the `__legacy_viz` registry entry on load. */
    data_group_protocol?: string;
    osdOptions?: Partial<OpenSeadragon.Options> & Record<string, unknown>;
    js_cookie_expire?: number | null;
    js_cookie_path?: string | null;
    js_cookie_same_site?: string | null;
    js_cookie_secure?: boolean | null;
    js_cookie_domain?: string | null;
    secureMode?: boolean | null;
    production?: boolean | null;
    /**
     * Admin-controlled IO pipeline configuration. Server-injected, NOT
     * URL-modifiable (lives in ENV, not in `params`). Carries bindings,
     * disabled owners/capabilities, and per-sink override slots. See
     * `src/types/io.d.ts` for the `IOConfigBlock` shape and
     * `src/IO_PIPELINE.md` for the full design.
     */
    io?: IOConfigBlock;
    /**
     * Server-side plugin selection mode. Controls which plugins the server
     * ships to the client in the page-level `PLUGINS` map. See
     * `XOpatPluginSelectionMode` for semantics. Defaults to `"all"`.
     */
    pluginSelectionMode?: XOpatPluginSelectionMode;
};

type ViewportSetup = {
    zoomLevel: number;
    point: { x: number; y: number };
    rotation?: number;
}

/**
 * UI visibility namespace under `params.ui.*`. Each flag is the *initial*
 * visible state at boot — `false` boots the component collapsed/hidden but
 * the user can still bring it back via the relevant toggle (settings
 * checkbox, hide-UI button, menu opener). Defaults to `true` for every key
 * when unset. Read at boot via `APPLICATION_CONTEXT.getUiOption(key)` —
 * which also honors the legacy flat `XOpatSetup.scaleBar`/`toolBar`/
 * `statusBar` aliases.
 */
type XOpatUiSetup = {
    /** Initial visible state of the scalebar overlay. */
    scaleBar?: boolean | null;
    /** Initial visible state of the top toolbar. */
    toolBar?: boolean | null;
    /** Initial visible state of the bottom status bar. */
    statusBar?: boolean | null;
    /** Initial visible state of the global menu (FullscreenMenus panel). */
    mainMenu?: boolean | null;
    /** Initial visible state of the OSD navigator panel (per viewer). */
    navigator?: boolean | null;
    /**
     * Initial visible state of the top app bar chrome. `false` is equivalent
     * to the hide-UI button being pre-toggled at boot — hides every
     * Chrome-registered component until the user toggles back.
     */
    appBar?: boolean | null;
    /**
     * Initial visible state of the global right-side dock (`window.LAYOUT`,
     * `MainLayout`) that hosts plugin tabs such as chats, slide-switcher and
     * questionnaire. `false` boots the dock closed; the user (and plugins
     * that explicitly focus a tab) can still reopen it.
     */
    globalMenu?: boolean | null;
    /**
     * Interaction mode of the global right-side dock.
     * `"overlay"` (default): the dock hides to a thin edge rail and floats over
     * the viewer on hover/focus (no viewer reflow).
     * `"docked"`: the dock is a flex sibling that pushes the viewer and stays
     * open when open (the classic behavior).
     * Unlike the boolean flags above this is NOT read via `getUiOption` (which
     * is boolean-only) — `MainLayout` reads it directly at construction. The
     * user's runtime pin choice (AppCache `<layoutId>-dock-mode`) overrides
     * this session/deployment default.
     */
    globalMenuMode?: "docked" | "overlay" | null;
    /**
     * Compact mode of the per-viewer right-side menu tab strips: icon-only
     * strips whose sideways title reveals on hover, occupying much less space.
     * Unlike the boolean visibility flags above this defaults to `false` and
     * is therefore NOT read via `getUiOption` (which defaults unset keys to
     * `true`) — see `resolveSideMenuCompact` in
     * `ui/classes/components/sideMenuPreferences.mjs`. The user's Settings
     * toggle persists to AppCache and this session param overrides it.
     */
    sideMenuCompact?: boolean | null;
    /**
     * Initial open/closed state of the per-viewer right-side menu panels.
     * Either a boolean applying to every tab, or a map of tab id → boolean
     * where `"*"` is the fallback for tabs the map does not name, e.g.
     * `{"*": false, "navigator": true}` boots with only the navigator open.
     * Unset (`null`) means every panel opens.
     *
     * Not read via `getUiOption` (boolean-only). Resolution lives in
     * `resolveSideMenuTabOpen` (`ui/classes/mixins/utils.mjs`)
     * and applies to panels appended later by plugins too — the side menu
     * hands it to `Menu` as `options.initialOpenResolver`.
     *
     * Precedence (mirrors `sideMenuCompact`): session param > the user's
     * cached `<tabId>-open` toggle > deployment default > open. Note the
     * navigator's `ui.navigator === false` still wins over this, because it
     * hides the OSD navigator element rather than only collapsing a panel.
     */
    sideMenuTabs?: boolean | Record<string, boolean> | null;
    /**
     * Ids of per-viewer side-menu tabs that start hidden, strip included, until
     * the user shows them in the View menu. Resolved by
     * `resolveSideMenuTabHidden` (`ui/classes/mixins/utils.mjs`): session param >
     * the user's choice > deployment default > shown.
     */
    sideMenuHiddenTabs?: string[] | null;
};

type XOpatSetup = {
    sessionName?: string | null;
    /**
     * @deprecated Use `core.client.<active>.cacheKey`. Read only as a legacy
     * fallback: `setup` doubles as the session-`params` allowlist, and
     * deployment identity must not be settable from a session (AGENTS.md §7).
     */
    sessionCacheKey?: string | null;
    locale?: string | null;
    /**
     * Per-sink IO for this session. An entry is `true`/`false` ("is this
     * destination plugged in"), or an object `{enabled?, ...settings}` whose
     * settings the sink reads via `IO_PIPELINE.sessionSinkConfig(id)` (core never
     * interprets them). Honoured only for sinks the deployment marked
     * `io.sinks.<id>.sessionControllable`; otherwise the operator's
     * `io.sinks.<id>.enabled` stands and settings are not handed out, which is
     * how a deployment pins a sink against an untrusted session bundle. See
     * `src/IO_PIPELINE.md`.
     */
    ioSinks?: Record<string, boolean | ({ enabled?: boolean } & Record<string, unknown>)> | null;
    customBlending?: boolean | null;
    debugMode?: boolean | null;
    webglDebugMode?: boolean | null;
    /** @deprecated Use `params.ui.scaleBar` instead. Kept as backwards-compatible alias. */
    scaleBar?: boolean | null;
    /** @deprecated Use `params.ui.toolBar` instead. Kept as backwards-compatible alias. */
    toolBar?: boolean | null;
    /** @deprecated Use `params.ui.statusBar` instead. Kept as backwards-compatible alias. */
    statusBar?: boolean | null;
    background?: string | null;
    viewport?: ViewportSetup | ViewportSetup[] | null;
    activeBackgroundIndex?: number | number[] | null;
    /**
     * @deprecated Per-viewer visualization is now a property of each background entry
     * (`config.background[i].visualizationIndex`). Legacy input shape is still accepted —
     * it is folded into bg entries at config-parse time — but no longer authoritative state
     * and never emitted on serialization.
     */
    activeVisualizationIndex?: number | number[] | null;
    grayscale?: boolean | null;
    /**
     * Viewer canvas background color (hex `#rrggbb` / `#rrggbbaa`). Session-wide
     * default; a single slide overrides it with `background[i].fill`.
     */
    backgroundColor?: string | null;
    tileCache?: boolean | null;
    preventNavigationShortcuts?: boolean | null;
    /**
     * If true, the wheel scrolls the host page until the user clicks into the
     * viewer; the viewer releases it again when the pointer leaves. Intended for
     * notebook / scrollable-host embeddings where unintentional viewer zoom
     * hijacks page scroll. Gates on a click rather than a modifier so that
     * modifier+wheel (focal planes) means the same in every mode.
     */
    scrollRequiresClick?: boolean | null;
    /** @deprecated Former name of {@link scrollRequiresClick}; still honoured. */
    scrollRequiresCtrl?: boolean | null;
    /**
     * If true, the scroll-to-zoom direction is inverted: scrolling down zooms in
     * and scrolling up zooms out. Intended for users who expect map-style or
     * trackpad-style wheel behaviour.
     */
    reverseScroll?: boolean | null;
    /**
     * If true (default), scroll-to-zoom snaps between standard objective
     * magnification stops (5x/10x/20x/40x…) — but only when the current slide has
     * a resolved native magnification (a calibrated MPP). Uncalibrated / pixel-unit
     * slides fall back to continuous zoom. Composes with `reverseScroll`.
     */
    snapZoomToMagnification?: boolean | null;
    /**
     * Multiplier on the normalized wheel delta (default `1`). Values above 1
     * cover more zoom range per wheel turn, below 1 tame an over-sensitive
     * device. Applies to continuous zoom, magnification snapping and modifier+wheel
     * z-stack scrubbing alike.
     */
    scrollSpeed?: number | null;
    /**
     * Wheel pixels that constitute one full zoom step (default `120`, the
     * conventional mouse notch). Trackpads emit much smaller deltas and are
     * therefore applied fractionally, which is what keeps them smooth without
     * any event throttling. Lower this to make trackpads more aggressive.
     */
    scrollPixelsPerNotch?: number | null;
    /**
     * If true (default), releasing a fast drag lets the slide coast to a stop
     * (momentum). The drag itself remains strictly 1:1 with the cursor.
     */
    kineticPan?: boolean | null;
    /**
     * Velocity retained per 1/60 s of coasting, in `(0, 1)`. Default `0.92`;
     * lower values stop the slide sooner.
     */
    kineticPanFriction?: number | null;
    /** Drag-release speed in px/s below which no coast is started. Default `300`. */
    kineticPanMinSpeed?: number | null;
    permaLoadPlugins?: boolean | null;
    bypassCloseConfirmation?: boolean | null;
    bypassCookies?: boolean | null;
    bypassCache?: boolean | null;
    bypassCacheLoadTime?: boolean | null;
    theme?: string | null;
    /**
     * Vertical placement of the system notification toast (`window.Dialogs`).
     * Default `"bottom"`. Set to `"top"` for embeddings where the bottom edge
     * is reserved (e.g. notebook hosts with their own status bar). Runtime
     * changes via `Dialogs.setPosition(...)` persist on this same key.
     */
    notificationsPosition?: "top" | "bottom" | null;
    /**
     * Per-viewer OSD tile-cache budget (number of tile records). `null` (default)
     * = adaptive: scaled from the display's device-pixel area against a 1080p→1200
     * baseline, softly split across open viewports and clamped per device class
     * (desktop [1000,4000], mobile [600,1500]). A number pins a fixed per-viewer
     * budget and overrides the adaptive value. See `src/classes/app/osd-performance.ts`.
     */
    maxImageCacheCount?: number | null;
    /**
     * Keep visited/prefetched focal planes of a z-stack as extra per-tile OSD
     * cache records so plane revisits are served without a network round-trip.
     * Default `true`. `false` restores fetch-per-scrub behavior.
     */
    zPlaneCacheEnabled?: boolean | null;
    /**
     * Budget for the z-plane cache records (they also count toward
     * `maxImageCacheCount`). Oldest records are dropped first. Default 400.
     */
    zPlaneCacheMaxItems?: number | null;
    /**
     * After a plane change settles, prefetch the `z±1..radius` variants of the
     * tiles currently in the viewport. `0` disables prefetching. Default 1.
     */
    zPrefetchRadius?: number | null;
    /**
     * @deprecated No-op. Prefetch concurrency is now bounded globally by
     * `APPLICATION_CONTEXT.requestScheduler` (background lane, per tile origin,
     * shared across viewers). Use `requestSchedulerBgIdle`/`requestSchedulerBgBusy`.
     */
    zPrefetchConcurrency?: number | null;
    /**
     * Max concurrent `priority:"background"` HTTP requests per origin (inference,
     * transcription, z-plane prefetch) while NO viewer is loading tiles. Default 2.
     * See `src/classes/app/request-scheduler.ts`.
     */
    requestSchedulerBgIdle?: number | null;
    /**
     * Same cap while any viewer IS loading tiles — background hard-yields so tiles
     * take the whole connection pool. Default 0. (Starvation escape below keeps
     * background from freezing.)
     */
    requestSchedulerBgBusy?: number | null;
    /**
     * A queued background request waiting at least this long is admitted even while
     * tiles load (one at a time), so dictation/drafting never freezes under sustained
     * navigation. Default 1500 (ms).
     */
    requestSchedulerMaxStarveMs?: number | null;
    /**
     * Concurrent slots per origin held open for `priority:"background-urgent"`
     * traffic (dictation transcription), granted even while tiles load. Default 1.
     */
    requestSchedulerUrgentReserved?: number | null;
    /** Starvation window (ms) for urgent waiters beyond the reserved slots. Default 250. */
    requestSchedulerUrgentStarveMs?: number | null;
    /**
     * `priority:"interactive"` requests (work the user is waiting on, e.g. a
     * report submit's inference fan-out) are admitted while the origin's total
     * scheduled in-flight count — every class — is below this, with no viewer
     * loading tiles. Keep it under the ~6-socket pool. Minimum 1. Default 4.
     */
    requestSchedulerInteractiveIdle?: number | null;
    /** Same bound while any viewer is loading tiles. Minimum 1. Default 3. */
    requestSchedulerInteractiveBusy?: number | null;
    /**
     * What happens to loaded tiles OUTSIDE the viewport on a plane change:
     * `"cached-only"` (default) swaps only planes already in the cache and
     * unloads the rest (they reload at the live plane when panned back to);
     * `"fetch"` refetches every loaded tile over the network (full fidelity).
     */
    zRepaintOffViewport?: "cached-only" | "fetch" | null;
    webGlPreferredVersion?: string | null;
    /**
     * First-pass sampling of tiles drawn below their texture resolution.
     * `"default"` (single tap) suits brightfield; `"max"` keeps the per-channel
     * maximum over the texel footprint so sparse bright features (fluorescence)
     * do not vanish when zoomed out. Forwarded to every FlexRenderer drawer.
     */
    webGlMinificationFilter?: "default" | "max" | null;
    /**
     * How many viewer cells may hold their own WebGL context instead of sharing
     * one. A private context removes the per-frame `readPixels` + `putImageData`
     * transfer a shared context needs; cells past the budget fall back to the
     * shared context so a host spawning many viewers stays under the browser's
     * ~16-context cap. Counted in cells (a cell costs two contexts: viewer +
     * navigator). `0` disables private contexts.
     */
    webGlPrivateContextBudget?: number | null;
    fetchAsync?: boolean | null;
    /**
     * Hide the plugin catalogue — the listing that browses available plugins and
     * loads new ones. Loaded plugins are unaffected: their menu rows, fullscreen
     * settings tabs and view panels render as usual.
     */
    disablePluginsUi?: boolean | null;
    /**
     * Operator-trusted custom branding (ENV `core.setup.branding` only — read
     * via `APPLICATION_CONTEXT.defaultParams`, never `getOption`, so an imported
     * session / URL param cannot override it; see AGENTS.md §7). `title` and the
     * favicon paths are consumed server-side when rendering the page head;
     * `logo` renders a company image at the left of the top app bar. Any key
     * omitted falls back to the stock xOpat asset.
     */
    branding?: {
        title?: string | null;
        appleTouchIcon?: string | null;
        icon32?: string | null;
        icon16?: string | null;
        maskIcon?: string | null;
        maskIconColor?: string | null;
        logo?: string | null;
        /**
         * DaisyUI theme names used for the light / dark mode instead of
         * `xOpat-light` / `xOpat-dark`. The themes themselves come from an
         * element's `tailwind.preset.js` (see ui/README.md "Theming").
         * Names must be plain identifiers (`[A-Za-z0-9_-]`).
         */
        themes?: { light?: string | null; dark?: string | null } | null;
        /**
         * Stylesheets emitted in the page head AFTER the core CSS, in order.
         * Page-root-relative paths or absolute http(s) URLs.
         */
        css?: string[] | null;
    } | null;
    /**
     * Fast-access icon-only actions pinned into the top app bar, referenced by
     * `AppBar.Actions` catalogue key — `"tools:core.sync.auto"`,
     * `"view:sideViewerMenu.navigator"`, `"shortcut:<id>"`, `"custom:<id>"`.
     *
     * Two trust tiers. ENV (`core.setup`, read via `defaultParams`) is
     * operator-trusted: entries may be objects overriding `icon`/`label`. The
     * per-user list resolved through `getOption` is session-controllable (URL
     * params, an imported peer session — AGENTS.md §7) and therefore accepts
     * **id strings only**; object entries there are reduced to their `id`, so a
     * hostile bundle cannot relabel one action to impersonate another (or point
     * `icon` at a remote URL). Unresolvable ids are dropped.
     */
    quickActions?: Array<string | { id: string; icon?: string | null; label?: string | null }> | null;
    /**
     * Visual marker drawn on a viewer whenever something reads pixels out of it
     * (off-screen region render, viewport grab — see the `region-capture` event).
     * `"trail"` (default) accumulates markers for the duration of a run so the analyzed
     * parts of a slide stay visible while it works; `"flash"` shows only the capture
     * in flight; `"off"` renders nothing. A user preference, not a security control.
     */
    captureIndicator?: "off" | "flash" | "trail" | null;
    /**
     * Milliseconds after the last capture finishes before the drawn markers are removed
     * (default 6000). Only affects what is displayed — `captureIndicator.getLog()` keeps
     * the history regardless.
     */
    captureIndicatorIdleMs?: number | null;
    /**
     * How many pins render as buttons before the remainder spills into the
     * trailing overflow menu. Default 5 — the app bar is 35px tall and shares
     * its width with the toolbar embed slot.
     */
    quickActionsMaxVisible?: number | null;
    /**
     * Operator lock. `false` freezes the bar at the ENV list and hides the
     * Settings card. Read from `defaultParams` ONLY, never `getOption`.
     */
    quickActionsUserEditable?: boolean | null;
    /**
     * If true, skip the cookie-driven plugin restore (`_plugins`) for this
     * session. Plugins flagged `permaLoad: true` in their `include.json` and
     * plugins explicitly listed in this session's `config.plugins` still come
     * up normally. The intent is to ignore the user's *previous* manual
     * picks while still respecting the deployment's auto-loaded set and the
     * current session's declared plugins.
     */
    disablePluginsAutoload?: boolean | null;
    valueInspectorEnabled?: boolean | null;
    visualizationInspectorEnabled?: boolean | null;
    visualizationInspectorMode?: string | null;
    visualizationInspectorRadiusPx?: number | null;
    visualizationInspectorLensZoom?: number | null;
    /**
     * FlexDrawer pointer forwarding, required by shaders reading `fr_interaction_*`
     * state (e.g. `fisheye-lens`). `"auto"` enables it per viewer only while such a
     * visible layer exists; `"always"` / `"never"` pin it.
     */
    flexInteractionForwarding?: "auto" | "always" | "never" | null;
    isStaticPreview?: boolean | null;
    historySize?: number | null;
    maxMobileWidthPx?: number | null;
    /**
     * Canonical home for UI initial-visibility flags. See `XOpatUiSetup`.
     * As a shorthand, set to `false` to hide every global UI component at
     * boot (useful for headless / notebook embeddings). `true` is equivalent
     * to leaving the field unset.
     */
    ui?: XOpatUiSetup | boolean | null;
};

type XOpatServerProxyAuthJwt = {
    secret?: string;
    issuer?: string;
    audience?: string;
    forward?: boolean;
    userClaimHeader?: string;
};

type XOpatServerProxyAuth = {
    enabled?: boolean;
    /**
     * Which verifiers must pass. Either a map of `name -> config` (preferred —
     * it is the only form that can carry per-verifier settings) or a bare array
     * of names, which is shorthand for an empty config each. Both are accepted
     * by every backend; see `getVerifierEntries` in `server/node/auth.js`.
     */
    verifiers?: string[] | Record<string, Record<string, unknown>>;
    mode?: "all" | "any";
    jwt?: XOpatServerProxyAuthJwt;
};

type XOpatServerProxy = {
    baseUrl: string;
    headers?: Record<string, string>;
    auth?: XOpatServerProxyAuth;
    /**
     * Forward WebSocket upgrades on `/proxy/<alias>/…`. Off unless set: `true`
     * for the defaults, or an object to bound it. See `src/TRANSPORT.md`.
     */
    websocket?: boolean | {
        /** Open sockets through this alias, deployment-wide. */
        maxConnections?: number;
        idleTimeoutMs?: number;
        maxMessageBytes?: number;
        maxLifetimeMs?: number;
    };
};

type XOpatServerConfig = {
    devMode: boolean | null | undefined;
    name: string | null;
    supportsPost: boolean;
    /**
     * Server-side-only configuration. Always stripped from the CORE object
     * shipped to the browser (the server keeps a pre-strip copy for its
     * own use — see `core.CORE_SECURE` in `core.js` and PHP's
     * `$GLOBALS['CORE_SECURE']`). The `plugins[id]` / `modules[id]` slots
     * are the second source consulted by element-level `requiredConfig`
     * declarations in "available" plugin-selection mode (see
     * `XOpatPluginSelectionMode`) — they're the natural home for
     * secret-adjacent per-element configuration that should never leak to
     * the client.
     */
    secure?: {
        proxies?: Record<string, XOpatServerProxy>;
        plugins?: Record<string, Record<string, unknown>>;
        modules?: Record<string, Record<string, unknown>>;
    };
};

/**
 * Server-side plugin selection mode. Read by the server when building the
 * plugin manifest shipped to the client.
 *  - "all":       every plugin without `enabled: false` is shipped (default).
 *  - "whitelist": only plugins for which the deployment ENV sets
 *                 `plugins[id].enabled = true` are shipped. A plugin's own
 *                 `enabled: true` in include.json is NOT enough. No
 *                 server-secure-side fallback for this opt-in.
 *  - "available": same as "all", but each plugin / module may declare a
 *                 single `requiredConfig: string[]` array of dot-paths in
 *                 its include.json. The gate resolves each path against
 *                 the deployment ENV block (`ENV.plugins[id]` /
 *                 `ENV.modules[id]`) AND the server-secure block
 *                 (`CORE.server.secure.plugins[id]` / `...modules[id]`);
 *                 a path is satisfied when EITHER source carries a
 *                 non-undefined/non-null/non-empty value. Include.json
 *                 defaults are NOT consulted. The plugin author declares
 *                 *what* is needed; the deployment admin decides *where*
 *                 each value lives based on sensitivity.
 */
type XOpatPluginSelectionMode = "all" | "whitelist" | "available";

type XOpatServedDeployment = {
    id: string;
    requested: string | null;
    fellBack: boolean;
};

type XOpatCoreConfig = {
    name: string;
    version: string;
    gateway: string;
    active_client: string;
    client: XOpatClientConfig | Record<string, XOpatClientConfig>;
    /**
     * Served named deployment (server-stamped, read-only). See env/README.md
     * "Multiple deployments". `id` is "base" when the env defines none or the
     * base ENV is the default; `requested` echoes the request's (untrusted) name.
     */
    deployment?: XOpatServedDeployment;
    setup: XOpatSetup;
    server: XOpatServerConfig;
    monaco: string;
    openSeadragonPrefix: string;
    openSeadragon: string;
    openSeadragonConfiguration: Partial<OpenSeadragon.Options> & Record<string, unknown>;
    js: Record<string, unknown>;
    css: Record<string, unknown>;
};

/**
 * The record as defined in include.json file
 */
type XOpatElementItem = {
    id: string;
    /**
     * Human readable name. `"%key%"` references a key in the element's own locale
     * bundle (`locales/<lang>.json`, i18next namespace = the element id) and is
     * resolved by `pluginMeta` / `moduleMeta`; any other string is literal.
     */
    name?: string;
    /** Short user-facing summary. Localizable the same way as `name`. */
    description?: string;
    /** Longer user-facing text shown where there is room for it. Localizable the same way as `name`. */
    longDescription?: string;
    /** Free-form grouping labels, e.g. ["Annotations", "AI"]. Used to group and filter the plugin list and the docs catalogue. */
    categories?: string[];
    /** Search terms; never displayed. */
    keywords?: string[];
    /** Project homepage, http(s) only. */
    homepage?: string;
    /** Source repository, http(s) only. */
    repository?: string;
    /** Issue tracker, http(s) only. */
    bugs?: string;
    /** User documentation, http(s) only. */
    docsUrl?: string;
    /** SPDX license identifier. Documentation only. */
    license?: string;
    /**
     * Compatibility ranges. Only `xopat` is understood: the element is refused at
     * load time when the app version is outside the range. Prerelease tags of the
     * app version are ignored, so `>=3.0.0` matches a `3.0.0-beta.1` build.
     */
    engines?: { xopat?: string } & Record<string, string | undefined>;
    /** Subdirectory where element is located */
    directory: string;
    /** Files to include (JS/MJS) */
    includes: Array<string | Record<string, any>>;
    /**
     * Production-only overlay computed server-side (see buildProdIncludes):
     * foldable includes collapsed into a single minified bundle, non-foldable
     * entries kept in place. The loader iterates this when present, else
     * `includes`. Absent in dev or when no min artifact exists.
     */
    prodIncludes?: Array<string | Record<string, any>>;
    /** If true, the element is always loaded on boot */
    permaLoad: boolean;
    /**
     * Maturity marker, absent means "stable". Presentation only: it drives the
     * docs catalogue badge and the plugin-list badge, and never gates loading.
     * A deployment can override it via ENV `plugins[id]` / `modules[id]`.
     */
    stability?: "stable" | "experimental" | "deprecated";
    /**
     * Development harness marker. Unlike `stability`, this DOES gate loading: the
     * element is refused unless the server reports dev mode (`--dev` /
     * `XOPAT_DEV_MODE`). Declare it on anything that exists to give a developer —
     * or a model driving one — access the application would not otherwise grant.
     * Nothing session-supplied reaches this: the record is the deployment-merged
     * `include.json`, so only an operator can clear the marker, and only dev mode
     * lets the element through with it.
     */
    devOnly?: boolean;
    /** Module IDs to require for a plugin */
    modules?: string[];
    /** Module IDs to require for a module */
    requires?: string[];
    /**
     * Dot-paths within this element's `<id>` namespace that MUST be
     * configured by the deployment for the element to be shipped to the
     * client under "available" plugin-selection mode. Each path is resolved
     * against TWO deployment-controlled sources (in order); a path is
     * satisfied when it resolves to a non-`undefined`/non-`null`/non-empty
     * value in EITHER source:
     *   1. Deployment ENV block — `ENV.plugins[id]` (plugins) /
     *      `ENV.modules[id]` (modules). Set via env.json's top-level
     *      `plugins`/`modules` arrays.
     *   2. Server-secure block — `CORE.server.secure.plugins[id]` /
     *      `CORE.server.secure.modules[id]`. Set via env.json's
     *      `core.server.secure.plugins`/`modules` and never shipped to the
     *      client. The natural home for secret-adjacent values (API key
     *      bindings, proxy aliases referencing a secret).
     * Include.json defaults are NOT consulted — only deployment
     * configuration satisfies the gate. Booleans `false` and the number `0`
     * count as configured. Ignored in other selection modes. The plugin
     * author declares *what* is needed; the admin chooses *where* per
     * deployment based on sensitivity.
     */
    requiredConfig?: string[];
    [key: string]: any;
}

/**
 * The internal representation in the app, extends XOpatElementItem
 */
interface XOpatElementInternalRecord extends XOpatElementItem {
    /** Instantiated class reference */
    instance?: XOpatElementClass;
    loaded: boolean;
    error?: any;
    /** Optional CSS file to inject */
    styleSheet?: string;
}

/**
 * The viewer session configuration.
 */
interface XOpatSessionConfig {
    params?: Partial<XOpatSetup>;
    data?: DataSpecification[];
    background?: BackgroundItem[];
    visualizations?: VisualizationItem[];
    plugins?: Record<string, unknown>;
    /**
     * Named deployment to open this session under — an id the operator defined
     * in the env `deployments` map. Unknown or absent: the deployment default.
     */
    deployment?: string;
}

/**
 * The internal session configuration of the application.
 */
interface XOpatRuntimeConfig extends XOpatSessionConfig {
    error?: string;
    description?: string;
    details?: string;
    __fromLocalStorage?: boolean;
}
