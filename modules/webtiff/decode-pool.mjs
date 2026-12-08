/**
 * Decoder pool whose bytes come from the main thread.
 *
 * The vendored bundle ships its own worker pool, and it is deliberately not used
 * here. That pool hands the worker a *URL* and lets the worker fetch it with the
 * global `fetch` — which in xOpat means no JWT, no CSRF, no proxy alias and no
 * secureMode policy (§0 rule 3). The bundle's only escape hatch, `{ fetch }`,
 * disables the worker entirely and runs libtiff on the main thread, which is
 * worse: a 512² 16-bit tile decode is tens of milliseconds of blocked UI.
 *
 * So the transport is split the way `geotiff` already splits it: **HTTP on the
 * main thread through `HttpClient`, decode in workers**. The worker asks for a
 * byte range, the main thread answers it, and the answer is cached so the second
 * worker that opens the same file does not re-fetch its header.
 *
 * This is a xOpat-side adapter around a library gap, not a patch of the library:
 * everything here is the documented `{ pool }` extension point of `openTiff`,
 * plus a worker of our own that speaks the same decoder API. The clean fix is a
 * host-served source in web-tiff's own worker protocol — see UPSTREAM.md,
 * *web-tiff — no host-served byte source for its worker pool*. Until then this
 * pool ports what the library's own pool does about memory:
 *
 *  - **a file lives on at most `workersPerFile` workers** (default 2), chosen by
 *    fewest open files. Each worker holding a file holds its block cache, so
 *    "every worker opens every slide" multiplied the cache by the pool size;
 *  - **a pool-wide `cacheBudget`**, split evenly between workers, bounds every
 *    block cache together (`Decoder`'s own option);
 *  - **idle workers are recycled**: WebAssembly memory only grows, so a worker
 *    with no file open and a heap past `recycleHeapBytes` is replaced;
 *  - **a crashed worker is replaced**, not left in the pool to fail every tile.
 *
 * @module webtiff/decode-pool
 */

import { toSource } from "./dist/web-tiff.mjs";

/** Where the wasm builds live; the worker imports the one we name. */
const wasmUrlFor = (build) => new URL(`./dist/webtiff-${build}.mjs`, import.meta.url).href;

/** Our worker, not the bundle's — the bundle's cannot read through a proxy. */
const WORKER_URL = new URL("./decode.proxy.worker.mjs", import.meta.url);

const defaultPoolSize = () => {
    const cores = globalThis.navigator?.hardwareConcurrency ?? 4;
    return Math.min(4, Math.max(1, Math.ceil(cores / 2)));
};

const DEFAULT_WORKERS_PER_FILE = 2;
const DEFAULT_BYTE_CACHE_BYTES = 16 * 1024 * 1024;
const DEFAULT_RECYCLE_HEAP_BYTES = 64 * 1024 * 1024;

/**
 * A human name for a source, for diagnostics that would otherwise carry only a
 * numeric handle. The last path segment is what a person recognises; a Blob or a
 * buffer has no name, and `null` is the decoder's own default for that.
 *
 * @param {string|URL|Blob|Uint8Array|ArrayBuffer} src
 * @return {string|null}
 */
function deriveLabel(src) {
    if (typeof src !== "string" && !(src instanceof URL)) return null;
    try {
        const path = new URL(String(src), "http://x").pathname;
        return decodeURIComponent(path.split("/").filter(Boolean).pop() || "") || null;
    } catch (e) {
        return null;
    }
}

/**
 * A byte source shared by the workers that opened the same file.
 *
 * Two workers decoding one slide plan overlapping reads — the header region
 * above all, which each of them parses on open. Without a cache that is one
 * duplicated range request per worker per block; with it, the second worker's
 * open is free.
 *
 * Bounded by **bytes**, not by entry count: the decoder coalesces adjacent
 * blocks into one range, so one entry can be many blocks and a count bound
 * said nothing about memory. A pending read counts once it lands.
 */
export class CachedByteSource {
    /**
     * @param {{getSize: function(): Promise<number>, read: function(number, number, AbortSignal=): Promise<Uint8Array>}} source
     * @param {number} maxBytes how many bytes of recent reads to keep; 0 disables
     */
    constructor(source, maxBytes) {
        this._source = source;
        this._maxBytes = Math.max(0, Number(maxBytes) || 0);
        /** @type {Map<string, {promise: Promise<Uint8Array>, bytes: number}>} insertion order = LRU order */
        this._cache = new Map();
        this._bytes = 0;
    }

