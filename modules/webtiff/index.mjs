/**
 * TIFF support: decoder wiring, slide protocol, and shader auto-config.
 *
 * The decoder is libtiff compiled to WebAssembly (`dist/`, vendored). It
 * normalizes every channel to `[0,1]` and declares its encoding, so the ordinary
 * renderer shaders are already correct on TIFF data and this module ships none of
 * its own. What is left here:
 *
 *  - configure the decode transport: the bundle's worker pool decodes, and every
 *    byte is fetched on this thread through `HttpClient` (`openTiff`'s `fetch`);
 *  - install the tile source, which packs tiles the way the drawer wants them
 *    (`tile-source.mjs`);
 *  - register a `tiff` slide protocol so a `.tif`/`.tiff` background opens
 *    without a deployment writing its own protocol entry;
 *  - pick the built-in shader that fits the slide's channel layout, since the
 *    implicit `identity` layer only works for four-channel sources.
 *
 * This module replaces `geotiff`. Both register the `tiff` protocol, so a
 * deployment loads one or the other — see README, *Replacing `geotiff`*.
 *
 * Deployment knobs live in `include.json` (merged with `ENV.modules.webtiff`) and
 * are read through `moduleMeta` — deployment-trusted config, never session data.
 *
 * @module webtiff
 */

import { installWebTiffTileSource, decoderOptionsFrom } from "./tile-source.mjs";
import { registerRawTiffConverters } from "./raw-tiff.mjs";
import { describeTileSource, descriptorsDiffer } from "./tiff-metadata.mjs";
import { buildAutoShaders, shadersAreAutoOwned, stripAutoDerived } from "./auto-config.mjs";
import { measureChannelRanges } from "./tiff-statistics.mjs";
import { isEvictableSource, IDLE_GRACE_MS } from "./source-cache.mjs";
import { onDiagnostic, recycleIdleWorkers } from "./dist/web-tiff.mjs";

const MODULE_ID = "webtiff";
const meta = (key, fallback) => {
    const value = window.moduleMeta?.(MODULE_ID, key);
    return value === undefined ? fallback : value;
};

const debugEnabled = () => !!window.APPLICATION_CONTEXT?.getOption?.("debugMode");
const debug = (...args) => { if (debugEnabled()) console.info("[webtiff]", ...args); };

/**
 * Per-tile decode latency, aggregated. A pyramid is hundreds of tiles and the
 * question is never what one of them did.
 */
const stats = { tiles: 0, decodeMs: 0, maxMs: 0 };
const logLatency = (_label, ms) => {
    stats.tiles++;
    stats.decodeMs += ms;
    stats.maxMs = Math.max(stats.maxMs, ms);
    if (stats.tiles % 25 === 0) {
        debug(`decoded ${stats.tiles} tiles`,
            `| avg ${(stats.decodeMs / stats.tiles).toFixed(1)}ms`,
            `| max ${stats.maxMs.toFixed(1)}ms`);
    }
};

/**
 * The fetch every byte of every slide travels through.
 *
 * `HttpClient.createAdapter()` routes each URL to the client owning it (proxy
 * alias, JWT, CSRF) and sends a URL no protocol claims through the application's
 * client — which is exactly the policy this module wants, without knowing
 * anything about which deployment it is running in. There is no native-fetch
 * path: without the adapter no slide byte is requested at all.
 */
const adapter = window.HttpClient?.createAdapter?.();
if (!adapter) {
    console.error("[webtiff] HttpClient is unavailable; slides cannot be fetched.");
}
// A server that ignores `Range` is refused by the decoder's own byte source
// (`WebTiffHttpError`, status 200) before the body is read — web-tiff 0.2.
const httpFetch = adapter
    ? (url, init) => adapter.fetch(url, init)
    : () => Promise.reject(new Error("webtiff: HttpClient is unavailable; refusing to fetch without it."));

/**
 * Decoder warnings, once each.
 *
 * The decoder deduplicates them per drain, and a drain happens per message — so
 * a per-tile condition (there is at least one: data-mode tiles report
 * `encoding_channel_0_of_0` although their packs carry the right scale) would
 * otherwise print once per tile and bury everything else. Repeats are still
 * visible under `debugMode`.
 *
 * Keyed by `(file, code)`: the decoder now stamps each diagnostic with the
 * handle it came from, so one slide's benign warning no longer swallows another
 * slide's genuine version of the same code. `label` is the human name for that
 * handle — the data id, when the open passed one.
 *
 * `severity` decides the channel, not the wording. `info` marks a decision that
 * is correct and worth naming (a plane stack read as channels is the one this
 * deployment meets on every multichannel open); reporting those as warnings is
 * what taught people to read past the whole class.
 *
 * @param {{code?: string, message?: string, severity?: string, file?: number, label?: string}} warning
 */
