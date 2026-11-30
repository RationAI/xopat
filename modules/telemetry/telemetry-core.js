/**
 * Telemetry core — the allocation-free aggregation and the privacy scrubbing.
 *
 * Pure logic, no DOM, no xOpat globals: the module (`telemetry.js`) wires it to
 * viewer events, the unit tests load it on its own. Kept separate so the two
 * properties that matter can be pinned without a browser:
 *
 *  1. **The hot path costs nothing.** A tile event becomes one integer handle
 *     lookup and one typed-array increment. No objects, strings, closures or log
 *     calls per tile — the viewer is already rendering at the edge of its frame
 *     budget, and a monitor that shows up in the profile is a regression it
 *     reports about itself.
 *  2. **Nothing identifying leaves.** Every attribute value passes `attr()`: a
 *     closed character set without `/`, `\`, `?`, `=`, `@` or whitespace, so a
 *     URL, a slide path, a filename or an e-mail cannot be expressed at all — it
 *     collapses to "other". Messages are never shipped, only a class and a short
 *     hash for grouping.
 *
 * Exposed as `window.XOpatTelemetryCore`.
 */
(function (global) {
    "use strict";

    /** Tile/request latency buckets, ms. Upper bounds; one extra slot is +Inf. */
    const LATENCY_BOUNDS_MS = Object.freeze([50, 100, 200, 400, 800, 1600, 3200, 6400, 12800]);
    /** Coarser buckets for things measured once (boot, slide open). */
    const DURATION_BOUNDS_MS = Object.freeze([250, 500, 1000, 2000, 4000, 8000, 16000, 32000, 64000]);

    const ATTR_VALUE_RE = /^[A-Za-z0-9_.:\-]{1,64}$/;
    const ATTR_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
    const OTHER = "other";

    /**
     * One attribute value, or "other". Strings that could carry a path, a URL, a
     * query, an address or free text cannot pass the character set.
     */
    function attr(value) {
        if (value === null || value === undefined || value === "") return "none";
        if (typeof value === "boolean") return value ? "true" : "false";
        if (typeof value === "number") return Number.isFinite(value) ? String(Math.round(value)) : OTHER;
        const text = String(value);
        return ATTR_VALUE_RE.test(text) ? text : OTHER;
    }

    /** Scrubbed, key-sorted attribute object (names validated too). */
    function attrs(raw) {
        const out = {};
        if (!raw || typeof raw !== "object") return out;
        for (const name of Object.keys(raw).sort()) {
            if (!ATTR_NAME_RE.test(name)) continue;
            out[name] = attr(raw[name]);
        }
        return out;
    }

    /** FNV-1a 32 bit → 8 hex chars. For grouping identical errors, not for secrecy. */
    function hash(text) {
        let h = 0x811c9dc5;
        const s = String(text ?? "");
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
        }
        return (h >>> 0).toString(16).padStart(8, "0");
    }

    /**
     * A message reduced to something groupable without its content: digits,
     * quoted strings and anything URL/path-like are blanked before hashing, so
     * "tile 12/3/4 failed" and "tile 9/1/1 failed" are one issue, and the hash
     * never depends on a slide name.
     */
    function messageFingerprint(message) {
        const normalized = String(message ?? "")
            .slice(0, 500)
            .replace(/(["'`]).*?\1/g, "<s>")
            .replace(/[a-z]+:\/\/\S+/gi, "<url>")
            .replace(/\S*[\\/]\S*/g, "<path>")
            .replace(/\d+/g, "<n>");
        return hash(normalized);
    }

    /** HTTP status → "2xx" … "5xx", or "none". */
    function statusClass(status) {
        const n = Number(status);
        if (!Number.isFinite(n) || n < 100 || n > 599) return "none";
        return `${Math.floor(n / 100)}xx`;
    }

    /** Where a script error came from: an element id, "core", or "external". */
    function errorOrigin(filename) {
        const text = String(filename || "");
        if (!text) return "unknown";
        const element = /\/(modules|plugins)\/([A-Za-z0-9_.\-]+)\//.exec(text);
        if (element) return `${element[1] === "modules" ? "module" : "plugin"}.${element[2]}`;
        if (/\/(src|ui)\//.test(text)) return "core";
        return "external";
    }

    /** Caller-supplied bounds: 1–20 finite, strictly ascending numbers, or null. */
    function validBounds(bounds) {
        if (!Array.isArray(bounds) || !bounds.length || bounds.length > 20) return null;
        for (let i = 0; i < bounds.length; i++) {
            const v = bounds[i];
            if (typeof v !== "number" || !Number.isFinite(v)) return null;
            if (i && v <= bounds[i - 1]) return null;
        }
        return Object.freeze(bounds.slice());
    }

    /** Bucket index for `value` against ascending upper `bounds` (last slot = +Inf). */
    function bucketOf(bounds, value) {
        let i = 0;
        const n = bounds.length;
        while (i < n && value > bounds[i]) i++;
        return i;
    }

    /**
     * Counters and fixed-bucket histograms, interned once and incremented by an
     * integer handle.
     *
     * `series()` is the slow path (string key, Map lookup, allocation) and is
     * meant to run once per (metric, attribute set) — at slide open, at first
     * failure of a kind. `add()` / `observe()` are the hot path. The number of
     * series is bounded: past `maxSeries` everything lands in one overflow
     * counter, so a caller that accidentally mints high-cardinality attributes
     * costs a counter, not memory.
     */
    class Aggregator {
        constructor(options = {}) {
            this.maxSeries = Math.max(8, Number(options.maxSeries) || 256);
            this.now = typeof options.now === "function" ? options.now : () => Date.now();
            this._keys = new Map();
            this._series = [];
            this._windowStart = this.now();
            this._overflow = -1;
            this._overflow = this.series("xopat.client.telemetry.series_overflow", "counter");
        }

        /**
         * Intern a series; returns its integer handle.
         * @param {string} name metric name
         * @param {"counter"|"histogram"} kind
         * @param {object} [rawAttrs] low-cardinality attributes (scrubbed here)
         * @param {number[]} [bounds] histogram upper bounds
         */
        series(name, kind, rawAttrs, bounds) {
            const clean = attrs(rawAttrs);
            const key = `${kind}|${name}|${JSON.stringify(clean)}`;
            const existing = this._keys.get(key);
            if (existing !== undefined) return existing;
            if (this._series.length >= this.maxSeries && this._overflow >= 0) return this._overflow;
            const isHistogram = kind === "histogram";
            const b = isHistogram ? (validBounds(bounds) || LATENCY_BOUNDS_MS) : null;
            const handle = this._series.length;
            this._series.push({
                name: String(name),
                kind: isHistogram ? "histogram" : "counter",
                attrs: clean,
                bounds: b,
                counts: isHistogram ? new Uint32Array(b.length + 1) : null,
                value: 0,
                sum: 0,
                count: 0,
                min: Infinity,
                max: -Infinity,
            });
            this._keys.set(key, handle);
            return handle;
        }

        /** Counter increment. Hot path. */
        add(handle, n = 1) {
            const s = this._series[handle];
            if (!s) return;
            if (s.kind === "counter") s.value += n;
        }

        /** Histogram observation. Hot path: one linear scan of ≤ 12 bounds. */
        observe(handle, value) {
            const s = this._series[handle];
            if (!s) return;
            if (s.kind !== "histogram") { this.add(this._overflow); return; }
            if (!(value >= 0)) return; // NaN / negative clocks are dropped, not bucketed
            s.counts[bucketOf(s.bounds, value)]++;
            s.sum += value;
            s.count++;
            if (value < s.min) s.min = value;
            if (value > s.max) s.max = value;
        }

        /**
         * Everything non-empty since the last snapshot, as plain objects; resets
         * the series in place (no reallocation). Delta temporality: each snapshot
         * covers [startMs, endMs].
         */
        snapshot() {
            const endMs = this.now();
            const startMs = this._windowStart;
            this._windowStart = endMs;
            const out = [];
            for (const s of this._series) {
                if (s.kind === "counter") {
                    if (!s.value) continue;
                    out.push({ type: "sum", name: s.name, attrs: s.attrs, value: s.value });
                    s.value = 0;
                    continue;
                }
                if (!s.count) continue;
                out.push({
                    type: "histogram",
                    name: s.name,
                    attrs: s.attrs,
                    bounds: Array.from(s.bounds),
                    counts: Array.from(s.counts),
                    count: s.count,
                    sum: Math.round(s.sum * 100) / 100,
                    min: Math.round(s.min * 100) / 100,
                    max: Math.round(s.max * 100) / 100,
                });
                s.counts.fill(0);
                s.sum = 0;
                s.count = 0;
                s.min = Infinity;
                s.max = -Infinity;
            }
            return { startMs, endMs, metrics: out };
        }

        get size() {
            return this._series.length;
        }
    }

    /**
     * A bounded "seen" set: the first occurrence of an error fingerprint is worth
     * an event record; the thousandth is worth a counter increment. Past the cap
     * nothing new is remembered, so an error storm with unique messages cannot
     * grow memory.
     */
    class SeenSet {
        constructor(max = 200) {
            this.max = max;
            this._set = new Set();
        }

        /** True the first time `key` is offered (while there is room). */
        first(key) {
            if (this._set.has(key)) return false;
            if (this._set.size >= this.max) return false;
            this._set.add(key);
            return true;
        }
    }

    /** Split `list` into chunks of at most `size` (records must fit the log caps). */
    function chunk(list, size) {
        const out = [];
        for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
        return out;
    }

    global.XOpatTelemetryCore = Object.freeze({
        LATENCY_BOUNDS_MS,
        DURATION_BOUNDS_MS,
        Aggregator,
        SeenSet,
        attr,
        attrs,
        hash,
        messageFingerprint,
        statusClass,
        errorOrigin,
        bucketOf,
        chunk,
    });
})(typeof window !== "undefined" ? window : globalThis);
