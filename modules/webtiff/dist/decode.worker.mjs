class F {
  /**
   * @param {object} init
   * @param {string} init.code stable identifier; the message may name an index,
   *   the code may not, because the code is what deduplication keys on
   * @param {string} init.message human-readable, already prefixed with [web-tiff]
   *   when it came from the decoder
   * @param {"warn"|"info"} [init.severity="warn"] `info` reports a decision that
   *   is correct but worth naming, such as a plane stack being read as channels
   * @param {number|null} [init.file=null] the file this was raised against, in
   *   whatever id space the caller holds; null for one raised before any file
   * @param {string|null} [init.label=null] a name for that file, for a host
   *   showing several slides at once
   */
  constructor({ code: t, message: e, severity: s = "warn", file: n = null, label: r = null }) {
    this.code = t, this.message = e, this.severity = s, this.file = n, this.label = r;
  }
  toString() {
    return this.message;
  }
  toJSON() {
    return {
      code: this.code,
      message: this.message,
      severity: this.severity,
      file: this.file,
      label: this.label
    };
  }
}
class S extends Error {
  constructor(t, e) {
    super(t, e), this.name = "WebTiffError";
  }
}
class T extends S {
  constructor(t, { status: e = null, statusText: s = "", url: n = null, range: r = null, body: o = null, cause: i } = {}) {
    super(t, i ? { cause: i } : void 0), this.name = "WebTiffHttpError", this.status = e, this.statusText = s, this.url = n, this.range = r, this.body = o;
  }
}
class p extends S {
  constructor(t, { code: e = null, cause: s } = {}) {
    super(t, s ? { cause: s } : void 0), this.name = "WebTiffDecodeError", this.code = e;
  }
}
class L extends S {
  constructor(t, { code: e = null } = {}) {
    super(t), this.name = "WebTiffUnsupportedError", this.code = e;
  }
}
class I extends S {
  constructor(t = "aborted") {
    super(t), this.name = "AbortError";
  }
}
function j(a, t) {
  const e = t || `web-tiff status ${a}`;
  switch (a) {
    case -4:
      return new L(e, { code: a });
    case -7:
      return new I(e);
    default:
      return new p(e, { code: a });
  }
}
const O = 0, N = 1, Y = 0, J = {
  0: Uint8Array,
  1: Uint16Array,
  2: Uint32Array,
  3: Int8Array,
  4: Int16Array,
  5: Int32Array,
  6: Uint16Array,
  // half floats travel as raw bits
  7: Float32Array,
  8: Float64Array
}, K = 4294967295, $ = 32, v = 32, x = 2, C = 8, W = 4096, X = 8 * 1024 * 1024, H = 16384;
class G {
  #t;
  #n;
  #s = /* @__PURE__ */ new Map();
  /** Native handle -> the entry it belongs to, for attributing a drained record. */
  #r = /* @__PURE__ */ new Map();
  #o = /* @__PURE__ */ new Set();
  #f = 1;
  /** Byte budget across every file open on this decoder; 0 for none. */
  #e = 0;
  /**
   * @param {object} wasm the instantiated module
   * @param {object} [options]
   * @param {number} [options.cacheBudget] the most block-cache bytes all files
   *   open on this decoder may hold between reads, on top of each file's own
   *   `cacheBytes`. One WebAssembly heap serves every file, so this is the figure
   *   that bounds it. Pinned directory structure is not evictable and may exceed
   *   it.
   */
  constructor(t, { cacheBudget: e = 0 } = {}) {
    this.#t = t, this.#e = e > 0 ? e : 0, t._wt_init(0), this.#n = {
      req: t._wt_read_req_size(),
      header: t._wt_result_header_size(),
      band: t._wt_result_band_size(),
      pack: t._wt_result_pack_size(),
      range: t._wt_range_size()
    };
  }
  get buildInfo() {
    return JSON.parse(this.#t.UTF8ToString(this.#t._wt_build_info()));
  }
  /**
   * What this decoder holds: block-cache bytes per open file, and the size of
   * the WebAssembly heap, which grows to its high-water mark and never shrinks.
   */
  stats() {
    const t = this.#t, e = [];
    let s = 0;
    for (const [n, r] of this.#s) {
      const o = typeof t._wt_cache_bytes == "function" ? t._wt_cache_bytes(r.handle) : 0;
      s += o, e.push({ id: n, label: r.label, cacheBytes: o });
    }
    return { files: e, cacheBytes: s, heapBytes: t.HEAPU8.length };
  }
  /**
   * Hold the block cache to its budgets.
   *
   * Run after a read has finished, never between the round trips of one: a read
   * waiting on several ranges needs all of them resident at once, so trimming
   * mid-read could evict what it already fetched and leave it fetching forever.
   * The same holds for every read in progress on a file, not only the one that
   * finished -- reads on one file interleave at each fetch -- so a file is
   * trimmed only once none is in progress on it.
   *
   * The consequence is that the cache may go over budget by the compressed size
   * of the windows being read, until those reads return.
   */
  #l(t) {
    const e = this.#t;
    if (typeof e._wt_cache_trim != "function" || (t.reading === 0 && e._wt_cache_trim(t.handle), !this.#e || typeof e._wt_cache_bytes != "function")) return;
    let s = 0;
    for (const r of this.#s.values()) s += e._wt_cache_bytes(r.handle);
    if (s <= this.#e) return;
    const n = this.#e / Math.max(1, this.#s.size);
    for (const r of this.#s.values())
      r.reading === 0 && e._wt_cache_trim_to(r.handle, n);
  }
  /** Ranges the decoder is waiting on, already block-aligned and coalesced. */
  #i(t) {
    const e = this.#t, s = e._wt_wants_count(t), n = e._wt_wants_ptr(t), r = [];
    for (let o = 0; o < s; o++) {
      const i = n + o * this.#n.range;
      r.push({
        offset: e.HEAPF64[i / 8],
        length: e.HEAPU32[(i + 8) / 4]
      });
    }
    return r;
  }
  async #a(t, e, s) {
    const n = this.#t;
    for (const { offset: r, length: o } of this.#i(t)) {
      const i = await e.read(r, o, s);
      if (!i.length) continue;
      const c = n._wt_cache_reserve(t, r, i.length);
      if (c === 0) throw new p("out of memory reserving a block");
      n.HEAPU8.set(i, c), n._wt_cache_commit(t, r, i.length);
    }
  }
  #d(t, e) {
    const s = this.#t.UTF8ToString(this.#t._wt_last_error(t));
    return j(e, s);
  }
  /**
   * A number that grows while an operation is getting somewhere, and stops when
   * it is not.
   *
   * The decoder reports how many reads its last attempt served out of the cache.
   * An attempt is a full re-run over a warmer cache, so a round trip that let it
   * get further shows up as a larger count and one that changed nothing shows up
   * as the same count -- which is exactly the difference between a loop working
   * and a loop stuck.
   *
   * The fallback covers new JavaScript over an old .wasm, a combination this
   * library already ships into: with no counter to read, a round that ends
   * waiting on precisely the ranges it was already waiting on is the stalled one.
   */
  #h(t) {
    const e = this.#t;
    if (typeof e._wt_progress == "function")
      return () => e._wt_progress(t);
    let s = 0, n = null;
    return () => {
      const r = this.#i(t).map((o) => `${o.offset}:${o.length}`).join(",");
      return r !== n && (n = r, s++), s;
    };
  }
  /**
   * Bound the round trips that achieve nothing, and say which bound was hit.
   *
   * Returns a `step(progress)` to call once per round with the current progress
   * value; it throws when the operation has stopped resolving.
   */
  #u(t) {
    let e = -1, s = 0, n = 0;
    return (r) => {
      if (n++, r > e)
        e = r, s = 0;
      else if (++s > C)
        throw new p(
          `${t} stopped resolving: ${C} fetches in a row advanced nothing, after ${n} fetches in total. The source is not returning the ranges being asked for.`
        );
      if (n > W)
        throw new p(
          `${t} did not resolve within ${W} fetches, which is the runaway limit rather than a budget; the file is deeper than anything this library expects to see.`
        );
    };
  }
  /**
   * Open a file and parse every directory.
   *
   * @param {{getSize(): Promise<number>, read(offset, length, signal): Promise<Uint8Array>}} source
   * @param {object} [options]
   * @param {string|null} [options.label] a name for this file, carried on the
   *   diagnostics it raises
   */
  async open(t, { blockSize: e = 65536, cacheBytes: s = X, signal: n, label: r = null } = {}) {
    const o = this.#t, i = await t.getSize(), c = o._wt_file_create(i, e, s);
    if (c <= 0) throw new p(`cannot open: status ${c}`);
    const f = this.#f++, d = { id: f, handle: c, source: t, label: r, reading: 0 };
    this.#r.set(c, d);
    try {
      const w = this.#h(c), y = this.#u("the header");
      let h = o._wt_open(c);
      for (; h === N; )
        await this.#a(c, t, n), h = o._wt_open(c), y(w());
      if (h !== O) throw this.#d(c, h);
      const u = JSON.parse(o.UTF8ToString(o._wt_meta_json(c)));
      if (u.abi !== x)
        throw new p(
          `[web-tiff] this build speaks ABI ${x} but the WebAssembly module speaks ${u.abi}. The .mjs and the .wasm are versioned together; re-copy the whole folder rather than one file of it.`
        );
      return this.#s.set(f, d), this.#l(d), { id: f, meta: u };
    } catch (w) {
      throw this.#b(), o._wt_file_close(c), this.#r.delete(c), w;
    } finally {
      this.#b();
    }
  }
  close(t) {
    const e = this.#s.get(t);
    e && (this.#t._wt_file_close(e.handle), this.#s.delete(t), this.#r.delete(e.handle));
  }
  #c(t, e) {
    const s = this.#t, n = s.HEAPU32, r = s.HEAP32, o = s.HEAPF32, i = t / 4;
    s.HEAPU8.fill(0, t, t + this.#n.req), n[i + 0] = e.dir ?? 0, r[i + 1] = e.subifd ?? -1, n[i + 2] = e.sx0, n[i + 3] = e.sy0, n[i + 4] = e.sx1, n[i + 5] = e.sy1, n[i + 6] = e.outWidth ?? e.sx1 - e.sx0, n[i + 7] = e.outHeight ?? e.sy1 - e.sy0, n[i + 8] = e.resample ?? 0, n[i + 9] = e.interpretation ?? 0, n[i + 10] = e.packFlags ?? 0, n[i + 11] = e.output ?? Y, o[i + 12] = e.padAlpha ?? 1;
    const c = e.channels ?? [];
    n[i + 13] = Math.min(c.length, $);
    for (let l = 0; l < $; l++) r[i + 14 + l] = c[l] ?? -1;
    const f = i + 14 + $;
    for (let l = 0; l < 4; l++)
      n[f + l] = e.rgbaChannels?.[l] ?? K;
    const d = e.planes ?? [], w = Math.min(d.length, v), y = f + 4, h = y + 1, u = h + v;
    n[y] = w;
    for (let l = 0; l < w; l++)
      n[h + l] = d[l].dir ?? 0, r[u + l] = d[l].subifd ?? -1;
  }
  /**
   * Copy bytes out of the WebAssembly heap into a transferable ArrayBuffer.
   *
   * Not `HEAPU8.buffer.slice()`: under the pthreads build the heap is a
   * SharedArrayBuffer, and slicing one returns another SharedArrayBuffer, which
   * postMessage refuses to put in a transfer list. Allocating a plain ArrayBuffer
   * and filling it costs exactly the same copy and works for both builds.
   *
   * This copy is the one irreducible cost of the boundary: a view into the heap
   * cannot be transferred, and the heap itself must not be.
   */
  #w(t, e) {
    const s = new ArrayBuffer(e);
    return new Uint8Array(s).set(this.#t.HEAPU8.subarray(t, t + e)), s;
  }
  #_(t) {
    const e = this.#t, s = e.HEAPU32, n = e.HEAP32, r = e.HEAPF64, o = e._wt_result_header_ptr(t) / 4, i = {
      width: s[o + 0],
      height: s[o + 1],
      mode: s[o + 2] === 0 ? "image" : "data",
      channelCount: s[o + 3],
      encodingVersion: s[o + 4],
      output: s[o + 5],
      packCount: s[o + 6],
      bandCount: s[o + 7],
      flags: s[o + 8]
    }, c = [], f = e._wt_result_bands_ptr(t), d = [];
    for (let h = 0; h < i.bandCount; h++) {
      const u = (f + h * this.#n.band) / 4, l = s[u + 0], A = s[u + 1], m = s[u + 2], U = J[m] ?? Uint8Array, E = this.#w(l, A);
      d.push({
        data: new U(E),
        sampleType: m,
        flags: s[u + 3],
        channel: n[u + 4]
      }), c.push(E);
    }
    const w = e._wt_result_packs_ptr(t), y = [];
    for (let h = 0; h < i.packCount; h++) {
      const u = w + h * this.#n.pack, l = u / 4, A = s[l + 0] === 0 ? "RGBA8" : "RGBA16F", m = s[l + 1], U = s[l + 2], E = A === "RGBA8" ? Uint8Array : Uint16Array, B = this.#w(m, U), P = [];
      for (let b = 0; b < 4; b++) P.push(n[l + 4 + b]);
      const R = [], M = [];
      for (let b = 0; b < 4; b++)
        R.push(r[(u + 32) / 8 + b]), M.push(r[(u + 64) / 8 + b]);
      y.push({
        format: A,
        data: new E(B),
        channels: P,
        normalized: s[l + 3] === 1,
        scale: R,
        offset: M
      }), c.push(B);
    }
    return { header: i, bands: d, packs: y, transfer: c };
  }
  /** Read a window. Fetches whatever the decode needs first. */
  async read(t, e, { signal: s } = {}) {
    const n = this.#s.get(t);
    if (!n) throw new p(`unknown file ${t}`);
    n.reading++;
    try {
      return await this.#y(n, e, s);
    } finally {
      n.reading--, this.#s.get(t) === n && this.#l(n);
    }
  }
  async #y(t, e, s) {
    const n = this.#t, r = n._malloc(this.#n.req), o = n._malloc(4);
    try {
      const i = this.#h(t.handle), c = this.#u("the tile");
      for (; ; ) {
        if (s?.aborted) throw new DOMException("aborted", "AbortError");
        this.#c(r, e), n._wt_plan_region(t.handle, r, 0), await this.#a(t.handle, t.source, s), this.#c(r, e);
        const d = n._wt_read(t.handle, r, o);
        if (d === O) break;
        if (d !== N) throw this.#d(t.handle, d);
        c(i());
      }
      const f = n.HEAPU32[o / 4];
      try {
        return this.#_(f);
      } finally {
        n._wt_result_free(f);
      }
    } finally {
      n._free(r), n._free(o), this.#b();
    }
  }
  /**
   * Subscribe to diagnostics. Returns an unsubscribe function.
   *
   * Subscribe or call `drainWarnings()` yourself, not both: the ring is drained
   * once, so whichever runs first is the only one that sees a given record.
   *
   * @param {(d: Diagnostic) => void} fn
   * @returns {() => void}
   */
  onWarning(t) {
    return this.#o.add(t), () => this.#o.delete(t);
  }
  /**
   * Deliver whatever is waiting.
   *
   * For a caller that subscribes after opening -- which is every caller, since
   * the file id it filters on does not exist until then. Without this, a host
   * that opens a file and only reads its metadata never hears what the parse
   * found.
   */
  flushWarnings() {
    this.#b();
  }
  /**
   * Drain and dispatch.
   *
   * Called in a `finally` around every entry point that can warn, which is what
   * makes the in-process decoder deliver diagnostics at all: draining used to
   * happen only in the worker, so a host without workers -- a custom source, a
   * caller-supplied fetch, Node -- saw none of them ever.
   *
   * With nobody listening it drains nothing, deliberately: the records stay in
   * the ring for a subscriber that has not attached yet. They are not unbounded
   * -- the ring holds 32, closing a file forgets its own, and an overflow is
   * reported rather than silent.
   */
  #b() {
    if (this.#o.size === 0) return;
    let t;
    try {
      t = this.drainWarnings();
    } catch {
      return;
    }
    for (const e of t)
      for (const s of this.#o) s(e);
  }
  /**
   * Diagnostics accumulated since the last drain, deduplicated by (file, code).
   *
   * The native handle each carries is translated into this decoder's file id and
   * label, because a handle is an implementation detail of the module and is
   * reused as files close.
   *
   * @returns {Diagnostic[]}
   */
  drainWarnings() {
    const t = this.#t, e = t._malloc(H);
    try {
      return t._wt_drain_warnings(e, H) <= 0 ? [] : JSON.parse(t.UTF8ToString(e)).map((r) => {
        const o = r.file ? this.#r.get(r.file) : void 0;
        return new F({
          code: r.code,
          message: r.message,
          // Defaulted rather than required: new JavaScript over an old .wasm is
          // a combination this library already ships into, and a diagnostic that
          // arrives without a severity is still worth showing.
          severity: r.severity ?? "warn",
          file: o?.id ?? null,
          label: o?.label ?? null
        });
      });
    } finally {
      t._free(e);
    }
  }
}
const g = {
  INIT: "init",
  OPEN: "open",
  READ: "read",
  CLOSE: "close",
  ABORT: "abort",
  STATS: "stats"
}, z = {
  READY: "ready",
  WARN: "warn"
};
async function V(a) {
  const { BlobSource: t, BytesSource: e } = await Promise.resolve().then(() => et);
  switch (a.kind) {
    case "blob":
      return new t(a.blob);
    case "bytes":
      return new e(a.bytes);
    case "url": {
      const { HttpSource: s } = await Promise.resolve().then(() => rt);
      return new s(a.url, {
        headers: a.headers,
        credentials: a.credentials,
        captureErrorBody: a.captureErrorBody,
        allowFullDownload: a.allowFullDownload
      });
    }
    default:
      throw new TypeError(`unknown source kind: ${a.kind}`);
  }
}
let _ = null;
const D = /* @__PURE__ */ new Map(), k = /* @__PURE__ */ new Map();
async function Q({ wasmUrl: a, cacheBudget: t }) {
  const { default: e } = await import(
    /* @vite-ignore */
    a
  ), s = await e();
  return _ = new G(s, { cacheBudget: t }), _.onWarning((n) => self.postMessage({ kind: z.WARN, ...n.toJSON() })), { buildInfo: _.buildInfo };
}
async function Z(a) {
  switch (a.op) {
    case g.INIT:
      return { result: await Q(a) };
    case g.OPEN: {
      const t = await V(a.src), { id: e, meta: s } = await _.open(t, a.options ?? {});
      return D.set(e, t), { result: { id: e, meta: s } };
    }
    case g.READ: {
      const t = new AbortController();
      k.set(a.id, t);
      try {
        const { header: e, bands: s, packs: n, transfer: r } = await _.read(
          a.file,
          a.req,
          { signal: t.signal }
        );
        return { result: { header: e, bands: s, packs: n }, transfer: r };
      } finally {
        k.delete(a.id);
      }
    }
    case g.CLOSE:
      return _.close(a.file), D.delete(a.file), { result: _.stats() };
    case g.STATS:
      return { result: _.stats() };
    default:
      throw new Error(`unknown op: ${a.op}`);
  }
}
self.onmessage = async (a) => {
  const t = a.data;
  if (t?.op === g.ABORT) {
    k.get(t.target)?.abort();
    return;
  }
  try {
    const { result: e, transfer: s } = await Z(t);
    self.postMessage({ id: t.id, ok: !0, result: e }, s ?? []);
  } catch (e) {
    self.postMessage({
      id: t.id,
      ok: !1,
      // Errors do not survive structured cloning with their subclass intact, so
      // the fields the caller acts on are sent explicitly and rebuilt on arrival.
      error: {
        name: e?.name ?? "Error",
        message: e?.message ?? String(e),
        status: e?.status ?? null,
        url: e?.url ?? null,
        code: e?.code ?? null
      }
    });
  }
};
self.postMessage({ kind: z.READY });
class q {
  #t;
  constructor(t) {
    this.#t = t instanceof Uint8Array ? t : new Uint8Array(t);
  }
  async getSize() {
    return this.#t.length;
  }
  async read(t, e) {
    const s = Math.min(t, this.#t.length), n = Math.min(t + e, this.#t.length);
    return this.#t.subarray(s, n);
  }
}
class tt {
  #t;
  constructor(t) {
    this.#t = t;
  }
  async getSize() {
    return this.#t.size;
  }
  async read(t, e, s) {
    if (s?.aborted) throw new DOMException("aborted", "AbortError");
    const n = Math.min(t + e, this.#t.size);
    if (n <= t) return new Uint8Array(0);
    const r = await this.#t.slice(t, n).arrayBuffer();
    return new Uint8Array(r);
  }
}
const et = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.defineProperty({
  __proto__: null,
  BlobSource: tt,
  BytesSource: q
}, Symbol.toStringTag, { value: "Module" })), st = /* @__PURE__ */ new Set([408, 429, 500, 502, 503, 504]);
class nt {
  #t;
  #n;
  #s;
  #r;
  #o;
  #f;
  #e = null;
  #l = null;
  // set when the server ignored Range and sent everything
  #i = /* @__PURE__ */ new Map();
  /**
   * @param {string|URL} url
   * @param {object} [options]
   * @param {false|number} [options.allowFullDownload=false] the most bytes to
   *   accept when the server ignores `Range` and answers `200` with the whole
   *   file. That body is held in memory for as long as the source lives, so it is
   *   refused unless a cap is given -- a whole-slide image is gigabytes.
   */
  constructor(t, {
    fetch: e,
    headers: s = {},
    credentials: n,
    captureErrorBody: r = !1,
    allowFullDownload: o = !1
  } = {}) {
    this.#t = String(t), this.#n = e ?? globalThis.fetch.bind(globalThis), this.#s = s ?? {}, this.#r = n, this.#o = r, this.#f = typeof o == "number" && o > 0 ? o : 0;
  }
  /**
   * The error for a server that answered a range request with the whole file.
   *
   * Thrown before the body is read, so refusing costs one response header and not
   * the download it would have taken to find out.
   */
  #a(t, e) {
    try {
      t.body?.cancel()?.catch?.(() => {
      });
    } catch {
    }
    return new T(
      `[web-tiff] ${this.#t} ignored the Range header and answered 200 with the whole file${e}. web-tiff reads files in ranges and will not hold a whole slide in memory; enable byte ranges on the server, or pass \`allowFullDownload: <max bytes>\` for a small file.`,
      { status: 200, statusText: t.statusText, url: this.#t, range: { start: 0, end: 65536 } }
    );
  }
  /** Read a body, giving up as soon as it passes `limit` bytes. */
  async #d(t, e) {
    if (!t.body?.getReader) {
      const c = new Uint8Array(await t.arrayBuffer());
      if (c.length > e) throw this.#a(t, ` (${c.length} bytes)`);
      return c;
    }
    const s = t.body.getReader(), n = [];
    let r = 0;
    for (; ; ) {
      const { done: c, value: f } = await s.read();
      if (c) break;
      if (r += f.length, r > e)
        throw await s.cancel().catch(() => {
        }), this.#a(t, ` (more than the ${e} bytes allowed)`);
      n.push(f);
    }
    const o = new Uint8Array(r);
    let i = 0;
    for (const c of n)
      o.set(c, i), i += c.length;
    return o;
  }
  get url() {
    return this.#t;
  }
  async #h(t, e) {
    const s = { ...this.#s };
    t && (s.Range = `bytes=${t.start}-${t.end - 1}`);
    let n;
    try {
      n = await this.#n(this.#t, {
        headers: s,
        signal: e,
        credentials: this.#r
      });
    } catch (r) {
      throw r?.name === "AbortError" ? r : new T(`[web-tiff] cannot reach ${this.#t}: ${r.message}`, {
        url: this.#t,
        range: t,
        cause: r
      });
    }
    if (!n.ok) {
      let r = null;
      if (this.#o)
        try {
          const o = await n.clone().text();
          r = o.replace(/\s+/g, " ").slice(0, 200), o.length > 200 && (r += "...");
        } catch {
        }
      throw new T(
        `[web-tiff] HTTP ${n.status} for ${this.#t}${r ? `: ${r}` : ""}`,
        {
          status: n.status,
          statusText: n.statusText,
          url: this.#t,
          range: t,
          body: r
        }
      );
    }
    return n;
  }
  async #u(t, e) {
    try {
      return await this.#h(t, e);
    } catch (s) {
      if (s?.name === "AbortError" || !(s.status == null || st.has(s.status))) throw s;
      return await new Promise((r) => setTimeout(r, 250)), this.#h(t, e);
    }
  }
  /**
   * Learn the size, and get the first block in the same round trip.
   *
   * A HEAD would cost a request and answer only half the question. The first
   * range request answers both: `Content-Range` carries the total length, and the
   * bytes are exactly the header region that is about to be parsed.
   */
  async getSize(t) {
    if (this.#e != null) return this.#e;
    const e = await this.#u({ start: 0, end: 65536 }, t);
    if (e.status === 200) {
      const r = this.#f, o = Number(e.headers.get("Content-Length")), i = e.headers.has("Content-Length") && Number.isFinite(o);
      if (!r)
        throw this.#a(e, i ? ` (${o} bytes)` : "");
      if (i && o > r)
        throw this.#a(
          e,
          ` (${o} bytes, more than the ${r} allowed)`
        );
      const c = await this.#d(e, r);
      return this.#l = c, this.#e = c.length, this.#e;
    }
    const s = e.headers.get("Content-Range"), n = s ? Number(s.split("/")[1]) : NaN;
    if (!Number.isFinite(n))
      throw new T(
        `[web-tiff] ${this.#t} answered a range request without a usable Content-Range; the server must support byte ranges`,
        { status: e.status, url: this.#t }
      );
    return this.#e = n, this.#c = new Uint8Array(await e.arrayBuffer()), n;
  }
  #c = null;
  async read(t, e, s) {
    this.#e == null && await this.getSize(s);
    const n = Math.min(t, this.#e), r = Math.min(t + e, this.#e);
    if (r <= n) return new Uint8Array(0);
    if (this.#l) return this.#l.subarray(n, r);
    if (this.#c && r <= this.#c.length)
      return this.#c.subarray(n, r);
    if (s?.aborted) throw new DOMException("aborted", "AbortError");
    const o = `${n}-${r}`;
    let i = this.#i.get(o);
    return (!i || i.controller.signal.aborted) && (i = this.#w(o, n, r)), this.#_(i, s);
  }
  /**
   * One request for a range, shared by every caller that wants it at once.
   *
   * It runs under its own controller rather than the first caller's signal.
   * Ranges are block-aligned, so neighbouring tiles routinely want exactly the
   * same one; under the first caller's signal, a viewer cancelling one tile failed
   * the tiles beside it with an AbortError nobody asked for. It is cancelled only
   * when every caller waiting on it has given up.
   */
  #w(t, e, s) {
    const n = new AbortController(), r = { controller: n, waiters: 0, promise: null };
    return r.promise = this.#u({ start: e, end: s }, n.signal).then(async (o) => new Uint8Array(await o.arrayBuffer())).finally(() => {
      this.#i.get(t) === r && this.#i.delete(t);
    }), r.promise.catch(() => {
    }), this.#i.set(t, r), r;
  }
  /** Wait on a shared request, leaving it early if this caller's signal fires. */
  #_(t, e) {
    return t.waiters++, e ? new Promise((s, n) => {
      let r = !1;
      const o = () => r ? !1 : (r = !0, t.waiters--, e.removeEventListener("abort", i), !0), i = () => {
        o() && (t.waiters === 0 && t.controller.abort(), n(new DOMException("aborted", "AbortError")));
      };
      e.addEventListener("abort", i, { once: !0 }), t.promise.then(
        (c) => {
          o() && s(c);
        },
        (c) => {
          o() && n(c);
        }
      );
    }) : t.promise.finally(() => {
      t.waiters--;
    });
  }
}
const rt = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.defineProperty({
  __proto__: null,
  HttpSource: nt
}, Symbol.toStringTag, { value: "Module" }));
