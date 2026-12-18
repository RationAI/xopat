/**
 * Usage & system-event telemetry.
 *
 * Counts what is used and what goes wrong — tile latency and failures, script
 * errors, failed sources/plugins, IO refusals, boot and slide-open times,
 * shortcut / action / plugin usage — aggregates it in the tab, and hands one
 * small batch of metrics per flush interval to the client logging broker
 * (`APPLICATION_CONTEXT.log("telemetry")`). From there the existing forwarder →
 * `server/core/ingestClientLogs` → `sinks.stream` path carries it; a stream
 * destination with `format: "otlp"` turns it into OpenTelemetry metrics and logs
 * for any OTLP backend. There is no transport of its own and no third-party SDK
 * in the page.
 *
 * Two hard requirements shape everything here (see README.md):
 *
 *  - **Near-zero strain.** Discrete events only — never pointer, viewport or
 *    per-frame hooks. A tile event is one WeakMap lookup and a typed-array
 *    increment (`telemetry-core.js`). Serialization happens once per interval,
 *    in idle time.
 *  - **No identifying data.** Attributes are closed-vocabulary and scrubbed;
 *    no URL, path, filename, tileSourceId, viewer id or message text leaves.
 *
 * Config is DEPLOYMENT config (include.json ⊕ ENV `modules.telemetry`), read via
 * `getStaticMeta` only — a session bundle must not be able to switch collection
 * on, widen it, or aim it (AGENTS.md §7). The one user-side knob is opting OUT,
 * which can only reduce what is collected.
 */
