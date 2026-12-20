"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const constants = require("./constants");
const {
    findNearestItemRoot,
    getServerBuildDir,
    SERVER_FILE_RE,
    manifestHasSource,
    loadServerModuleFromFile: loadServerModuleFile,
} = require("./server-module-loader");

const {
    SsrfBlockedError,
    UpstreamRequestError,
    validateUpstreamUrl,
    safeFetch,
    safeRequest,
} = require("./ssrf-guard");

const {
    getServerStorage,
    setStorageConfig,
    StorageConfigError,
} = require("./storage");

const {
    getServerLogging,
    setLoggingConfig,
} = require("./logging");

const roles = require("./roles");
const { ServerHttpClient, HTTPError } = require("./transport/http-client");
const { ServerSocketClient, guardedWebSocketConstructor } = require("./transport/socket-client");
const { transportCore } = require("./transport/core");
const {
  currentDeployment, setDefaultDeployment, deploymentState, partitionStorage, partitionCache,
} = require("./deployment-scope");

/**
 * The viewer core config a role decision resolves against.
 *
 * Every RPC ctx carries it; a server-route ctx may not, and a role check with
 * no config resolves against no definitions — which is "nothing is denied", the
 * same answer an unconfigured deployment gives everywhere else.
 */
function resolveCore(ctx) {
  return ctx?.core || {};
}

// `auth.js` only depends on ./utils, so this is cycle-free.
const {
    verifyJwtToken,
    normalizePrincipalUser,
    requireRpcAuthContext,
    resolveVerifierContext,
    RpcAuthContextError,
    RpcAuthUnavailableError,
    setSessionAllowedProxies,
    proxyAliasAllowedForSession,
    checkProxyCredentialGate,
} = require("./auth");

/**
 * JSON safe to interpolate into a `<script>` body.
 *
 * `JSON.stringify` escapes quotes and backslashes but NOT `<`, so a value
 * containing `</script>` closes the tag and everything after it is parsed as
 * HTML. U+2028/U+2029 are escaped too: legal inside a JSON string, but literal
 * line terminators in JS source, so an unescaped one is a syntax error.
 *
 * Use this for EVERY interpolation into a `<script>` body — including values
 * that look operator-controlled today. `undefined` collapses to `null` so the
 * result is always valid JS.
 *
 * Lives here (not in index.js) so module server routes rendering their own
 * pages can reach it via `XOPAT_SERVER.jsonForScript`.
 */
// U+2028/U+2029 are built with fromCharCode: raw ones are LineTerminators
// (a syntax error inside a regex literal) and easy to mangle in transit.
const LINE_SEP = String.fromCharCode(0x2028);
const PARA_SEP = String.fromCharCode(0x2029);
const SCRIPT_ESCAPES = Object.freeze({
    "<": "\\u003c",
    [LINE_SEP]: "\\u2028",
    [PARA_SEP]: "\\u2029",
});
const SCRIPT_UNSAFE_CHARS = new RegExp("[<" + LINE_SEP + PARA_SEP + "]", "g");
function jsonForScript(value) {
    return JSON.stringify(value === undefined ? null : value)
        .replace(SCRIPT_UNSAFE_CHARS, (ch) => SCRIPT_ESCAPES[ch]);
}

/**
 * Escape a value for interpolation into HTML *text* or an attribute value.
 * NOT a sanitizer — it does not make untrusted markup safe to render, it makes
 * a string render as that literal string. For a `<script>` body use
 * {@link jsonForScript} instead; escaping is not the same problem there.
 */