    getSize() {
        return this._source.getSize();
    }

    /** @return {number} bytes currently held */
    get byteLength() {
        return this._bytes;
    }

    /**
     * @param {number} offset
     * @param {number} length
     * @return {Promise<Uint8Array>}
     */
    read(offset, length) {
        if (!this._maxBytes) return this._source.read(offset, length);

        const key = `${offset}:${length}`;
        const hit = this._cache.get(key);
        if (hit) {
            // Refresh recency. A pending promise is cached too, which is what
            // collapses two workers asking for the same block at the same time.
            this._cache.delete(key);
            this._cache.set(key, hit);
            return hit.promise;
        }

        const entry = { promise: null, bytes: 0 };
        entry.promise = Promise.resolve(this._source.read(offset, length)).then((bytes) => {
            // Evicted while in flight: nothing to account for.
            if (this._cache.get(key) === entry) {
                entry.bytes = bytes?.byteLength || 0;
                this._bytes += entry.bytes;
                this._trim(key);
            }
            return bytes;
        }, (e) => {
            // A failed read must not be remembered: the retry would replay the
            // failure forever instead of asking the server again.
            if (this._cache.get(key) === entry) this._cache.delete(key);
            throw e;
        });
        this._cache.set(key, entry);
        return entry.promise;
    }

    /** Drop the oldest landed entries until within budget; never the one just added. */
    _trim(keep) {
        for (const [key, entry] of this._cache) {
            if (this._bytes <= this._maxBytes) return;
            if (key === keep) continue;
            this._cache.delete(key);
            this._bytes -= entry.bytes;
        }
    }

    clear() {
        this._cache.clear();
        this._bytes = 0;
    }
}

/**
 * One worker and the requests in flight on it.
 *
 * Byte pulls travel the other way — worker asks, main thread answers — so they
 * are not requests and do not count toward `inFlight`; only decode work does,
 * because that is what the least-busy choice is trying to balance. `reserved`
 * counts reads that chose this worker and are still waiting for it to open the
 * file: without it every tile requested in one tick sees the same counts and
 * lands on the same worker.
 */
class WorkerClient {
    /**
     * @param {Worker} worker
     * @param {object} handlers
     * @param {function(object, WorkerClient): void} handlers.onPull
     * @param {function(object): void} [handlers.onWarning]
     * @param {function(WorkerClient, Error): void} [handlers.onCrash]
     */
    constructor(worker, { onPull, onWarning, onCrash }) {
        this._worker = worker;
        this._pending = new Map();
        this._nextId = 1;
        this.inFlight = 0;
        this.reserved = 0;
        /** Last heap size the worker reported (on close / stats). */
        this.heapBytes = 0;
        /** Set once the worker is replaced; nothing may be sent to it any more. */
        this.retired = false;
        /** Files this worker has open, keyed by our source id → Promise<remote id>. */
        this.files = new Map();
        /** Resolves once `init` has answered; see {@link ProxyDecoderPool#_spawn}. */
        this.started = null;

        this.ready = new Promise((resolve) => {
            const onReady = (event) => {
                if (event.data?.kind !== "ready") return;
                worker.removeEventListener("message", onReady);
                resolve();
            };
            worker.addEventListener("message", onReady);
        });

        worker.addEventListener("message", (event) => {
            const message = event.data;
            if (message?.kind === "pull") {
                onPull(message, this);
                return;
            }
            if (message?.kind === "warn") {
                onWarning?.(message);
                return;
            }
            if (message?.kind) return;   // ready, handled above

            const entry = this._pending.get(message.id);
            if (!entry) return;
            this._pending.delete(message.id);
            this.inFlight--;
            if (message.ok) entry.resolve(message.result);
            else entry.reject(rebuildError(message.error));
        });

        worker.addEventListener("error", (event) => {
            // A worker that died takes every request on it with it; failing them
            // is the only way the tiles above ever resolve. Then it is replaced:
            // left in the pool with `inFlight = 0` it became everyone's first
            // choice, and every later tile failed on a broken wasm instance.
            const error = new Error(event.message || "[webtiff] decode worker failed");
            this.failAll(error);
            onCrash?.(this, error);
        });
    }

    /** @return {number} how much work this worker is committed to */
    get load() {
        return this.inFlight + this.reserved;
    }

    /** Reject everything pending on this worker. */
    failAll(error) {
        for (const [, entry] of this._pending) entry.reject(error);
        this._pending.clear();
        this.inFlight = 0;
    }