(function () {
    "use strict";

    const MODULE_ID = "telemetry";
    const Core = window.XOpatTelemetryCore;
    const METRIC_NAME_RE = /^[a-z][a-z0-9_.]{0,80}$/;
    /** Metrics per log record — keeps one record far below the forwarder's per-record cap. */
    const METRICS_PER_RECORD = 40;
    const OPT_OUT_KEY = "optOut";
    const RECORD_MESSAGE = "telemetry metrics";

    class XOpatTelemetry extends XOpatModuleSingleton {
        constructor() {
            super();
            this._active = false;
            this._cfg = this._readConfig();
            // Loaded = collecting. Whether this module loads at all is the
            // deployment switch (ENV `modules.telemetry.permaLoad`); a deployment
            // that did not ask for it never pays for a single listener.
            if (!Core) return;
            if (this._cfg.allowUserOptOut && this._readOptOut()) return;
            // Sampling is decided ONCE per page: per-event sampling would bias the
            // ratios (failures vs loads) the metrics exist to show.
            if (!(Math.random() < this._cfg.sampleRate)) return;

            this._log = APPLICATION_CONTEXT.log(MODULE_ID);
            this._agg = new Core.Aggregator({ maxSeries: this._cfg.maxSeries });
            this._seenErrors = new Core.SeenSet(this._cfg.maxDistinctErrors);
            /** tiledImage → interned handles; WeakMap so a closed slide frees its entry. */
            this._perImage = new WeakMap();
            this._unknownImage = null;
            /** viewer → performance.now() at before-open. */
            this._openStarts = new WeakMap();
            /** name|attrs → handle, for the public count()/observe() API. */
            this._apiHandles = new Map();
            this._bootRecorded = false;
            this._disposers = [];
            this._active = true;

            if (!this._log.isEnabled("info")) {
                this._log.warn("telemetry is enabled but client logging suppresses the 'telemetry' channel " +
                    "below warn — set env client.logging.channels.telemetry to \"info\" (and forward.minLevel " +
                    "to \"info\") or nothing is shipped");
            }

            this._wire();
            this._scheduleFlush();
        }

        // ── Public API ──────────────────────────────────────────────────────

        /** True when this page collects (sampled in, not opted out). */
        get active() {
            return this._active;
        }

        /**
         * Count a usage/system event from another element. `attrs` must be
         * low-cardinality (ids, kinds) — values are scrubbed to a closed
         * character set and anything else becomes "other". That validates the
         * format only: a bare filename or a patient identifier passes it, so
         * pass categorical values, never data.
         * @param {string} name e.g. "xopat.plugin.my_plugin.export"
         * @param {object} [attrs]
         * @param {number} [n=1]
         */
        count(name, attrs, n = 1) {
            if (!this._active) return;
            // Monotonic delta sums: only finite, non-negative increments.
            if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return;
            const handle = this._apiHandle(name, "counter", attrs);
            if (handle !== null) this._agg.add(handle, n);
        }

        /**
         * Record a duration/size observation into a histogram.
         * @param {string} name
         * @param {number} value
         * @param {object} [attrs]
         * @param {number[]} [bounds] ascending bucket upper bounds; latency buckets by default
         */
        observe(name, value, attrs, bounds) {
            if (!this._active) return;
            // No coercion: Number(null) / Number("") / Number(false) would all be
            // a valid 0 ms observation.
            if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return;
            const handle = this._apiHandle(name, "histogram", attrs, bounds);
            if (handle !== null) this._agg.observe(handle, value);
        }

        /**
         * Opt this browser out (or back in), for the served deployment. Opting
         * out stops collection immediately and DISCARDS what was aggregated but
         * not yet shipped; opting back in takes effect on the next page load.
         * @returns {boolean} true only when the choice was actually stored
         */
        setUserOptOut(optOut) {
            if (!this._cfg.allowUserOptOut) return false;
            const stored = this._writeOptOut(!!optOut);
            // Stop now even if storage refused: the user said stop for this page.
            if (optOut && this._active) this.dispose({ discard: true });
            return stored;
        }

        /** Diagnostics for the console. */
        getStats() {
            return {
                active: this._active,
                series: this._agg ? this._agg.size : 0,
                config: { ...this._cfg },
            };
        }

        /** Flush now (synchronous): snapshot, chunk, hand to the logging broker. */
        flush() {
            if (!this._active) return 0;
            const snap = this._agg.snapshot();
            if (!snap.metrics.length) return 0;
            const fieldsOf = (metrics) => ({ kind: "metrics", startMs: snap.startMs, endMs: snap.endMs, metrics });
            // Pack by count AND by the forwarder's current per-record byte cap,
            // measured on the whole record envelope: a record over the cap loses
            // its fields on the way out and arrives as a plain log line.
            const limits = APPLICATION_CONTEXT.logging?.forwardLimits?.();
            const parts = Core.chunk(snap.metrics, METRICS_PER_RECORD, {
                maxBytes: limits?.maxRecordBytes,
                envelope: (metrics) => ({
                    id: Number.MAX_SAFE_INTEGER,
                    ts: new Date(snap.endMs).toISOString(),
                    level: "info",
                    channel: MODULE_ID,
                    message: RECORD_MESSAGE,
                    fields: fieldsOf(metrics),
                }),
            });
            for (const part of parts) this._log.info(fieldsOf(part), RECORD_MESSAGE);
            if (parts.dropped) this._agg.add(this._overflowHandle(), parts.dropped);
            return snap.metrics.length - parts.dropped;
        }

        /**
         * Stop collecting. A normal teardown ships what is aggregated;
         * `{discard: true}` (opt-out) drops it unsent.
         */
        dispose(options = {}) {
            if (!this._active) return;
            if (options.discard) {
                try { this._agg.snapshot(); } catch (e) { /* drop the window */ }
            } else {
                try { this.flush(); } catch (e) { /* best effort */ }
            }
            this._active = false;
            for (const off of this._disposers.splice(0)) {
                try { off(); } catch (e) { /* teardown */ }
            }
        }

        // ── Config ──────────────────────────────────────────────────────────

        _readConfig() {
            const collect = this.getStaticMeta("collect", {}) || {};
            const on = (key, def) => (typeof collect[key] === "boolean" ? collect[key] : def);
            const rate = Number(this.getStaticMeta("sampleRate", 1));
            return {
                sampleRate: Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 1,
                flushIntervalMs: Math.max(5000, Number(this.getStaticMeta("flushIntervalMs", 60000)) || 60000),
                maxSeries: Math.max(16, Number(this.getStaticMeta("maxSeries", 256)) || 256),
                maxDistinctErrors: Math.max(10, Number(this.getStaticMeta("maxDistinctErrors", 200)) || 200),
                allowUserOptOut: this.getStaticMeta("allowUserOptOut", true) !== false,
                collect: {
                    tiles: on("tiles", true),
                    failures: on("failures", true),
                    perf: on("perf", true),
                    usage: on("usage", true),
                    // A PerformanceObserver that fires during heavy rendering — opt-in.
                    longTasks: on("longTasks", false),
                },
            };
        }

        /**
         * The opt-out store: the module's `kv:cache`, scoped to the served
         * deployment (a consent must not follow the user into another
         * deployment, AGENTS.md §8), and read through the raw handle rather than
         * `this.cache` — that façade answers the default and drops writes under
         * `setup.bypassCache`, which a session can set, so it would let a session
         * switch collection back on for a user who opted out.
         */
        _optOutStore() {
            if (this._optOutHandle === undefined) {
                try {
                    this._optOutHandle = window.IO_PIPELINE?.kv(this.uid, "kv:cache")?.deploymentScoped() || null;
                } catch (e) {
                    this._optOutHandle = null;
                }
            }
            return this._optOutHandle;
        }

        _readOptOut() {
            try { return String(this._optOutStore()?.get(OPT_OUT_KEY, "0")) === "1"; } catch (e) { return false; }
        }

        _writeOptOut(optOut) {
            const store = this._optOutStore();
            if (!store) return false;
            try {
                store.set(OPT_OUT_KEY, optOut ? "1" : "0");
                return this._readOptOut() === optOut;
            } catch (e) {
                return false;
            }
        }

        // ── Wiring ──────────────────────────────────────────────────────────

        _wire() {
            const vm = window.VIEWER_MANAGER;
            const c = this._cfg.collect;
            const onManager = (name, fn) => {
                if (!vm?.addHandler) return;
                const handler = this._guard(fn);
                vm.addHandler(name, handler);
                this._disposers.push(() => vm.removeHandler?.(name, handler));
            };
            const onViewers = (name, fn) => {
                if (!vm?.broadcastHandler) return;
                const handler = this._guard(fn);
                vm.broadcastHandler(name, handler);
                this._disposers.push(() => vm.cancelBroadcast?.(name, handler));
            };

            if (c.tiles) this._wireTiles(onViewers);
            if (c.failures) this._wireFailures(onManager, onViewers);
            if (c.perf) this._wirePerf(onManager, onViewers);
            if (c.usage) this._wireUsage(onManager);
        }

        /** A collector that throws must never take the app's event with it. */
        _guard(fn) {
            return (e) => {
                if (!this._active) return;
                try { fn(e); } catch (err) { /* telemetry is never the reason something broke */ }
            };
        }

        // ── Tiles (hot path) ────────────────────────────────────────────────

        /**
         * Interned handles for one tiled image. The slow part (attribute
         * strings, series lookup) runs once per image, never per tile.
         */
        _imageHandles(tiledImage) {
            if (!tiledImage) {
                if (!this._unknownImage) this._unknownImage = this._makeImageHandles("unknown");
                return this._unknownImage;
            }
            let h = this._perImage.get(tiledImage);
            if (!h) {
                h = this._makeImageHandles(this._sourceKind(tiledImage.source));
                this._perImage.set(tiledImage, h);
            }
            return h;
        }

        _makeImageHandles(source) {
            return {
                source,
                loaded: this._agg.series("xopat.client.tile.loaded", "counter", { source }),
                latency: this._agg.series("xopat.client.tile.latency_ms", "histogram", { source },
                    Core.LATENCY_BOUNDS_MS),
                failed: Object.create(null),
            };
        }

        /** Tile-source class name — a protocol/kind, never an address. */
        _sourceKind(source) {
            const name = source?.constructor?.name;
            return Core.attr(name && name !== "Object" ? name : "unknown");
        }

        _wireTiles(onViewers) {
            const agg = this._agg;
            onViewers("tile-loaded", (e) => {
                const h = this._imageHandles(e.tiledImage);
                agg.add(h.loaded);
                // `time` is when the load began. The vendored OSD sets it on
                // `tile-load-failed` only; until `tile-loaded` carries it too
                // (UPSTREAM.md) successful latency is not observable without a
                // per-request PerformanceObserver, which this module refuses.
                const started = e.time;
                if (typeof started === "number") agg.observe(h.latency, Date.now() - started);
            });

            onViewers("tile-load-failed", (e) => {
                const message = String(e.message || "");
                // Aborts are the scheduler dropping a tile nobody wants any more.
                if (/abort/i.test(message)) return;
                const h = this._imageHandles(e.tiledImage);
                const status = Core.statusClass(e.tileRequest?.status);
                const reason = /timeout|timed out/i.test(message) ? "timeout"
                    : status !== "none" ? "http" : "error";
                // From `tries`, not `maxReached`: OSD's flag is off by one (UPSTREAM.md).
                const retryMax = Number(e.eventSource?.tileRetryMax) || 0;
                const final = Number.isFinite(e.tries) ? e.tries >= 1 + retryMax : e.maxReached === true;
                const key = `${reason}|${status}|${final}`;
                let handle = h.failed[key];
                if (handle === undefined) {
                    handle = h.failed[key] = this._agg.series("xopat.client.tile.failed", "counter",
                        { source: h.source, reason, status, final });
                }
                agg.add(handle);
            });
        }

        // ── Failures ────────────────────────────────────────────────────────

        _wireFailures(onManager, onViewers) {
            const onError = this._guard((e) => {
                this._recordError(e?.error || { name: "Error", message: e?.message }, e?.filename);
            });
            const onRejection = this._guard((e) => {
                const reason = e?.reason;
                this._recordError(reason instanceof Error ? reason
                    : { name: "UnhandledRejection", message: String(reason) }, null);
            });
            window.addEventListener("error", onError);
            window.addEventListener("unhandledrejection", onRejection);
            this._disposers.push(() => {
                window.removeEventListener("error", onError);
                window.removeEventListener("unhandledrejection", onRejection);
            });

            const counter = (name, attrs) => this._agg.add(this._agg.series(name, "counter", attrs));

            // No `source` attribute: the open pipeline raises this with
            // `tileSource: null`, and the only other handle on it is
            // `originalSource` — an address, which must never be read here.
            onViewers("tile-source-failed", (e) => counter("xopat.client.source.failed", { kind: e?.kind }));
            onViewers("source-marked-faulty", () => counter("xopat.client.source.faulty", {}));
            onViewers("error-user", (e) => counter("xopat.client.user_error",
                { origin: `${e?.originType || "unknown"}.${e?.originId || "unknown"}`, code: e?.code }));
            onViewers("warn-user", (e) => counter("xopat.client.user_warning",
                { origin: `${e?.originType || "unknown"}.${e?.originId || "unknown"}`, code: e?.code }));
            onManager("plugin-failed", (e) => counter("xopat.client.element.failed", { kind: "plugin", element: e?.id }));
            onManager("module-failed", (e) => counter("xopat.client.element.failed", { kind: "module", element: e?.id }));
            onManager("io:refused", (e) => counter("xopat.client.io.refused",
                { route: e?.ctx?.route, trigger: e?.ctx?.trigger }));

            // Every settle, including the "needs-interaction"/"timeout" ones the
            // user saw as a login wall — that is the signal worth counting.
            const auth = APPLICATION_CONTEXT.auth;
            if (typeof auth?.onSettled === "function") {
                this._disposers.push(auth.onSettled(this._guard((result) => {
                    if (result?.authenticated === true) return;
                    counter("xopat.client.auth.unauthenticated",
                        { context: result?.contextId, reason: result?.reason });
                })));
            }
        }

        /**
         * One counter per (type, origin); one event record per distinct
         * fingerprint. A crash loop costs increments, not records.
         */
        _recordError(error, filename) {
            const type = Core.attr(error?.name || "Error");
            const origin = Core.errorOrigin(filename || error?.stack);
            this._agg.add(this._agg.series("xopat.client.error", "counter", { type, origin }));
            const fingerprint = Core.messageFingerprint(`${type}:${error?.message ?? ""}`);
            if (this._seenErrors.first(fingerprint)) {
                this._log.info({
                    kind: "event",
                    name: "xopat.client.error.first_seen",
                    attrs: Core.attrs({ type, origin, fingerprint }),
                }, "telemetry event");
            }
        }

        // ── Performance ─────────────────────────────────────────────────────

        _wirePerf(onManager, onViewers) {
            onManager("before-open", (e) => {
                if (e?.viewer) this._openStarts.set(e.viewer, performance.now());
            });
            onViewers("open", (e) => {
                const viewer = e?.eventSource;
                const started = viewer ? this._openStarts.get(viewer) : undefined;
                if (started === undefined) return;
                this._openStarts.delete(viewer);
                this._agg.observe(this._agg.series("xopat.client.slide.open_ms", "histogram",
                    { source: this._sourceKind(e?.source) }, Core.DURATION_BOUNDS_MS), performance.now() - started);
            });
            onManager("after-open", () => {
                if (this._bootRecorded) return;
                this._bootRecorded = true;
                // performance.now() is relative to navigation start: this is the
                // time from typing the URL to the first slide being up.
                this._agg.observe(this._agg.series("xopat.client.boot_ms", "histogram", {},
                    Core.DURATION_BOUNDS_MS), performance.now());
            });

            if (this._cfg.collect.longTasks && typeof PerformanceObserver === "function"
                && (PerformanceObserver.supportedEntryTypes || []).includes("longtask")) {
                const handle = this._agg.series("xopat.client.longtask_ms", "histogram", {},
                    Core.LATENCY_BOUNDS_MS);
                const observer = new PerformanceObserver((list) => {
                    if (!this._active) return;
                    for (const entry of list.getEntries()) this._agg.observe(handle, entry.duration);
                });
                observer.observe({ type: "longtask", buffered: false });
                this._disposers.push(() => observer.disconnect());
            }
        }

        // ── Usage ───────────────────────────────────────────────────────────

        _wireUsage(onManager) {
            const counter = (name, attrs) => this._agg.add(this._agg.series(name, "counter", attrs));
            const width = window.innerWidth || 0;
            counter("xopat.client.session", {
                screen: width < 768 ? "small" : width < 1440 ? "medium" : "large",
                lang: String(window.$?.i18n?.language || "").slice(0, 2) || "none",
            });

            onManager("after-open", () => {
                const n = (window.VIEWER_MANAGER?.viewers || []).length;
                counter("xopat.client.slides.opened", { grid: n >= 5 ? "5plus" : n });
            });
            onManager("plugin-loaded", (e) => counter("xopat.client.plugin.loaded",
                { plugin: e?.id, initial: e?.isInitialLoad === true }));

            const shortcuts = APPLICATION_CONTEXT.shortcuts;
            if (shortcuts?.addHandler) {
                const handler = this._guard((e) => counter("xopat.client.shortcut.used",
                    { shortcut: e?.id, source: e?.source }));
                shortcuts.addHandler("shortcut-invoked", handler);
                this._disposers.push(() => shortcuts.removeHandler?.("shortcut-invoked", handler));
            }

            const actions = window.USER_INTERFACE?.AppBar?.Actions;
            if (actions?.onInvoke) {
                this._disposers.push(actions.onInvoke(this._guard((key) =>
                    counter("xopat.client.action.used", { action: key }))));
            }
        }

        // ── Flushing ────────────────────────────────────────────────────────

        _scheduleFlush() {
            const idle = (fn) => (typeof window.requestIdleCallback === "function"
                ? window.requestIdleCallback(fn, { timeout: 5000 })
                : setTimeout(fn, 0));
            const timer = setInterval(() => idle(() => this.flush()), this._cfg.flushIntervalMs);
            // Hidden = possibly the last chance. The broker installed its own
            // lifecycle flush first, so it may already be sending when these
            // records are enqueued: ask it to send again (a no-op while one is in
            // flight — the broker re-flushes after it when the page is hidden).
            const shipNow = () => {
                if (this.flush()) {
                    try { void APPLICATION_CONTEXT.logging?.flush?.(); } catch (e) { /* best effort */ }
                }
            };
            const onHidden = () => {
                if (document.visibilityState === "hidden") shipNow();
            };
            const onPageHide = shipNow;
            document.addEventListener("visibilitychange", onHidden);
            window.addEventListener("pagehide", onPageHide);
            this._disposers.push(() => {
                clearInterval(timer);
                document.removeEventListener("visibilitychange", onHidden);
                window.removeEventListener("pagehide", onPageHide);
            });
        }

        _overflowHandle() {
            return this._agg.series("xopat.client.telemetry.series_overflow", "counter");
        }

        _apiHandle(name, kind, attrs, bounds) {
            if (typeof name !== "string" || !METRIC_NAME_RE.test(name)) return null;
            // Keyed on the SCRUBBED attributes: they are what the series is, and
            // the scrub never throws on a circular object or a BigInt the way
            // stringifying the caller's raw object does.
            let key;
            try {
                key = `${kind}|${name}|${JSON.stringify(Core.attrs(attrs))}`;
            } catch (e) {
                return this._overflowHandle();
            }
            let handle = this._apiHandles.get(key);
            if (handle === undefined) {
                // The bound protects memory when a caller mints keys from data.
                if (this._apiHandles.size >= this._cfg.maxSeries) {
                    return this._overflowHandle();
                }
                handle = this._agg.series(name, kind, attrs, Array.isArray(bounds) ? bounds : undefined);
                this._apiHandles.set(key, handle);
            }
            return handle;
        }
    }

    // Eager: nothing calls singletonModule('telemetry') during boot, and the
    // collectors must be listening before the first slide opens.
    addModule(MODULE_ID, XOpatTelemetry, true);
})();