const seenWarnings = new Set();
function reportDecoderWarning(warning) {
    const code = warning?.code || warning?.message || "unknown";
    const key = `${warning?.file ?? "-"}::${code}`;
    if (seenWarnings.has(key)) {
        debug("decoder (repeat):", warning?.message || code);
        return;
    }
    seenWarnings.add(key);
    const where = warning?.label ? ` [${warning.label}]` : "";
    const text = `[webtiff] decoder${where}: ${warning?.message || code}`;
    if (warning?.severity === "info") {
        // Not a problem, so not a warning. Still said once, because "why is this
        // slide five channels" is a real question with an answer here.
        console.info(text);
        return;
    }
    console.warn(text);
}

/**
 * The decoder's JS half raises diagnostics on whichever thread calls it, and
 * this module calls it on both: the pool's worker decodes, but channel parsing
 * and format merging happen here when a tile source is built. With nobody
 * subscribed the bundle writes straight to `console`, which is how the
 * `channels: "all"` notice appeared twice — once raw from that fallback, once
 * properly through the per-slide report.
 *
 * Subscribing routes it through the same reporting as everything else, so the
 * dedup, the severity split and the slide label apply once, in one place. The
 * worker subscribes separately for its own module instance.
 */
onDiagnostic?.(reportDecoderWarning);

/**
 * The decode transport, as `openTiff` options every open carries.
 *
 * The bundle's shared worker pool decodes; `fetch` makes the range requests run
 * on this thread through `HttpClient` and pulls the bytes into the worker
 * (web-tiff >= 0.2, *docs/remote.md*). The pool is created by the first open —
 * a deployment that never opens a TIFF pays nothing — and that first open's
 * `size`, `threads` and `cacheBudget` are the ones it keeps; every open passes
 * the same values, so which open is first does not matter.
 */
const transport = {
    fetch: httpFetch,
    size: Number(meta("decodeWorkers", 0)) || undefined,
    threads: !!meta("threads", false),
    blockSize: Number(meta("blockSize", 0)) || undefined,
    cacheBytes: Number(meta("workerCacheBytes", 0)) || undefined,
    cacheBudget: Number(meta("cacheBudget", 0)) || 0,
    onWarning: reportDecoderWarning,
};

/**
 * Give back the heap of workers left with no slide open.
 *
 * A WebAssembly heap never shrinks: closing a file frees space inside it, not
 * the heap. Replacing the worker is the only way to return it. The bundle never
 * touches a worker with a file open, so this is safe to call after any close.
 */
const recycleHeapBytes = Number(meta("recycleHeapBytes", 64 * 1024 * 1024));
let recyclePending = false;
function recycleIdleDecoders() {
    if (recyclePending || !(recycleHeapBytes > 0)) return;
    recyclePending = true;
    queueMicrotask(() => {
        recyclePending = false;
        recycleIdleWorkers({ minHeapBytes: recycleHeapBytes })
            .then(count => { if (count) debug(`recycled ${count} idle decode worker(s)`); })
            .catch(e => debug("recycling idle decode workers failed:", e?.message || e));
    });
}

/**
 * How the decoder should pack a tile. 8-bit packs when the file needs no more
 * than 8 bits, which halves the upload for an ordinary colour slide; a file that
 * needs more still gets RGBA16F, decided per tile by the decoder.
 */
const preferRGBA8 = meta("preferRGBA8", true) !== false;
const forceRGBA16F = !!meta("forceRGBA16F", false);

/**
 * The tile source, with the transport and the packing preferences baked in as
 * per-instance defaults.
 */
const WebTiffTileSource = installWebTiffTileSource(OpenSeadragon, {
    ...transport,
    logLatency: debugEnabled() ? logLatency : false,
    format: { gpu: { preferRGBA8, forceRGBA16F } },
});

// Tiles that are themselves TIFFs (WSI-Service `image_format=tiff`) are decoded
// by the same worker pool. Not an ownership claim — a converter edge, so replacing the
// `geotiff` module does not leave those deployments with undrawable tiles.
if (meta("decodeRawTiffTiles", true)) {
    registerRawTiffConverters(OpenSeadragon, {
        ...transport,
        // Each tile is its own short-lived file: its layout notices would be
        // keyed per tile and repeat for every tile of the slide.
        onWarning: undefined,
        format: { gpu: { preferRGBA8, forceRGBA16F, padAlpha: 1 } },
    });
}