const HTML_UNSAFE_CHARS = /[&<>"']/g;
const HTML_ESCAPES = Object.freeze({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
});
function escapeHtml(value) {
    return String(value === undefined || value === null ? "" : value)
        .replace(HTML_UNSAFE_CHARS, (ch) => HTML_ESCAPES[ch]);
}

function getItemServerBuildDir(runtime, file) {
    return getServerBuildDir(runtime, file);
}

function getSecureRoot(ctx) {
  return ctx?.secure || ctx?.core?.CORE?.server?.secure || {};
}

// Canonical operator-set dev flag (XOPAT_DEV_MODE / --dev), baked onto
// core.CORE.server.devMode. Server modules should gate dev-only behavior on
// this instead of inventing their own XOPAT_*_DEBUG env var. Client-side, the
// equivalent is APPLICATION_CONTEXT.getOption("debugMode").
function isDevMode(ctx) {
  return ctx?.core?.CORE?.server?.devMode === true;
}

function getAuthorRoot(ctx) {
  return ctx?.core?.CORE_AUTHOR_SECURE || {};
}

function getSecureModules(ctx) {
  return getSecureRoot(ctx).modules || {};
}

function getSecurePlugins(ctx) {
  return getSecureRoot(ctx).plugins || {};
}

// Author tier (server.json contents minus `requiredConfig`) layered under
// the deployer tier. Deployer values win on overlap; nested keys merge
// per-leaf when `core.objectMergeRecursiveDistinct` is available.
function composeSecure(ctx, author, deployer) {
  const hasAuthor = author && typeof author === "object" && Object.keys(author).length > 0;
  const hasDeployer = deployer && typeof deployer === "object" && Object.keys(deployer).length > 0;
  if (!hasAuthor) return hasDeployer ? deployer : {};
  if (!hasDeployer) return author;
  // objectMergeRecursiveDistinct uses `this` for recursion, so call it as
  // a method on core (not an unbound reference).
  if (ctx?.core && typeof ctx.core.objectMergeRecursiveDistinct === "function") {
    return ctx.core.objectMergeRecursiveDistinct(JSON.parse(JSON.stringify(author)), deployer);
  }
  return { ...author, ...deployer };
}

function getSecureModuleConfig(ctx, moduleId) {
  const id = moduleId || ctx?.itemId;
  const deployer = getSecureModules(ctx)?.[id] || {};
  const author = (getAuthorRoot(ctx).modules || {})[id] || {};
  return composeSecure(ctx, author, deployer);
}

function getSecurePluginConfig(ctx, pluginId) {
  const id = pluginId || ctx?.itemId;
  const deployer = getSecurePlugins(ctx)?.[id] || {};
  const author = (getAuthorRoot(ctx).plugins || {})[id] || {};
  return composeSecure(ctx, author, deployer);
}

function getSecureItemConfig(ctx, explicitId) {
  const id = explicitId || ctx?.itemId;
  if (ctx?.kind === "module") return getSecureModuleConfig(ctx, id);
  if (ctx?.kind === "plugin") return getSecurePluginConfig(ctx, id);
  return {};
}

// ── Ctx-free config access ───────────────────────────────────────────────────
//
// Every accessor above needs a request `ctx`. A lot of module state is built
// LAZILY and outside any request (a store constructed on first use, a retention
// policy read at import), which is exactly how modules ended up reading
// `process.env` instead of the server config. The snapshot closes that gap: core
// republishes the composed config on every core build, and module code reads its
// own block without a ctx.
//
// A ctx, when you have one, is still preferable — it is the live per-request
// config rather than the last published build.
const CONFIG_SNAPSHOT_KEY = "__XOPAT_SERVER_CONFIG_SNAPSHOT__";

/**
 * Publish the composed server config. Called by core on every core build.
 *
 * Kept per named deployment (`server/templates/javascript/deployments.js`):
 * `core.server.secure` may differ between them. The default deployment is fixed
 * by core at boot (`asDefault`), or — before that — by a build that resolved the
 * default because it named none. A request naming a deployment never moves it:
 * otherwise the first request after a restart decided which deployment's config
 * every ctx-free reader (verifiers, timers, module load) would see.
 */
function setServerConfigSnapshot(core, { asDefault = false } = {}) {
  const secure = core?.CORE?.server?.secure || core?.CORE_SECURE || {};
  const deployment = core?.DEPLOYMENT || core?.CORE?.deployment || { id: "base" };
  const store = globalThis[CONFIG_SNAPSHOT_KEY] || { byDeployment: {}, defaultId: null };
  store.byDeployment[deployment.id] = {
    CORE: {
      server: { secure, devMode: core?.CORE?.server?.devMode === true },
    },
    CORE_AUTHOR_SECURE: core?.CORE_AUTHOR_SECURE || { plugins: {}, modules: {} },
    objectMergeRecursiveDistinct: typeof core?.objectMergeRecursiveDistinct === "function"
      ? core.objectMergeRecursiveDistinct.bind(core)
      : undefined,
  };
  if (asDefault) store.defaultFixed = true;
  if (asDefault || (!store.defaultFixed && (!deployment.requested || deployment.fellBack))) {
    store.defaultId = deployment.id;
  }
  globalThis[CONFIG_SNAPSHOT_KEY] = store;
  if (store.defaultId) setDefaultDeployment(store.defaultId);
}

/**
 * A synthetic ctx over the published snapshot, or `null` before the first build.
 * Without `deploymentId` the default deployment's. Never another deployment's:
 * a deployment with no snapshot reads as unconfigured rather than borrowing the
 * default's secure config (core publishes every deployment at boot, so this is
 * only reachable before boot finished).
 */
function snapshotCtx(kind, itemId, deploymentId) {
  const store = globalThis[CONFIG_SNAPSHOT_KEY];
  if (!store) return null;
  const core = deploymentId ? store.byDeployment[deploymentId] : store.byDeployment[store.defaultId];
  if (!core) return null;
  return { core, kind, itemId, secure: core.CORE.server.secure };
}

/**
 * The composed (author ⊕ deployer) server config of a plugin/module, without a
 * request ctx. Returns `{}` before core has published a snapshot — treat that as
 * "defaults", never as "configured empty". Reads the running deployment's config
 * (`deployment-scope.js`); `deploymentId` overrides that for core's own callers.
 */
function getStaticItemConfig(kind, id, deploymentId) {
  const ctx = snapshotCtx(kind, id, deploymentId ?? currentDeployment());
  return ctx ? getSecureItemConfig(ctx, id) : {};
}

/**
 * A proxy alias as server code may use it: `XOPAT_SERVER.http({proxy})` /
 * `.socket({proxy})`. Reads the RUNNING deployment's `secure.proxies`, and applies
 * the same config-shape gate the browser-facing proxy does — an alias that
 * attaches operator credentials while enforcing no authentication is refused here
 * too, so a misconfiguration cannot be reached around through server code.
 *
 * The destination is still judged by the SSRF guard when the request is made: a
 * private upstream needs the operator allowlist (`XOPAT_SSRF_ALLOWED_HOSTS` /
 * `_CIDRS`), exactly as for any other server-side call.
 */
function resolveProxyAlias(alias) {
  const secure = snapshotCtx(null, null, currentDeployment())?.secure || {};
  const proxies = secure.proxies;
  const config = proxies && Object.prototype.hasOwnProperty.call(proxies, alias) ? proxies[alias] : null;
  if (!config || typeof config.baseUrl !== "string") {
    throw new Error(`Proxy alias ${JSON.stringify(alias)} is not configured in this deployment.`);
  }
  const gate = checkProxyCredentialGate(alias, config, secure);
  if (!gate.ok) throw new Error(gate.message);
  return { baseUrl: config.baseUrl, headers: config.headers || {}, timeoutMs: Number(config.timeoutMs) || undefined };
}

/**
 * The outbound transport factories (`src/TRANSPORT.md`). Built once: they hold
 * no state, and `socket.webSocketConstructor` hangs off the factory itself.
 */
function createTransportFactories(logging) {
  const deps = { resolveProxy: resolveProxyAlias, log: (channel) => logging.log(channel) };
  const httpFactory = (options) => new ServerHttpClient(options, deps);
  const socketFactory = (options) => new ServerSocketClient(options, deps);
  socketFactory.webSocketConstructor = (options) => guardedWebSocketConstructor(options);
  return { http: httpFactory, socket: socketFactory };
}

function getSecureValue(ctx, pathLike, fallback) {
  const parts = Array.isArray(pathLike) ? pathLike : String(pathLike || "").split(".").filter(Boolean);
  let cur = getSecureRoot(ctx);
  for (const key of parts) {
    if (!cur || typeof cur !== "object" || !(key in cur)) return fallback;
    cur = cur[key];
  }
  return cur === undefined ? fallback : cur;
}

function requireSecureValue(ctx, pathLike) {
  const value = getSecureValue(ctx, pathLike, undefined);
  if (value === undefined || value === null || value === "") {
    throw new Error(`Missing secure configuration: ${Array.isArray(pathLike) ? pathLike.join(".") : pathLike}`);
  }
  return value;
}

/**
 * The verifier-context entry for a context id, main-context aliases applied
 * ("core" / "default" / "" all name the viewer's main identity).
 *
 * BREAKING (was: `rpcAuth[key] || rpcAuth.default`): an unknown *named* context
 * now returns `null` instead of silently falling back to `default`, and the
 * lookup no longer walks the prototype — `getRpcAuthConfig(ctx, "__proto__")`
 * used to hand back `Object.prototype`. Three lookups that disagreed on the
 * fallback rule is what produced this whole class of bug; they share one
 * resolver now.
 */
function getRpcAuthConfig(ctx, contextId) {
  const secure = getSecureRoot(ctx);
  const contexts = secure.rpcVerifiers || secure.rpcAuth || {};
  const key = contextId || ctx?.contextId;
  const resolved = resolveVerifierContext(contexts, key);
  return resolved.found ? (resolved.entry ?? null) : null;
}

function getProxyConfig(ctx, alias) {
  return getSecureRoot(ctx).proxies?.[alias] || null;
}

// ── The principal ────────────────────────────────────────────────────────────

/**
 * The caller's identity, as one opaque string: `user:<id>` when a verifier
 * established an identity, `sess:<id>` for an anonymous-but-tracked browser.
 *
 * THROWS when neither exists. A request with no principal is unauthorized; it
 * must never fall through to a shared bucket. Use this for ownership stamps and
 * per-user storage scopes — never `ctx.user?.id ?? null`, which collapses every
 * anonymous caller into one mutually-readable identity.
 *
 * `ctx.principal` is populated by the RPC runtime; the fallback derivation keeps
 * modules working against an older core and on non-RPC ctx shapes (server routes).
 */
function resolvePrincipal(ctx) {
  const principal = tryResolvePrincipal(ctx);
  if (!principal) {
    throw new Error("Cannot resolve principal: no authenticated user and no server session.");
  }
  return principal;
}

/** {@link resolvePrincipal} that reports `null` instead of throwing. */
function tryResolvePrincipal(ctx) {
  if (typeof ctx?.principal === "string" && ctx.principal) return ctx.principal;
  const userId = ctx?.user?.id;
  if (typeof userId === "string" && userId) return `user:${userId}`;
  const sessionId = ctx?.session?.id;
  if (sessionId) return `sess:${String(sessionId)}`;
  return null;
}

function parseServerTarget(target) {
  if (!target) throw new Error("Server target is required.");
  if (typeof target === "object") return target;

  const value = String(target).trim();
  const match = value.match(/^(plugin|module):([^/]+)(?:\/(.+))?$/);
  if (match) {
    return { kind: match[1], id: match[2], path: match[3] || "index" };
  }

  if (value.startsWith("./") || value.startsWith("../")) {
    return { kind: "self", path: value };
  }

  throw new Error(`Unsupported server target '${value}'. Use 'plugin:<id>/<path>' or 'module:<id>/<path>'.`);
}

function getItemFromRuntime(runtime, kind, id) {
  if (!runtime?.registry?.[kind]?.[id]) {
    throw new Error(`Unknown ${kind} '${id}'.`);
  }
  return runtime.registry[kind][id];
}

/** Source extensions probed for a cross-element server target, in priority order. */
const SERVER_TARGET_EXTS = [".server.ts", ".server.mts", ".server.cts", ".server.mjs", ".server.js", ".server.cjs"];

/**
 * Does this server source exist?
 *
 * A packaged build does not ship sources — only the built bundles and the
 * manifest that records which source produced each — so `existsSync` would
 * answer "no" for every candidate and break every cross-element server import
 * (four chat plugin hosts resolve
 * `module:vercel-ai-chat-sdk/server/providerRegistration.server.ts` this way).
 * The manifest is the packaged stand-in; the candidate list and its order are
 * identical in both modes, so dev and release resolve to the same file.
 */
function serverSourceExists(file) {
  return constants.PACKAGED ? manifestHasSource(file) : fs.existsSync(file);
}

function tryServerFile(basePath) {
  const candidates = [];
  if (SERVER_FILE_RE.test(basePath)) {
    candidates.push(basePath);
  } else {
    candidates.push(...SERVER_TARGET_EXTS.map(ext => `${basePath}${ext}`));
    candidates.push(...SERVER_TARGET_EXTS.map(ext => path.join(basePath, `index${ext}`)));
  }
  return candidates.find(serverSourceExists) || null;
}

function resolveServerFile(runtime, ctx, target) {
  const parsed = parseServerTarget(target);

  let item;
  let relPath;

  if (parsed.kind === "self") {
    const current = getItemFromRuntime(runtime, ctx?.kind, ctx?.itemId);
    item = current;
    relPath = parsed.path;
  } else {
    item = getItemFromRuntime(runtime, parsed.kind, parsed.id);
    relPath = parsed.path || "index";
  }

  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const basePath = path.resolve(item.rootDir, normalized);
  const rootResolved = path.resolve(item.rootDir);

  if (!basePath.startsWith(rootResolved)) {
    throw new Error(`Server target path escapes item root: ${relPath}`);
  }

  const found = tryServerFile(basePath);
  if (!found) {
    throw new Error(`Unable to resolve server file '${relPath}' in ${item.kind} '${item.id}'.`);
  }
  return { item, file: found };
}

/**
 * Load a resolved server file.
 *
 * This used to be a SECOND, independently-drifted copy of the TypeScript
 * compiler: no in-flight dedup, no stale-failed-import retry, and its freshness
 * meta at `<outDir>/.meta.json` — one record per DIRECTORY, so two
 * `*.server.ts` files in the same folder overwrote each other's build stamp and
 * the two loaders never saw each other's cache while racing on the same
 * `.server-dist` tree. There is now exactly one compiler
 * (`server-module-loader.js`), which also holds the cross-process build lock.
 */
async function loadServerModuleFromFile(file, runtime) {
  return loadServerModuleFile(file, runtime);
}

async function importServerModule(ctx, runtime, target) {
    const resolved = resolveServerFile(runtime, ctx, target);
    return loadServerModuleFromFile(resolved.file, runtime);
}

async function importServerExport(ctx, runtime, target, exportName = "default") {
  const mod = await importServerModule(ctx, runtime, target);
  const value = exportName === "default" ? (mod.default ?? mod) : mod[exportName];
  if (value === undefined) {
    throw new Error(`Export '${exportName}' was not found for target '${typeof target === "string" ? target : JSON.stringify(target)}'.`);
  }
  return value;
}

const CACHE_SUBDIR_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/**
 * An absolute, created directory under the server runtime cache
 * (`XOPAT_CACHE_DIR`, default `<root>/server/.cache`).
 *
 * For working files a module owns outright. State that should be bounded,
 * swept, or operator-routable belongs in `XOPAT_SERVER.storage` instead — this
 * is the escape hatch, not the default.
 */
function getServerCacheDir(runtime, subdir) {
  const base = runtime?.cacheDir || constants.DEFAULT_CACHE_DIR;
  if (subdir === undefined || subdir === null || subdir === "") {
    fs.mkdirSync(base, { recursive: true });
    return path.resolve(base);
  }
  const rel = String(subdir).replace(/\\/g, "/");
  if (!CACHE_SUBDIR_RE.test(rel) || rel.includes("..")) {
    throw new Error(`Invalid server cache subdirectory: ${JSON.stringify(subdir)}`);
  }
  const baseResolved = path.resolve(base);
  const full = path.resolve(baseResolved, rel);
  if (!full.startsWith(baseResolved + path.sep)) {
    throw new Error("Server cache subdirectory escapes the cache root.");
  }
  fs.mkdirSync(full, { recursive: true });
  return full;
}

function createServerHelpers(runtime) {
  // Created once per process and parked on a global — see storage/index.js.
  const stores = getServerStorage(runtime) || {};
  // Same technique for the logging broker: this function runs on EVERY lazy
  // server-module load, and re-creating the broker would reset the ring buffer.
  const logging = getServerLogging({
    devMode: runtime?.devMode === true,
    baseConsole: console,
    getStorage: () => getServerStorage()?.storage || null,
  });
  const transport = createTransportFactories(logging);
  return {
    getSecureRoot,
    isDevMode,
  findNearestItemRoot,
      getItemServerBuildDir,
    getSecureModules,
    getSecurePlugins,
    getSecureModuleConfig,
    getSecurePluginConfig,
    getSecureItemConfig,
    // Ctx-free reads of the same config, for lazily-built state that has no
    // request in scope. Prefer the ctx variants when a ctx exists.
    getStaticItemConfig,
    getStaticModuleConfig: (id, deploymentId) => getStaticItemConfig("module", id, deploymentId),
    getStaticPluginConfig: (id, deploymentId) => getStaticItemConfig("plugin", id, deploymentId),
    getSecureValue,
    requireSecureValue,
    getRpcAuthConfig,
    getProxyConfig,
    // Which `/proxy/<alias>` targets a session may reach. Sessions start
    // unrestricted ('ALL') because they are minted anonymously; an auth module
    // narrows this on a completed login — `setSessionAllowedProxies(ctx.session,
    // ["cerit"])`, or 'NONE'. It is UI-independent authorization, enforced in the
    // proxy handler, and it survives the session write-back.
    setSessionAllowedProxies,
    proxyAliasAllowedForSession,
    // Caller identity. Prefer these over reading ctx.user directly — see the
    // "The principal" section of server/node/README.md.
    resolvePrincipal,
    tryResolvePrincipal,
    // Caller ROLES, resolved from the verified token — the half of the roles
    // system that is authorization rather than UI gating. Prefer the
    // declarative `policy.<method>.capabilities` key over calling these; reach
    // for them when the answer depends on the record being touched (this
    // annotation's owner) rather than on the method alone.
    resolveRoles: (ctx) => roles.resolveRoles(ctx, resolveCore(ctx)),
    can: (ctx, capabilityId) => roles.can(ctx, capabilityId, resolveCore(ctx)).ok,
    explainCapability: (ctx, capabilityId) => roles.can(ctx, capabilityId, resolveCore(ctx)),
    // Enforce the auth context a RESOURCE requires, mid-request. Unlike the
    // request-time gate this cannot be steered by the caller: the context comes
    // from your record, not from the request body. Main-context spellings
    // ("core" / "default" / "") are aliases; a named sub-context never falls back.
    requireRpcAuthContext,
    RpcAuthContextError,
    // Throw from a verifier that has NO verdict (backend unreachable / timed out /
    // 5xx). Still refused, but as 503 RPC_VERIFIER_UNAVAILABLE + retriable instead
    // of 401, so a slow identity backend does not read as a logout.
    RpcAuthUnavailableError,
    // HS256 verify primitive, so a module that mints its own token (saml-auth)
    // can verify it without re-implementing JWT parsing.
    verifyJwtToken,
    normalizePrincipalUser,
    resolveServerFile: (ctx, target) => resolveServerFile(runtime, ctx, target),
    importServerModule: (ctx, target) => importServerModule(ctx, runtime, target),
    importServerExport: (ctx, target, exportName) => importServerExport(ctx, runtime, target, exportName),
    // SSRF-safe outbound HTTP. See server/node/ssrf-guard.js for the threat
    // model and what they do (and don't) cover. `safeRequest` is TOCTOU-safe
    // (connect-time validation) — prefer it for untrusted hostnames; `safeFetch`
    // is the global-fetch convenience for trusted/operator-configured upstreams.
    safeFetch,
    safeRequest,
    validateUpstreamUrl,
    SsrfBlockedError,
    // Classified transport failure (`code` UPSTREAM_UNREACHABLE / _TIMEOUT / _DNS
    // / _TLS, host-free `publicMessage`, original error as `cause`). Throw it —
    // or copy its `code`/`publicMessage` onto your own error — when you want the
    // RPC layer to tell the client WHY without naming the upstream in production.
    UpstreamRequestError,
    // The transport clients — one vocabulary with the browser's HttpClient /
    // SocketClient. `http(options)` is what new outbound HTTP should use
    // (request / fetchRaw / stream, retries, `proxy` aliases; built on
    // safeRequest). `socket(options).connect(path)` opens an SSRF-guarded
    // WebSocket and returns a SocketChannel; `socket.webSocketConstructor()` is
    // the guarded `WebSocket` class for SDKs that want a constructor. NEVER use
    // Node's global `WebSocket` here — it cannot be guarded. See src/TRANSPORT.md.
    ...transport,
    HTTPError,
    get SocketError() { return transportCore().SocketError; },
    // Server-side state. Two surfaces, picked by one question — can the value be
    // serialized? `cache` for promises / SDK clients / KeyObjects (in-process,
    // bounded, lost on restart by design); `storage` for anything that should be
    // bounded AND survivable AND operator-routable. A bare module-level `Map` is
    // neither, which is how the server grew unbounded in the first place.
    // `state` holds what is neither: plain long-lived objects of a module.
    // All three are per named deployment, without the caller doing anything.
    // See server/STORAGE.md.
    state: deploymentState,
    storage: stores.storage && partitionStorage(stores.storage),
    cache: stores.cache && partitionCache(stores.cache),
    StorageConfigError,
    // Server-side logging. `log(channel)` for a module-scoped logger
    // ("module.<id>[:sub]"); inside an RPC method prefer the pre-scoped `ctx.log`,
    // which already carries the request id and the hashed principal. Levels are
    // operator-controlled per channel via `core.server.logging` — do NOT add a
    // per-module debug env var, and put payload dumps on `log.sensitive(...)`
    // so they stay off unless an operator opted in. See server/LOGGING.md.
    log: (channel) => logging.log(channel),
    logFor: (ctx, sub) => logging.forCtx(ctx, sub),
    logging,
    // Output encoding for module server routes that render their own HTML.
    // `jsonForScript` for EVERY interpolation into a <script> body (JSON.stringify
    // does NOT escape `<`, so `</script>` in a value closes the tag); `escapeHtml`
    // for HTML text/attributes. Neither is a sanitizer — prefer not echoing
    // untrusted input at all, and log it instead.
    jsonForScript,
    escapeHtml,
    getServerCacheDir: (subdir) => getServerCacheDir(runtime, subdir),
  };
}

function installGlobalServerHelpers(runtime) {
  const helpers = createServerHelpers(runtime);
  globalThis.XOPAT_SERVER = Object.assign(globalThis.XOPAT_SERVER || {}, helpers);
  return globalThis.XOPAT_SERVER;
}

module.exports = {
  jsonForScript,
  escapeHtml,
  getSecureRoot,
  findNearestItemRoot,
  getSecureModules,
  getSecurePlugins,
  getSecureModuleConfig,
  getSecurePluginConfig,
  getSecureItemConfig,
  getStaticItemConfig,
  setServerConfigSnapshot,
  getSecureValue,
  requireSecureValue,
  getRpcAuthConfig,
  getProxyConfig,
  resolvePrincipal,
  tryResolvePrincipal,
  resolveRoles: roles.resolveRoles,
  canRole: roles.can,
  checkCapabilities: roles.checkCapabilities,
  parseServerTarget,
  resolveServerFile,
  loadServerModuleFromFile,
  importServerModule,
  importServerExport,
  createServerHelpers,
  installGlobalServerHelpers,
  getServerCacheDir,
  setStorageConfig,
  setLoggingConfig,
};
