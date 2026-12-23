const http = require("node:http");
const {URL} = require('url');
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const querystring = require('querystring');
const crypto = require('node:crypto');
const cluster = require('node:cluster');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const {
    SESSION_SHARED_KEYS, splitSession, serializeSessionHalf, mergeSessionWriteBack,
} = require('./session-writeback');
const i18n = require('../../src/libs/i18next.min');


const utils = require('./utils');
const { getCore, deploymentDefsOf } = require("../templates/javascript/core");
const {
    normalizeRequestedDeployment, resolveDeployment, listDeploymentProblems,
    selectBoundDeployment, bindSessionDeployment, listAuthContextConflicts,
} = require("../templates/javascript/deployments");
const { currentDeployment, runInDeployment } = require("./deployment-scope");
const { buildExampleEntries } = require("./examples");
const { loadPlugins } = require("../templates/javascript/plugins");
const { throwFatalErrorIf } = require("./error");


const constants = require("./constants");
const {rawReqToString, RawBodyTooLargeError, jsonForScript} = require("./utils");
const {
    verifyProxyAuth, verifyRpcAuth, csrfTokenMatches,
    proxyAliasAllowedForSession, checkProxyCredentialGate,
} = require("./auth");
const { XopatServerRuntime } = require("./server-runtime");
const { getServerLogging, setLoggingConfig } = require("./logging");
const { setServerConfigSnapshot } = require("./server-helpers");
const { getServerStorage, setStorageConfig } = require("./storage");
const { validateUpstreamUrl, SsrfBlockedError } = require("./ssrf-guard");
const compression = require("./compression");
const { createSocketServer } = require("./transport/socket-server");
const { createCoreSourceWatch } = require("./core-sources");


const PROJECT_PATH = "";

/**
 * JSON encoded for embedding inside an inline `<script>` block.
 *
 * `JSON.stringify` escapes quotes and backslashes but **not `<`**, so any value
 * containing `</script>` terminates the tag and everything after it is parsed as
 * HTML. For request-derived values (the POST body reflected into `initXOpat`)
 * that is a reflected XSS on the viewer's own origin, next to the CSRF token.
 * U+2028/U+2029 are escaped too: legal inside a JSON string, but literal line
 * terminators in JS source, so an unescaped one is a syntax error.
 *
 * Use this for EVERY interpolation into a `<script>` body — including values
 * that look operator-controlled today. `undefined` collapses to `null` so the
 * result is always valid JS (bare `JSON.stringify(undefined)` returns
 * `undefined`, not a string).
 */

function readStartupVersion(defaultVersion = "dev") {
    try {
        const pkgPath = path.join(constants._ABSPATH_NO_SLASH || constants.ABSPATH, "package.json");
        if (!fs.existsSync(pkgPath)) return defaultVersion;

        const pkg = JSON.parse(fs.readFileSync(pkgPath, { encoding: "utf8", flag: "r" }));
        return pkg.version || defaultVersion;
    } catch (e) {
        console.warn(`Failed to read package.json version, falling back to '${defaultVersion}':`, e.message);
        return defaultVersion;
    }
}

const STARTUP_VERSION = readStartupVersion();
const DEV_MODE = constants.SERVER.DEV_MODE === true;

/**
 * Dev mode only: is the core bundle about to be served older than its sources?
 *
 * The server does not build — the dev watcher does — so it can hand the browser
 * a `src/dist` that predates the UI bundle and module files it ships in the same
 * page. That fails at boot with an error that names a symptom
 * (`APPLICATION_CONTEXT.x is undefined`), never the cause. The page gets the
 * verdict so its boot-failure screen can say which it is.
 *
 * Lazily required and memoized: the build helpers are dev tooling that a
 * packaged release does not carry, and the check walks `src/`, which is not
 * something to repeat on every page load.
 * @return {string[]} one line per stale bundle; empty when current or unknowable
 */
const STALE_BUNDLE_MEMO_MS = 5000;
let staleBundleMemo = { at: 0, value: [] };
function devStaleBundles() {
    if (!DEV_MODE) return [];
    const now = Date.now();
    if (now - staleBundleMemo.at < STALE_BUNDLE_MEMO_MS) return staleBundleMemo.value;
    let value = [];
    try {
        const { inspectCoreBundle, describeStaleCoreBundle } = require("../utils/mixins/build-logic");
        const line = describeStaleCoreBundle(inspectCoreBundle());
        if (line) value = [line];
    } catch (e) {
        // No build tooling here (packaged build): nothing can be said, so say nothing.
    }
    staleBundleMemo = { at: now, value };
    return value;
}

/**
 * Are we one of several processes serving the same deployment?
 *
 * `cluster.isWorker` covers `cluster-index.js`. It does NOT cover the other
 * multi-process shapes (k8s replicas, PM2 fork mode, one container per
 * replica), which look single-process from inside while sharing a filesystem
 * and a load balancer — so an operator can assert it with
 * `XOPAT_SHARED_DEPLOYMENT=1` and get the same shared-state defaults.
 */
const IS_CLUSTERED = cluster.isWorker
    || ["1", "true", "yes", "on"].includes(String(process.env.XOPAT_SHARED_DEPLOYMENT || "").toLowerCase());
const CLUSTER_WORKER_LABEL = cluster.isWorker ? `worker ${cluster.worker.id}` : `pid ${process.pid}`;

/**
 * The logging broker, constructed BEFORE anything else that could log. Its
 * configuration (`core.server.logging`) is published as soon as the core config
 * is parsed (bootStorageConfig below) and re-published per request build, so a
 * boot-time record still lands — under defaults — rather than being lost.
 *
 * The console capture is installed in every mode, not just dev: it is what feeds
 * the ring buffer, and a production server with no queryable log surface is
 * exactly the gap this replaces.
 */
const LOGGING = getServerLogging({
    devMode: DEV_MODE,
    baseConsole: console,
    // Lazy: the storage broker does not exist yet, and the store sink is opt-in.
    getStorage: () => getServerStorage()?.storage || null,
});
LOGGING.installConsoleCapture(console, { source: "server" });
const logger = LOGGING.log("core");

if (DEV_MODE) {
    logger.info("[dev-mode] enabled");
}

// Process-level safety net, installed UNCONDITIONALLY. It used to be dev-only,
// which meant production was the single environment without one: an unhandled
// rejection there took the process down silently while the same bug in dev was a
// logged warning. Backwards.
process.on('unhandledRejection', error => {
    logger.error('[process] unhandledRejection', error);
});
process.on('uncaughtException', error => {
    // An unknown-state process must not keep answering requests — it would serve
    // wrong answers rather than fail. Stop accepting, then exit non-zero so the
    // supervisor (docker/systemd/cluster-index) restarts us.
    logger.error('[process] uncaughtException — shutting down', error);
    try { server.close(); } catch (_) { /* server may not exist yet */ }
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 1000).unref();
});

// constants.DEFAULT_CACHE_DIR rather than a path under the application root:
// in a packaged build that root is the read-only snapshot.
const CACHE_DIR = process.env.XOPAT_CACHE_DIR || constants.DEFAULT_CACHE_DIR;

/**
 * Publish `server.secure.storage` (and the public `server.logging` block) before
 * the storage broker is constructed —
 * driver options (file root, memory budget) are read once at construction, while
 * bindings and retention stay lazy. A parse failure here is not fatal: the
 * per-request core build reports it properly, and the broker falls back to its
 * defaults meanwhile.
 */
/**
 * Extra static roots an operator opted into (`core.server.staticRoots`).
 * Read once at boot, alongside the storage config, because the static handler
 * must not pay for a core build per asset request.
 */
let EXTRA_STATIC_ROOTS = [];

/**
 * Bulk-media serving (`core.server.media`). **Absent means the feature does not
 * exist** — no root is reachable through it, no response advertises
 * `Accept-Ranges`, and `staticRoots` behaviour is unchanged byte for byte.
 *
 * It is a separate allowlist from `staticRoots` rather than a flag on it,
 * because they are different powers. `staticRoots` says "this directory holds
 * client assets", which the handler answers with one buffered `readFile` and a
 * `200` — correct for a 40 kB bundle, useless for a 2 GB pyramid a client-side
 * decoder reads by byte range, and a memory hazard if you point it at one.
 * `media` says "stream this directory, honour `Range`", which is genuinely more
 * capability: long-lived open handles, concurrent partial reads, an
 * amplification lever a static asset directory does not have. A deployment that
 * wants one does not thereby want the other, so declaring one never implies the
 * other, and neither changes how the other's files are served.
 *
 * Development convenience only. In production, bulk media belongs behind a
 * reverse proxy — see `server/README.md` § *Serving static files*.
 */
let MEDIA_CONFIG = null;

/** Default ceiling on one ranged read. A decoder asks for tiles, not gigabytes. */
const MEDIA_DEFAULT_MAX_RANGE_BYTES = 32 * 1024 * 1024;
/** Default ceiling on simultaneously open media streams, process-wide. */
const MEDIA_DEFAULT_MAX_CONCURRENT_STREAMS = 32;

/**
 * Validate and freeze the operator's `core.server.media` block once at boot —
 * here rather than beside the handler, because `bootStorageConfig` below reads
 * the config long before the request path is ever entered.
 *
 * Roots are resolved lazily (`mediaRoots()`) for the same reason `staticRoots`
 * is: the handler must not pay for path work per request.
 */
function normalizeMediaConfig(media) {
    const exts = Array.isArray(media.extensions)
        ? media.extensions
            .filter(e => typeof e === "string" && e.trim())
            .map(e => (e.startsWith(".") ? e : `.${e}`).toLowerCase())
        : null;
    const num = (v, fallback, min) => {
        const n = Number(v);
        return Number.isFinite(n) && n >= min ? n : fallback;
    };
    return Object.freeze({
        roots: media.roots.filter(r => typeof r === "string" && r.trim()),
        // An empty array would mean "serve nothing", which is a configuration
        // mistake dressed as a policy — treat only a declared, non-empty list as
        // a restriction, and no list as "every extension inside the root".
        extensions: exts && exts.length ? Object.freeze(exts) : null,
        maxRangeBytes: num(media.maxRangeBytes, MEDIA_DEFAULT_MAX_RANGE_BYTES, 1),
        maxConcurrentStreams: num(media.maxConcurrentStreams, MEDIA_DEFAULT_MAX_CONCURRENT_STREAMS, 1),
    });
}

/**
 * Baseline security-header policy, `core.server.security`. Read once at boot.
 *
 * Defaults are the safe-but-non-breaking set: framing denied to other origins
 * unless the deployment is in cross-site embedding mode, HSTS on when we are
 * actually behind TLS, no CSP until the inline scripts are nonce'd.
 */
const SECURITY_HEADERS = {
    frameOptions: process.env.XOPAT_CROSS_SITE_COOKIES === 'true' ? null : 'SAMEORIGIN',
    /**
     * `security.frameAncestors` — the allowlist of pages permitted to frame the
     * viewer. This is the *only* correct way to allow more than one embedder:
     * `X-Frame-Options: ALLOW-FROM` is dead in every current browser, so the
     * legacy knob can only say "same origin" or "anyone".
     *
     * Emitted as an ENFORCED `Content-Security-Policy` header of its own, never
     * folded into `security.csp`. That block defaults to report-only (the inline
     * `initXOpat(...)` scripts are not nonce'd yet), and a report-only
     * frame-ancestors restricts nothing — an operator who wrote the allowlist
     * there and left the default got framing *wide open* the moment
     * `X-Frame-Options` was dropped for them. A directive that is absent from a
     * policy stays unrestricted, so a frame-ancestors-only policy is safe to
     * enforce on its own.
     */
    frameAncestors: null,        // string[] | null
    hstsMaxAge: 15552000,        // 180 days
    csp: null,
    cspReportOnly: true,
    corp: null,                  // Cross-Origin-Resource-Policy
};

/**
 * How this deployment behaves when it is loaded inside somebody else's page,
 * `core.server.security` as well. Framing is only the first of three walls; the
 * other two are cookies and storage, and an operator who clears one and not the
 * others gets a viewer that renders and then fails every call.
 *
 * - `crossSiteCookies` — `SameSite=None; Secure` on the session cookie. A `Lax`
 *   cookie is not sent from a cross-site frame at all, so without this the
 *   session silently never establishes and every CSRF-protected call 401s.
 * - `partitionedCookies` — CHIPS. `SameSite=None` alone is no longer enough:
 *   Safari blocks third-party cookies outright and Chrome's tracking protection
 *   is heading the same way. `Partitioned` keys the cookie by the *embedder's*
 *   top-level site, which is both what survives those policies and what a
 *   medical deployment actually wants (no session shared between embedders).
 * - `cookielessSessions` — the last resort, for a frame that gets no cookie
 *   jar at all: third-party cookies blocked, or a `sandbox` iframe without
 *   `allow-same-origin` (opaque origin, `document.cookie` throws). The session
 *   id is then handed to the framed document in its own HTML and echoed back in
 *   `X-XOPAT-Session`. That is bearer-shaped, but not weaker than the CSRF
 *   token already living next to it: a cross-origin attacker can neither read
 *   the framed document nor set a custom header on a forged navigation.
 */
const EMBEDDING = {
    crossSiteCookies: process.env.XOPAT_CROSS_SITE_COOKIES === 'true',
    partitionedCookies: true,
    cookielessSessions: false,
};

/**
 * `core.server.security.socketOrigins` — origins, beyond the request's own host,
 * whose pages may open a WebSocket to this server. Only needed when a reverse
 * proxy rewrites `Host` without setting `X-Forwarded-Host`, so the viewer's own
 * origin no longer matches what the server sees. See `socketOriginVerdict`.
 */
const SOCKET_ORIGINS = new Set();

/**
 * Sanitize one CSP source expression. The value reaches a response header, so
 * anything that could carry `;` (a new directive) or a newline (a new header)
 * is dropped rather than escaped — there is no legitimate source expression
 * that needs those characters.
 */