debug("decoder installed | converter present:", !!OpenSeadragon.converter);

if (debugEnabled()) {
    // Which target a TIFF-encoded tile actually converts to. The conversion graph
    // picks by edge weight, and OSD's weights are not what the `learn()` arguments
    // suggest (see `raw-tiff.mjs`), so "is this slide going through the packed
    // path or through a canvas?" is worth one line instead of an investigation.
    try {
        const drawerFormats = ["rasterBlob", "context2d", "image", "gpuTextureSet"];
        const path = OpenSeadragon.converter?.getConversionPath?.("rawTiff", drawerFormats);
        debug("rawTiff converts as:", path
            ? path.map(step => step.target?.value ?? step.target).join(" → ")
            : "NO PATH — server-tiled TIFF tiles will not render");
    } catch (e) {
        debug("conversion-path probe failed:", e?.message || e);
    }
}

window.loadElementLocale?.("modules", MODULE_ID);

/**
 * Channel layouts already learned, keyed by data id. A TIFF only reveals its
 * layout once its header has been read; caching means every subsequent open of
 * the same slide is decided up front.
 */
const descriptors = new Map();

/**
 * Measured channel ranges, keyed by data id — the second half of the layout
 * question. The header says what the file *declares*; this says what it actually
 * contains, which is the only thing that can tell a 12-bit-in-16 slide from a
 * genuinely dim one. Costs one overview read per slide, so it is cached exactly
 * like the descriptor.
 */
const statistics = new Map();

/** How aggressively a measured range may seed the shader's window. */
const autoWindow = meta("autoWindow", "rescue");

/** Backgrounds already corrected once, so a mismatch cannot ping-pong. */
const corrected = new WeakSet();

function reportPlan(dataId, reason) {
    console.debug(`[webtiff] shader plan for ${dataId}: ${reason}`);
}

const specOf = (background) => (background?.dataReference !== undefined
    ? APPLICATION_CONTEXT?.config?.data?.[background.dataReference]
    : undefined);

const dataIdOf = (background) => {
    const spec = specOf(background);
    if (typeof spec === "string") return spec;
    if (spec && typeof spec === "object" && typeof spec.dataID === "string") return spec.dataID;
    return undefined;
};

/**
 * The protocol whose slides this module owns.
 *
 * Normally the one registered below. A deployment that declares its own
 * TIFF-backed protocol turns `registerSlideProtocol` off and names it here;
 * without that this module would own nothing up front and every slide would have
 * to be opened twice before rendering correctly.
 */
const PROTOCOL_ID = meta("protocolId", "tiff");

/**
 * Whether this module may configure a background — *before* any source exists.
 *
 * Ownership is the protocol that will serve the slide, never what its data id
 * looks like. A `.tif` served over DICOM, WSI-Service or any other protocol
 * belongs to that protocol: its module knows things about the slide this one does
 * not, and silently rewriting its shaders is a bug even when the file really is a
 * TIFF.
 *
 * `protocolIdFor` is the non-constructing half of `resolve` — asking with
 * `resolve` would build the foreign source (and issue its requests) just to
 * answer the question.
 *
 * @param {object} background background config entry
 * @return {boolean}
 */
const ownsBackground = (background) => {
    if (!background || Array.isArray(background)) return false;
    try {
        return window.SLIDE_PROTOCOLS?.protocolIdFor({
            spec: specOf(background),
            bgEntry: background,
            role: "background",
        }) === PROTOCOL_ID;
    } catch (e) {
        // A spec nothing can resolve is not ours either.
        return false;
    }
};

/**
 * Whether an opened world item is one of ours — the same question as
 * {@link ownsBackground}, asked once the source exists and can answer for itself.
 * A source that merely *describes* tiff-encoded samples (WSI-Service `/info`) is
 * not ours; only one this decoder built is.
 *
 * @param {object} source an OpenSeadragon TileSource
 * @return {boolean}
 */
const ownsSource = (source) => !!source && source instanceof WebTiffTileSource;