    /**
     * @param {object} message
     * @param {Transferable[]} [transfer]
     * @return {Promise<any>} and the message id, via {@link lastMessageId}
     */
    send(message, transfer = []) {
        if (this.retired) {
            return Promise.reject(new Error("[webtiff] decode worker was replaced"));
        }
        const id = this._nextId++;
        this.lastMessageId = id;
        this.inFlight++;
        return new Promise((resolve, reject) => {
            this._pending.set(id, { resolve, reject });
            this._worker.postMessage({ ...message, id }, transfer);
        });
    }

    /** Fire-and-forget, for the byte answers and aborts that carry no reply. */
    post(message, transfer = []) {
        if (!this.retired) this._worker.postMessage(message, transfer);
    }

    terminate() {
        this.retired = true;
        this._worker.terminate();
    }
}

/**
 * Errors do not survive structured cloning with their type intact, so the worker
 * sends the fields a caller acts on and they are rebuilt here.
 * @param {object} [payload]
 * @return {Error}
 */
function rebuildError(payload) {
    const error = payload?.name === "AbortError"
        ? new DOMException(payload.message || "aborted", "AbortError")
        : new Error(payload?.message || "[webtiff] decode failed");
    if (payload?.name && payload.name !== "AbortError") error.name = payload.name;
    if (payload?.status != null) error.status = payload.status;
    if (payload?.url) error.url = payload.url;
    if (payload?.code != null) error.code = payload.code;
    return error;
}

/**
 * A decoder pool that satisfies the `{ pool }` contract of `openTiff`.
 *
 * `openTiff` calls `open(src, options)` once, `read(id, req)` per tile and
 * `close(id)`; that is the whole interface. Workers are created on the first
 * open. A file opens on the worker holding the fewest files, and spreads to a
 * second one (up to `workersPerFile`) only when a read finds its workers busy.
 */
export class ProxyDecoderPool {
    /**
     * @param {object} [options]
     * @param {number} [options.size] worker count; defaults to half the cores, max 4
     * @param {string} [options.build] `"st"` (default) or `"mt"`
     * @param {number} [options.blockSize] decoder block size, bytes
     * @param {number} [options.cacheBytes] decoder block cache per file per worker,
     *      bytes; unset = the library default (8 MB)
     * @param {number} [options.cacheBudget] decoder block cache of the whole pool,
     *      bytes, split evenly between workers; 0 = per-file `cacheBytes` only
     * @param {number} [options.workersPerFile] most workers one file opens on
     * @param {number} [options.byteCacheBytes] main-thread range cache per file, bytes
     * @param {number} [options.recycleHeapBytes] replace an idle worker whose heap
     *      reached this; 0 = never
     * @param {function(object): void} [options.onWarning]
     * @param {function(...any): void} [options.debug]
     * @param {function(string, init?: object): Promise<Response>} [options.fetch]
     *      the transport every byte travels through; `HttpClient`'s adapter in
     *      xOpat. Not per-open, because `openTiff` does not forward it here.
     * @param {function(): Worker} [options.createWorker] test seam
     */
    constructor(options = {}) {
        this._options = options;
        this._size = Math.max(1, options.size || defaultPoolSize());
        this._wasmUrl = wasmUrlFor(options.build === "mt" ? "mt" : "st");
        this._workersPerFile = Math.max(1, Math.min(this._size,
            Number(options.workersPerFile) || DEFAULT_WORKERS_PER_FILE));
        this._cacheBudget = Number(options.cacheBudget) > 0
            ? Math.floor(Number(options.cacheBudget) / this._size) : 0;
        this._byteCacheBytes = options.byteCacheBytes ?? DEFAULT_BYTE_CACHE_BYTES;
        this._recycleHeapBytes = options.recycleHeapBytes ?? DEFAULT_RECYCLE_HEAP_BYTES;
        this._createWorker = options.createWorker
            ?? (() => new Worker(WORKER_URL, { type: "module" }));
        this._debug = options.debug || (() => {});
        this._workers = null;
        this._starting = null;
        this._sources = new Map();      // srcId -> {byteSource, size, openOptions, meta}
        this._files = new Map();        // fileId -> {srcId, meta}
        this._nextSrc = 1;
        this._nextFile = 1;
    }

    /** @return {number} workers ready to decode (0 until startup completes). */
    get size() {
        return this._workers ? this._workers.length : 0;
    }