function normalizeFrameAncestors(value) {
    if (value === true) return ["*"];
    if (!value) return null;
    const list = Array.isArray(value) ? value : String(value).split(/[\s,]+/);
    const out = [];
    for (const raw of list) {
        if (typeof raw !== "string") continue;
        const token = raw.trim();
        if (!token || token.length > 253) continue;
        if (!/^(\*|'self'|'none'|[A-Za-z0-9.:/*\-_[\]]+)$/.test(token)) {
            logger.warn?.(`[security] ignoring malformed frameAncestors entry ${JSON.stringify(raw)}`);
            continue;
        }
        out.push(token);
    }
    return out.length ? out : null;
}

/**
 * Routes that expose the deployment's own shape — plugin defaults merged with
 * ENV, the raw `.d.ts` sources, the session-authoring form. Useful in
 * development, gratuitous disclosure in production. Dev mode enables them;
 * `core.server.exposeSchemeRoutes: true` is the explicit production opt-in.
 */
let EXPOSE_SCHEME_ROUTES = DEV_MODE;

/**
 * `core.server.staticMaxAge` — seconds a production browser may reuse an
 * UNVERSIONED asset (no `?v=`: dynamic `import()`s of element sub-modules,
 * fonts, logos, model weights) before revalidating against its ETag.
 *
 * These used to be `no-store`, so every page load re-downloaded them in full
 * and could not even get a 304 — over a distant link that was ~3.5 MB and a
 * dozen serial round trips per load. Dev mode keeps `no-cache` so edits are
 * never hidden. `0` means revalidate every time (`no-cache`).
 */
let STATIC_MAX_AGE = 3600;
/** Assets that are code: never reused across releases without revalidating. */
const UNVERSIONED_CODE_RE = /\.(?:m?js|cjs|css|json|wasm|html?)$/i;

/**
 * `core.server.secure.examples` — sessions this deployment publishes as
 * ready-to-open URLs in the startup banner. Server-only by construction (the
 * `server.secure` strip), printed unconditionally: a deployment that bothered to
 * declare what can be opened should say so in production too. See
 * `server/node/examples.js`.
 */
let PUBLISHED_EXAMPLES = {};

/** Fatal at boot — see the `bootStorageConfig` deployment block. */
let AUTH_CONTEXT_CONFLICTS = [];

/** `{deployments, defaultDeployment}` of the env, read at boot. See `resolveDeploymentId`. */
let DEPLOYMENT_DEFS = {};
/** Resolved deployment id for an (untrusted) requested name — cache keying only. */
const resolveDeploymentId = (requested) => resolveDeployment(DEPLOYMENT_DEFS, requested).id;

(function bootStorageConfig() {
    try {
        const core = getCore(constants.ABSPATH, PROJECT_PATH,
            fs.existsSync,
            p => fs.readFileSync(p, { encoding: 'utf8', flag: 'r' }),
            key => process.env[key],
            false,                       // keep server.secure inline; nothing is served from this copy
            { version: STARTUP_VERSION },
        );
        setStorageConfig(core?.CORE?.server?.secure?.storage || core?.CORE_SECURE?.storage || {});
        setLoggingConfig(core?.CORE?.server?.logging || {});
        compression.setCompressionConfig(core?.CORE?.server?.compression);
        const maxAge = Number(core?.CORE?.server?.staticMaxAge);
        if (Number.isFinite(maxAge) && maxAge >= 0) STATIC_MAX_AGE = Math.floor(maxAge);
        const roots = core?.CORE?.server?.staticRoots;
        if (Array.isArray(roots)) EXTRA_STATIC_ROOTS = roots.filter(r => typeof r === "string");

        const media = core?.CORE?.server?.media;
        if (media && typeof media === "object" && !Array.isArray(media)
            && Array.isArray(media.roots) && media.roots.some(r => typeof r === "string" && r.trim())) {
            MEDIA_CONFIG = normalizeMediaConfig(media);
        }

        const sec = core?.CORE?.server?.security;
        if (sec && typeof sec === "object") {
            if (Object.prototype.hasOwnProperty.call(sec, "frameAncestors")) {
                SECURITY_HEADERS.frameAncestors = normalizeFrameAncestors(sec.frameAncestors);
            }
            // `frameOptions: false` (or "") disables the header entirely — the
            // knob an embedding deployment needs.
            if (Object.prototype.hasOwnProperty.call(sec, "frameOptions")) {
                SECURITY_HEADERS.frameOptions = sec.frameOptions ? String(sec.frameOptions) : null;
            } else if (SECURITY_HEADERS.frameAncestors) {
                // An allowlist and `X-Frame-Options: SAMEORIGIN` are a
                // contradiction, and the browsers that honour both take the
                // *stricter* one — i.e. the allowlist would be silently dead.
                // Configuring the allowlist is the operator saying "let these
                // pages frame me", so the legacy header steps aside unless they
                // pinned it themselves.
                SECURITY_HEADERS.frameOptions = null;
            }
            if (Number.isFinite(Number(sec.hstsMaxAge))) {
                SECURITY_HEADERS.hstsMaxAge = Math.max(0, Number(sec.hstsMaxAge));
            }
            if (typeof sec.csp === "string" && sec.csp.trim()) SECURITY_HEADERS.csp = sec.csp.trim();
            if (sec.cspReportOnly === false) SECURITY_HEADERS.cspReportOnly = false;
            if (typeof sec.corp === "string" && sec.corp.trim()) SECURITY_HEADERS.corp = sec.corp.trim();

            // Cookie/storage side of embedding. `crossSiteCookies` defaults to
            // ON once an allowlist exists: a deployment that declares who may
            // frame it and then ships a `Lax` cookie is broken in a way that
            // only shows up as unexplained 401s at runtime.
            if (Object.prototype.hasOwnProperty.call(sec, "crossSiteCookies")) {
                EMBEDDING.crossSiteCookies = sec.crossSiteCookies === true;
            } else if (SECURITY_HEADERS.frameAncestors) {
                EMBEDDING.crossSiteCookies = true;
            }
            if (Object.prototype.hasOwnProperty.call(sec, "partitionedCookies")) {
                EMBEDDING.partitionedCookies = sec.partitionedCookies !== false;
            }
            if (Object.prototype.hasOwnProperty.call(sec, "cookielessSessions")) {
                EMBEDDING.cookielessSessions = sec.cookielessSessions === true;
            }
            for (const raw of Array.isArray(sec.socketOrigins) ? sec.socketOrigins : []) {
                try {
                    SOCKET_ORIGINS.add(new URL(String(raw)).origin);
                } catch (_) {
                    logger.warn?.(`[security] ignoring malformed socketOrigins entry ${JSON.stringify(raw)}`);
                }
            }
        }

        // A frame with no cookie jar is the common case now, not the exotic one,
        // so the fallback follows the embedding decision unless it was pinned.
        if (EMBEDDING.crossSiteCookies
            && !Object.prototype.hasOwnProperty.call(sec || {}, "cookielessSessions")) {
            EMBEDDING.cookielessSessions = true;
        }
        if (SECURITY_HEADERS.corp === null && SECURITY_HEADERS.frameAncestors) {
            // An embedder running under COEP: require-corp cannot load a frame
            // that does not opt in. Harmless otherwise — CORP only ever relaxes.
            SECURITY_HEADERS.corp = "cross-origin";
        }
        if (EMBEDDING.crossSiteCookies && !SECURITY_HEADERS.frameOptions && !SECURITY_HEADERS.frameAncestors) {
            logger.warn?.("[security] cross-site cookie mode with no framing restriction: any site may frame this "
                + "viewer. Set core.server.security.frameAncestors to the embedder origins.");
        }
        if (SECURITY_HEADERS.frameAncestors?.includes("*")) {
            logger.warn?.("[security] frameAncestors allows '*' — every site on the internet may frame this viewer.");
        }

        if (core?.CORE?.server?.exposeSchemeRoutes === true) EXPOSE_SCHEME_ROUTES = true;

        const examples = core?.CORE?.server?.secure?.examples || core?.CORE_SECURE?.examples;
        if (examples && typeof examples === "object") PUBLISHED_EXAMPLES = examples;

        // Named deployments: the set is read here only to key the production
        // core cache by the resolved id (dev re-reads the env every request and
        // never caches). Problems are reported once instead of per request.
        const defs = deploymentDefsOf(core);
        DEPLOYMENT_DEFS = {
            deployments: defs.deployments,
            defaultDeployment: defs.defaultDeployment,
        };
        // Validation needs the base `core.server` too (auth-context conflicts) —
        // the PRE-overlay one: `core.ENV` already carries the default
        // deployment, which would hide a deployment that inherits the base.
        const envForChecks = { core: { server: defs.baseServer || {} }, ...DEPLOYMENT_DEFS };
        for (const problem of listDeploymentProblems(envForChecks)) logger.error?.(`[deployments] ${problem}`);
        // A context id configured differently by two deployments hands one
        // deployment's login to another's verifier (login state is shared per
        // context id across the origin). `up:check` refuses it; so does boot.
        AUTH_CONTEXT_CONFLICTS = listAuthContextConflicts(envForChecks);
        const ids = Object.keys(DEPLOYMENT_DEFS.deployments || {});
        if (ids.length) logger.info?.(`[deployments] defined: ${ids.join(", ")}; default: ${core?.DEPLOYMENT?.id}`);
    } catch (e) {
        logger.warn?.('[storage] could not pre-read storage config; using defaults:', e?.message || e);
        setStorageConfig({});
    }
})();

if (AUTH_CONTEXT_CONFLICTS.length) {
    // Already logged as `[deployments]` problems above.
    logger.error?.("[deployments] refusing to start: conflicting auth contexts would share login state between deployments.");
    process.exit(1);
}

const { storage: SERVER_STORAGE, cache: SERVER_CACHE } = getServerStorage({ cacheDir: CACHE_DIR, logger });

// Server-side i18n, initialized after the cache broker exists — `getI18NData`
// reaches for the bake cache.
const language = constants.SERVER.LANGUAGE;
const languageServerConf = getI18NData(language);
languageServerConf.fallbackLng = 'en';
// Same reasoning as the client init (src/app.ts): these strings are DATA — plugin
// records, error texts — not markup. The one sink that renders them as HTML escapes
// at the sink (`escapeHtml` in loader.ts), so escaping here only means a dependency
// id with a quote arrives pre-mangled and then double-escaped.
languageServerConf.interpolation = { ...(languageServerConf.interpolation || {}), escapeValue: false };
i18n.init(languageServerConf);

// Browser sessions. These are not just CSRF holders any more: an unauthenticated
// caller's PRINCIPAL is `sess:<id>` (see server-runtime #principalOf), so this
// store backs per-browser isolation of anything owned anonymously — chat
// transcripts, BYOK keys. Unbounded retention would be both a memory leak and a
// security smell, hence the TTL + cap.
//
// It is a storage namespace rather than a bare Map so an operator can move it:
// bound to `memory` (the default) the semantics are exactly what they were, but
// binding it to `tiered` makes sessions shared across cluster workers — which
// today they are NOT, so a multi-worker deployment loses sessions at random.
// `sensitivity: "secret"` is what stops that binding being made carelessly:
// sessions carry OIDC refresh tokens, so persisting them is an explicit
// operator decision (`allowPersistentSecrets`), never an accident.
const SESSION_TTL_MS = Math.max(60, Number(process.env.XOPAT_SESSION_TTL_SEC) || 24 * 60 * 60) * 1000;
const SESSION_MAX_ENTRIES = Math.max(100, Number(process.env.XOPAT_SESSION_MAX) || 50_000);
/** Notified with a session id whenever one is dropped, so owners can purge derived state. */
const sessionEvictionListeners = new Set();

function onSessionEvicted(listener) {
    // Eviction has no request, so the owner's deployment is the one it subscribed from.
    const deployment = currentDeployment();
    const bound = (id) => runInDeployment(deployment, () => listener(id));
    sessionEvictionListeners.add(bound);
    return () => sessionEvictionListeners.delete(bound);
}

function notifySessionEvicted(id) {
    for (const listener of sessionEvictionListeners) {
        try { listener(id); } catch (e) { logger.warn?.('[session] eviction listener failed', e); }
    }
}

/**
 * A session is stored in TWO namespaces, and the split is the whole point.
 *
 * The identity half — id, CSRF token, timestamps — is what every request needs
 * in order to be *recognised*. It carries no credential worth protecting (the
 * CSRF token is meaningless without the cookie that names it), so it can live
 * on a shared driver. Under `cluster-index.js` it MUST: with the single
 * combined store, worker A minted a session that worker B could not see, so
 * roughly (N-1)/N of authenticated requests answered 401 RPC_NO_SESSION or 403
 * RPC_BAD_CSRF, the client re-minted onto a third worker, and the deployment
 * sat in permanent thrash.
 *
 * The secure half — everything a module hangs off the session
 * (`__oidcServer.pending` PKCE verifiers, `__saml.sessions`) — keeps
 * `sensitivity: "secret"` and stays memory-only. Sharing it means writing OIDC
 * refresh tokens to disk, which is an operator decision
 * (`allowPersistentSecrets`), not a default. See the cluster warning below for
 * what that costs and how to opt in.
 *
 * Splitting by a FIXED key list rather than a heuristic is deliberate: an
 * unknown key lands in the secure half, so a module that starts stashing
 * something new never silently gains persistence.
 *
 * The split + change detection live in `session-writeback.js` so the "a snapshot
 * must not alias the live session" invariant can be unit-tested — getting it wrong
 * silently discards every in-place session mutation, and nothing else notices.
 */

/**
 * Identity half. `tiered` by default *only* when clustered, so a single-process
 * deployment behaves exactly as before (memory, nothing on disk) while a
 * clustered one is correct without the operator having to discover why sessions
 * were evaporating. `defaultBindings` is precedence 4 in `storage/policy.js`, so
 * an explicit `bindings` entry still wins.
 */
const sessionStore = SERVER_STORAGE.kv("core", "sessions", {
    ttlMs: SESSION_TTL_MS,
    maxEntries: SESSION_MAX_ENTRIES,
    sensitivity: "normal",
    defaultBindings: IS_CLUSTERED ? ["tiered"] : ["memory"],
    // Store-initiated removals only (TTL expiry, LRU eviction). Explicit drops
    // notify from `dropSession`, so `sess:`-scoped state (chat transcripts, BYOK
    // keys) is purged exactly once whichever path removed the session.
    onEvict: (id) => notifySessionEvicted(id),
});

/** Secure half: module-attached credentials. Never shared without consent. */
const sessionSecureStore = SERVER_STORAGE.kv("core", "sessions-secure", {
    ttlMs: SESSION_TTL_MS,
    maxEntries: SESSION_MAX_ENTRIES,
    sensitivity: "secret",
    defaultBindings: ["memory"],
});

if (IS_CLUSTERED && !sessionStore.driver?.shared) {
    logger.warn(
        `[session] running clustered (${CLUSTER_WORKER_LABEL}) but the session namespace is bound to ` +
        `the non-shared driver '${sessionStore.driver?.id}'. Sessions minted on one worker will not be ` +
        `visible on the others and authenticated requests will fail at random. Bind ` +
        `core.server.secure.storage.bindings.core["kv:sessions"] to ["tiered"] (or another shared driver).`
    );
}
if (IS_CLUSTERED && !sessionSecureStore.driver?.shared) {
    logger.info(
        `[session] module-attached session state (OIDC pending/PKCE, SAML assertions) is worker-local ` +
        `in cluster mode. Interactive login redirects therefore need the /login and the callback request ` +
        `to reach the same worker. To share it instead, set ` +
        `core.server.secure.storage.allowPersistentSecrets = true and bind ` +
        `bindings.core["kv:sessions-secure"] to ["tiered"] — that writes refresh tokens to disk, so ` +
        `restrict the storage root and have an at-rest encryption story first.`
    );
}

async function dropSession(id) {
    const [removedShared] = await Promise.all([
        sessionStore.delete(id),
        sessionSecureStore.delete(id).catch(e => logger.warn?.('[session] secure delete failed', e?.message || e)),
    ]);
    if (removedShared) notifySessionEvicted(id);
}

const serverRuntime = new XopatServerRuntime({
    root: constants._ABSPATH_NO_SLASH || constants.ABSPATH,
    cacheDir: CACHE_DIR,
    auth: { verifyRpcAuth },
    logger,
    devMode: DEV_MODE,
    logging: LOGGING,
    version: STARTUP_VERSION,
    startedAt: new Date(),
});

function parseCookies(cookieHeader) {
    const cookies = {};
    if (!cookieHeader) return cookies;
    cookieHeader.split(';').forEach(pair => {
        const [name, ...rest] = pair.split('=');
        cookies[name.trim()] = decodeURIComponent(rest.join('=') || '');
    });
    return cookies;
}

// Idle-refresh writes are rate-limited: without this, a store bound to a durable
// driver would take one write per request just to move `lastSeenAt`.
const SESSION_TOUCH_INTERVAL_MS = Math.max(1000, Math.floor(SESSION_TTL_MS / 10));

/**
 * Persist a session at the end of the request that touched it.
 *
 * Modules mutate the session object in place (`session.__oidcServer.pending`,
 * `session.__saml.sessions` — see `src/AUTH.md`), which works for free only while
 * the store hands back a live reference. Comparing a snapshot taken at resolve
 * time against the object at response end makes that pattern correct for ANY
 * driver, so the namespace stays re-bindable without every auth module changing.
 *
 * `lastSeenAt` is excluded from the change comparison and refreshed on its own
 * schedule, so an idle poll does not rewrite the record on every request.
 */
/**
 * Apply this request's changes on top of whatever is stored NOW, rather than
 * overwriting the record with the copy we resolved at request start.
 *
 * The old code did a whole-object `set`, so two concurrent requests on one
 * session were last-writer-wins over the ENTIRE session: a request that only
 * bumped `lastSeenAt` would silently erase a concurrent login's
 * `__oidcServer.pending`. Diffing against the resolve-time snapshot and
 * replaying only the keys this request actually touched makes concurrent writes
 * to *different* keys both survive, which is the case that was really biting.
 *
 * It is still not a CAS — two requests writing the SAME key race, and the
 * driver has no compare-and-set to offer. That residue is acceptable; the
 * cross-key clobber was not.
 */
function scheduleSessionWriteBack(res, session) {
    if (!res || res.__xoSessionWriteBack) return;
    res.__xoSessionWriteBack = true;

    // Serialized AT RESOLVE, before any handler can touch the session. This is the
    // whole correctness condition of the write-back: hold the state as it was, not a
    // window onto the state as it will be.
    //
    // Getting this wrong silently discarded every in-place session mutation once the
    // owning top-level key existed — a newly ADDED key still differed and so still
    // persisted, which is why it looked like "works the first time, never again":
    // module state survived its creating request and no later one.
    const atResolve = splitSession(session);
    const sharedAtResolve = serializeSessionHalf(atResolve.shared);
    const secureAtResolve = serializeSessionHalf(atResolve.secure);
    const seenAtResolve = session.lastSeenAt || 0;

    res.on('finish', () => {
        const now = splitSession(session);

        // `lastSeenAt` moves on every request; comparing it would make every
        // request a write. It is refreshed on its own rate-limited schedule.
        const sharedSnapshot = { ...sharedAtResolve, lastSeenAt: JSON.stringify(now.shared.lastSeenAt) };
        const touchDue = (now.shared.lastSeenAt || 0) - seenAtResolve >= SESSION_TOUCH_INTERVAL_MS;
        if (touchDue) delete sharedSnapshot.lastSeenAt;

        Promise.all([
            mergeSessionWriteBack(sessionStore, session.id, sharedSnapshot, now.shared),
            mergeSessionWriteBack(sessionSecureStore, session.id, secureAtResolve, now.secure),
        ]).catch(e => logger.warn?.('[session] write-back failed', e?.message || e));
    });
}

/** Session ids are `crypto.randomUUID()`; anything else never indexes the store. */
const SESSION_ID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

async function getSession(req, res) {
    const cookies = parseCookies(req.headers.cookie);
    let id = cookies['xopat_session'];

    // Cookieless fallback for framed deployments (see EMBEDDING). The id was
    // handed to the framed document in its own HTML and comes back in a custom
    // header, which a cross-origin page can neither read nor forge onto a
    // navigation. Cookie wins when both are present: the header must not let a
    // caller switch sessions mid-flight on a deployment where cookies work.
    if (!id && EMBEDDING.cookielessSessions) {
        const header = req.headers['x-xopat-session'];
        if (typeof header === 'string' && SESSION_ID_PATTERN.test(header)) id = header;
    }
    if (!id) return null;

    // The identity half decides whether the session exists at all; the secure
    // half is best-effort, because in cluster mode it may live on a different
    // worker. A recognised session with no module state beats no session.
    const shared = await sessionStore.get(id);
    if (!shared) return null;
    const secure = await sessionSecureStore.get(id) || {};
    const session = { ...secure, ...shared };

    if (Date.now() - (session.lastSeenAt || session.createdAt) > SESSION_TTL_MS) {
        await dropSession(id);
        return null;
    }
    // Registered BEFORE `lastSeenAt` moves, so the snapshot records when this
    // session was last actually written — that is what rate-limits idle writes.
    scheduleSessionWriteBack(res, session);
    const lastSeen = session.lastSeenAt || session.createdAt || 0;
    session.lastSeenAt = Date.now();
    // Recency touch, so an active session is never the next evicted.
    //
    // Gated on the same interval as the write-back, and deliberately NOT
    // awaited into the request. On a durable binding this was a full
    // read-modify-write + rename per request — the highest-frequency rename in
    // the server — and on Windows a rename loses to any process momentarily
    // holding the file (sync client, AV, sibling worker), so a best-effort
    // recency refresh was 500-ing requests that had already succeeded.
    //
    // Dropping one is free: `mergeSessionWriteBack` rewrites the record (and
    // with it `expiresAt`) whenever `lastSeenAt` is due, so the durable TTL is
    // still refreshed ~10x per TTL window. This remains as the backup for the
    // aborted connection where `res` never emits 'finish'.
    // The front tier needs no touch at all — `get` above already refreshed its
    // idle TTL and LRU recency.
    if (Date.now() - lastSeen >= SESSION_TOUCH_INTERVAL_MS) {
        sessionStore.touch(id).catch(e => logger.debug?.('[session] touch failed', e?.message || e));
    }
    sessionSecureStore.touch(id).catch(() => {});
    return session;
}

async function createSession(res, { isSecureRequest = false } = {}) {
    const id = crypto.randomUUID();
    const csrfToken = crypto.randomBytes(16).toString('hex');

    const session = {
        id,
        csrfToken,
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
        // Which `/proxy/<alias>` targets this session may reach. 'ALL' is the
        // unrestricted default — a fresh session is anonymous, so narrowing here
        // would break every deployment that never logs anyone in. An auth module
        // narrows it on a completed login with
        // `XOPAT_SERVER.setSessionAllowedProxies(session, [...])`; enforcement is
        // in responseProxy via proxyAliasAllowedForSession (server/node/auth.js).
        allowedProxies: 'ALL'
    };

    // The store enforces the TTL and the entry cap itself, on the shared sweeper.
    // It used to be done inline here, and since any cookieless GET mints a
    // session that was O(n) work per anonymous request — O(n²) under a flood —
    // while the LRU eviction it triggered fired the listeners that purge
    // `sess:`-scoped state. A flood could therefore destroy every other
    // anonymous user's data.
    // Identity half only: a fresh session has no module state to store, and
    // writing an empty record to the secure namespace would just be garbage the
    // sweeper has to reclaim.
    await sessionStore.set(id, splitSession(session).shared);

    const isCrossSiteCookieMode = EMBEDDING.crossSiteCookies;

    const cookieParts = [
        `xopat_session=${encodeURIComponent(id)}`,
        'Path=/',
        'HttpOnly',
        isCrossSiteCookieMode ? 'SameSite=None' : 'SameSite=Lax'
    ];

    // SameSite=None is rejected by browsers unless Secure is also present.
    // In Colab/proxy mode this must be enabled even if NODE_ENV !== 'production'.
    //
    // `x-forwarded-proto: https` is the third trigger: a TLS-terminating proxy
    // with NODE_ENV unset used to ship the session cookie without Secure, i.e.
    // recoverable by any attacker who can force one plain-HTTP request. Adding
    // the flag when we can SEE we are on TLS is purely additive — a deployment
    // that genuinely serves plain HTTP never sets that header, so nothing that
    // works today stops working.
    if (process.env.NODE_ENV === 'production' || isCrossSiteCookieMode || isSecureRequest) {
        cookieParts.push('Secure');
    }

    // CHIPS. `SameSite=None` is necessary but no longer sufficient: Safari
    // blocks third-party cookies outright and Chrome's tracking protection is
    // converging on the same. `Partitioned` gives the frame a cookie jar keyed
    // by the embedder's top-level site — it survives those policies, and it is
    // the semantics a medical deployment wants anyway (one embedder's session is
    // not another's). The attribute is only legal alongside Secure, which the
    // branch above has already guaranteed in this mode.
    if (isCrossSiteCookieMode && EMBEDDING.partitionedCookies) {
        cookieParts.push('Partitioned');
    }
    const cookie = cookieParts.join('; ');

    // Preserve other Set-Cookie headers if any
    const existing = res.getHeader('Set-Cookie');
    if (existing) {
        res.setHeader('Set-Cookie', Array.isArray(existing) ? existing.concat(cookie) : [existing, cookie]);
    } else {
        res.setHeader('Set-Cookie', cookie);
    }

    scheduleSessionWriteBack(res, session);
    return session;
}

/**
 * Locales this deployment actually ships, read once from disk.
 *
 * `?lang=` reaches two production caches as part of their key. Unvalidated, a
 * caller could mint an unbounded number of distinct keys — and each entry of the
 * core cache is a full CORE+PLUGINS+MODULES scan, so that was a cheap way to
 * exhaust server memory. Anything not on disk collapses to `null` (server
 * default), which is also what the loader would have fallen back to anyway.
 */
const AVAILABLE_LOCALES = (() => {
    try {
        const dir = path.join(constants._ABSPATH_NO_SLASH || constants.ABSPATH, "src", "locales");
        return new Set(fs.readdirSync(dir)
            .filter(f => f.endsWith(".json"))
            .map(f => f.slice(0, -".json".length)));
    } catch (e) {
        console.warn("Failed to enumerate src/locales; language selection disabled:", e?.message || e);
        return new Set(["en"]);
    }
})();

function normalizeLanguage(raw) {
    if (!raw) return null;
    const value = String(raw);
    return AVAILABLE_LOCALES.has(value) ? value : null;
}

// Production core cache. The scan output (CORE + PLUGINS + MODULES)
// depends solely on disk, ENV and the requested language, yet every request
// re-parsed config.json and synchronously re-walked all plugins/modules
// directories — blocking the event loop and queueing concurrent requests
// behind it. Keyed by (serverOnly, withPlugins, language); invalidated only
// by process restart, which matches production semantics ("baked"). Every other
// deployment uses `_devCoreCache` below, so include.json hot-editing keeps working.
//
// Bounded even though `normalizeLanguage` already caps the key space: each entry
// is large, and a bound plus `stats()` visibility is what keeps a future key
// change from silently becoming a leak again.
const _productionCoreCache = SERVER_CACHE.create({
    name: "core:production-core",
    // modes × languages × named deployments (keyed by resolved id, so bounded
    // by the env, never by request input).
    maxEntries: 128,
});

/**
 * The same memo for deployments without `client.production`, dropped as soon as
 * a source file changes (see ./core-sources.js). Rebuilding per request froze the
 * event loop for the whole scan, on every RPC and before its auth gate.
 */
const _devCoreCache = SERVER_CACHE.create({ name: "core:dev-core", maxEntries: 128 });

const coreSources = createCoreSourceWatch({
    absPath: constants.ABSPATH,
    envPath: process.env.XOPAT_ENV,
    onChange: () => _devCoreCache.clear(),
});

/**
 * Await before building the core of a PAGE, so "edit, reload" always serves the
 * edit. Other requests take the cached core and check in the background instead.
 * Skipped where only production cores exist: those are restart-to-invalidate.
 */
async function refreshCoreSources() {
    if (_productionCoreCache.size > 0 && _devCoreCache.size === 0) return;
    await coreSources.check();
}

/**
 * Request-facing view over a cached core. Writes shadow the cached master via
 * the prototype chain; `CORE` is deep-cloned because request handlers mutate
 * it, and printers track `_coreBundleEmitted` per page render. PLUGINS/MODULES
 * stay shared — request handlers treat them as read-only.
 */
function _perRequestCoreView(master, requestedDeployment) {
    const view = Object.create(master);
    view._coreBundleEmitted = false;
    view.CORE = JSON.parse(JSON.stringify(master.CORE));
    // The cache is keyed by the RESOLVED deployment, so several requested names
    // (an unknown one, none at all) share an entry. Re-stamp the echo for this
    // request — the client's mismatch re-POST loop guard reads it.
    const served = view.CORE.deployment;
    if (served) {
        served.requested = requestedDeployment || null;
        served.fellBack = !!requestedDeployment && requestedDeployment !== served.id;
        view.DEPLOYMENT = served;
    }
    return view;
}

/**
 * The named deployment a request asks for (`server/templates/javascript/deployments.js`).
 * Untrusted and only a name: the resolver accepts ids the operator defined and
 * falls back otherwise. Page loads name it in the session (passed explicitly by
 * `responseViewer`) or `?deployment=`; requests the viewer itself issues (RPC,
 * proxy) carry `X-XOPAT-Deployment`, stamped by HttpClient.
 */
function requestedDeploymentOf(req, url) {
    const header = req.headers['x-xopat-deployment'];
    if (typeof header === "string" && header) return header;
    const param = url?.searchParams?.get('deployment');
    return param || null;
}

/**
 * The deployment a viewer-issued request (RPC, proxy, module route) may run in,
 * judged against the deployments its session entered by a page load. Writes a
 * 403 and returns `null` when the request names one the session never entered —
 * a header must not lend one deployment's caller another deployment's roles,
 * elements, proxies or secure config. Otherwise returns the name to build the
 * core with (see `selectBoundDeployment`).
 */
function boundDeploymentOrRefuse(req, res, urlObj, session) {
    const choice = selectBoundDeployment(DEPLOYMENT_DEFS, requestedDeploymentOf(req, urlObj), session?.deployments);
    if (choice.ok) return { requested: choice.requested };
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
        error: "This session has not opened the requested deployment. Reload the viewer for that deployment.",
        code: "DEPLOYMENT_NOT_BOUND",
    }));
    return null;
}

/**
 * Bind the session to the deployment whose page is being served, and persist it
 * before the page goes out — the page's first RPC must already see it, and the
 * deferred write-back only lands after `finish`.
 */
async function bindViewerDeployment(session, core) {
    const id = core?.DEPLOYMENT?.id || core?.CORE?.deployment?.id;
    if (!session || !id || !bindSessionDeployment(session, id)) return;
    const stored = (await sessionStore.get(session.id)) || {};
    await sessionStore.set(session.id, { ...stored, deployments: session.deployments });
}

const initViewerCoreAndPlugins = (req, res, serverOnly=false, withPlugins=!serverOnly, requestedDeployment=undefined) => {
    //const locale = $_GET["lang"] ?? ($parsedParams->params->locale ?? "en");
    let raw = req.url || "/";
    if (raw.startsWith("//")) raw = "/" + raw.replace(/^\/+/, ""); // prevent accidental issues with double slashes
    // use 'http', we don't care about the protocol
    let url = null;
    try { url = new URL(raw, `http://${req.headers.host}`); } catch (_) { /* malformed host: no params */ }

    let language = null;
    if (!serverOnly && url) {
        // TODO: support req.headers['accept-language'] - somma separated list, setup.locale should support multiple fallbacks
        language = normalizeLanguage(url.searchParams.get('lang'));
    }

    const requested = normalizeRequestedDeployment(requestedDeployment ?? requestedDeploymentOf(req, url));
    // Resolve the name against the env before keying the cache: an unknown name
    // must share the default's entry, or arbitrary names grow it.
    const deploymentId = resolveDeploymentId(requested);

    const cacheKey = `${serverOnly ? "s" : "c"}:${withPlugins ? "p" : "-"}:${language || ""}:${deploymentId}`;
    const cached = _productionCoreCache.get(cacheKey);
    if (cached) return _perRequestCoreView(cached, requested);
    const cachedDev = _devCoreCache.get(cacheKey);
    if (cachedDev) {
        coreSources.touch();
        return _perRequestCoreView(cachedDev, requested);
    }

    const core = getCore(constants.ABSPATH, PROJECT_PATH,
        fs.existsSync,
        path => fs.readFileSync(path, { encoding: 'utf8', flag: 'r' }),
        key => process.env[key],
        !serverOnly, // secure only when not on server
        { version: STARTUP_VERSION, deployment: requested }
    );

    if (throwFatalErrorIf(core, res, core.exception, "Failed to parse the CORE initialization!", core.exception)) return null;
    core.CORE.server.name = "node";
    core.CORE.server.supportsPost = true;
    core.CORE.server.devMode = DEV_MODE;
    // Re-publish on every core build so a logging config edit applies without a
    // process restart (levels are resolved lazily against this snapshot).
    setLoggingConfig(core.CORE.server.logging || {});

    if (language) core.CORE.setup.locale = language;

    if (withPlugins) {
        loadPlugins(core, fs.existsSync, path => fs.readFileSync(path, { encoding: 'utf8', flag: 'r' }), i18n);
        if (throwFatalErrorIf(core, res, core.exception, "Failed to parse the MODULES or PLUGINS initialization!", core.exception)) return null;
        // PLUGINS/MODULES now say what this deployment enables — an empty map
        // means "none", which is what the runtime's enablement gate must know.
        core.ELEMENTS_LOADED = true;
        // Publish the composed (author ⊕ deployer) config so module state that is
        // built lazily — outside any request — can read its own block without a
        // ctx (XOPAT_SERVER.getStaticModuleConfig). Published after loadPlugins,
        // which is what stashes the author tier.
        setServerConfigSnapshot(core);
    }

    const cache = core.CORE?.client?.production === true ? _productionCoreCache : _devCoreCache;
    cache.set(cacheKey, core);
    return _perRequestCoreView(core, requested);
}

function normalizeSchemePluginRecords(plugins) {
    const result = {};
    const manifestKeys = new Set([
        'id', 'name', 'author', 'version', 'description', 'icon',
        'includes', 'modules', 'requires', 'permaLoad', 'enabled',
        'loaded', 'error', 'directory', 'path', 'styleSheet',
        'requiredConfig'
    ]);

    for (const [id, plugin] of Object.entries(plugins || {})) {
        if (!plugin || typeof plugin !== "object") {
            continue;
        }

        const meta = {};
        for (const key of [
            'id', 'name', 'author', 'version', 'description', 'icon',
            'modules', 'requires', 'permaLoad', 'enabled', 'loaded',
            'directory', 'requiredConfig'
        ]) {
            if (Object.prototype.hasOwnProperty.call(plugin, key)) {
                meta[key] = plugin[key];
            }
        }

        const defaults = {};
        for (const [key, value] of Object.entries(plugin)) {
            if (!manifestKeys.has(key)) {
                defaults[key] = value;
            }
        }

        result[id] = {
            meta,
            defaults
        };
    }

    return result;
}

// Production memo of the fully-baked i18n payload per requested language.
// The bake reads the core locale + every element locale from disk; doing that
// on every page render is wasted work when production semantics are
// restart-to-invalidate anyway (same as _productionCoreCache). Dev never
// caches, so locale files stay hot-editable.
// Created on first use: `getI18NData` runs once during module load (before this
// declaration is reached), so a plain `const` here would be a temporal-dead-zone
// crash the moment the production guard below stops short-circuiting.
let _i18nBakeCacheRef = null;
function _i18nBakeCache() {
    // languages × named deployments; both bounded by the env.
    return _i18nBakeCacheRef ??= SERVER_CACHE.create({ name: "core:i18n-bake", maxEntries: 128 });
}

function getI18NData(language, core = undefined) {
    const production = !!core?.CORE?.client?.production;
    // Per deployment: the baked element bundles are that deployment's elements.
    const bakeKey = `${core?.DEPLOYMENT?.id || core?.CORE?.deployment?.id || "base"}:${language}`;
    if (production && _i18nBakeCache().has(bakeKey)) return _i18nBakeCache().get(bakeKey);

    const localeFile = `${constants.ABSPATH}/src/locales/${language}.json`;
    if (!fs.existsSync(localeFile)) {
        console.error("File with locales for language does not exist, defaulting to 'en'!", language, localeFile);
        language = 'en';
    }
    const data = fs.readFileSync(localeFile, {encoding: 'utf8', flag: 'r'});
    const resources = {
        [language]: JSON.parse(data),
    };

    // Production: bake module/plugin locale bundles into the page. The client's
    // loadLocale() short-circuits on hasResourceBundle(locale, id), so shipping
    // resources[lang][elementId] here removes one boot-time fetch per element
    // (shape-equivalent to addResourceBundle(locale, id, json)). Dev keeps the
    // runtime fetches so locale files stay hot-editable.
    if (core?.CORE?.client?.production) {
        const bakeElementLocales = (records, folder, lang) => {
            resources[lang] = resources[lang] || {};
            const target = resources[lang];
            for (const [id, record] of Object.entries(records || {})) {
                const dir = record && record["directory"];
                if (!dir) continue;
                const file = `${constants.ABSPATH}/${folder}/${dir}/locales/${lang}.json`;
                try {
                    if (!fs.existsSync(file)) continue;
                    if (target[id] !== undefined) {
                        logger.warn(`i18n bake: namespace collision for '${id}' (${lang}) - skipped.`);
                        continue;
                    }
                    target[id] = JSON.parse(fs.readFileSync(file, {encoding: 'utf8', flag: 'r'}));
                } catch (e) {
                    logger.warn(`i18n bake: cannot read locale of '${id}' (${lang}):`, e);
                }
            }
        };
        bakeElementLocales(core.MODULES, "modules", language);
        bakeElementLocales(core.PLUGINS, "plugins", language);
        if (language !== "en") {
            // English fallback bundles: i18next falls back per-namespace via
            // fallbackLng, which only works when the en bundle is registered.
            bakeElementLocales(core.MODULES, "modules", "en");
            bakeElementLocales(core.PLUGINS, "plugins", "en");
        }
    }

    const result = {
        resources,
        lng: language,
    };
    if (production) _i18nBakeCache().set(bakeKey, result);
    return result;
}

// Production-only registry of scripting `.d.ts` declaration files, inlined into
// the served page as `window.XOPAT_BAKED_DTS` so the client's fetchDtsCached
// (src/classes/scripting/dts-fetch.ts) resolves them without a network
// round-trip. Purely convention-based — no API introspection: core
// `src/classes/scripting/*.scripts.d.ts`, plus per scanned element
// `<dir>/scripting/*.d.ts` and `<dir>/*.scripts.d.ts` (the layouts documented
// in src/classes/scripting/README.md). Keys are app-relative paths — exactly
// what a client URL is after stripping APPLICATION_CONTEXT.url. Anything at a
// custom path just misses the registry and falls back to the cached fetch.
// Computed once per process and named deployment (each enables its own
// elements); restart to invalidate (like _productionCoreCache).
const DTS_BAKE_MAX_BYTES = 256 * 1024;
const _dtsRegistryCache = new Map();

function getBakedDtsRegistry(core) {
    if (!core?.CORE?.client?.production) return null;
    const deploymentId = core?.DEPLOYMENT?.id || core?.CORE?.deployment?.id || "base";
    if (_dtsRegistryCache.has(deploymentId)) return _dtsRegistryCache.get(deploymentId);

    const registry = {};
    const addFile = (absPath, relPath) => {
        try {
            const stat = fs.statSync(absPath);
            if (!stat.isFile()) return;
            if (stat.size > DTS_BAKE_MAX_BYTES) {
                logger.warn(`dts bake: '${relPath}' exceeds ${DTS_BAKE_MAX_BYTES} bytes - skipped.`);
                return;
            }
            registry[relPath] = fs.readFileSync(absPath, {encoding: 'utf8', flag: 'r'});
        } catch (e) {
            logger.warn(`dts bake: cannot read '${relPath}':`, e);
        }
    };
    const listDir = (absDir) => {
        try { return fs.readdirSync(absDir); } catch (_) { return []; }
    };

    const coreDir = `${constants.ABSPATH}/src/classes/scripting`;
    for (const name of listDir(coreDir)) {
        if (name.endsWith(".scripts.d.ts")) addFile(`${coreDir}/${name}`, `src/classes/scripting/${name}`);
    }

    const bakeElementDts = (records, folder) => {
        for (const record of Object.values(records || {})) {
            const dir = record && record["directory"];
            if (!dir) continue;
            const base = `${constants.ABSPATH}/${folder}/${dir}`;
            for (const name of listDir(`${base}/scripting`)) {
                if (name.endsWith(".d.ts")) addFile(`${base}/scripting/${name}`, `${folder}/${dir}/scripting/${name}`);
            }
            for (const name of listDir(base)) {
                if (name.endsWith(".scripts.d.ts")) addFile(`${base}/${name}`, `${folder}/${dir}/${name}`);
            }
        }
    };
    bakeElementDts(core.MODULES, "modules");
    bakeElementDts(core.PLUGINS, "plugins");

    _dtsRegistryCache.set(deploymentId, registry);
    return registry;
}

/**
 * Directories (repo-root-relative) whose contents may be served as static files.
 *
 * Before this list existed the rule was "any path ending in `.xx`–`.xxxxx` that
 * exists on disk", i.e. the entire repository root — which served
 * `env/env.json` (the deployment config, `core.server.secure` and all), the
 * storage root under `server/.cache/`, `package.json`, and every `.server-dist`
 * bundle, all unauthenticated. The `delete CORE.server.secure` strip protects
 * the rendered page; it never protected the raw file.
 *
 * These four cover everything the client actually loads (`core.js` derives
 * PROJECT_SOURCES/UI_SOURCES/MODULES_FOLDER/PLUGINS_FOLDER from exactly them),
 * plus `server/static` for the scheme helper. A deployment that serves assets
 * from somewhere else (custom `setup.branding` icons, say) adds it with
 * `core.server.staticRoots: ["my-assets"]` rather than reopening the root.
 */
const DEFAULT_STATIC_ROOTS = Object.freeze([
    "src", "ui", "modules", "plugins",
    "server/static",        // scheme.js and friends
    "docs/assets",          // server/templates/index.html references the banner
]);

/** Case-insensitive on win32, where the filesystem is. */
const _samePathCase = (s) => (process.platform === "win32" ? s.toLowerCase() : s);

function pathIsInside(candidate, parent) {
    const c = _samePathCase(candidate);
    const p = _samePathCase(parent);
    return c === p || c.startsWith(p + path.sep);
}

let _staticRootsCache = null;
function staticRoots() {
    if (_staticRootsCache) return _staticRootsCache;
    const root = constants._ABSPATH_NO_SLASH || constants.ABSPATH;
    const extra = Array.isArray(EXTRA_STATIC_ROOTS) ? EXTRA_STATIC_ROOTS : [];
    const seen = new Set();
    const out = [];
    for (const rel of [...DEFAULT_STATIC_ROOTS, ...extra]) {
        if (typeof rel !== "string" || !rel.trim()) continue;
        const abs = path.resolve(root, rel.replace(/[\\/]+/g, path.sep));
        // An operator-configured root that escapes the repo is a configuration
        // bug, not a feature — refuse it loudly instead of honouring it.
        if (!pathIsInside(abs, root)) {
            logger.warn(`[static] ignoring staticRoots entry '${rel}': resolves outside the application root.`);
            continue;
        }
        const key = _samePathCase(abs);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(abs);
    }
    _staticRootsCache = out;
    return out;
}

let _mediaRootsCache = null;
/**
 * Media roots, resolved through exactly the containment rule `staticRoots()`
 * uses: under the application root or refused loudly. A root that escapes is a
 * configuration bug, and honouring it would turn an ENV typo into a filesystem
 * read primitive — which is why slides living outside the repository still go
 * through `npm run fixtures:serve` instead.
 */
function mediaRoots() {
    if (_mediaRootsCache) return _mediaRootsCache;
    if (!MEDIA_CONFIG) return (_mediaRootsCache = []);
    const root = constants._ABSPATH_NO_SLASH || constants.ABSPATH;
    const seen = new Set();
    const out = [];
    for (const rel of MEDIA_CONFIG.roots) {
        const abs = path.resolve(root, rel.replace(/[\\/]+/g, path.sep));
        if (!pathIsInside(abs, root)) {
            logger.warn(`[media] ignoring media.roots entry '${rel}': resolves outside the application root.`);
            continue;
        }
        const key = _samePathCase(abs);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(abs);
    }
    _mediaRootsCache = out;
    return out;
}

/** Currently open media streams, process-wide. Bounded by `maxConcurrentStreams`. */
let _mediaStreamsOpen = 0;

/**
 * Is this resolved path served as media?
 *
 * A static root wins a tie. Overlap should not happen, but if a deployment
 * declares one, the *existing* asset behaviour is the one that must not change.
 * The extension allowlist is NOT consulted here — it decides reachability, in
 * `resolveStaticTarget`, so a disallowed extension inside a media root is a 404
 * rather than a file quietly served through the asset path instead.
 */
function isMediaPath(realPath) {
    if (!MEDIA_CONFIG) return false;
    const roots = mediaRoots();
    if (!roots.length) return false;
    if (!roots.some(r => pathIsInside(realPath, r))) return false;
    return !staticRoots().some(r => pathIsInside(realPath, r));
}

/**
 * Second gate, applied *inside* the allowed roots. The roots already exclude
 * `env/` and `server/.cache/`; this is what keeps server-side material that
 * legitimately lives next to client code from leaking.
 */
function isDeniedStaticPath(relPath) {
    for (const seg of relPath.split("/")) {
        if (!seg) continue;
        // `.server-dist`, `.git`, `.env`, `.cache`, editor droppings.
        if (seg.startsWith(".")) return true;
        // `*.server.ts` / `.server.mjs` — server-side sources sitting in a
        // plugin/module directory alongside the client bundle.
        if (/\.server\.[cm]?[jt]s$/i.test(seg)) return true;
        // Author server manifest: config, never fetched by the client.
        if (seg.toLowerCase() === "server.json") return true;
    }
    return false;
}

/**
 * Resolve a request path to a real file inside an allowed root, or `null`.
 *
 * The pathname is NOT percent-decoded — matching the previous behaviour exactly,
 * so no URL that used to resolve stops resolving. Containment is checked twice:
 * once on the resolved path (traversal) and once on the realpath (a symlink
 * inside an allowed root pointing out of it).
 *
 * BOTH gates run on the realpath, not just containment. Containment alone asks
 * "does this land inside SOME allowed root", which a symlink to `.git/config`,
 * `server.json` or a `*.server.ts` sitting next to a client bundle answers
 * `yes` — the deny-list would then have been applied only to the request path
 * the attacker chose, never to the file actually served.
 */
async function resolveStaticTarget(pathname) {
    // Backslash is not a path separator to the URL parser but IS one to `fs` on
    // Windows, so `/x\..\..\package.json` was a live traversal there.
    const rel = String(pathname).replace(/^\/+/, "").replace(/\\/g, "/");
    if (!rel || isDeniedStaticPath(rel)) return null;

    const root = constants._ABSPATH_NO_SLASH || constants.ABSPATH;
    const candidate = path.resolve(root, rel);
    // Both allowlists grant reachability; which one matched decides how the file
    // is *delivered* (see `isMediaPath`). With no `media` block this is exactly
    // the previous set.
    const roots = [...staticRoots(), ...mediaRoots()];
    if (!roots.some(r => pathIsInside(candidate, r))) return null;

    // realpath() is unimplemented on pkg's snapshot fs.
    let real = candidate;
    if (typeof process.pkg === "undefined") {
        try {
            real = await fsp.realpath(candidate);
        } catch (_) {
            return null;                       // missing, or a broken symlink
        }
        if (!roots.some(r => pathIsInside(real, r))) return null;
        // Re-run the deny gate on what the symlink actually points AT.
        if (isDeniedStaticPath(path.relative(root, real).replace(/\\/g, "/"))) return null;
    } else {
        // No realpath here, so the link cannot be followed to be judged — and an
        // unjudged link is exactly the bypass above. Refuse symlinks outright;
        // serving one unchecked is the worse failure.
        try {
            if ((await fsp.lstat(candidate)).isSymbolicLink()) return null;
        } catch (_) {
            return null;
        }
    }

    let stat;
    try {
        stat = await fsp.stat(real);
    } catch (_) {
        return null;
    }
    // A directory used to reach `fs.readFile` and answer 500 with the errno.
    if (!stat.isFile()) return null;

    const media = isMediaPath(real);
    // The extension allowlist is a reachability rule, not a delivery rule: a
    // media root declared for `.tif` must not become a way to read the `.md`
    // sitting next to the slides.
    if (media && MEDIA_CONFIG?.extensions
        && !MEDIA_CONFIG.extensions.includes(path.extname(real).toLowerCase())) {
        return null;
    }

    return { path: real, stat, media };
}

/**
 * Parse a single `Range` header against a known size.
 *
 * Multi-range (`bytes=0-9,20-29`) returns `"multi"`, which the caller answers
 * with the whole body — a legal response, and one that keeps us out of
 * multipart/byteranges assembly for a case no slide decoder issues.
 *
 * @returns {{start:number,end:number}|"multi"|"unsatisfiable"|null} `null` = no
 *          usable range header, serve normally.
 */
function parseRangeHeader(header, size) {
    if (typeof header !== "string") return null;
    const m = /^bytes=(.+)$/i.exec(header.trim());
    if (!m) return null;
    const specs = m[1].split(",").map(s => s.trim()).filter(Boolean);
    if (!specs.length) return null;
    if (specs.length > 1) return "multi";

    const spec = /^(\d*)-(\d*)$/.exec(specs[0]);
    if (!spec) return "unsatisfiable";
    const [, rawStart, rawEnd] = spec;
    if (rawStart === "" && rawEnd === "") return "unsatisfiable";

    let start;
    let end;
    if (rawStart === "") {
        // `bytes=-N` — the final N bytes. N === 0 asks for nothing.
        const suffix = Number(rawEnd);
        if (!Number.isFinite(suffix) || suffix <= 0) return "unsatisfiable";
        start = Math.max(0, size - suffix);
        end = size - 1;
    } else {
        start = Number(rawStart);
        if (!Number.isFinite(start) || start >= size) return "unsatisfiable";
        end = rawEnd === "" ? size - 1 : Number(rawEnd);
        if (!Number.isFinite(end)) return "unsatisfiable";
        end = Math.min(end, size - 1);
        if (end < start) return "unsatisfiable";
    }
    return { start, end };
}

/**
 * Serve a file from a `core.server.media` root: streamed, `Range`-aware, and
 * bounded.
 *
 * The bounds are the reason this is a separate path rather than a flag on the
 * asset handler. Ranged reads keep a file handle open for the life of the
 * response, so an unbounded version of this is a cheap way to pin a process's
 * descriptors and memory from anonymous requests. `maxConcurrentStreams` caps
 * how many can be in flight and `maxRangeBytes` caps how much one of them may
 * ask for; both are operator-set, and neither is reachable from a session (§7).
 */
function responseMediaFile(req, res, target, headers, etag) {
    const size = target.stat.size;
    headers["Accept-Ranges"] = "bytes";

    const isHead = req.method === "HEAD";
    const rawRange = req.headers["range"];

    // `If-Range` with a non-matching validator means "the entity changed, send
    // me the whole thing" — not an error, and not a partial response.
    const ifRange = req.headers["if-range"];
    const rangeUsable = !ifRange || ifRange.trim() === etag;

    let range = rangeUsable ? parseRangeHeader(rawRange, size) : null;
    if (range === "multi") range = null;
    if (range === "unsatisfiable") {
        res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` });
        return res.end();
    }

    let start = 0;
    let end = size - 1;
    let status = 200;
    if (range) {
        start = range.start;
        // Clamp rather than refuse: a decoder asking for more than the operator
        // allows should get a short read it can continue from, not a failure it
        // has no way to interpret.
        end = Math.min(range.end, start + MEDIA_CONFIG.maxRangeBytes - 1);
        status = 206;
        headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    }
    headers["Content-Length"] = end - start + 1;

    if (isHead) {
        res.writeHead(status, headers);
        return res.end();
    }

    if (_mediaStreamsOpen >= MEDIA_CONFIG.maxConcurrentStreams) {
        logger.warn(`[media] refusing '${target.path}': ${_mediaStreamsOpen} streams already open `
            + `(media.maxConcurrentStreams = ${MEDIA_CONFIG.maxConcurrentStreams}).`);
        res.writeHead(503, { "Content-Type": "text/plain", "Retry-After": "1" });
        return res.end("Server busy, retry shortly.");
    }

    _mediaStreamsOpen++;
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        _mediaStreamsOpen--;
    };

    const stream = fs.createReadStream(target.path, { start, end });
    stream.on("error", (e) => {
        logger.warn(`[media] read failed for '${target.path}':`, e?.code || e);
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
        res.end();
        release();
    });
    stream.on("close", release);
    // A client that navigates away mid-tile must not leave the handle open.
    res.on("close", () => stream.destroy());

    res.writeHead(status, headers);
    stream.pipe(res);
}

async function responseStaticFile(req, res, target, urlObj) {
    const contentType = utils.mimeOf(target.path);
    const version = urlObj?.searchParams?.get("v") || urlObj?.searchParams?.get("version");

    // Cheap, correct validators — the previous handler had none, so an
    // unversioned asset was re-read and re-sent in full on every request.
    //
    // Media gets a STRONG validator: RFC 7233 requires a strong one for
    // `If-Range`, so a weak ETag there would silently disable resumption and
    // turn every conditional range into a full-file transfer.
    const validator = `"${target.stat.size.toString(16)}-${Math.floor(target.stat.mtimeMs).toString(16)}"`;
    const etag = target.media ? validator : `W/${validator}`;
    const lastModified = target.stat.mtime.toUTCString();

    const headers = {
        "Content-Type": contentType,
        "ETag": etag,
        "Last-Modified": lastModified,
    };
    if (version && DEV_MODE) {
        // `?v=` carries the APP version (`src/config.json`), not the file's — so
        // `immutable` is only true across releases. In development it means an
        // edit to a module or plugin source is invisible until a hard reload,
        // because the URL does not change when the file does. That is a
        // debugging trap, not a caching win: it silently runs stale code while
        // the server serves the new file. Revalidate instead; the ETag below
        // keeps a 304 cheap.
        headers["Cache-Control"] = "no-cache";
    } else if (version) {
        headers["Cache-Control"] = "public, max-age=31536000, immutable";
    } else if (target.media || DEV_MODE || !STATIC_MAX_AGE || UNVERSIONED_CODE_RE.test(target.path)) {
        // Media: `no-store` would forbid keeping the partial responses a tile
        // decoder re-reads constantly. Dev: an edit must show on the next load.
        // Unversioned CODE (a sub-module reached by a relative `import` from a
        // `?v=` entry): a max-age would let a new release's entry run against
        // the previous release's sub-modules until the cache expired. Either
        // way revalidation against the ETag keeps it a cheap 304.
        headers["Cache-Control"] = "no-cache";
    } else {
        headers["Cache-Control"] = `public, max-age=${STATIC_MAX_AGE}, stale-while-revalidate=86400`;
    }

    if (target.media) {
        const inm = req.headers["if-none-match"];
        if (inm && inm.split(",").some(t => t.trim() === etag)) {
            res.writeHead(304, headers);
            return res.end();
        }
        return responseMediaFile(req, res, target, headers, etag);
    }

    // Media is never compressed: ranges address raw byte offsets.
    const encoding = compression.isCompressible(target.path, target.stat.size)
        ? compression.negotiateEncoding(req.headers["accept-encoding"])
        : null;
    if (compression.isCompressible(target.path, target.stat.size)) {
        // The representation depends on Accept-Encoding even when this
        // particular client got the identity body.
        headers["Vary"] = "Accept-Encoding";
    }

    const inm = req.headers["if-none-match"];
    const matches = (tag) => inm && inm.split(",").some(t => t.trim() === tag);
    if (encoding && matches(compression.encodedEtag(etag, encoding))) {
        headers["ETag"] = compression.encodedEtag(etag, encoding);
        res.writeHead(304, headers);
        return res.end();
    }
    if (matches(etag)) {
        res.writeHead(304, headers);
        return res.end();
    }

    let content;
    try {
        content = await fsp.readFile(target.path);
    } catch (e) {
        logger.warn(`[static] read failed for '${target.path}':`, e?.code || e);
        res.writeHead(500, { "Content-Type": "text/plain" });
        return res.end("Sorry, check with the site admin.");
    }

    if (encoding) {
        let encoded = null;
        try {
            encoded = await compression.getCompressed(`${target.path}|${validator}`, content, encoding);
        } catch (e) {
            logger.warn(`[static] compression failed for '${target.path}':`, e?.code || e);
        }
        if (encoded) {
            headers["Content-Encoding"] = encoding;
            headers["ETag"] = compression.encodedEtag(etag, encoding);
            content = encoded;
        }
    }

    headers["Content-Length"] = content.length;
    res.writeHead(200, headers);
    res.end(content);
}

/**
 * Request headers forwarded upstream, lowercase.
 *
 * This used to be a denylist of four (`host`, `connection`, `origin`,
 * `referer`) spread over `{...req.headers}`, which meant the browser's
 * `Cookie: xopat_session=…`, its `Authorization`, and `X-XOPAT-CSRF` were all
 * handed to whatever third party `baseUrl` pointed at. A denylist is the wrong
 * shape here: every header added to the web platform defaults to "leaked".
 *
 * Anything an upstream legitimately needs beyond this list is the operator's
 * decision, expressed as `proxies.<alias>.headers` or written by a proxy auth
 * verifier into `upstream.headers` — both of which are merged after this.
 */
/** Aliases already warned about a dropped inbound Authorization (one per process). */
const proxyAuthDropWarned = new Set();

const PROXY_FORWARDED_REQUEST_HEADERS = Object.freeze(new Set([
    "accept", "accept-language", "accept-encoding",
    "content-type", "content-length",
    "range", "if-range", "if-none-match", "if-modified-since",
    "user-agent",
]));

/**
 * Response headers NEVER passed back to the browser.
 *
 * `set-cookie` is the important one: an upstream could otherwise set cookies on
 * the viewer's origin. `content-encoding`/`content-length` go because undici has
 * already decoded the body, so both describe bytes we are not sending; letting
 * Node re-chunk is correct. The rest are hop-by-hop.
 */
const PROXY_STRIPPED_RESPONSE_HEADERS = Object.freeze(new Set([
    "set-cookie", "set-cookie2",
    "content-encoding", "content-length",
    "connection", "keep-alive", "transfer-encoding", "upgrade",
    "proxy-authenticate", "proxy-authorization", "te", "trailer",
]));

/** Redirect hops followed before giving up. */
const PROXY_MAX_REDIRECTS = 5;
/**
 * Generous by design: proxied upstreams here are slide/tile servers and LLM
 * endpoints, where a cold model load or a large region render legitimately runs
 * for minutes. Matches XOPAT_SSRF_TIMEOUT_MS's reasoning; override per
 * deployment with `proxies.<alias>.timeoutMs`.
 */
const PROXY_DEFAULT_TIMEOUT_MS = Math.max(
    1000,
    Number(process.env.XOPAT_PROXY_TIMEOUT_MS) || 300_000,
);

function sameOrigin(a, b) {
    try {
        const ua = new URL(a);
        const ub = new URL(b);
        return ua.protocol === ub.protocol && ua.host === ub.host;
    } catch (_) {
        return false;
    }
}

async function responseProxy(req, res, requestUrl, session, requestedDeployment) {
    // 1. todo parse just core for now, no need to load plugins
    const core = initViewerCoreAndPlugins(req, res, true, false, requestedDeployment);
    if (!core) return;

    // 2. Extract alias from /proxy/alias/v1/...
    // `filter(Boolean)` is load-bearing: it collapses the empty segments that let
    // `/proxy/<alias>//evil.com/x` (or a pasted absolute URL) reconstruct into a
    // second origin. It also drops a TRAILING slash, which upstreams distinguish
    // — wsi-service answers `/v3/cases/` with 200 and `/v3/cases` with a 307 to
    // itself, and the redirect guard then refuses the loopback hop with a 502.
    // Restore that one slash explicitly; it cannot carry an origin.
    const parts = requestUrl.pathname.split('/').filter(Boolean);
    const alias = parts[1];
    const rest = parts.slice(2).join('/');
    const trailing = rest && requestUrl.pathname.endsWith('/') ? '/' : '';
    const targetPath = '/' + rest + trailing + (requestUrl.search || '');

    // 3. Match against the "secure.proxies" definition. `hasOwnProperty`, not a
    // bare index: `alias` is client-supplied, so `/proxy/constructor/...` would
    // otherwise resolve a prototype member.
    const serverConf = core.CORE.server || core.CORE.serverStatus || {};
    const proxies = serverConf.secure?.proxies;
    const proxyConfig = (proxies && Object.prototype.hasOwnProperty.call(proxies, alias))
        ? proxies[alias]
        : undefined;

    // 3b. Per-session alias allowlist. Deliberately indistinguishable from the
    // unknown-alias answer: which aliases exist is not a restricted session's
    // business. Unrestricted by default — see proxyAliasAllowedForSession.
    if (!proxyConfig || typeof proxyConfig.baseUrl !== "string"
        || !proxyAliasAllowedForSession(session, alias, core.DEPLOYMENT?.id)) {
        // Do not echo the alias — it is request input, and this response is the
        // one place it would be reflected back.
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Proxy target alias is not allowed or not configured.');
    }

    // 3c. An alias that attaches operator credentials must enforce authentication.
    // Session + CSRF only proves same-origin, and both are handed to any anonymous
    // page load, so without this the operator's API key is reachable by every
    // visitor. Opt out per alias (`auth.enabled: false`) or deployment-wide
    // (`secure.proxyCredentialsRequireAuth: false`).
    const credentialGate = checkProxyCredentialGate(alias, proxyConfig, serverConf.secure);
    if (!credentialGate.ok) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        return res.end(credentialGate.message);
    }

    const baseUrl = proxyConfig.baseUrl.replace(/\/$/, '');
    const targetUrl = baseUrl + targetPath;

    // 4. Read the body as BYTES. Decoding to a JS string here corrupted every
    // binary upload (STOW-RS, audio) and made the forwarded Content-Length lie.
    let bodyContent = undefined;
    if (!['GET', 'HEAD'].includes(req.method)) {
        bodyContent = await utils.rawReqToBuffer(req);
        if (bodyContent.length === 0) bodyContent = undefined;
    }

    // 5. Build the upstream headers from an ALLOWLIST of the incoming ones.
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
        const key = name.toLowerCase();
        if (!PROXY_FORWARDED_REQUEST_HEADERS.has(key)) continue;
        if (value === undefined) continue;
        headers[key] = Array.isArray(value) ? value.join(", ") : value;
    }
    // We re-encode the body ourselves; a forwarded length can only be wrong.
    delete headers['content-length'];

    // 5b. Let auth verifiers inspect/validate the request and *mutate* upstream headers
    const upstreamState = { headers, targetPath };
    const authOk = await verifyProxyAuth(req, res, core, alias, proxyConfig, upstreamState);
    if (!authOk) {
        // verifyProxyAuth already wrote the error response
        return;
    }

    // 5b-bis. The caller sent a credential we are not forwarding, and no verifier
    // re-added it (only the `jwt` verifier with `forward: true` does). That is the
    // intended default — a token minted for THIS server is not the upstream's
    // business — but it is invisible: the upstream simply sees an unauthenticated
    // request and answers 401/403/422, which reads as an upstream problem. Say it
    // once per alias. Never log the value.
    if (req.headers["authorization"] && !headers["authorization"] && !proxyAuthDropWarned.has(alias)) {
        proxyAuthDropWarned.add(alias);
        logger.warn(`[proxy] '${alias}' received an Authorization header from the browser and did not ` +
            `forward it (the forwarded-header allowlist omits it by design). If the upstream needs the ` +
            `caller's token, configure proxies.${alias}.auth.verifiers with jwt.forward=true; if it needs ` +
            `an operator credential, set proxies.${alias}.headers.`);
    }

    // 5c. Safely merge the expanded secure headers (e.g. API keys)
    if (proxyConfig.headers) {
        Object.assign(headers, proxyConfig.headers);
    }
    // Snapshot the operator-injected names: these are the credentials, and they
    // must not survive a cross-origin redirect (see the hop loop below).
    const injectedHeaderNames = Object.keys(proxyConfig.headers || {});

    // 6. Forward the request.
    const timeoutMs = Math.max(1000, Number(proxyConfig.timeoutMs) || PROXY_DEFAULT_TIMEOUT_MS);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Proxy upstream timeout")), timeoutMs);
    timer.unref?.();
    // A browser that navigated away must not leave us holding an upstream
    // socket and buffering its response into nothing.
    const onClientGone = () => controller.abort(new Error("Client disconnected"));
    res.on('close', onClientGone);

    try {
        if (DEV_MODE) {
            logger.debug(`Proxying ${targetPath} -> ${targetUrl}`);
        }

        // Redirects are followed HERE rather than by undici, because undici
        // would replay `proxyConfig.headers` — the operator's API keys — to
        // whatever host the upstream names. A hostile or compromised upstream
        // answering 302 was a credential-harvesting primitive. We re-derive the
        // credential set per hop instead, and only keep it while we are still
        // talking to the configured origin.
        let currentUrl = targetUrl;
        let currentHeaders = headers;
        let fetchRes = null;
        for (let hop = 0; hop <= PROXY_MAX_REDIRECTS; hop += 1) {
            fetchRes = await fetch(currentUrl, {
                method: req.method,
                headers: currentHeaders,
                body: bodyContent,
                redirect: "manual",
                signal: controller.signal,
            });

            if (![301, 302, 303, 307, 308].includes(fetchRes.status)) break;
            const location = fetchRes.headers.get("location");
            if (!location) break;

            const nextUrl = new URL(location, currentUrl).toString();

            // The redirect target is upstream-controlled, so it is exactly the
            // untrusted-destination case the SSRF guard exists for: without this
            // an upstream answering `302 -> http://169.254.169.254/...` had its
            // response fetched and streamed back to the browser. The configured
            // baseUrl is trusted (operator-set) and is not re-validated; every
            // hop after it is.
            try {
                await validateUpstreamUrl(nextUrl);
            } catch (e) {
                if (e instanceof SsrfBlockedError) {
                    logger.warn(`[proxy] '${alias}' redirected to a blocked destination; refusing. ${e.message}`);
                    res.writeHead(502, { 'Content-Type': 'text/plain' });
                    return res.end("Bad Gateway: the proxied service redirected to a disallowed destination.");
                }
                throw e;
            }

            if (!sameOrigin(nextUrl, baseUrl)) {
                currentHeaders = { ...currentHeaders };
                for (const name of injectedHeaderNames) delete currentHeaders[name.toLowerCase()];
                delete currentHeaders["authorization"];
                logger.warn(`[proxy] '${alias}' redirected off-origin; injected credentials dropped for the remaining hops.`);
            }
            // 303, and 301/302 on POST, become GET without a body — same rule
            // browsers and undici follow.
            if (fetchRes.status === 303 || (bodyContent && [301, 302].includes(fetchRes.status))) {
                bodyContent = undefined;
            }
            currentUrl = nextUrl;
            if (hop === PROXY_MAX_REDIRECTS) {
                logger.warn(`[proxy] '${alias}' exceeded ${PROXY_MAX_REDIRECTS} redirects.`);
                res.writeHead(502, { 'Content-Type': 'text/plain' });
                return res.end("Bad Gateway: too many redirects from the proxied service.");
            }
        }

        const resHeaders = {};
        for (const [name, value] of fetchRes.headers.entries()) {
            if (PROXY_STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
            resHeaders[name] = value;
        }

        res.writeHead(fetchRes.status, resHeaders);

        if (!fetchRes.body || req.method === 'HEAD') {
            return res.end();
        }
        // Streamed, not buffered: this is the WSI tile and DICOMweb path, and
        // `arrayBuffer()` + `Buffer.from` held every response fully resident and
        // copied it twice. Backpressure now belongs to the socket.
        await pipeline(Readable.fromWeb(fetchRes.body), res);
    } catch (e) {
        if (controller.signal.aborted && res.writableEnded) return;   // client left mid-stream
        logger.error(`Proxy error routing to ${alias}:`, e);
        if (res.headersSent) {
            // Already streaming — the only honest signal left is a truncated
            // body, so destroy rather than append a misleading tail.
            return res.destroy();
        }
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end("Bad Gateway: Error communicating with the proxied service.");
    } finally {
        clearTimeout(timer);
        res.off('close', onClientGone);
    }
}

/**
 * The deployment a viewer POST names: the session's own `deployment` field, else
 * a top-level `deployment` form field. `undefined` lets the request fall through
 * to `?deployment=` / the header. The session may arrive as a JSON string
 * (form posts) — it is parsed here only to read one field.
 */
function requestedDeploymentOfPost(postData) {
    let session = postData?.visualization ?? postData?.visualisation;
    if (typeof session === "string") {
        try { session = JSON.parse(session); } catch (_) { session = null; }
    }
    const fromSession = session && typeof session === "object" ? session.deployment : undefined;
    if (typeof fromSession === "string" && fromSession) return fromSession;
    if (typeof postData?.deployment === "string" && postData.deployment) return postData.deployment;
    return undefined;
}

async function responseViewer(req, res, session) {
    // Parse the request url
    let rawData = req.method === 'POST' ? await rawReqToString(req) : undefined;
    let postData;

    function readPostDataItem(item) {
        // The object can come in double-encoded, try encoding if necessary
        try {
            return JSON.parse(item);
        } catch {
            return item;
        }
    }

    function parsePostData(data) {
        const result = {};
        for (const key in data) {
            const topLevelKey = key.split('[')[0];
            const nestedKeyMatch = key.match(/\[([^\]]+)\]/);

            if (nestedKeyMatch) {
                const nestedKey = nestedKeyMatch[1];
                if (!result[topLevelKey]) {
                    result[topLevelKey] = {};
                }
                result[topLevelKey][nestedKey] = readPostDataItem(data[key]);
            } else {
                result[topLevelKey] = readPostDataItem(data[key]);
            }
        }
        return result;
    }

    try {
        switch (req.headers['content-type']) {
            case 'application/x-www-form-urlencoded':
                postData = querystring.parse(rawData || "");
                break;

            case 'application/json':
            default:
                postData = rawData && JSON.parse(rawData) || {};
                break;
        }

        // Parse structure
        postData = parsePostData(postData);
    } catch (e) {
        //be silent for now
        //todo: maybe notify the user somehow through the session set error prop or something
        logger.warn(e);
        postData = {};
    }
    await refreshCoreSources();
    const core = initViewerCoreAndPlugins(req, res, false, true, requestedDeploymentOfPost(postData));
    if (!core) return;
    await bindViewerDeployment(session, core);

    const replacer = function(match, p1) {
        try {
            switch (p1) {
            case "branding":
                return core.requireBrandingHead();

            case "head":
                return `
${core.requireOpenseadragon()}
${core.requireLibs()}
${core.requireUI()}
${core.requireCore("loader")}
${core.requireCore("deps")}
${core.requireCore("app")}
${core.requireCore("env")}
<script src="${constants.SERVER_ROOT}client-rpc.js"></script>
<script>
window.XOPAT_CSRF_TOKEN = ${jsonForScript(session ? session.csrfToken : "")};
${EMBEDDING.cookielessSessions
        // Only in embedding mode, and only because the frame may have no cookie
        // jar to name its session with. The document already carries the CSRF
        // token, so this widens no boundary that was not already here — but it
        // is still a credential, which is why the response is `no-store`.
        ? `window.XOPAT_SESSION_ID = ${jsonForScript(session ? session.id : "")};\n`
        : ""}window.XOPAT_DEV_MODE = ${jsonForScript(DEV_MODE)};
${DEV_MODE && !core.CORE.client.production
        // The per-file dev serving path only: production serves the release bundle.
        ? `window.XOPAT_STALE_BUNDLES = ${jsonForScript(devStaleBundles())};\n`
        : ""}window.xserver = window.xserver || XOpatServerRPC.createClient({
  getViewerId: () => window.VIEWER?.id || undefined
});
</script>
${core.requireBrandingCss()}`;

            case "app": {
                const dtsRegistry = getBakedDtsRegistry(core);
                // EVERY value below goes through `jsonForScript`, not bare
                // `JSON.stringify`: `postData` is the request body, so an
                // unescaped `<` there closes this tag and executes attacker HTML
                // on our own origin, next to XOPAT_CSRF_TOKEN. The rest are
                // operator-controlled today and escaped anyway — the invariant
                // is "nothing reaches a <script> body unescaped", because that
                // is the only form of it that survives future edits.
                const dtsLine = dtsRegistry && Object.keys(dtsRegistry).length
                    ? `window.XOPAT_BAKED_DTS = ${jsonForScript(dtsRegistry)};\n    `
                    : "";
                return `
    <script type="text/javascript">
    ${dtsLine}initXOpat(
        ${jsonForScript(core.PLUGINS)},
        ${jsonForScript(core.MODULES)},
        ${jsonForScript(core.CORE)},
        ${jsonForScript(postData)},
        ${jsonForScript(core.PLUGINS_FOLDER)},
        ${jsonForScript(core.MODULES_FOLDER)},
        ${jsonForScript(core.VERSION)},
        ${jsonForScript(getI18NData(core.CORE.setup.locale, core))}
    );
    </script>`;
            }

            case "modules":
                return core.requireModules(core.CORE.client.production);

            case "plugins":
                return core.requirePlugins(core.CORE.client.production);

            case "ui":
                return core.requireUI(core.CORE.client.production);

            default:
                //todo warn
                return "";
            }
        } catch (e) {
            //todo err
            throw e;
        }
    };

    const html = fs.readFileSync(constants.ABSPATH + "server/templates/index.html", { encoding: 'utf8', flag: 'r' })
        .replace(constants.TEMPLATE_PATTERN, replacer);
    // Declaring the type is not optional: applySecurityHeaders sends
    // X-Content-Type-Options: nosniff, which forbids the browser from guessing.
    // Without this header the viewer is delivered as plain text and the user sees
    // the page source.
    // ~200 KB with baked locales and declarations, so worth compressing — but
    // per request and uncached, since the body is per-session.
    const { body, encoding } = await compression.compressDynamic(req, html);
    const headers = {
        'Content-Type': 'text/html; charset=utf-8',
        // The document carries this session's CSRF token (and, in embedding
        // mode, its id). It is per-session by construction, so no shared cache
        // or back/forward store may keep a copy for the next visitor.
        'Cache-Control': 'no-store',
        'Vary': 'Accept-Encoding',
        'Content-Length': body.length,
    };
    if (encoding) headers['Content-Encoding'] = encoding;
    res.writeHead(200, headers);
    res.end(body);
}

async function responseDeveloperSetup(req, res) {
    await refreshCoreSources();
    // Parse the request url
    const core = initViewerCoreAndPlugins(req, res);
    if (!core) return;

    const replacer = function (match, p1) {
        try {
            switch (p1) {
                case "head":
                    return `
${core.requireOpenseadragon()}
${core.requireLibs()}
${core.requireUI()}
${core.requireCore("env")}
${core.requireCore("deps")}`;
                case "form-init":
                    return `
    <script type="text/javascript">
    window.formInit = ${jsonForScript({
        location: `${constants.PROJECT_ROOT}/`,
        lang: { ready: "Ready!" },
    })};
    </script>`;

                default:
                    return "";
            }
        } catch (e) {
            //todo err
            throw e;
        }
    };

    const html = fs.readFileSync(constants.ABSPATH + "server/templates/dev-setup.html", { encoding: 'utf8', flag: 'r' })
        .replace(constants.TEMPLATE_PATTERN, replacer);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });   // nosniff: see responseViewer
    res.write(html);
    res.end();
}

