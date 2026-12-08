class Y {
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
  constructor({ code: t, message: e, severity: r = "warn", file: n = null, label: s = null }) {
    this.code = t, this.message = e, this.severity = r, this.file = n, this.label = s;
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
function J(i, t) {
  try {
    i(t);
  } catch (e) {
    console.error("[web-tiff] an onWarning listener threw", e);
  }
}
class U extends Error {
  constructor(t, e) {
    super(t, e), this.name = "WebTiffError";
  }
}
class A extends U {
  constructor(t, { status: e = null, statusText: r = "", url: n = null, range: s = null, body: o = null, cause: a } = {}) {
    super(t, a ? { cause: a } : void 0), this.name = "WebTiffHttpError", this.status = e, this.statusText = r, this.url = n, this.range = s, this.body = o;
  }
}
class p extends U {
  constructor(t, { code: e = null, cause: r } = {}) {
    super(t, r ? { cause: r } : void 0), this.name = "WebTiffDecodeError", this.code = e;
  }
}
class F extends U {
  constructor(t, { code: e = null } = {}) {
    super(t), this.name = "WebTiffUnsupportedError", this.code = e;
  }
}
class X extends U {
  constructor(t = "aborted") {
    super(t), this.name = "AbortError";
  }
}
function K(i, t) {
  const e = t || `web-tiff status ${i}`;
  switch (i) {
    case -4:
      return new F(e, { code: i });
    case -7:
      return new X(e);
    default:
      return new p(e, { code: i });
  }
}
const v = 0, R = 1, G = 0, V = {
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
}, Q = 4294967295, k = 32, H = 32, W = 2, D = 8, L = 4096, Z = 8 * 1024 * 1024, N = 16384, q = 256;
class tt {
  #t;
  #e;
  #r = /* @__PURE__ */ new Map();
  /** Native handle -> the entry it belongs to, for attributing a drained record. */
  #i = /* @__PURE__ */ new Map();
  #a = /* @__PURE__ */ new Set();
  /**
   * A successful open's own diagnostics, drained but not yet delivered.
   *
   * Nobody can be filtering on the new file's id before open() returns it, so
   * handing these to the listeners then would give them only to other files'
   * filters, which drop them. flushWarnings() releases them once the caller has
   * subscribed -- the same contract the pool keeps.
   */
  #s = [];
  #n = 1;
  /** Byte budget across every file open on this decoder; 0 for none. */
  #o = 0;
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
    this.#t = t, this.#o = e > 0 ? e : 0, t._wt_init(0), this.#e = {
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
    let r = 0;
    for (const [n, s] of this.#r) {
      const o = typeof t._wt_cache_bytes == "function" ? t._wt_cache_bytes(s.handle) : 0;
      r += o, e.push({ id: n, label: s.label, cacheBytes: o });
    }
    return { files: e, cacheBytes: r, heapBytes: t.HEAPU8.length };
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
    if (typeof e._wt_cache_trim != "function" || (t.reading === 0 && e._wt_cache_trim(t.handle), !this.#o || typeof e._wt_cache_bytes != "function")) return;
    let r = 0;
    for (const s of this.#r.values()) r += e._wt_cache_bytes(s.handle);
    if (r <= this.#o) return;
    const n = this.#o / Math.max(1, this.#r.size);
    for (const s of this.#r.values())
      s.reading === 0 && e._wt_cache_trim_to(s.handle, n);
  }
  /** Ranges the decoder is waiting on, already block-aligned and coalesced. */
  #c(t) {
    const e = this.#t, r = e._wt_wants_count(t), n = e._wt_wants_ptr(t), s = [];
    for (let o = 0; o < r; o++) {
      const a = n + o * this.#e.range;
      s.push({
        offset: e.HEAPF64[a / 8],
        length: e.HEAPU32[(a + 8) / 4]
      });
    }
    return s;
  }
  async #d(t, e, r) {
    const n = this.#t;
    for (const { offset: s, length: o } of this.#c(t)) {
      const a = await e.read(s, o, r);
      if (!a.length) continue;
      const l = n._wt_cache_reserve(t, s, a.length);
      if (l === 0) throw new p("out of memory reserving a block");
      n.HEAPU8.set(a, l), n._wt_cache_commit(t, s, a.length);
    }
  }
  #u(t, e) {
    const r = this.#t.UTF8ToString(this.#t._wt_last_error(t));
    return K(e, r);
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
  #f(t) {
    const e = this.#t;
    if (typeof e._wt_progress == "function")
      return () => e._wt_progress(t);
    let r = 0, n = null;
    return () => {
      const s = this.#c(t).map((o) => `${o.offset}:${o.length}`).join(",");
      return s !== n && (n = s, r++), r;
    };
  }
  /**
   * Bound the round trips that achieve nothing, and say which bound was hit.
   *
   * Returns a `step(progress)` to call once per round with the current progress
   * value; it throws when the operation has stopped resolving.
   */
  #h(t) {
    let e = -1, r = 0, n = 0;
    return (s) => {
      if (n++, s > e)
        e = s, r = 0;
      else if (++r > D)
        throw new p(
          `${t} stopped resolving: ${D} fetches in a row advanced nothing, after ${n} fetches in total. The source is not returning the ranges being asked for.`
        );
      if (n > L)
        throw new p(
          `${t} did not resolve within ${L} fetches, which is the runaway limit rather than a budget; the file is deeper than anything this library expects to see.`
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
  async open(t, { blockSize: e = 65536, cacheBytes: r = Z, signal: n, label: s = null } = {}) {
    const o = this.#t;
    if (n?.aborted) throw new DOMException("aborted", "AbortError");
    const a = await t.getSize(n), l = o._wt_file_create(a, e, r);
    if (l <= 0) throw new p(`cannot open: status ${l}`);
    const h = this.#n++, u = { id: h, handle: l, source: t, label: s, reading: 0 };
    this.#i.set(l, u);
    try {
      const w = this.#f(l), _ = this.#h("the header");
      let f = o._wt_open(l);
      for (; f === R; )
        await this.#d(l, t, n), f = o._wt_open(l), _(w());
      if (f !== v) throw this.#u(l, f);
      const d = JSON.parse(o.UTF8ToString(o._wt_meta_json(l)));
      if (d.abi !== W)
        throw new p(
          `[web-tiff] this build speaks ABI ${W} but the WebAssembly module speaks ${d.abi}. The .mjs and the .wasm are versioned together; re-copy the whole folder rather than one file of it.`
        );
      return this.#r.set(h, u), this.#l(u), { id: h, meta: d };
    } catch (w) {
      if (this.#y(), o._wt_file_close(l), this.#i.delete(l), w !== null && typeof w == "object" && !("fileId" in w))
        try {
          Object.defineProperty(w, "fileId", { value: h });
        } catch {
        }
      throw w;
    } finally {
      this.#y(this.#r.get(h) === u ? h : null);
    }
  }
  /**
   * Close a file. New reads on it fail at once; reads already in flight are
   * aborted at their next round trip, and the native handle is released only
   * once the last of them has unwound. Releasing it earlier would let the next
   * open reuse the slot while a stale read still commits bytes into it and
   * decodes from it.
   */
  close(t) {
    const e = this.#r.get(t);
    e && (this.#r.delete(t), this.#s = this.#s.filter((r) => r.file !== t), e.closed = !0, e.reading === 0 && this.#w(e));
  }
  #w(t) {
    this.#t._wt_file_close(t.handle), this.#i.delete(t.handle);
  }
  #b(t, e) {
    const r = this.#t, n = r.HEAPU32, s = r.HEAP32, o = r.HEAPF32, a = t / 4;
    r.HEAPU8.fill(0, t, t + this.#e.req), n[a + 0] = e.dir ?? 0, s[a + 1] = e.subifd ?? -1, n[a + 2] = e.sx0, n[a + 3] = e.sy0, n[a + 4] = e.sx1, n[a + 5] = e.sy1, n[a + 6] = e.outWidth ?? e.sx1 - e.sx0, n[a + 7] = e.outHeight ?? e.sy1 - e.sy0, n[a + 8] = e.resample ?? 0, n[a + 9] = e.interpretation ?? 0, n[a + 10] = e.packFlags ?? 0, n[a + 11] = e.output ?? G, o[a + 12] = e.padAlpha ?? 1;
    const l = e.channels ?? [];
    n[a + 13] = Math.min(l.length, k);
    for (let c = 0; c < k; c++) s[a + 14 + c] = l[c] ?? -1;
    const h = a + 14 + k;
    for (let c = 0; c < 4; c++)
      n[h + c] = e.rgbaChannels?.[c] ?? Q;
    const u = e.planes ?? [], w = Math.min(u.length, H), _ = h + 4, f = _ + 1, d = f + H;
    n[_] = w;
    for (let c = 0; c < w; c++)
      n[f + c] = u[c].dir ?? 0, s[d + c] = u[c].subifd ?? -1;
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
  #p(t, e) {
    const r = new ArrayBuffer(e);
    return new Uint8Array(r).set(this.#t.HEAPU8.subarray(t, t + e)), r;
  }
  #g(t) {
    const e = this.#t, r = e.HEAPU32, n = e.HEAP32, s = e.HEAPF64, o = e._wt_result_header_ptr(t) / 4, a = {
      width: r[o + 0],
      height: r[o + 1],
      mode: r[o + 2] === 0 ? "image" : "data",
      channelCount: r[o + 3],
      encodingVersion: r[o + 4],
      output: r[o + 5],
      packCount: r[o + 6],
      bandCount: r[o + 7],
      flags: r[o + 8]
    }, l = [], h = e._wt_result_bands_ptr(t), u = [];
    for (let f = 0; f < a.bandCount; f++) {
      const d = (h + f * this.#e.band) / 4, c = r[d + 0], m = r[d + 1], T = r[d + 2], O = V[T] ?? Uint8Array, S = this.#p(c, m);
      u.push({
        data: new O(S),
        sampleType: T,
        flags: r[d + 3],
        channel: n[d + 4]
      }), l.push(S);
    }
    const w = e._wt_result_packs_ptr(t), _ = [];
    for (let f = 0; f < a.packCount; f++) {
      const d = w + f * this.#e.pack, c = d / 4, m = r[c + 0] === 0 ? "RGBA8" : "RGBA16F", T = r[c + 1], O = r[c + 2], S = m === "RGBA8" ? Uint8Array : Uint16Array, x = this.#p(T, O), M = [];
      for (let y = 0; y < 4; y++) M.push(n[c + 4 + y]);
      const B = [], $ = [];
      for (let y = 0; y < 4; y++)
        B.push(s[(d + 32) / 8 + y]), $.push(s[(d + 64) / 8 + y]);
      _.push({
        format: m,
        data: new S(x),
        channels: M,
        normalized: r[c + 3] === 1,
        scale: B,
        offset: $
      }), l.push(x);
    }
    return { header: a, bands: u, packs: _, transfer: l };
  }
  /** Read a window. Fetches whatever the decode needs first. */
  async read(t, e, { signal: r } = {}) {
    const n = this.#r.get(t);
    if (!n) throw new p(`unknown file ${t}`);
    n.reading++;
    try {
      return await this.#A(n, e, r);
    } finally {
      n.reading--, n.closed ? n.reading === 0 && this.#w(n) : this.#l(n);
    }
  }
  async #A(t, e, r) {
    const n = this.#t, s = n._malloc(this.#e.req), o = n._malloc(4);
    try {
      const a = this.#f(t.handle), l = this.#h("the tile");
      for (; ; ) {
        if (r?.aborted) throw new DOMException("aborted", "AbortError");
        if (t.closed) throw new DOMException("file closed", "AbortError");
        if (this.#b(s, e), n._wt_plan_region(t.handle, s, 0), await this.#d(t.handle, t.source, r), t.closed) throw new DOMException("file closed", "AbortError");
        this.#b(s, e);
        const u = n._wt_read(t.handle, s, o);
        if (u === v) break;
        if (u !== R) throw this.#u(t.handle, u);
        l(a());
      }
      const h = n.HEAPU32[o / 4];
      try {
        return this.#g(h);
      } finally {
        n._wt_result_free(h);
      }
    } finally {
      n._free(s), n._free(o), this.#y();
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
    return this.#a.add(t), () => this.#a.delete(t);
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
    this.#y();
    const t = this.#s;
    this.#s = [];
    for (const e of t) this.#_(e);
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
  #y(t = null) {
    if (this.#a.size === 0) return;
    let e;
    try {
      e = this.drainWarnings();
    } catch {
      return;
    }
    for (const r of e)
      t !== null && r.file === t ? this.#s.length < q && this.#s.push(r) : this.#_(r);
  }
  #_(t) {
    for (const e of this.#a) J(e, t);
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
    const t = this.#t, e = t._malloc(N);
    try {
      return t._wt_drain_warnings(e, N) <= 0 ? [] : JSON.parse(t.UTF8ToString(e)).map((s) => {
        const o = s.file ? this.#i.get(s.file) : void 0;
        return new Y({
          code: s.code,
          message: s.message,
          // Defaulted rather than required: new JavaScript over an old .wasm is
          // a combination this library already ships into, and a diagnostic that
          // arrives without a severity is still worth showing.
          severity: s.severity ?? "warn",
          file: o?.id ?? null,
          label: o?.label ?? null
        });
      });
    } finally {
      t._free(e);
    }
  }
}
function et(i) {
  return i == null ? i : typeof i == "object" && !Array.isArray(i) && !(typeof Headers < "u" && i instanceof Headers) && typeof i[Symbol.iterator] != "function" ? { ...i } : Object.fromEntries(typeof Headers < "u" ? new Headers(i) : i);
}
const rt = /* @__PURE__ */ new Set([408, 429, 500, 502, 503, 504]);
class nt {
  #t;
  #e;
  #r;
  #i;
  #a;
  #s;
  #n = null;
  #o = null;
  // set when the server ignored Range and sent everything
  #l = /* @__PURE__ */ new Map();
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
    headers: r = {},
    credentials: n,
    captureErrorBody: s = !1,
    allowFullDownload: o = !1
  } = {}) {
    this.#t = String(t), this.#e = e ?? globalThis.fetch.bind(globalThis), this.#r = et(r) ?? {}, this.#i = n, this.#a = s, this.#s = typeof o == "number" && o > 0 ? o : 0;
  }
  /**
   * The error for a server that answered a range request with the whole file.
   *
   * Thrown before the body is read, so refusing costs one response header and not
   * the download it would have taken to find out.
   */
  #c(t, e) {
    try {
      t.body?.cancel()?.catch?.(() => {
      });
    } catch {
    }
    return new A(
      `[web-tiff] ${this.#t} ignored the Range header and answered 200 with the whole file${e}. web-tiff reads files in ranges and will not hold a whole slide in memory; enable byte ranges on the server, or pass \`allowFullDownload: <max bytes>\` for a small file.`,
      { status: 200, statusText: t.statusText, url: this.#t, range: { start: 0, end: 65536 } }
    );
  }
  /** Read a body, giving up as soon as it passes `limit` bytes. */
  async #d(t, e) {
    if (!t.body?.getReader) {
      const l = new Uint8Array(await t.arrayBuffer());
      if (l.length > e) throw this.#c(t, ` (${l.length} bytes)`);
      return l;
    }
    const r = t.body.getReader(), n = [];
    let s = 0;
    for (; ; ) {
      const { done: l, value: h } = await r.read();
      if (l) break;
      if (s += h.length, s > e)
        throw await r.cancel().catch(() => {
        }), this.#c(t, ` (more than the ${e} bytes allowed)`);
      n.push(h);
    }
    const o = new Uint8Array(s);
    let a = 0;
    for (const l of n)
      o.set(l, a), a += l.length;
    return o;
  }
  get url() {
    return this.#t;
  }
  async #u(t, e) {
    const r = { ...this.#r };
    t && (r.Range = `bytes=${t.start}-${t.end - 1}`);
    let n;
    try {
      n = await this.#e(this.#t, {
        headers: r,
        signal: e,
        credentials: this.#i
      });
    } catch (s) {
      throw s?.name === "AbortError" ? s : new A(`[web-tiff] cannot reach ${this.#t}: ${s.message}`, {
        url: this.#t,
        range: t,
        cause: s
      });
    }
    if (!n.ok) {
      let s = null;
      if (this.#a)
        try {
          const o = await n.clone().text();
          s = o.replace(/\s+/g, " ").slice(0, 200), o.length > 200 && (s += "...");
        } catch {
        }
      throw new A(
        `[web-tiff] HTTP ${n.status} for ${this.#t}${s ? `: ${s}` : ""}`,
        {
          status: n.status,
          statusText: n.statusText,
          url: this.#t,
          range: t,
          body: s
        }
      );
    }
    return n;
  }
  async #f(t, e) {
    try {
      return await this.#u(t, e);
    } catch (r) {
      if (r?.name === "AbortError" || !(r.status == null || rt.has(r.status))) throw r;
      return await new Promise((s) => setTimeout(s, 250)), this.#u(t, e);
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
    if (this.#n != null) return this.#n;
    const e = await this.#f({ start: 0, end: 65536 }, t);
    if (e.status === 200) {
      const s = this.#s, o = Number(e.headers.get("Content-Length")), a = e.headers.has("Content-Length") && Number.isFinite(o);
      if (!s)
        throw this.#c(e, a ? ` (${o} bytes)` : "");
      if (a && o > s)
        throw this.#c(
          e,
          ` (${o} bytes, more than the ${s} allowed)`
        );
      const l = await this.#d(e, s);
      return this.#o = l, this.#n = l.length, this.#n;
    }
    const r = e.headers.get("Content-Range"), n = r ? Number(r.split("/")[1]) : NaN;
    if (!Number.isFinite(n))
      throw new A(
        `[web-tiff] ${this.#t} answered a range request without a usable Content-Range; the server must support byte ranges`,
        { status: e.status, url: this.#t }
      );
    return this.#n = n, this.#h = new Uint8Array(await e.arrayBuffer()), n;
  }
  #h = null;
  async read(t, e, r) {
    this.#n == null && await this.getSize(r);
    const n = Math.min(t, this.#n), s = Math.min(t + e, this.#n);
    if (s <= n) return new Uint8Array(0);
    if (this.#o) return this.#o.subarray(n, s);
    if (this.#h && s <= this.#h.length)
      return this.#h.subarray(n, s);
    if (r?.aborted) throw new DOMException("aborted", "AbortError");
    const o = `${n}-${s}`;
    let a = this.#l.get(o);
    return (!a || a.controller.signal.aborted) && (a = this.#w(o, n, s)), this.#b(a, r);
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
  #w(t, e, r) {
    const n = new AbortController(), s = { controller: n, waiters: 0, promise: null };
    return s.promise = this.#f({ start: e, end: r }, n.signal).then(async (o) => new Uint8Array(await o.arrayBuffer())).finally(() => {
      this.#l.get(t) === s && this.#l.delete(t);
    }), s.promise.catch(() => {
    }), this.#l.set(t, s), s;
  }
  /** Wait on a shared request, leaving it early if this caller's signal fires. */
  #b(t, e) {
    return t.waiters++, e ? new Promise((r, n) => {
      let s = !1;
      const o = () => s ? !1 : (s = !0, t.waiters--, e.removeEventListener("abort", a), !0), a = () => {
        o() && (t.waiters === 0 && t.controller.abort(), n(new DOMException("aborted", "AbortError")));
      };
      e.addEventListener("abort", a, { once: !0 }), t.promise.then(
        (l) => {
          o() && r(l);
        },
        (l) => {
          o() && n(l);
        }
      );
    }) : t.promise.finally(() => {
      t.waiters--;
    });
  }
}
class st {
  #t;
  constructor(t) {
    this.#t = t instanceof Uint8Array ? t : new Uint8Array(t);
  }
  async getSize() {
    return this.#t.length;
  }
  async read(t, e) {
    const r = Math.min(t, this.#t.length), n = Math.min(t + e, this.#t.length);
    return this.#t.subarray(r, n);
  }
}
class ot {
  #t;
  constructor(t) {
    this.#t = t;
  }
  async getSize() {
    return this.#t.size;
  }
  async read(t, e, r) {
    if (r?.aborted) throw new DOMException("aborted", "AbortError");
    const n = Math.min(t + e, this.#t.size);
    if (n <= t) return new Uint8Array(0);
    const s = await this.#t.slice(t, n).arrayBuffer();
    return new Uint8Array(s);
  }
}
const it = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.defineProperty({
  __proto__: null,
  BlobSource: ot,
  BytesSource: st
}, Symbol.toStringTag, { value: "Module" })), g = {
  INIT: "init",
  OPEN: "open",
  READ: "read",
  CLOSE: "close",
  ABORT: "abort",
  STATS: "stats",
  /** Host to worker: the bytes (or the error) for one PULL. Not a request. */
  PUSH: "push"
}, P = {
  READY: "ready",
  WARN: "warn",
  /** Worker to host: read from a host-side source. See proxy.js. */
  PULL: "pull",
  /** Worker to host: the read behind that PULL is no longer wanted. */
  PULL_ABORT: "pull-abort"
};
function at(i) {
  return {
    name: i?.name ?? "Error",
    message: i?.message ?? String(i),
    status: i?.status ?? null,
    url: i?.url ?? null,
    code: i?.code ?? null,
    // Set by Decoder.open on failure: the id its diagnostics were raised under.
    file: i?.fileId ?? null
  };
}
function lt({ name: i, message: t, status: e, url: r, code: n, file: s = null }) {
  let o;
  return i === "WebTiffHttpError" ? o = new A(t, { status: e, url: r }) : i === "WebTiffUnsupportedError" ? o = new F(t, { code: n }) : i === "AbortError" ? o = new DOMException(t, "AbortError") : o = new p(t, { code: n }), s != null && Object.defineProperty(o, "remoteFile", { value: s }), o;
}
async function ct(i, { pulls: t } = {}) {
  const { BlobSource: e, BytesSource: r } = await Promise.resolve().then(() => it);
  switch (i.kind) {
    case "blob":
      return new e(i.blob);
    case "bytes":
      return new r(i.bytes);
    case "proxy": {
      if (!t) throw new TypeError("a proxy source needs a channel to the host");
      const { ProxySource: n } = await Promise.resolve().then(() => ut);
      return new n(i.key, t);
    }
    case "url":
      return new nt(i.url, {
        headers: i.headers,
        credentials: i.credentials,
        captureErrorBody: i.captureErrorBody,
        allowFullDownload: i.allowFullDownload
      });
    default:
      throw new TypeError(`unknown source kind: ${i.kind}`);
  }
}
const C = () => new DOMException("aborted", "AbortError");
function I(i) {
  const t = /* @__PURE__ */ new Map();
  let e = 1;
  return {
    /** Ask the host for `what` ("size" | "read") from source `key`. */
    request(r, n, s, o) {
      if (o?.aborted) return Promise.reject(C());
      const a = e++;
      return new Promise((l, h) => {
        const u = () => {
          t.delete(a) && (i({ kind: P.PULL_ABORT, pull: a }), h(C()));
        };
        o?.addEventListener("abort", u, { once: !0 }), t.set(a, {
          resolve: l,
          reject: h,
          detach: () => o?.removeEventListener("abort", u)
        }), i({ kind: P.PULL, pull: a, key: r, what: n, ...s });
      });
    },
    /** Deliver a PUSH. One for a pull already abandoned is dropped. */
    settle(r) {
      const n = t.get(r.pull);
      n && (t.delete(r.pull), n.detach(), r.ok ? n.resolve(r.result) : n.reject(lt(r.error)));
    },
    /** How many pulls are waiting; for tests. */
    get size() {
      return t.size;
    }
  };
}
class ht {
  #t;
  #e;
  constructor(t, e) {
    this.#t = t, this.#e = e;
  }
  getSize(t) {
    return this.#e.request(this.#t, "size", {}, t);
  }
  read(t, e, r) {
    return this.#e.request(this.#t, "read", { offset: t, length: e }, r);
  }
}
const ut = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.defineProperty({
  __proto__: null,
  ProxySource: ht,
  createPullChannel: I
}, Symbol.toStringTag, { value: "Module" }));
let b = null;
const j = I((i) => self.postMessage(i)), z = /* @__PURE__ */ new Map(), E = /* @__PURE__ */ new Map();
async function ft({ wasmUrl: i, cacheBudget: t }) {
  const { default: e } = await import(
    /* @vite-ignore */
    i
  ), r = await e();
  return b = new tt(r, { cacheBudget: t }), b.onWarning((n) => self.postMessage({ kind: P.WARN, ...n.toJSON() })), { buildInfo: b.buildInfo };
}
async function dt(i) {
  switch (i.op) {
    case g.INIT:
      return { result: await ft(i) };
    case g.OPEN: {
      const t = new AbortController();
      E.set(i.id, t);
      try {
        const e = await ct(i.src, { pulls: j }), { id: r, meta: n } = await b.open(e, {
          ...i.options ?? {},
          signal: t.signal
        });
        if (t.signal.aborted)
          throw b.close(r), new DOMException("aborted", "AbortError");
        return z.set(r, e), b.flushWarnings(), { result: { id: r, meta: n } };
      } finally {
        E.delete(i.id);
      }
    }
    case g.READ: {
      const t = new AbortController();
      E.set(i.id, t);
      try {
        const { header: e, bands: r, packs: n, transfer: s } = await b.read(
          i.file,
          i.req,
          { signal: t.signal }
        );
        return { result: { header: e, bands: r, packs: n }, transfer: s };
      } finally {
        E.delete(i.id);
      }
    }
    case g.CLOSE:
      return b.close(i.file), z.delete(i.file), { result: b.stats() };
    case g.STATS:
      return { result: b.stats() };
    default:
      throw new Error(`unknown op: ${i.op}`);
  }
}
self.onmessage = async (i) => {
  const t = i.data;
  if (t?.op === g.ABORT) {
    E.get(t.target)?.abort();
    return;
  }
  if (t?.op === g.PUSH) {
    j.settle(t);
    return;
  }
  try {
    const { result: e, transfer: r } = await dt(t);
    self.postMessage({ id: t.id, ok: !0, result: e }, r ?? []);
  } catch (e) {
    self.postMessage({
      id: t.id,
      ok: !1,
      error: at(e)
    });
  }
};
self.postMessage({ kind: P.READY });