    /**
     * Start one worker: create it, wait for its `ready`, load the wasm.
     * `started` is set before anything awaits, so a caller holding the client
     * can always wait for it.
     * @return {WorkerClient}
     */
    _spawn() {
        const client = new WorkerClient(this._createWorker(), {
            onPull: (message, worker) => this._servePull(message, worker),
            onWarning: this._options.onWarning,
            onCrash: (worker, error) => {
                console.warn("[webtiff] a decode worker crashed; replacing it:", error?.message || error);
                this._replace(worker);
            },
        });
        client.started = client.ready
            .then(() => client.send({ op: "init", wasmUrl: this._wasmUrl, cacheBudget: this._cacheBudget }));
        return client;
    }

    /**
     * Create the workers and load the wasm into them — once, for all callers.
     *
     * Everything is published only after every `init` has answered, and everyone
     * waits on the same promise: a slide open converts tiles several at a time,
     * and a caller that saw a half-filled array would post a decode into a worker
     * whose wasm module has not loaded yet.
     *
     * @return {Promise<WorkerClient[]>}
     */
    _ensureWorkers() {
        if (!this._starting) {
            this._starting = (async () => {
                if (!this._options.createWorker && typeof Worker === "undefined") {
                    throw new Error("[webtiff] Web Workers are unavailable; TIFF decoding needs them.");
                }
                const workers = Array.from({ length: this._size }, () => this._spawn());
                try {
                    await Promise.all(workers.map(w => w.started));
                } catch (e) {
                    for (const worker of workers) worker.terminate();
                    throw e;
                }
                this._workers = workers;
                return workers;
            })().catch(e => {
                // A failed startup must not be remembered as "starting": the next
                // slide would await a promise that can never resolve.
                this._starting = null;
                throw e;
            });
        }
        return this._starting;
    }

    /**
     * Swap a worker for a fresh one in the same slot. Its files are forgotten
     * here; the next read of each reopens it on whichever worker it picks.
     * @param {WorkerClient} worker
     */
    _replace(worker) {
        if (worker.retired) return;
        worker.terminate();
        worker.files.clear();
        const slot = this._workers?.indexOf(worker) ?? -1;
        if (slot < 0) return;
        const fresh = this._spawn();
        this._workers[slot] = fresh;
        fresh.started.catch((e) => {
            console.warn("[webtiff] a replacement decode worker failed to start:", e?.message || e);
            // Leave the slot to a later replacement rather than to a dead worker.
            if (this._workers?.[slot] === fresh) this._workers.splice(slot, 1);
        });
    }

    /**
     * Answer a worker's byte request from the main thread, where `HttpClient` is.
     * @param {{pullId: number, srcId: number, offset: number, length: number}} message
     * @param {WorkerClient} worker
     */
    async _servePull(message, worker) {
        const record = this._sources.get(message.srcId);
        try {
            if (!record) throw new Error(`[webtiff] unknown source ${message.srcId}`);
            const bytes = await record.byteSource.read(message.offset, message.length);
            // A copy, deliberately: the cached array may be a view into a buffer
            // shared with other reads, and transferring it would detach that
            // buffer under everyone else. 64 KB memcpy against a network read.
            const copy = new Uint8Array(bytes.byteLength);
            copy.set(bytes);
            worker.post({ kind: "bytes", pullId: message.pullId, ok: true, bytes: copy }, [copy.buffer]);
        } catch (e) {
            worker.post({
                kind: "bytes",
                pullId: message.pullId,
                ok: false,
                error: { name: e?.name, message: e?.message || String(e), status: e?.status ?? null },
            });
        }
    }

    /** Least committed worker among `candidates`; ties keep the earlier one. */
    _leastLoaded(candidates) {
        let best = null;
        for (const worker of candidates) {
            if (!best || worker.load < best.load) best = worker;
        }
        return best;
    }

    /** The worker a new file should open on: fewest files, then least load. */
    _forNewFile() {
        let best = null;
        for (const worker of this._workers) {
            if (!best
                || worker.files.size < best.files.size
                || (worker.files.size === best.files.size && worker.load < best.load)) {
                best = worker;
            }
        }
        return best;
    }