async function responseScheme(req, res, templateName="scheme.html") {
    await refreshCoreSources();
    const core = initViewerCoreAndPlugins(req, res);
    if (!core) return;

    const payload = {
        viewer: {
            name: core.CORE?.name || "xOpat",
            version: core.VERSION || STARTUP_VERSION,
        },
        paramsDefaults: core.CORE?.setup || {},
        clientDefaults: {
            // New slide-protocol registry (preferred).
            slide_protocols: core.CORE?.client?.slide_protocols ?? null,
            default_background_protocol: core.CORE?.client?.default_background_protocol ?? null,
            default_visualization_protocol: core.CORE?.client?.default_visualization_protocol ?? null,
            // Legacy fields kept for one deprecation cycle. Auto-synthesized into
            // __legacy_bg / __legacy_viz registry entries client-side.
            image_group_server: core.CORE?.client?.image_group_server ?? null,
            image_group_protocol: core.CORE?.client?.image_group_protocol ?? null,
            data_group_server: core.CORE?.client?.data_group_server ?? null,
            data_group_protocol: core.CORE?.client?.data_group_protocol ?? null,
        },
        plugins: normalizeSchemePluginRecords(core.PLUGINS),
        typesSource: fs.readFileSync(
            path.join(constants._ABSPATH_NO_SLASH || constants.ABSPATH, "src/types/app.d.ts"),
            { encoding: "utf8", flag: "r" }
        ),
        configTypesSource: fs.readFileSync(
            path.join(constants._ABSPATH_NO_SLASH || constants.ABSPATH, "src/types/config.d.ts"),
            { encoding: "utf8", flag: "r" }
        )
    };

    const replacer = function (match, p1) {
        try {
            switch (p1) {
                case "head":
                    return `
${core.requireOpenseadragon()}
${core.requireLibs()}
${core.requireCore("env")}`;
                case "page-init":
                    // `typesSource`/`configTypesSource` are raw `.d.ts` text and
                    // routinely contain `<` (generics) — bare JSON.stringify
                    // would only need one `</script` in a doc comment to break
                    // the page open.
                    return `
    <script type="text/javascript">
    window.schemeInit = ${jsonForScript(payload)};
    </script>`;
                case "shared-scheme-script":
                    return `
    <script type="text/javascript">
${fs.readFileSync(
    path.join(constants._ABSPATH_NO_SLASH || constants.ABSPATH, "server/static/scheme.js"),
    { encoding: "utf8", flag: "r" }
)}
    </script>`;
                default:
                    return "";
            }
        } catch (e) {
            throw e;
        }
    };

    const html = fs.readFileSync(
        path.join(constants._ABSPATH_NO_SLASH || constants.ABSPATH, `server/templates/${templateName}`),
        { encoding: "utf8", flag: "r" }
    ).replace(constants.TEMPLATE_PATTERN, replacer);

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });   // nosniff: see responseViewer
    res.write(html);
    res.end();
}