// Data ids may be bare file names when the deployment says where they live.
const baseUrl = meta("protocolBaseUrl", "");
const resolveUrl = (dataID) => {
    const id = String(dataID);
    if (!baseUrl || /^(https?:)?\/\//i.test(id)) return id;
    return baseUrl.replace(/\/+$/, "") + "/" + id.replace(/^\/+/, "");
};

/**
 * The URL a data id is served from — the cache key, and the only thing the
 * decoder ever sees.
 *
 * Both callers must agree on it: the protocol factory building the source for an
 * open, and the layout probe reading the header before that open. A protocol
 * declaring its own `httpClient` gives a proxied or prefixed base, so the id has
 * to go through the client as well — resolving it in one place and not the other
 * would build two sources for one slide, one of them pointed at a path the server
 * does not serve.
 *
 * @param {string} dataID
 * @param {object} [client] the protocol's HttpClient, when the caller has it
 * @return {string}
 */
function slideUrlFor(dataID, client) {
    const raw = resolveUrl(dataID);
    const owner = client ?? window.SLIDE_PROTOCOLS?.getClientForProtocol?.(PROTOCOL_ID);
    let url = raw;
    try {
        if (owner) url = owner.resolveUrl(raw);
    } catch (e) {
        // A client that cannot resolve leaves the id as written; the warning below
        // then reports where it really points, which is the useful half anyway.
    }
    warnIfViewerOrigin(dataID, url);
    return url;
}

/** Reported once per session: a data id that silently resolved to the viewer origin. */
let warnedViewerOrigin = false;

/**
 * The failure mode this module is easiest to misconfigure into.
 *
 * With no `protocolBaseUrl` and no protocol-level client, a relative data id
 * resolves against the *viewer* origin: every range request 404s and the only
 * symptom is a header the decoder cannot read. A deployment that really does
 * serve slides from the viewer is legitimate, so this is advisory — but it must
 * not be silent, and it must say which knob to reach for.
 *
 * Once per session, not per tile: the decoder never re-resolves a URL, but a
 * slide list asks about many slides and a viewport opens many tiles.
 *
 * @param {string} dataID the data id as written in the session
 * @param {string} url what it resolved to
 */
function warnIfViewerOrigin(dataID, url) {
    if (warnedViewerOrigin) return;
    // A configured base IS the deployment saying where the slides live, which is
    // exactly what this message asks for. A relative one (`/test/fixtures/data`)
    // is the normal shape when the viewer serves them itself — it follows
    // whatever port and origin the server bound — so warning about it would be
    // telling the operator to do the thing they just did.
    if (baseUrl) return;
    // An absolute URL — from an absolute data id or an absolute base — says where
    // it points, whether or not that is the viewer.
    if (/^(https?:)?\/\//i.test(url)) return;
    // A client claiming the URL means a transport is configured (a proxy alias,
    // an authenticated base). `getActiveClientForUrl` normalizes relative URLs
    // against the page before matching, so this is the accurate test.
    if (window.SLIDE_PROTOCOLS?.getActiveClientForUrl?.(url)) return;

    // Latched here, after every check — latching before them meant that in a
    // multi-viewer session the first slide to resolve consumed the one report
    // even when it had nothing to report, and the misconfigured second slide
    // was then silent.
    warnedViewerOrigin = true;
    let absolute = url;
    try {
        absolute = new URL(url, window.location.href).href;
    } catch (e) {
        // Keep it as written; it is only there to make the message concrete.
    }
    console.warn(
        `[webtiff] data id ${JSON.stringify(String(dataID))} for the "${PROTOCOL_ID}" protocol ` +
        `resolves against the viewer origin (${absolute}) — \`ENV.modules.webtiff.protocolBaseUrl\` ` +
        "is not set. If the viewer serves the slides itself, set it to their path to say so " +
        "explicitly; otherwise set it to the file server's base URL, or use absolute data ids. " +
        "See modules/webtiff/README.md, \"Where the slides live\". Reported once per session."
    );
}

/**
 * Sources already built, keyed by resolved URL, most recently used last.
 *
 * A source owns the parsed header, the level pyramid and — in the workers — the
 * decoder's block cache. Rebuilding one per open means re-reading the header and
 * re-fetching every block, which is what makes returning to a slide as slow as
 * opening it the first time.
 *
 * The cost of keeping them is real (one wasm block cache per worker that touched
 * the file), so the map is bounded: the least recently used source that no viewer
 * is showing is closed for good.
 */
const sources = new Map();
const maxOpenSlides = Math.max(1, Number(meta("maxOpenSlides", 4)) || 4);

/**
 * Whether any viewer is currently rendering this source.
 *
 * Also records that it *was* rendered, which is the fact eviction actually needs
 * — see {@link isEvictableSource}.
 */
function sourceInUse(source) {
    const viewers = window.VIEWER_MANAGER?.viewers;
    if (!Array.isArray(viewers)) return true;   // cannot tell: assume yes, never evict blindly
    for (const viewer of viewers) {
        const world = viewer?.world;
        if (!world) continue;
        for (let i = 0; i < world.getItemCount(); i++) {
            if (world.getItemAt(i)?.source === source) {
                source.__xopatWasShown = true;
                return true;
            }
        }
    }
    return false;
}

/**
 * Close the oldest idle sources until the cache is within its bound.
 *
 * "Idle" is decided by `isEvictableSource` (`source-cache.mjs`), which is where
 * the reasoning lives — the short version is that a source still opening is in
 * no viewer's world and must not be mistaken for one nobody wants, while a
 * ready one nobody mounted (a slide-list card) becomes idle after a quiet period.
 *
 * Runs on every insert and on every viewer close. When the map is still over its
 * bound because some sources are only *waiting* out that quiet period, it runs
 * once more after it — otherwise a slide list scrolled once and then left alone
 * would keep every card's slide open until the next insert.
 */
let trimTimer = null;
function trimSources() {
    if (sources.size <= maxOpenSlides) return;
    for (const [key, source] of sources) {
        if (sources.size <= maxOpenSlides) return;
        if (!isEvictableSource(source, sourceInUse(source))) continue;
        sources.delete(key);
        try {
            source.closeFile();
            recycleIdleDecoders();
            debug("closed idle slide", key);
        } catch (e) {
            console.warn("[webtiff] closing an idle slide failed:", e?.message || e);
        }
    }
    if (sources.size > maxOpenSlides && !trimTimer) {
        trimTimer = setTimeout(() => {
            trimTimer = null;
            trimSources();
        }, IDLE_GRACE_MS + 1000);
    }
}

// A closed viewer leaves its slides in no world: give the bound a chance to act
// now rather than at the next open.
window.VIEWER_MANAGER?.broadcastHandler?.("close", () => trimSources());

/**
 * Point a source at the client that owns its URL.
 *
 * The bytes route themselves (the `HttpClient` adapter matches the URL against the
 * registry's clients), but everything *else* that talks to a slide — ICC
 * profiles, thumbnails, the z-plane prefetcher — reads `__xopatHttpClient` off
 * the source. A cached source must get it too: the layout probe builds the
 * source before the protocol factory is ever called, so on that path the
 * factory's stamp would land on a source nobody returns.
 *
 * @param {object} source
 * @param {object} [client]
 */
function stampClient(source, client) {
    if (client && source && !source.__xopatHttpClient) source.__xopatHttpClient = client;
}

/**
 * The identity of one *rendering* of a file, which is not the same thing as the
 * file.
 *
 * Layout options — `planeIndex`, `layout`, `pyramid` — choose which directories
 * of the file the level pyramid is built from, and that decision is made once,
 * when the header is parsed. Two backgrounds naming the same URL with different
 * plane selections are therefore two sources, and keying either the source cache
 * or `tileSourceId` on the URL alone would hand the second one the first one's
 * pyramid. `channels` and `interpretation` are deliberately *not* part of the key:
 * they are per-read parameters, so one open file serves both.
 *
 * The suffix is empty for a slide with no options, which is the overwhelming
 * majority — so the ordinary key stays exactly the URL, and every per-slide cache
 * already keyed by `tileSourceId` keeps its entries.
 *
 * @param {string} url
 * @param {{layout?: object}} [decoderOptions] from `decoderOptionsFrom`
 * @return {string}
 */
function slideKeyFor(url, decoderOptions) {
    const layout = decoderOptions?.layout;
    if (!layout) return url;
    // Sorted, so two entries spelling the same selection in a different key order
    // are one slide and not two.
    const parts = Object.keys(layout).sort().map(key => `${key}=${layout[key]}`);
    return parts.length ? `${url}#${parts.join(",")}` : url;
}

/**
 * Build (or reuse) the source for a resolved URL.
 * @param {string} url
 * @param {object} [client] the protocol's HttpClient, when it declares one
 * @param {object} [decoderOptions] layout/format options from the slide's entry
 * @return {object} the tile source; possibly still parsing its header
 */
function sourceFor(url, client, decoderOptions) {
    const key = slideKeyFor(url, decoderOptions);
    const cached = sources.get(key);
    // Only reuse a source that actually parsed: one that failed would otherwise
    // pin its failure for the rest of the session.
    if (cached && cached._ready) {
        sources.delete(key);
        sources.set(key, cached);       // refresh recency
        stampClient(cached, client);
        cached._lastActivity = Date.now();
        return cached;
    }
    if (cached && !cached.__xopatOpenFailure) {
        stampClient(cached, client);
        cached._lastActivity = Date.now();
        return cached;                  // still opening
    }

    // Layout options must be here rather than in a later `setSourceOptions`: the
    // header read starts inside this constructor, and the level pyramid it
    // resolves is what `planeIndex` / `layout` decide.
    const source = new WebTiffTileSource(url, decoderOptions ? { ...decoderOptions } : {});
    // The identity everything per-slide is keyed by (preview cache, visited
    // slides, virtualization detectors). The URL is a correct id here because
    // this protocol serves one file per URL — unlike DICOMweb, which shares one
    // base URL across slides — and `slideKeyFor` separates two plane selections
    // of that one file, which really are two different pictures.
    source.tileSourceId = key;
    stampClient(source, client);
    // The header read is already in flight, so an `open-failed` can fire before
    // the open pipeline subscribes; record it where `awaitSourceReady` looks.
    source.addHandler("open-failed", (e) => {
        source.__xopatOpenFailure = (typeof e?.message === "string" ? e.message : e?.message?.message)
            || "[webtiff] the slide failed to open";
    });
    // The quiet period that makes a never-mounted source idle starts when it is
    // ready, not when it was requested — a slow header must not arrive already
    // expired and be closed before its open can mount it.
    source._lastActivity = Date.now();
    source.promises?.ready?.promise?.then(
        () => { source._lastActivity = Date.now(); },
        () => {});
    sources.set(key, source);
    trimSources();
    return source;
}

/**
 * Build (or reuse) the source for a data id and wait for its header.
 *
 * Reached through {@link ensureSlideLayout}, from an awaited `before-open` or from
 * the preview hook, so the channel layout is known *before* the shader
 * configuration is assembled. The alternative — correcting after the open — can
 * only change a layer's type, not its params, which is why a first open would
 * render with the wrong colour and a second one correctly.
 *
 * @param {string} dataId
 * @param {object} [decoderOptions] the slide's resolved layout/format options
 * @return {Promise<object|undefined>} the ready source, or undefined on failure
 */
async function readySourceFor(dataId, decoderOptions) {
    // The same client the protocol factory will be handed, and the same options.
    // Resolving without either would give a different key — and the key is both
    // the cache key and `tileSourceId`, so the probe and the open would build two
    // sources for one slide and read its header twice.
    const client = window.SLIDE_PROTOCOLS?.getClientForProtocol?.(PROTOCOL_ID);
    const url = slideUrlFor(dataId, client);
    const source = sourceFor(url, client, decoderOptions);
    if (source._ready) return source;

    try {
        // `promises.ready` is a *deferred* (`{promise, resolve, reject}`), not a
        // promise. Awaiting the deferred itself is a no-op — it has no `then`, so
        // it settles on the next microtask with the header still unread and the
        // background left on the implicit `identity`.
        await source.promises?.ready?.promise;
        return source._ready ? source : undefined;
    } catch (e) {
        debug("header read failed for", url, e?.message || e);
        return undefined;
    }
}

/**
 * Layout resolutions in flight, keyed by data id. A slide list asks about the
 * same slide from several cards at once; without this each ask would re-read the
 * header.
 */
const layoutInFlight = new Map();

/**
 * The descriptor *and* the measured ranges for a slide, resolved once and cached
 * together.
 *
 * Both consumers — the open pipeline and the preview hook — go through here, and
 * that is the point. Resolving them separately lets a slide end up with a cached
 * descriptor but unmeasured statistics: whichever consumer ran second would find
 * the descriptor already known, skip the measurement, and silently drop the input
 * window — so the same slide would render windowed in one place and black in the
 * other, which is the exact defect this module exists to avoid.
 *
 * Keyed by {@link slideKeyFor}, not by the bare data id: a slide opened twice with
 * two different `planeIndex` values has two channel layouts and two measured
 * ranges, and the data id alone cannot tell them apart. A slide with no options —
 * every slide, in the ordinary case — keys exactly as it did before.
 *
 * @param {string} dataId
 * @param {object} [knownSource] a source the caller already resolved and awaited
 * @param {object} [decoderOptions] the slide's resolved layout/format options
 * @return {Promise<object|undefined>} the descriptor, or undefined when unknown
 */
function ensureSlideLayout(dataId, knownSource, decoderOptions) {
    if (!dataId) return Promise.resolve(undefined);
    const layoutKey = slideKeyFor(dataId, decoderOptions);
    if (descriptors.has(layoutKey) && (autoWindow === "off" || statistics.has(layoutKey))) {
        return Promise.resolve(descriptors.get(layoutKey));
    }

    let pending = layoutInFlight.get(layoutKey);
    if (!pending) {
        pending = (async () => {
            const source = ownsSource(knownSource) && knownSource._ready
                ? knownSource
                : await readySourceFor(dataId, decoderOptions);
            const descriptor = descriptors.get(layoutKey)
                || (source ? describeTileSource(source) : undefined);
            if (!descriptor) return undefined;
            descriptors.set(layoutKey, descriptor);

            if (autoWindow !== "off" && !statistics.has(layoutKey) && source) {
                // An `undefined` result is stored deliberately: a slide that cannot
                // be measured must not be re-measured on every thumbnail repaint.
                statistics.set(layoutKey,
                    await measureChannelRanges(source.getTiffFile?.(), descriptor));
            }
            return descriptor;
        })().finally(() => layoutInFlight.delete(layoutKey));
        layoutInFlight.set(layoutKey, pending);
    }
    return pending;
}

/**
 * The decoder options a background's slide asks for, resolved the same way the
 * protocol registry resolves them for the factory — `data[i].options` merged with
 * the background entry's own, entry-wins (`slide-protocols.ts:69`).
 *
 * Resolved here as well as there so the layout probe, which runs *before* any
 * factory call, builds the same source the open will use rather than a second one
 * on the file's default plane.
 *
 * @param {object} background background config entry
 * @return {object} from `decoderOptionsFrom`; empty when the slide sets nothing
 */
function slideOptionsFor(background) {
    try {
        return decoderOptionsFrom(
            window.SLIDE_PROTOCOLS?.optionsFor?.(specOf(background), background));
    } catch (e) {
        return {};
    }
}

if (meta("registerSlideProtocol", true) && window.SLIDE_PROTOCOLS) {
    try {
        window.SLIDE_PROTOCOLS.register({
            // Same id the ownership test compares against, so the two cannot drift.
            id: PROTOCOL_ID,
            label: "TIFF / WSI (web-tiff)",
            // The tile source reads the file itself (range requests through the
            // `HttpClient` fetch), so the data id resolves to the file URL.
            createTileSource: (ctx) => sourceFor(
                slideUrlFor(ctx.dataID, ctx.httpClient),
                ctx.httpClient,
                // Layout options decide the level pyramid, which is resolved by the
                // header read this constructor starts — so they have to be here,
                // not in the `setSourceOptions` the registry calls afterwards.
                decoderOptionsFrom(ctx.options)),
        });
    } catch (e) {
        // The most likely cause by far is that `geotiff` is loaded too and got
        // there first — in which case this module decodes nothing at all, so say
        // what to do about it rather than logging a duplicate-id error.
        console.warn(`[webtiff] the "${PROTOCOL_ID}" slide protocol is already registered ` +
            "(is the deprecated `geotiff` module still enabled? load one decoder, not both): ",
        e?.message || e);
    }
}

if (meta("autoConfigure", true) && window.VIEWER_MANAGER) {
    // Auto-derived shader configurations are a runtime decision, not state worth
    // persisting: they describe the file's channel layout, which the next open
    // re-derives anyway. Drop them on load.
    VIEWER_MANAGER.addHandler("before-app-init", (e) => {
        const reset = stripAutoDerived(e?.background);
        if (reset) console.debug(`[webtiff] re-deriving shaders for ${reset} background(s)`);
    });

    // Decide before the open pipeline clones the background's shader list.
    VIEWER_MANAGER.addHandler("before-open", async (e) => {
        const background = e?.background;
        // Two independent gates: `ownsBackground` keeps this module off foreign
        // *data*, `shadersAreAutoOwned` keeps it off foreign *configuration*.
        if (!ownsBackground(background) || !shadersAreAutoOwned(background)) return;

        const dataId = dataIdOf(background);
        const decoderOptions = slideOptionsFor(background);

        // This handler is awaited and the source is memoized, so reading the header
        // now costs one read that would have happened moments later anyway — and it
        // buys the layout *before* the shader list is assembled.
        const descriptor = await ensureSlideLayout(dataId, undefined, decoderOptions);
        if (!descriptor) return;   // unknown layout: leave the implicit identity

        const { shaders, reason } = buildAutoShaders(descriptor, {
            statistics: statistics.get(slideKeyFor(dataId, decoderOptions)),
            autoWindow,
        });
        reportPlan(dataId, reason);
        if (shaders) background.shaders = shaders;
        else delete background.shaders;
    });

    // A slide-list thumbnail is rendered for a slide that is open in no viewer, so
    // nothing knows its shader configuration and the preview falls back to the
    // implicit `identity` — the same wrong picture the viewport showed before this
    // module ran. Answer with the layout that would be applied on open, so the card
    // and the viewport agree. Configs only: a preview must not write session state.
    VIEWER_MANAGER.addHandler("get-preview-shader", async (e) => {
        if (e.shaders) return;              // someone with a better claim answered
        if (e.usesPreviewImage) return;     // rendered source is a flat RGB image

        const background = e.background;
        // Same two gates as `before-open`: foreign data, foreign configuration.
        if (!ownsBackground(background) || !shadersAreAutoOwned(background)) return;

        const dataId = e.dataId || dataIdOf(background);
        const decoderOptions = slideOptionsFor(background);
        // The preview already resolved and awaited the source, so in the common case
        // this costs no I/O at all — and whatever it does read warms the later open.
        const descriptor = await ensureSlideLayout(dataId, e.source, decoderOptions);
        if (!descriptor) return;

        const { shaders, reason } = buildAutoShaders(descriptor, {
            statistics: statistics.get(slideKeyFor(dataId, decoderOptions)),
            autoWindow,
        });
        if (!shaders) return;               // implicit identity is the right answer
        reportPlan(dataId, `preview:${reason}`);
        e.shaders = shaders;
    });

    // Learn the real layout once the source is open, and correct this viewer if the
    // slide turned out to be something else than the plan assumed.
    VIEWER_MANAGER.broadcastHandler("open", (e) => {
        const viewer = e?.eventSource;
        const world = viewer?.world;
        if (!world) return;

        for (let i = 0; i < world.getItemCount(); i++) {
            const item = world.getItemAt(i);
            const background = item?.getConfig?.("background");
            if (!background) continue;
            // This runs for every item of every viewer, so the ownership test is
            // what keeps it from describing — and then reconfiguring — a DICOM or
            // WSI-Service slide that merely answers one of the descriptor chain's
            // questions.
            if (!ownsSource(item.source)) continue;

            const descriptor = describeTileSource(item.source);
            if (!descriptor) continue;

            const dataId = dataIdOf(background);
            // Keyed off the data id, like `ensureSlideLayout` — the source's own
            // `tileSourceId` carries the same options but is built from the resolved
            // URL, so using it here would write the open's descriptor to a key the
            // pre-open probe never reads.
            const layoutKey = slideKeyFor(dataId, slideOptionsFor(background));
            const known = descriptors.get(layoutKey);
            descriptors.set(layoutKey, descriptor);

            // Through the same reporter as the streamed ones, rather than a
            // second formatting of the same records: `getWarnings()` returns
            // Diagnostics carrying `severity`, `file` and `label`, and a
            // diagnostic that also arrived on the live stream would otherwise be
            // printed twice — once here at open, once as it happened. One
            // reporter means one dedup key, one severity policy, one shape.
            //
            // `dataId` is the better name for the slide than the decoder's
            // basename-derived label, so pass it when the record has none.
            for (const diagnostic of item.source.getWarnings?.() ?? []) {
                reportDecoderWarning(diagnostic?.label ? diagnostic : { ...diagnostic, label: dataId });
            }

            if (!shadersAreAutoOwned(background) || corrected.has(background)) continue;
            if (known && !descriptorsDiffer(known, descriptor)) continue;

            const { shaders, reason } = buildAutoShaders(descriptor, {
                statistics: statistics.get(layoutKey),
                autoWindow,
            });
            reportPlan(dataId, reason);
            const currentType = background.shaders?.[0]?.type;
            const wantedType = shaders?.[0]?.type;
            if (currentType === wantedType) continue;

            corrected.add(background);
            if (shaders) background.shaders = shaders;
            else delete background.shaders;

            // Deliberately not swapping the live layer here. A runtime swap can only
            // change a layer's *type* — its params (channel index, colour) stay at
            // the shader's defaults, which renders a grayscale slide in magenta. The
            // corrected configuration above applies on reopen; `before-open` resolves
            // the layout up front, so this path only runs when a slide's layout turns
            // out to differ from what the header said.
            console.info(
                `[webtiff] ${dataId}: layout resolved as ${wantedType || "identity"}; ` +
                "applies on the next open of this slide."
            );
        }
    });
}