    /**
     * The worker a read of this file should go to.
     *
     * The least loaded of the workers already holding it. Only when that one is
     * busy, the file is on fewer than `workersPerFile` workers, and another
     * worker is less loaded, the file spreads there — so a viewport burst on one
     * slide still decodes in parallel, without every worker paying for its cache.
     *
     * @param {number} srcId
     * @return {WorkerClient}
     */
    _forRead(srcId) {
        const holders = this._workers.filter(w => w.files.has(srcId));
        const best = this._leastLoaded(holders);
        if (!best) return this._forNewFile();      // e.g. its worker was replaced
        if (best.load === 0 || holders.length >= this._workersPerFile) return best;
        const other = this._leastLoaded(this._workers.filter(w => !w.files.has(srcId)));
        return other && other.load < best.load ? other : best;
    }

    /**
     * Make sure `worker` has this file open, and give back its remote id.
     * @param {WorkerClient} worker
     * @param {number} srcId
     * @return {Promise<number>}
     */
    _openOn(worker, srcId) {
        const known = worker.files.get(srcId);
        if (known) return known;

        const record = this._sources.get(srcId);
        if (!record) return Promise.reject(new Error(`[webtiff] unknown source ${srcId}`));
        const pending = worker.started.then(() => worker.send({
            op: "open",
            srcId,
            size: record.size,
            options: record.openOptions,
        })).then(result => {
            record.meta = record.meta || result.meta;
            return result.remoteId;
        }).catch(e => {
            // Leave nothing cached: a retry must be allowed to open again.
            if (worker.files.get(srcId) === pending) worker.files.delete(srcId);
            throw e;
        });
        worker.files.set(srcId, pending);
        return pending;
    }

    /**
     * Open a file. Called by `openTiff` with whatever it was given.
     *
     * `openTiff` forwards only `blockSize`, `cacheBytes` and `signal` here — the
     * `fetch` never reaches this call, which is why the pool carries its own
     * (`options.fetch` at construction). One `HttpClient`-backed fetch serves
     * every URL: the adapter picks the client per URL, so a per-protocol client
     * is honoured without the pool knowing protocols exist.
     *
     * A server that ignores `Range` is refused by `toSource`'s byte source
     * (`WebTiffHttpError`, status 200) before the body is read.
     *
     * @param {string|URL|Blob|Uint8Array|ArrayBuffer} src
     * @param {object} [options] `blockSize`, `cacheBytes`, `label`
     * @return {Promise<{id: number, meta: object}>}
     */
    async open(src, options = {}) {
        await this._ensureWorkers();

        const source = await toSource(src, {
            fetch: options.fetch ?? this._options.fetch,
            headers: options.headers ?? this._options.headers,
            credentials: options.credentials ?? this._options.credentials,
            captureErrorBody: true,
        });
        const byteSource = new CachedByteSource(source, this._byteCacheBytes);
        const size = await byteSource.getSize();

        const srcId = this._nextSrc++;
        this._sources.set(srcId, {
            byteSource,
            size,
            openOptions: {
                blockSize: options.blockSize ?? this._options.blockSize,
                cacheBytes: options.cacheBytes ?? this._options.cacheBytes,
                // Carried so the decoder can stamp it on every diagnostic it
                // raises for this file. Without it a warning arrives as a bare
                // numeric handle, which is no help at all when several slides
                // are open and one of them is the one misbehaving.
                label: options.label ?? deriveLabel(src),
            },
        });

        try {
            await this._openOn(this._forNewFile(), srcId);
            const meta = this._sources.get(srcId).meta;
            if (!meta) {
                // `_openOn` stores the meta the worker parsed; no meta means the
                // open resolved without one, which is a bug rather than a file problem.
                throw new Error("[webtiff] the decoder opened the file but reported no metadata");
            }
            const fileId = this._nextFile++;
            this._files.set(fileId, { srcId, meta });
            return { id: fileId, meta };
        } catch (e) {
            // No file id exists yet, so `close()` could never reach this source:
            // release it here, or every failed open leaks its byte cache.
            this._release(srcId);
            throw e;
        }
    }

    /**
     * Decode one window, on the worker {@link _forRead} picks.
     *
     * @param {number} fileId
     * @param {object} req the decoder's region request
     * @param {{signal?: AbortSignal}} [options]
     * @return {Promise<{header: object, bands: object[], packs: object[]}>}
     */
    async read(fileId, req, { signal } = {}) {
        const file = this._files.get(fileId);
        if (!file) throw new Error(`[webtiff] unknown file ${fileId}`);

        const worker = this._forRead(file.srcId);
        // Reserved before the await, so the next tile of this tick sees it.
        worker.reserved++;
        let remoteId;
        try {
            remoteId = await this._openOn(worker, file.srcId);
        } finally {
            worker.reserved--;
        }
        if (signal?.aborted) throw new DOMException("aborted", "AbortError");

        const pending = worker.send({ op: "read", file: remoteId, req });
        const messageId = worker.lastMessageId;
        if (signal) {
            signal.addEventListener("abort",
                () => worker.post({ op: "abort", target: messageId }), { once: true });
        }
        return pending;
    }