/**
 * Baseline response headers, applied to every response before routing.
 *
 * There were none at all — no nosniff, no framing policy, no referrer policy.
 * Deliberately NOT including a CSP: the viewer page is built on inline
 * `<script>` blocks (`initXOpat(...)`, the CSRF/dev-mode block), so any
 * enforcing policy strict enough to be worth having would break the app. The
 * honest sequence is nonce-ing those blocks first; until then a report-only
 * policy can be switched on per deployment with `core.server.csp`.
 *
 * `X-Frame-Options` is configurable because xOpat is legitimately embedded by
 * third-party apps (the whole POST_DATA integration story, and
 * XOPAT_CROSS_SITE_COOKIES exists for exactly that). Cross-site cookie mode
 * therefore defaults to no framing restriction rather than silently breaking
 * the embedders it was added for — but `security.frameAncestors` is the knob to
 * reach for: it names *which* pages may frame the viewer, which the legacy
 * header cannot express at all.
 */
function applySecurityHeaders(res, { isSecure }) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');

    if (SECURITY_HEADERS.frameOptions) {
        res.setHeader('X-Frame-Options', SECURITY_HEADERS.frameOptions);
    }
    if (SECURITY_HEADERS.corp) {
        res.setHeader('Cross-Origin-Resource-Policy', SECURITY_HEADERS.corp);
    }

    // Two policies, deliberately. The operator's `security.csp` is report-only
    // by default (the page's inline scripts are not nonce'd), while the framing
    // allowlist has to be enforced to mean anything — and CSP intersects across
    // headers, so shipping frame-ancestors separately never loosens the other.
    const policies = [];
    if (SECURITY_HEADERS.frameAncestors) {
        policies.push(`frame-ancestors ${SECURITY_HEADERS.frameAncestors.join(' ')}`);
    }
    if (SECURITY_HEADERS.csp && !SECURITY_HEADERS.cspReportOnly) {
        policies.push(SECURITY_HEADERS.csp);
    }
    if (policies.length) {
        res.setHeader('Content-Security-Policy', policies);
    }
    if (SECURITY_HEADERS.csp && SECURITY_HEADERS.cspReportOnly) {
        res.setHeader('Content-Security-Policy-Report-Only', SECURITY_HEADERS.csp);
    }
    // Only over TLS: sending HSTS on a plain-HTTP dev server would pin
    // localhost to https in the developer's browser, which is a nasty thing to
    // do to someone and survives long after the server is gone.
    if (isSecure && SECURITY_HEADERS.hstsMaxAge > 0) {
        res.setHeader('Strict-Transport-Security', `max-age=${SECURITY_HEADERS.hstsMaxAge}`);
    }
}

const server = http.createServer(async (req, res) => {
    try {
        const protocol = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
        const host = req.headers.host || 'localhost';
        applySecurityHeaders(res, { isSecure: protocol === 'https' });

        // Ensure request target starts with exactly one leading slash.
        // This prevents paths like "//foo" becoming "http://host//foo".
        let requestPath = req.url || '/';
        requestPath = '/' + requestPath.replace(/^\/+/, '');
        const urlObj = new URL(requestPath, `${protocol}://${host}`);

        // Liveness: "this process is running". Deliberately says nothing about
        // whether it can serve — that is /ready's job.
        if (urlObj.pathname.startsWith("/health")) {
            res.writeHead(200);
            res.end();
            return;
        }

        // Readiness: "this process can serve traffic". Non-200 while extensions
        // are still loading, when they failed, and for the whole drain window —
        // which is what lets a load balancer take a worker out BEFORE its
        // sockets start closing.
        if (urlObj.pathname.startsWith("/ready")) {
            const ok = EXTENSIONS_READY && !shuttingDown;
            res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ready: ok,
                shuttingDown,
                extensions: EXTENSIONS_ERROR ? "failed" : (EXTENSIONS_READY ? "loaded" : "loading"),
                pid: process.pid,
                worker: cluster.isWorker ? cluster.worker.id : null,
            }));
            return;
        }

        if (urlObj.pathname === "/server/client-rpc.js") {
            // serverOnly core: the script only needs `core.server.rpc` (the streaming
            // timings it must agree with the server on), not the plugin scan.
            const core = initViewerCoreAndPlugins(req, res, true);
            if (!core) return;
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            res.end(serverRuntime.getClientRuntimeSource(core));
            return;
        }

        if (urlObj.pathname.startsWith("/__rpc/")) {
            // withPlugins populates core.CORE_AUTHOR_SECURE so
            // getSecurePluginConfig can fall back on author-shipped server.json
            // defaults during RPC. serverOnly mode preserves CORE.server.secure
            // (deployer tier); loading plugins additionally fills the author
            // tier. The scan comes from the core cache instead of re-walking the
            // plugin directories per RPC call.
            const session = await getSession(req, res);
            const bound = boundDeploymentOrRefuse(req, res, urlObj, session);
            if (!bound) return;
            const core = initViewerCoreAndPlugins(req, res, true, true, bound.requested);
            if (!core) return;
            // `return await`, not a bare `return`: a bare return resolves AFTER the
            // try block exits, so the catch below never observes a rejection and it
            // surfaces as an unhandled rejection instead of a 500.
            return await serverRuntime.handleRpc(req, res, core, session, urlObj);
        }

        // --- New: proxy endpoint with session check ---
        if (urlObj.pathname.startsWith("/proxy/")) {
            const session = await getSession(req, res);
            if (!session) {
                res.writeHead(401, { 'Content-Type': 'text/plain' });
                return res.end('Unauthorized: missing or invalid session');
            }

            // optional: CSRF header check
            const clientToken = req.headers['x-xopat-csrf'];
            if (!csrfTokenMatches(clientToken, session.csrfToken)) {
                res.writeHead(403, { 'Content-Type': 'text/plain' });
                return res.end('Forbidden: invalid CSRF token');
            }

            const bound = boundDeploymentOrRefuse(req, res, urlObj, session);
            if (!bound) return;
            // The proxy runs element verifiers (verifyProxyAuth): inside the
            // deployment the request was admitted to, like RPC handlers.
            const proxyDeployment = resolveDeploymentId(bound.requested);
            return await runInDeployment(proxyDeployment,
                () => responseProxy(req, res, urlObj, session, bound.requested));
        }
        // --- end new proxy route ---

        // --- Module-registered server routes (generic; e.g. oidc-server-ts OAuth
        // login/callback). Modules register a prefix→handler at boot via the
        // server-extension serverApi. Core stays auth-agnostic. See src/AUTH.md. ---
        if (serverRuntime.matchServerRoute(urlObj.pathname)) {
            const session = await getSession(req, res);
            const bound = boundDeploymentOrRefuse(req, res, urlObj, session);
            if (!bound) return;
            // withPlugins: the route answers only where its owning element is enabled.
            const core = initViewerCoreAndPlugins(req, res, true, true, bound.requested);
            if (!core) return;
            return void await serverRuntime.dispatchServerRoute(req, res, core, session, urlObj);
        }
        // --- end module server routes ---

        // Treat suffix paths as attempt to access existing files. Resolution is
        // confined to the allowed roots (see DEFAULT_STATIC_ROOTS) — a path that
        // exists but sits outside them is a 404, not a download.
        //
        // The suffix length is bounded only to keep this from claiming ordinary
        // routes; it is not a list of known types, and it used to stop at five
        // characters. `.geojson` is seven, so a request for one fell past the
        // static handler entirely and was answered with the application page —
        // HTTP 200, `text/html`, and a consumer that reports
        // `Unexpected token '<'` from whatever tried to parse it. That failure
        // names neither the file nor the server, which is what makes an arbitrary
        // bound expensive: `.webmanifest` and `.geojson` are ordinary web assets,
        // and the next one costs the same afternoon.
        if (urlObj.pathname.match(/\.[A-Za-z0-9]{2,12}$/)) {
            const target = await resolveStaticTarget(urlObj.pathname);
            if (target) {
                return await responseStaticFile(req, res, target, urlObj);
            }
            res.writeHead(404);
            res.end();
            return;
        }

        // These four publish the deployment's own configuration surface — every
        // plugin's `include.json` merged with its `ENV.plugins.<id>` block, plus
        // the full text of src/types/*.d.ts. That is a development aid, not
        // something an anonymous visitor to a production deployment needs.
        if (urlObj.pathname.startsWith("/dev_setup")
            || urlObj.pathname.startsWith("/scheme")) {
            if (!EXPOSE_SCHEME_ROUTES) {
                res.writeHead(404);
                res.end();
                return;
            }
            if (urlObj.pathname.startsWith("/dev_setup")) {
                return responseDeveloperSetup(req, res);
            }
            if (urlObj.pathname.startsWith("/scheme_raw_extended")) {
                return responseScheme(req, res, "scheme-raw-extended.html");
            }
            if (urlObj.pathname.startsWith("/scheme_raw")) {
                return responseScheme(req, res, "scheme-raw.html");
            }
            return responseScheme(req, res);
        }

        let session = await getSession(req, res);
        if (!session) {
            session = await createSession(res, { isSecureRequest: protocol === 'https' });
        }

        return await responseViewer(req, res, session);
    } catch (e) {
        // An oversized body is the caller's fault and has its own status — it
        // must not be reported as an internal error, and its message must not be
        // echoed back verbatim like the generic branch does.
        if (e instanceof RawBodyTooLargeError) {
            // `Connection: close` because the request body was left unread — the
            // socket cannot be reused for a keep-alive follow-up.
            if (!res.headersSent) {
                res.writeHead(413, { 'Content-Type': 'text/plain', 'Connection': 'close' });
            }
            return res.end('Payload too large');
        }
        // The exception text used to be echoed to the caller verbatim, which
        // leaks filesystem paths and parse internals (a malformed Cookie header
        // alone produced `URIError: URI malformed` with a stack-shaped message).
        // The detail belongs in the log; the caller gets a correlation id.
        const errorId = crypto.randomUUID();
        logger.error(`[request] unhandled error ${errorId}`, e);
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end(`Internal server error. Reference: ${errorId}`);
        } else {
            res.end();
        }
    }
});