    /**
     * Decode a self-contained TIFF buffer — a *tile* that arrived as TIFF bytes
     * from a server, not a slide the decoder reads by range.
     *
     * One round trip: the bytes are transferred into a worker, opened, read and
     * closed there. Going through {@link open} instead would make the worker pull
     * back over the byte channel data the main thread already has in hand.
     *
     * @param {Uint8Array} bytes the tile, consumed (its buffer is transferred)
     * @param {object} [options]
     * @param {"gpuTextureSet"|"tiffRaster"|"rgba8"} [options.output]
     * @param {number} [options.packFlags] decoder packing flags
     * @param {number} [options.padAlpha] value for a pack lane with no channel
     * @return {Promise<{header: object, bands: object[], packs: object[]}>}
     */
    async decodeBuffer(bytes, { output = "gpuTextureSet", packFlags = 1, padAlpha = 1 } = {}) {
        await this._ensureWorkers();
        const worker = this._leastLoaded(this._workers);
        await worker.started;
        return worker.send({ op: "decodeBuffer", bytes, output, packFlags, padAlpha },
            [bytes.buffer]);
    }

    /**
     * Close a file everywhere it was opened, and drop its byte cache.
     * @param {number} fileId
     */
    close(fileId) {
        const file = this._files.get(fileId);
        if (!file) return;
        this._files.delete(fileId);
        this._release(file.srcId);
    }

    /**
     * Close a source on every worker holding it, forget it, and recycle any
     * worker that is left idle with a large heap.
     * @param {number} srcId
     */
    _release(srcId) {
        const record = this._sources.get(srcId);
        this._sources.delete(srcId);
        record?.byteSource?.clear?.();
        for (const worker of this._workers || []) {
            const remote = worker.files.get(srcId);
            if (!remote) continue;
            worker.files.delete(srcId);
            Promise.resolve(remote)
                .then(remoteId => worker.send({ op: "close", file: remoteId }))
                .then((stats) => {
                    if (stats?.heapBytes) worker.heapBytes = stats.heapBytes;
                    this._recycleIfIdle(worker);
                })
                .catch((e) => {
                    // A file that never opened needs no closing, so this is not
                    // fatal — but a worker that crashed reports here too, and
                    // swallowing made that invisible.
                    console.debug("[webtiff] worker close failed", e);
                });
        }
    }

    /**
     * WebAssembly memory grows to its high-water mark and stays there: closing a
     * file frees space inside the heap, never the heap. The only way to give it
     * back is to end the worker — safe exactly when it holds no file and has
     * nothing in flight.
     * @param {WorkerClient} worker
     */
    _recycleIfIdle(worker) {
        if (!this._recycleHeapBytes || worker.retired) return;
        if (worker.files.size || worker.load) return;
        if (worker.heapBytes < this._recycleHeapBytes) return;
        this._debug(`recycling an idle decode worker (heap ${(worker.heapBytes / 1048576).toFixed(0)} MB)`);
        this._replace(worker);
    }

    /**
     * Per-worker memory, for diagnostics: what each decoder reports plus the
     * main-thread byte caches.
     * @return {Promise<{workers: object[], byteCacheBytes: number}>}
     */
    async stats() {
        const workers = await Promise.all((this._workers || []).map(async (worker) => {
            try {
                await worker.started;
                const stats = await worker.send({ op: "stats" });
                worker.heapBytes = stats?.heapBytes ?? worker.heapBytes;
                return { files: stats?.files?.length ?? 0, cacheBytes: stats?.cacheBytes ?? 0,
                    heapBytes: worker.heapBytes, load: worker.load };
            } catch (e) {
                return { error: e?.message || String(e) };
            }
        }));
        let byteCacheBytes = 0;
        for (const record of this._sources.values()) byteCacheBytes += record.byteSource.byteLength || 0;
        return { workers, byteCacheBytes };
    }

    terminate() {
        for (const worker of this._workers || []) worker.terminate();
        this._workers = null;
        this._starting = null;      // a later use starts a fresh pool
        this._files.clear();
        this._sources.clear();
    }
}