/**
 * Whose page is opening this WebSocket?
 *
 * A cookie rides along on a cross-site WebSocket upgrade exactly as it does on a
 * cross-site form post, and CORS does not apply to sockets at all — the `Origin`
 * header is the only thing that tells a hostile page from the viewer (cross-site
 * WebSocket hijacking). The hello frame's CSRF token is the second wall; this is
 * the first, and it costs nothing.
 *
 * - `"same"`   — the viewer's own origin: `Origin`'s host is the host this request
 *                was addressed to (`Host`, or `X-Forwarded-Host` behind a proxy — a
 *                browser can set neither on a socket), or an operator-listed
 *                `security.socketOrigins` entry.
 * - `"opaque"` — `Origin: null`, a sandboxed frame without `allow-same-origin`.
 *                Accepted only in cookieless-session mode, and then its cookie is
 *                never read: the session must be named in the hello.
 * - `null`     — anything else, including NO `Origin`. Refused. A non-browser
 *                client (another server) sets the header to the viewer's origin.
 *
 * `frameAncestors` embedders are deliberately NOT accepted: the page that talks
 * to this server is the framed viewer, whose origin is still the viewer's.
 */
function socketOriginVerdict(req) {
    const origin = req.headers.origin;
    if (typeof origin !== "string" || !origin) return null;
    if (origin === "null") return EMBEDDING.cookielessSessions ? "opaque" : null;
    let parsed;
    try { parsed = new URL(origin); } catch (_) { return null; }
    if (SOCKET_ORIGINS.has(parsed.origin)) return "same";
    const originHost = parsed.host.toLowerCase();
    const forwarded = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase();
    const host = String(req.headers.host || "").toLowerCase();
    return (host && originHost === host) || (forwarded && originHost === forwarded) ? "same" : null;
}

/** A `res` for code that reports a fatal core error by writing one; a socket has none. */
function discardedResponse() {
    const res = {
        headersSent: false, writableEnded: false,
        writeHead() { res.headersSent = true; return res; }, setHeader() {}, getHeader() { return undefined; },
        write() { return true; }, end() { res.writableEnded = true; },
    };
    return res;
}

/**
 * WebSocket upgrades: element socket routes (`/__socket/…`) and opted-in proxy
 * aliases (`/proxy/…`). Everything else is refused. See transport/socket-server.js
 * and src/TRANSPORT.md.
 */
const socketServer = createSocketServer({
    runtime: serverRuntime,
    logger,
    hooks: {
        accepting: () => EXTENSIONS_READY && !shuttingDown,
        originVerdict: socketOriginVerdict,
        cookielessSessions: () => EMBEDDING.cookielessSessions,
        // `res: null` makes this a read: no write-back is scheduled, so a socket
        // handler's in-place session mutations are NOT persisted (documented).
        // A cookie and the hello-named id are never mixed in one lookup.
        readSession: (req, explicitId) => getSession(
            { headers: explicitId ? { 'x-xopat-session': explicitId } : { cookie: req.headers.cookie } }, null),
        selectDeployment: (req, urlObj, session) =>
            selectBoundDeployment(DEPLOYMENT_DEFS, requestedDeploymentOf(req, urlObj), session?.deployments),
        buildCore: (req, requested, withPlugins) =>
            initViewerCoreAndPlugins(req, discardedResponse(), true, withPlugins, requested),
        resolveDeploymentId: (requested) => resolveDeploymentId(requested),
    },
});
server.on('upgrade', (req, socket, head) => socketServer.handleUpgrade(req, socket, head));

/**
 * Socket-level timeouts. None of these were configured, so Node's defaults
 * applied — in particular a 5s `keepAliveTimeout`, which is the classic source
 * of sporadic 502s behind a reverse proxy that assumes it may reuse an idle
 * connection for longer than the origin will hold it.
 *
 * `requestTimeout` is deliberately generous rather than tight: streaming RPC
 * responses (chat turns, dictation) legitimately stay open for many minutes,
 * and cutting one is a data-loss event for the user, not a tidy-up. The
 * protections that actually bound work are the per-method `timeoutMs`, the body
 * caps, and the concurrency gates — not this.
 */
server.keepAliveTimeout = Math.max(1000, Number(process.env.XOPAT_KEEPALIVE_TIMEOUT_MS) || 75_000);
// Must exceed keepAliveTimeout, or a connection can be closed between the
// headers arriving and the handler seeing them.
server.headersTimeout = Math.max(server.keepAliveTimeout + 5000,
    Number(process.env.XOPAT_HEADERS_TIMEOUT_MS) || 90_000);
// 0 (the default) disables the whole-request timeout — see the note above. A
// plain `??` would not help here: Number(undefined) is NaN, not undefined.
const requestTimeoutMs = Number(process.env.XOPAT_REQUEST_TIMEOUT_MS);
server.requestTimeout = Number.isFinite(requestTimeoutMs) ? Math.max(0, requestTimeoutMs) : 0;
server.maxHeadersCount = 200;

// Load module/plugin server extensions (e.g. auth verifiers) BEFORE accepting
// connections, so a module-provided verifier is registered ahead of the first
// gated request. See XopatServerRuntime.loadServerExtensions / src/AUTH.md.
function startListening() {
    server.listen(constants.SERVER.PORT, constants.SERVER.HOST, onListening);
}

/**
 * Readiness, distinct from liveness.
 *
 * `/health` answers 200 from the very top of the handler and always has — but
 * `startListening` runs in `.finally()`, so the port opens even when
 * `loadServerExtensions()` rejected. A worker with no registered RPC methods
 * therefore looked perfectly healthy to an orchestrator, which would happily
 * route traffic to it. `/ready` is the one that knows the difference.
 */
let EXTENSIONS_READY = false;
let EXTENSIONS_ERROR = null;

/**
 * Publish every deployment's server-config snapshot before any element code
 * runs, and fix the default. Without it a deployment's ctx-free config read
 * (`XOPAT_SERVER.getStaticModuleConfig`) had nothing to resolve until that
 * deployment's first plugin-loading request, and `register()` ran as `base`
 * even when the env names a `defaultDeployment`.
 */
function publishDeploymentSnapshots() {
    const ids = [null, ...Object.keys(DEPLOYMENT_DEFS.deployments || {})];
    for (const id of ids) {
        try {
            const core = getCore(constants.ABSPATH, PROJECT_PATH,
                fs.existsSync,
                p => fs.readFileSync(p, { encoding: 'utf8', flag: 'r' }),
                key => process.env[key],
                false,
                { version: STARTUP_VERSION, deployment: id },
            );
            if (core.exception) throw core.exception;
            loadPlugins(core, fs.existsSync, p => fs.readFileSync(p, { encoding: 'utf8', flag: 'r' }), i18n);
            if (core.exception) throw core.exception;
            setServerConfigSnapshot(core, { asDefault: id === null });
        } catch (e) {
            logger.error?.(`[deployments] could not publish the config snapshot of '${id ?? "default"}':`, e?.message || e);
        }
    }
}

Promise.resolve()
    // Baseline for change detection, before anything can be cached.
    .then(() => coreSources.check())
    .then(() => publishDeploymentSnapshots())
    .then(() => serverRuntime.loadServerExtensions())
    // Anonymous principals are derived from the browser session, so anything a
    // module stores under `sess:<id>` must die with it. Publish the hook rather
    // than coupling this file to any module that keeps such state.
    .then(() => { if (globalThis.XOPAT_SERVER) globalThis.XOPAT_SERVER.onSessionEvicted = onSessionEvicted; })
    .then(() => { EXTENSIONS_READY = true; })
    .catch(e => {
        EXTENSIONS_ERROR = e;
        logger.error("Server extension registration failed:", e);
    })
    .finally(startListening);

/**
 * Ordered, bounded shutdown.
 *
 * Previously there was no SIGTERM/SIGINT handler anywhere in `server/`, so
 * `docker stop` killed the process outright: in-flight NDJSON streams were
 * severed without a terminal record, and session write-backs queued on
 * `res.on('finish')` never ran. Both are user-visible losses.
 *
 * The grace window is long on purpose (see cluster-index.js) — keep it under
 * the orchestrator's own kill timeout.
 */
const SHUTDOWN_GRACE_MS = Math.max(1000, Number(process.env.XOPAT_SHUTDOWN_GRACE_MS) || 120_000);
let shuttingDown = false;

async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    EXTENSIONS_READY = false;          // fail readiness immediately: stop new traffic
    logger.info(`[process] ${signal} received — draining (grace ${SHUTDOWN_GRACE_MS}ms)`);

    const hardStop = setTimeout(() => {
        logger.error('[process] drain exceeded the grace window; exiting anyway');
        process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    hardStop.unref();

    try {
        // 0. Sockets first. Unlike a request, a socket does not finish on its
        // own — `server.close()` below would wait on every one of them until the
        // grace window ran out. A close frame (1001) also tells the client this
        // was deliberate, where a severed connection reads as a network fault it
        // would retry against a dying process.
        const sockets = socketServer.closeAll('SERVER_SHUTDOWN');
        if (sockets) logger.info(`[process] closed ${sockets} open socket(s)`);

        // 1. Stop accepting. In-flight requests keep running.
        await new Promise((resolve) => server.close(resolve));

        // 2. End streams with a terminal record rather than a severed socket.
        const closed = serverRuntime.closeActiveStreams?.('Server is shutting down') || 0;
        if (closed) logger.info(`[process] closed ${closed} in-flight stream(s)`);

        // 3. Let the 'finish' handlers that persist sessions actually run.
        await new Promise((resolve) => setImmediate(resolve));

        // 4. Release storage: flushes what the drivers hold and hands back the
        // sweeper lease so the next process does not wait it out.
        // `getServerStorage()` hands back `{storage, cache}`; the broker with the
        // sweeper lease and the drivers is the `storage` half.
        await getServerStorage()?.storage?.dispose?.();

        // 5. Push what the log stream still holds. Its whole contract is that a
        // record never delays a request, which means at any moment up to one
        // batch is queued — and the records describing a shutdown are exactly the
        // ones an operator goes looking for afterwards.
        await LOGGING?.flushStreams?.();
    } catch (e) {
        logger.error('[process] error during shutdown', e);
    } finally {
        clearTimeout(hardStop);
        logger.info('[process] shutdown complete');
        process.exit(0);
    }
}

process.on('SIGTERM', () => { shutdown('SIGTERM'); });
process.on('SIGINT', () => { shutdown('SIGINT'); });
function onListening() {
    const ENV = process.env.XOPAT_ENV;
    const existsDefaultLocation = fs.existsSync(`${constants.ABSPATH}env${path.sep}env.json`);
    if (!ENV && existsDefaultLocation) {
        logger.info("Using env/env.json..");
    } else if (ENV) {
        if (fs.existsSync(ENV)) logger.info("Using static ENV from ", ENV);
        else logger.info("Using configuration from XOPAT_ENV: ", ENV.substring(0, 31) + "...");
    } else {
        logger.info("Using default ENV (no overrides).");
    }

    const port = constants.SERVER.PORT;
    const scheme = port === 443 ? "https" : "http";
    const host = constants.SERVER.HOST === "0.0.0.0" ? "localhost" : constants.SERVER.HOST;
    const url = ["80", "443"].includes(port) ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
    logger.info(`The server is listening on ${url} ...`);
    if (EXPOSE_SCHEME_ROUTES) {
        logger.info(`  To manually create and run a session, open ${url}/dev_setup`);
        logger.info(`  To inspect the deployment-aware session schema, open ${url}/scheme`);
        logger.info(`  To inspect the raw machine-readable schema output, open ${url}/scheme_raw`);
        logger.info(`  To inspect the raw extended schema output, open ${url}/scheme_raw_extended`);
    } else {
        logger.info(`  /dev_setup and /scheme* are disabled (not dev mode). Enable with core.server.exposeSchemeRoutes.`);
    }
    logger.info(`  To open using GET, provide ${url}?slides=slide,list&masks=mask,list`);
    logger.info(`  To open using JSON session, provide ${url}#urlEncodedSessionJSONHere`);
    logger.info(`                                      or sent the data using HTTP POST`);
    logger.info(`  The session description is available in src/README.md`);
    printPublishedExamples(url);
}

/**
 * Print `core.server.secure.examples` as ready-to-open URLs.
 *
 * Nothing declared prints nothing — no empty header. A malformed record prints a
 * warning and the rest still print: the whole point is answering "what can I open
 * here", so one bad entry must not take the answer down with it.
 */
function printPublishedExamples(url) {
    let entries;
    try {
        entries = buildExampleEntries(constants.ABSPATH, PUBLISHED_EXAMPLES, url);
    } catch (e) {
        logger.warn?.('[examples] could not build example sessions:', e?.message || e);
        return;
    }
    if (!entries.length) return;

    logger.info(`  Example sessions published by this deployment:`);
    for (const entry of entries) {
        logger.info(`    [${entry.id}] ${entry.name}`);
        if (entry.description) logger.info(`      ${entry.description}`);
        if (entry.note) logger.info(`      ${entry.note}`);
        if (entry.url) {
            logger.info(`      ${entry.url}`);
        } else {
            logger.warn?.(`      unavailable: ${entry.warning}`
                + (entry.source ? ` (${entry.source})` : ""));
        }
    }
}
