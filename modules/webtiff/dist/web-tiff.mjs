class E {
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
  constructor({ code: e, message: t, severity: r = "warn", file: i = null, label: s = null }) {
    this.code = e, this.message = t, this.severity = r, this.file = i, this.label = s;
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
function S(n, e, t = "warn", r = {}) {
  return new E({ code: n, message: e, severity: t, ...r });
}
const j = /* @__PURE__ */ new Set(), ve = /* @__PURE__ */ new Set(), Se = /* @__PURE__ */ new WeakMap(), Ee = /* @__PURE__ */ new WeakMap();
function Te(n, e) {
  let t = n.get(e);
  return t === void 0 && (t = /* @__PURE__ */ new Set(), n.set(e, t)), t;
}
function De(n, e) {
  if (e) {
    const t = Te(Se, e);
    return t.add(n), () => t.delete(n);
  }
  return j.add(n), () => j.delete(n);
}
function V(n, e) {
  if (typeof e?.report == "function") {
    W((o) => e.report(o), n);
    return;
  }
  const t = e ? Te(Ee, e) : ve, r = e ? n.code : `${n.file ?? n.label ?? ""} ${n.code}`;
  if (t.has(r)) return;
  t.add(r);
  const s = [...(e ? Se.get(e) : void 0) ?? [], ...j];
  if (s.length === 0) {
    console[n.severity === "info" ? "info" : "warn"](n.message);
    return;
  }
  for (const o of s) W(o, n);
}
function W(n, e) {
  try {
    n(e);
  } catch (t) {
    console.error("[web-tiff] an onWarning listener threw", t);
  }
}
function He(n) {
  n && Ee.delete(n);
}
class _ extends Error {
  constructor(e, t) {
    super(e, t), this.name = "WebTiffError";
  }
}
class F extends _ {
  constructor(e, { status: t = null, statusText: r = "", url: i = null, range: s = null, body: o = null, cause: a } = {}) {
    super(e, a ? { cause: a } : void 0), this.name = "WebTiffHttpError", this.status = t, this.statusText = r, this.url = i, this.range = s, this.body = o;
  }
}
class m extends _ {
  constructor(e, { code: t = null, cause: r } = {}) {
    super(e, r ? { cause: r } : void 0), this.name = "WebTiffDecodeError", this.code = t;
  }
}
class Pe extends _ {
  constructor(e, { code: t = null } = {}) {
    super(e), this.name = "WebTiffUnsupportedError", this.code = t;
  }
}
class je extends _ {
  constructor(e = "aborted") {
    super(e), this.name = "AbortError";
  }
}
function Ze(n, e) {
  const t = e || `web-tiff status ${n}`;
  switch (n) {
    case -4:
      return new Pe(t, { code: n });
    case -7:
      return new je(t);
    default:
      return new m(t, { code: n });
  }
}
const q = 0, ee = 1, ke = 0, Ie = 1, Z = 2, Ge = {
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
}, Ve = 4294967295, v = 32, te = 32, ne = 2, re = 8, se = 4096, Ke = 8 * 1024 * 1024, ie = 16384, Xe = 256;
class Ye {
  #e;
  #n;
  #r = /* @__PURE__ */ new Map();
  /** Native handle -> the entry it belongs to, for attributing a drained record. */
  #t = /* @__PURE__ */ new Map();
  #o = /* @__PURE__ */ new Set();
  /**
   * A successful open's own diagnostics, drained but not yet delivered.
   *
   * Nobody can be filtering on the new file's id before open() returns it, so
   * handing these to the listeners then would give them only to other files'
   * filters, which drop them. flushWarnings() releases them once the caller has
   * subscribed -- the same contract the pool keeps.
   */
  #s = [];
  #i = 1;
  /** Byte budget across every file open on this decoder; 0 for none. */
  #a = 0;
  /**
   * @param {object} wasm the instantiated module
   * @param {object} [options]
   * @param {number} [options.cacheBudget] the most block-cache bytes all files
   *   open on this decoder may hold between reads, on top of each file's own
   *   `cacheBytes`. One WebAssembly heap serves every file, so this is the figure
   *   that bounds it. Pinned directory structure is not evictable and may exceed
   *   it.
   */
  constructor(e, { cacheBudget: t = 0 } = {}) {
    this.#e = e, this.#a = t > 0 ? t : 0, e._wt_init(0), this.#n = {
      req: e._wt_read_req_size(),
      header: e._wt_result_header_size(),
      band: e._wt_result_band_size(),
      pack: e._wt_result_pack_size(),
      range: e._wt_range_size()
    };
  }
  get buildInfo() {
    return JSON.parse(this.#e.UTF8ToString(this.#e._wt_build_info()));
  }
  /**
   * What this decoder holds: block-cache bytes per open file, and the size of
   * the WebAssembly heap, which grows to its high-water mark and never shrinks.
   */
  stats() {
    const e = this.#e, t = [];
    let r = 0;
    for (const [i, s] of this.#r) {
      const o = typeof e._wt_cache_bytes == "function" ? e._wt_cache_bytes(s.handle) : 0;
      r += o, t.push({ id: i, label: s.label, cacheBytes: o });
    }
    return { files: t, cacheBytes: r, heapBytes: e.HEAPU8.length };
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
  #l(e) {
    const t = this.#e;
    if (typeof t._wt_cache_trim != "function" || (e.reading === 0 && t._wt_cache_trim(e.handle), !this.#a || typeof t._wt_cache_bytes != "function")) return;
    let r = 0;
    for (const s of this.#r.values()) r += t._wt_cache_bytes(s.handle);
    if (r <= this.#a) return;
    const i = this.#a / Math.max(1, this.#r.size);
    for (const s of this.#r.values())
      s.reading === 0 && t._wt_cache_trim_to(s.handle, i);
  }
  /** Ranges the decoder is waiting on, already block-aligned and coalesced. */
  #c(e) {
    const t = this.#e, r = t._wt_wants_count(e), i = t._wt_wants_ptr(e), s = [];
    for (let o = 0; o < r; o++) {
      const a = i + o * this.#n.range;
      s.push({
        offset: t.HEAPF64[a / 8],
        length: t.HEAPU32[(a + 8) / 4]
      });
    }
    return s;
  }
  async #h(e, t, r) {
    const i = this.#e;
    for (const { offset: s, length: o } of this.#c(e)) {
      const a = await t.read(s, o, r);
      if (!a.length) continue;
      const l = i._wt_cache_reserve(e, s, a.length);
      if (l === 0) throw new m("out of memory reserving a block");
      i.HEAPU8.set(a, l), i._wt_cache_commit(e, s, a.length);
    }
  }
  #d(e, t) {
    const r = this.#e.UTF8ToString(this.#e._wt_last_error(e));
    return Ze(t, r);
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
  #p(e) {
    const t = this.#e;
    if (typeof t._wt_progress == "function")
      return () => t._wt_progress(e);
    let r = 0, i = null;
    return () => {
      const s = this.#c(e).map((o) => `${o.offset}:${o.length}`).join(",");
      return s !== i && (i = s, r++), r;
    };
  }
  /**
   * Bound the round trips that achieve nothing, and say which bound was hit.
   *
   * Returns a `step(progress)` to call once per round with the current progress
   * value; it throws when the operation has stopped resolving.
   */
  #f(e) {
    let t = -1, r = 0, i = 0;
    return (s) => {
      if (i++, s > t)
        t = s, r = 0;
      else if (++r > re)
        throw new m(
          `${e} stopped resolving: ${re} fetches in a row advanced nothing, after ${i} fetches in total. The source is not returning the ranges being asked for.`
        );
      if (i > se)
        throw new m(
          `${e} did not resolve within ${se} fetches, which is the runaway limit rather than a budget; the file is deeper than anything this library expects to see.`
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
  async open(e, { blockSize: t = 65536, cacheBytes: r = Ke, signal: i, label: s = null } = {}) {
    const o = this.#e;
    if (i?.aborted) throw new DOMException("aborted", "AbortError");
    const a = await e.getSize(i), l = o._wt_file_create(a, t, r);
    if (l <= 0) throw new m(`cannot open: status ${l}`);
    const c = this.#i++, f = { id: c, handle: l, source: e, label: s, reading: 0 };
    this.#t.set(l, f);
    try {
      const u = this.#p(l), h = this.#f("the header");
      let p = o._wt_open(l);
      for (; p === ee; )
        await this.#h(l, e, i), p = o._wt_open(l), h(u());
      if (p !== q) throw this.#d(l, p);
      const g = JSON.parse(o.UTF8ToString(o._wt_meta_json(l)));
      if (g.abi !== ne)
        throw new m(
          `[web-tiff] this build speaks ABI ${ne} but the WebAssembly module speaks ${g.abi}. The .mjs and the .wasm are versioned together; re-copy the whole folder rather than one file of it.`
        );
      return this.#r.set(c, f), this.#l(f), { id: c, meta: g };
    } catch (u) {
      if (this.#m(), o._wt_file_close(l), this.#t.delete(l), u !== null && typeof u == "object" && !("fileId" in u))
        try {
          Object.defineProperty(u, "fileId", { value: c });
        } catch {
        }
      throw u;
    } finally {
      this.#m(this.#r.get(c) === f ? c : null);
    }
  }
  /**
   * Close a file. New reads on it fail at once; reads already in flight are
   * aborted at their next round trip, and the native handle is released only
   * once the last of them has unwound. Releasing it earlier would let the next
   * open reuse the slot while a stale read still commits bytes into it and
   * decodes from it.
   */
  close(e) {
    const t = this.#r.get(e);
    t && (this.#r.delete(e), this.#s = this.#s.filter((r) => r.file !== e), t.closed = !0, t.reading === 0 && this.#g(t));
  }
  #g(e) {
    this.#e._wt_file_close(e.handle), this.#t.delete(e.handle);
  }
  #u(e, t) {
    const r = this.#e, i = r.HEAPU32, s = r.HEAP32, o = r.HEAPF32, a = e / 4;
    r.HEAPU8.fill(0, e, e + this.#n.req), i[a + 0] = t.dir ?? 0, s[a + 1] = t.subifd ?? -1, i[a + 2] = t.sx0, i[a + 3] = t.sy0, i[a + 4] = t.sx1, i[a + 5] = t.sy1, i[a + 6] = t.outWidth ?? t.sx1 - t.sx0, i[a + 7] = t.outHeight ?? t.sy1 - t.sy0, i[a + 8] = t.resample ?? 0, i[a + 9] = t.interpretation ?? 0, i[a + 10] = t.packFlags ?? 0, i[a + 11] = t.output ?? ke, o[a + 12] = t.padAlpha ?? 1;
    const l = t.channels ?? [];
    i[a + 13] = Math.min(l.length, v);
    for (let d = 0; d < v; d++) s[a + 14 + d] = l[d] ?? -1;
    const c = a + 14 + v;
    for (let d = 0; d < 4; d++)
      i[c + d] = t.rgbaChannels?.[d] ?? Ve;
    const f = t.planes ?? [], u = Math.min(f.length, te), h = c + 4, p = h + 1, g = p + te;
    i[h] = u;
    for (let d = 0; d < u; d++)
      i[p + d] = f[d].dir ?? 0, s[g + d] = f[d].subifd ?? -1;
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
  #w(e, t) {
    const r = new ArrayBuffer(t);
    return new Uint8Array(r).set(this.#e.HEAPU8.subarray(e, e + t)), r;
  }
  #b(e) {
    const t = this.#e, r = t.HEAPU32, i = t.HEAP32, s = t.HEAPF64, o = t._wt_result_header_ptr(e) / 4, a = {
      width: r[o + 0],
      height: r[o + 1],
      mode: r[o + 2] === 0 ? "image" : "data",
      channelCount: r[o + 3],
      encodingVersion: r[o + 4],
      output: r[o + 5],
      packCount: r[o + 6],
      bandCount: r[o + 7],
      flags: r[o + 8]
    }, l = [], c = t._wt_result_bands_ptr(e), f = [];
    for (let p = 0; p < a.bandCount; p++) {
      const g = (c + p * this.#n.band) / 4, d = r[g + 0], y = r[g + 1], w = r[g + 2], A = Ge[w] ?? Uint8Array, M = this.#w(d, y);
      f.push({
        data: new A(M),
        sampleType: w,
        flags: r[g + 3],
        channel: i[g + 4]
      }), l.push(M);
    }
    const u = t._wt_result_packs_ptr(e), h = [];
    for (let p = 0; p < a.packCount; p++) {
      const g = u + p * this.#n.pack, d = g / 4, y = r[d + 0] === 0 ? "RGBA8" : "RGBA16F", w = r[d + 1], A = r[d + 2], M = y === "RGBA8" ? Uint8Array : Uint16Array, L = this.#w(w, A), Y = [];
      for (let P = 0; P < 4; P++) Y.push(i[d + 4 + P]);
      const J = [], Q = [];
      for (let P = 0; P < 4; P++)
        J.push(s[(g + 32) / 8 + P]), Q.push(s[(g + 64) / 8 + P]);
      h.push({
        format: y,
        data: new M(L),
        channels: Y,
        normalized: r[d + 3] === 1,
        scale: J,
        offset: Q
      }), l.push(L);
    }
    return { header: a, bands: f, packs: h, transfer: l };
  }
  /** Read a window. Fetches whatever the decode needs first. */
  async read(e, t, { signal: r } = {}) {
    const i = this.#r.get(e);
    if (!i) throw new m(`unknown file ${e}`);
    i.reading++;
    try {
      return await this.#_(i, t, r);
    } finally {
      i.reading--, i.closed ? i.reading === 0 && this.#g(i) : this.#l(i);
    }
  }
  async #_(e, t, r) {
    const i = this.#e, s = i._malloc(this.#n.req), o = i._malloc(4);
    try {
      const a = this.#p(e.handle), l = this.#f("the tile");
      for (; ; ) {
        if (r?.aborted) throw new DOMException("aborted", "AbortError");
        if (e.closed) throw new DOMException("file closed", "AbortError");
        if (this.#u(s, t), i._wt_plan_region(e.handle, s, 0), await this.#h(e.handle, e.source, r), e.closed) throw new DOMException("file closed", "AbortError");
        this.#u(s, t);
        const f = i._wt_read(e.handle, s, o);
        if (f === q) break;
        if (f !== ee) throw this.#d(e.handle, f);
        l(a());
      }
      const c = i.HEAPU32[o / 4];
      try {
        return this.#b(c);
      } finally {
        i._wt_result_free(c);
      }
    } finally {
      i._free(s), i._free(o), this.#m();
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
  onWarning(e) {
    return this.#o.add(e), () => this.#o.delete(e);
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
    this.#m();
    const e = this.#s;
    this.#s = [];
    for (const t of e) this.#y(t);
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
  #m(e = null) {
    if (this.#o.size === 0) return;
    let t;
    try {
      t = this.drainWarnings();
    } catch {
      return;
    }
    for (const r of t)
      e !== null && r.file === e ? this.#s.length < Xe && this.#s.push(r) : this.#y(r);
  }
  #y(e) {
    for (const t of this.#o) W(t, e);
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
    const e = this.#e, t = e._malloc(ie);
    try {
      return e._wt_drain_warnings(t, ie) <= 0 ? [] : JSON.parse(e.UTF8ToString(t)).map((s) => {
        const o = s.file ? this.#t.get(s.file) : void 0;
        return new E({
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
      e._free(t);
    }
  }
}
function K(n, e) {
  const t = new RegExp(`<(?:\\w+:)?${e}\\b([^>]*)>`, "g"), r = [];
  for (const i of n.matchAll(t)) r.push(i[1]);
  return r;
}
function B(n, e) {
  const t = new RegExp(`\\b${e}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(n);
  return t ? t[2] !== void 0 ? t[2] : t[3] : null;
}
function Je(n) {
  if (n == null || n === "") return null;
  const e = Number(n);
  return Number.isFinite(e) ? `#${(e >>> 0 >>> 8 & 16777215).toString(16).padStart(6, "0")}` : null;
}
function I(n, e, t) {
  const r = Number(B(n, e));
  return Number.isInteger(r) && r >= 0 ? r : t;
}
function Me(n) {
  const e = K(n, "Pixels")[0];
  if (e === void 0) return null;
  const t = (B(e, "DimensionOrder") ?? "").toUpperCase(), r = /^XY[CZT]{3}$/.test(t) && new Set(t.slice(2)).size === 3 ? t.slice(2) : "CZT";
  return {
    sizeC: Math.max(1, I(e, "SizeC", 1)),
    sizeZ: Math.max(1, I(e, "SizeZ", 1)),
    sizeT: Math.max(1, I(e, "SizeT", 1)),
    order: r
  };
}
function $e(n, e) {
  if (n >= e.sizeC * e.sizeZ * e.sizeT) return null;
  const t = { c: 0, z: 0, t: 0 };
  let r = n;
  for (const i of e.order) {
    const s = i.toLowerCase(), o = e[`size${i}`];
    t[s] = r % o, r = Math.floor(r / o);
  }
  return t;
}
function Qe(n, e) {
  let t = 0;
  for (const r of [...e.order].reverse())
    t = t * e[`size${r}`] + n[r.toLowerCase()];
  return t;
}
function qe(n, e) {
  const t = /* @__PURE__ */ new Map();
  for (const r of K(n, "TiffData")) {
    const i = B(r, "IFD");
    if (i === null) continue;
    const s = Qe(
      {
        c: I(r, "FirstC", 0),
        z: I(r, "FirstZ", 0),
        t: I(r, "FirstT", 0)
      },
      e
    ), o = Math.max(1, I(r, "PlaneCount", 1));
    for (let a = 0; a < o; a++) {
      const l = $e(s + a, e);
      l && t.set(Number(i) + a, l);
    }
  }
  return t;
}
function Be(n) {
  if (typeof n != "string" || !/<(?:\w+:)?OME\b/.test(n)) return null;
  const e = /<(?:\w+:)?Image\b[\s\S]*?(?=<(?:\w+:)?Image\b|$)/.exec(
    n
  );
  return e ? e[0] : n;
}
function Ue(n) {
  const e = Be(n);
  if (e === null) return null;
  const t = K(e, "Channel").map((r) => ({
    name: B(r, "Name"),
    color: Je(B(r, "Color")),
    samplesPerPixel: Number(B(r, "SamplesPerPixel") ?? 1) || 1
  }));
  return t.length ? { scope: e, channels: t } : null;
}
function jt(n) {
  return Ue(n)?.channels ?? null;
}
function Ce(n) {
  const e = Be(n);
  return e === null ? null : Me(e);
}
function et(n, e) {
  const t = Ue(n);
  if (!t) return null;
  const r = t.channels, i = Me(t.scope) ?? { sizeC: 1, sizeZ: 1, sizeT: 1, order: "CZT" }, s = qe(t.scope, i), o = [];
  return e.forEach((a, l) => {
    const c = s.get(a.index) ?? $e(a.index ?? l, i), f = c ? r[c.c] ?? null : null, u = a.samplesPerPixel || 1;
    for (let h = 0; h < u; h++)
      o.push(
        c ? { name: f?.name ?? null, color: f?.color ?? null, omePlane: c } : null
      );
  }), o;
}
const R = {
  interpretation: "auto",
  channels: null,
  gpu: {
    preferRGBA8: !0,
    forceRGBA16F: !1,
    packMode: "packsOf4",
    padAlpha: 1
  },
  image: {
    rgbaChannels: null
  },
  hints: {
    layout: {
      pyramid: "auto",
      // Deliberately absent rather than 0: unset reads every plane as a channel,
      // and 0 would pin plane 0 and hide the rest.
      planeIndex: void 0
    }
  }
}, oe = 32, ae = { r: 0, g: 1, b: 2, a: 3, x: -1 }, le = 4;
function G(n, e) {
  if (n == null) return null;
  if (typeof n == "string") {
    const t = n.trim().toLowerCase();
    if (t === "all")
      return V(
        new E({
          code: "channels_all",
          message: '[web-tiff] format.channels: "all" is accepted as an alias for null (every channel). Prefer null, or omit the option.',
          severity: "info",
          file: e?.file ?? null,
          label: e?.label ?? null
        }),
        e
      ), null;
    if (t.length === 0 || t.length > le)
      throw new _(
        `[web-tiff] format.channels: a swizzle names 1 to ${le} lanes; got ${JSON.stringify(n)}. Use an array to name more.`
      );
    const r = [];
    for (const i of t) {
      if (!(i in ae))
        throw new _(
          `[web-tiff] format.channels: ${JSON.stringify(n)} is not a channel swizzle. Letters are r g b a x (0 1 2 3 padding), or use "all", null, or an array of indices.`
        );
      r.push(ae[i]);
    }
    return r;
  }
  if (!Array.isArray(n))
    throw new _(
      `[web-tiff] format.channels must be an array of indices, a swizzle string, "all", or null; got ${typeof n}.`
    );
  if (n.length === 0) return null;
  if (n.length > oe)
    throw new _(
      `[web-tiff] format.channels names ${n.length} channels; at most ${oe} can be read in one request.`
    );
  for (let t = 0; t < n.length; t++) {
    const r = n[t];
    if (!Number.isInteger(r) || r < -1)
      throw new _(
        `[web-tiff] format.channels[${t}] must be a channel index, or -1 for a padding lane; got ${JSON.stringify(r)}.`
      );
  }
  return n;
}
function Oe(n) {
  if (n == null) return null;
  if (!Array.isArray(n) || n.length < 1 || n.length > 4)
    throw new _(
      `[web-tiff] rgbaChannels must be an array of 1 to 4 channel indices, one per RGBA lane, or null; got ${JSON.stringify(n)}.`
    );
  for (let e = 0; e < n.length; e++) {
    const t = n[e];
    if (!Number.isInteger(t) || t < 0 || t >= 4294967295)
      throw new _(
        `[web-tiff] rgbaChannels[${e}] must be a non-negative channel index; got ${JSON.stringify(t)}.`
      );
  }
  return n;
}
const tt = /* @__PURE__ */ new Set([2, 5, 6, 8]);
function nt(n) {
  return n.hasColorMap || n.photometricInterpretation === 3 || n.bitsPerSample === 1 ? !0 : (n.samplesPerPixel ?? 1) >= 3 && tt.has(n.photometricInterpretation);
}
const rt = 1;
function st(n) {
  const t = ((n?.imageDescription ?? "").split(`
`)[1] ?? "").toLowerCase();
  return t.includes("macro") || t.includes("label");
}
function ce(n, e, t) {
  return {
    min: n / (e + t),
    max: e - t > 0 ? n / (e - t) : 1 / 0
  };
}
function it(n, e, t, r, i = rt) {
  const s = ce(n, t, i), o = ce(e, r, i);
  return s.min <= o.max && o.min <= s.max;
}
function fe(n) {
  if (n.length < 2) return !1;
  for (let r = 1; r < n.length; r++)
    if (n[r].width >= n[r - 1].width || n[r].height >= n[r - 1].height) return !1;
  const { width: e, height: t } = n[0];
  return n.every((r, i) => i === 0 || it(e, t, r.width, r.height));
}
function N(n) {
  const e = n.height ? n.width / n.height : 0;
  return [
    n.width,
    n.height,
    n.tileWidth ?? 0,
    n.tileHeight ?? 0,
    e.toFixed(6),
    n.samplesPerPixel ?? 0,
    n.bitsPerSample ?? 0,
    n.sampleFormat ?? 0
  ].join("|");
}
function ot(n, e) {
  return e.width - n.width;
}
function he(n) {
  const e = /* @__PURE__ */ new Set();
  return [...n].sort(ot).filter((t) => {
    const r = `${t.width}x${t.height}`;
    return e.has(r) ? !1 : (e.add(r), !0);
  });
}
const D = 32;
function at(n, e = {}) {
  const t = e.pyramid ?? "auto", r = e.planeIndex, i = [];
  if (e.prefer !== void 0 && i.push(
    S(
      "layout_prefer_removed",
      "layout.prefer was removed: a pyramid and a plane stack are no longer alternatives, so every same-size plane is read as a channel and the pyramid is kept. Use layout.planeIndex to pin a single plane."
    )
  ), !n.length)
    return {
      strategy: "single",
      planes: [],
      pinned: !1,
      chosenPlane: null,
      ifdLevels: [],
      warnings: i
    };
  const s = /* @__PURE__ */ new Map();
  for (const w of n) {
    const A = N(w);
    s.has(A) || s.set(A, []), s.get(A).push(w);
  }
  const o = he(n), a = n.filter((w) => !st(w)), l = he(a);
  let c = o;
  l.length !== o.length && fe(l) && (c = l);
  const f = fe(c), u = c[0] ?? o[0];
  let h = s.get(N(u)) ?? [u];
  const p = n.some((w) => (w.subIFDs?.length ?? 0) > 0);
  let g;
  t === "ifd" ? g = f ? "ifd" : "single" : t === "subifd" ? (g = p ? "subifd" : "single", p || i.push(
    S("layout_subifd_none", "subifd requested but the file declares none")
  )) : g = f ? "ifd" : p ? "subifd" : "single";
  const d = r != null;
  let y = 0;
  return d ? (y = Math.min(Math.max(r, 0), h.length - 1), h.length > 1 && i.push(
    S(
      "layout_plane_pinned",
      `layout.planeIndex pinned plane ${y} of ${h.length}; the other planes are not read. Leave it unset to read them as channels.`,
      "info"
    )
  ), h = [h[y]]) : h.length > 1 && e.stack === !1 ? h = [h[0]] : h.length > 1 && e.stack !== !0 && nt(h[0]) && (Ce(n[0]?.imageDescription)?.sizeC ?? 1) <= 1 ? (i.push(
    S(
      "layout_pages_not_stacked",
      `${h.length} same-size pages are pictures in their own right (palette, bilevel or colour), so only the first is read. Set layout.stack to true to read them all as channels, or layout.planeIndex to pick another page.`,
      "info"
    )
  ), h = [h[0]]) : h.length > D && (i.push(
    S(
      "layout_plane_cap",
      `the file has ${h.length} same-size directories; only the first ${D} can be read as one stack and the rest are dropped.`
    )
  ), h = h.slice(0, D)), {
    strategy: g,
    planes: h,
    pinned: d,
    // Which plane was pinned, kept because an IFD pyramid OF planes has a group
    // at every level and the same plane has to be chosen from each of them. 0
    // when nothing was pinned, where it is unused.
    planeIndex: y,
    // The plane whose SubIFDs and tags describe the level set. Plane 0 of the
    // stack, not a substitute for it.
    chosenPlane: h[0],
    ifdLevels: c,
    warnings: i
  };
}
function lt(n, e) {
  const t = [...e.warnings], r = e.planes.length > 1, i = (a, l) => ({
    width: a.width,
    height: a.height,
    tileWidth: a.tileWidth || 256,
    tileHeight: a.tileHeight || 256,
    dir: l[0].dir,
    // -1 means the directory itself; anything else indexes into its SubIFDs.
    subifd: l[0].subifd,
    planes: l,
    // Every level here has its own directory at its own size, so a tile read
    // maps 1:1. A synthetic pyramid built over a file without levels would set
    // this to the ratio it has to scale by.
    scaleFactor: 1,
    directory: a
  });
  let s;
  if (e.strategy === "ifd") {
    const a = /* @__PURE__ */ new Map();
    for (const f of n) {
      const u = N(f);
      a.has(u) || a.set(u, []), a.get(u).push(f);
    }
    const l = e.planes.length;
    let c = 0;
    s = e.ifdLevels.flatMap((f) => {
      const u = a.get(N(f)) ?? [f];
      if (!e.pinned && u.length < l)
        return c++, [];
      const h = e.pinned ? [u[Math.min(e.planeIndex, u.length - 1)]] : u.slice(0, l);
      return [i(h[0], h.map((p) => ({ dir: p.index, subifd: -1 })))];
    }), c > 0 && t.push(
      S(
        "layout_level_plane_mismatch",
        `${c} pyramid level(s) were dropped: they have fewer same-size directories than the ${l} plane(s) of the full-size level.`
      )
    );
  } else if (e.strategy === "subifd") {
    const a = e.chosenPlane, l = a.subIFDLevels ?? [];
    l.length || t.push(
      S(
        "subifd_levels_unreadable",
        "the file declares SubIFDs but none could be read; using the full-size directory only"
      )
    );
    const c = (u) => e.planes.map((h) => {
      const p = (h.subIFDLevels ?? [])[u];
      return !p || p.width !== l[u].width ? null : { dir: h.index, subifd: u };
    });
    s = [i(a, e.planes.map((u) => ({ dir: u.index, subifd: -1 })))];
    let f = 0;
    l.forEach((u, h) => {
      const p = c(h);
      if (p.some((g) => g === null)) {
        f++;
        return;
      }
      s.push(
        i(
          {
            ...u,
            index: a.index,
            imageDescription: a.imageDescription,
            subIFDs: []
          },
          p
        )
      );
    }), f > 0 && t.push(
      S(
        "subifd_levels_dropped",
        `${f} SubIFD level(s) were dropped: not every one of the ${e.planes.length} planes has a matching level there.`
      )
    );
  } else
    s = [
      i(e.chosenPlane, e.planes.map((a) => ({ dir: a.index, subifd: -1 })))
    ];
  if (r) {
    const a = e.planes.reduce(
      (c, f) => c + (f.samplesPerPixel || 1),
      0
    ), l = Ce(n[0]?.imageDescription);
    l && (l.sizeZ > 1 || l.sizeT > 1) && t.push(
      S(
        "layout_stack_includes_zt",
        `The OME image has SizeZ=${l.sizeZ} and SizeT=${l.sizeT}; Z slices and time points in the stack are read as channels too. descriptor.encoding.channels[i].omePlane says which plane each one is.`,
        "info"
      )
    ), t.push(
      S(
        "layout_stack",
        `${e.planes.length} same-size directories are read as a stack of ${a} channel(s). Set layout.planeIndex to read one plane instead.`,
        "info"
      )
    );
  }
  s.sort((a, l) => a.width - l.width);
  const o = s.reduce((a, l) => a.width >= l.width ? a : l).directory;
  return { levels: s, full: o, warnings: t };
}
const ue = {
  gpuTextureSet: ke,
  tiffRaster: Ie,
  rgba8: Z,
  imageBitmap: Z
}, de = { auto: 0, image: 1, data: 2 }, $ = Object.freeze({ auto: 0, nearest: 1, bilinear: 2, box: 3 }), ct = new Set(Object.values($));
function pe(n, e) {
  return n == null ? $.auto : typeof n == "number" && ct.has(n) ? n : typeof n == "string" && Object.hasOwn($, n) ? $[n] : (V(
    new E({
      code: "resample_unknown",
      message: `[web-tiff] resample: ${JSON.stringify(n)} is not a filter; reading with "auto". Use one of ${Object.keys($).join(", ")} (or 0 to 3).`,
      severity: "warn",
      file: e?.file ?? null,
      label: e?.label ?? null
    }),
    e
  ), $.auto);
}
function Fe(n) {
  if (n === null || typeof n != "object" || Object.isFrozen(n)) return n;
  for (const e of Object.keys(n)) Fe(n[e]);
  return Object.freeze(n);
}
const ft = 1, ht = 2, ut = 4;
function ge(n = {}) {
  const e = n.gpu ?? {};
  let t = 0;
  return e.preferRGBA8 !== !1 && (t |= ft), e.forceRGBA16F && (t |= ht), n.image?.strictGray && (t |= ut), t;
}
class dt {
  #e;
  #n;
  #r;
  #t;
  #o;
  #s;
  #i;
  #a = null;
  #l = /* @__PURE__ */ new Set();
  constructor({ decoder: e, id: t, meta: r, options: i, diagnostics: s = [] }) {
    this.#e = e, this.#n = t, this.#r = r, this.#s = i, this.#i = { file: t, label: i.label ?? null };
    const o = at(r.directories, {
      ...i.format?.hints?.layout,
      ...i.layout
    }), a = lt(r.directories, o);
    this.#t = a.levels, this.#o = [...s, ...a.warnings].map(
      (l) => new E({ ...l, file: t, label: i.label ?? null })
    ), this.layout = o.strategy;
  }
  get meta() {
    return this.#r;
  }
  get directories() {
    return this.#r.directories;
  }
  /** Ascending: index 0 is the smallest. This is the order viewers index by. */
  get levels() {
    return this.#t;
  }
  /**
   * What the layout resolver decided, as {@link Diagnostic}s.
   *
   * A snapshot taken when the file opened, not a log that grows: everything here
   * is a property of the directory structure, which does not change. Runtime
   * diagnostics arrive through `onWarning`.
   *
   * Each stringifies to its message, so joining or interpolating these reads the
   * same as it did when they were plain strings. Check `severity` before showing
   * them as problems -- a plane stack read as channels is reported here and is
   * the correct outcome.
   *
   * @returns {import("./diagnostics.js").Diagnostic[]}
   */
  get warnings() {
    return this.#o;
  }
  /**
   * Full-resolution geometry and the encoding the samples carry.
   *
   * Describes the STACK, not one directory of it: a five-channel slide reports
   * `samplesPerPixel: 5` with five entries in `encoding.channels`, because that is
   * what a tile of it contains. Everything that is a property of how the bytes were
   * stored rather than of what they mean -- photometric, compression, planar
   * configuration -- comes from plane 0 and describes plane 0 only.
   *
   * Computed once, on first access, and frozen: every access returns the same
   * object. It used to be rebuilt each time, which re-scanned the whole
   * ImageDescription -- several megabytes of OME-XML on some slides -- for every
   * host that read `descriptor.encoding` per tile, and left every cached tile
   * holding its own copy. Nothing it is built from changes after open.
   */
  get descriptor() {
    return this.#a || (this.#a = Fe(this.#c())), this.#a;
  }
  #c() {
    const e = this.#t[this.#t.length - 1], t = e.directory, r = e.planes.map((l) => this.#r.directories[l.dir]), i = r.length > 1, s = i ? r.flatMap((l) => l.encoding.channels) : t.encoding.channels, o = i ? s.length : t.samplesPerPixel, a = et(
      this.#r.directories[0]?.imageDescription,
      r
    );
    return {
      width: t.width,
      height: t.height,
      samplesPerPixel: o,
      bitsPerSample: t.bitsPerSample,
      sampleFormat: t.sampleFormat,
      photometricInterpretation: t.photometricInterpretation,
      // What the samples ARE once decoded. Differs from the tag above for
      // JPEG YCbCr, where libtiff upsamples and converts on the way out.
      photometricDecoded: t.photometricDecoded,
      // How the samples got there. A consumer diagnosing a file that renders
      // wrong needs these three, and reading them off `file.directories` meant
      // knowing that `descriptor` had quietly dropped them.
      compression: t.compression,
      planarConfiguration: t.planarConfiguration,
      ycbcrSubsampling: t.ycbcrSubsampling,
      hasColorMap: t.hasColorMap,
      channels: Array.from({ length: o }, (l, c) => c),
      /*
       * A stack is measurements, whatever plane 0's photometric says.
       *
       * Two stacked RGB planes flatten to SamplesPerPixel 6 with photometric RGB
       * and would otherwise pass for a picture, which is a lie -- lanes 3 to 5 are
       * a second exposure, not more colour. This mirrors what the decoder resolves
       * per tile; the two must agree or a consumer picks a texture format the tile
       * then contradicts.
       */
      interpretationResolved: i ? "data" : t.interpretationAuto,
      // A copy, decorated. The metadata is the file's own account of itself and
      // must not be reachable through the descriptor; the copy is frozen with the
      // rest, so no caller can change what the next reader of it sees.
      encoding: {
        ...i ? { version: t.encoding.version } : t.encoding,
        channels: s.map((l, c) => {
          const f = a?.[c];
          return f ? {
            ...l,
            ...f.name !== null ? { name: f.name } : {},
            ...f.color !== null ? { color: f.color } : {},
            // Which OME plane this channel is. Distinguishes a channel from a Z
            // slice or a time point that the stack also carries as a channel.
            omePlane: f.omePlane
          } : { ...l };
        })
      }
    };
  }
  /**
   * Whether tiles can be carried in 8 bits without losing anything.
   *
   * A renderer asks this before choosing a texture format. It mirrors what the
   * decoder decides per tile; guessing wrong only costs a format change, never
   * correctness, because the tile itself declares what it is.
   */
  precision() {
    const e = this.descriptor;
    return e.interpretationResolved === "image" || e.encoding.channels.every(
      (r) => r.bits === 8 && r.sampleFormat === 1 && r.scale === 255 && r.offset === 0
    ) ? "unorm8" : "float16";
  }
  /**
   * Read one tile of a level.
   *
   * The window is computed in the level's own pixel space and then scaled into the
   * source directory's, which is what lets a synthetic pyramid level read from a
   * directory that is not its own size. Edge tiles deliberately ask for a window
   * past the image; the decoder zero-fills the overhang.
   */
  async readTile(e, t, r, i = {}) {
    const s = this.#t[e];
    if (!s) throw new RangeError(`no level ${e} (have ${this.#t.length})`);
    const o = s.scaleFactor, a = {
      dir: s.dir,
      subifd: s.subifd,
      // Every directory carrying a channel of this level. One request, not one per
      // plane: the tile data live at N offsets either way, so the bytes cost the
      // same, but a single call avoids N decoder round trips and an N-way merge
      // here.
      planes: s.planes,
      sx0: Math.round(t * s.tileWidth * o),
      sy0: Math.round(r * s.tileHeight * o),
      sx1: Math.round((t + 1) * s.tileWidth * o),
      sy1: Math.round((r + 1) * s.tileHeight * o),
      outWidth: s.tileWidth,
      outHeight: s.tileHeight,
      resample: pe(i.resample ?? this.#s.resample, this.#i),
      output: ue[i.output ?? "rgba8"] ?? Z,
      // A per-read override never passed through mergeFormat, so it is validated
      // here; the file-level default already was.
      channels: i.channels !== void 0 ? G(i.channels, this.#i) : this.#s.format?.channels ?? void 0,
      interpretation: de[i.interpretation ?? this.#s.format?.interpretation ?? "auto"] ?? 0,
      // Which channel each RGBA8 lane shows. Also what makes an RGBA8 read fetch
      // only those channels. `[c, c, c]` is how a single-channel data file is
      // shown grey rather than red.
      rgbaChannels: this.#h(i.rgbaChannels),
      packFlags: ge(this.#s.format),
      padAlpha: this.#s.format?.gpu?.padAlpha ?? 1
    };
    return this.#e.read(this.#n, a, { signal: i.signal });
  }
  /**
   * The RGBA8 lane mapping for one read: the call's own if it gave one -- `null`
   * meaning "no override", even over a file-level mapping -- else the file's.
   */
  #h(e) {
    return (e !== void 0 ? Oe(e) : this.#s.format?.image?.rgbaChannels) ?? void 0;
  }
  /**
   * Read an arbitrary window of a directory, in that directory's pixel space.
   *
   * `planes` names several directories to read as one channel stack, the way a
   * level does; `dir`/`subifd` are plane 0 and are enough on their own.
   */
  async readRegion({
    dir: e = 0,
    subifd: t = -1,
    planes: r,
    x0: i,
    y0: s,
    x1: o,
    y1: a,
    outWidth: l,
    outHeight: c,
    output: f = "tiffRaster",
    signal: u,
    channels: h,
    resample: p,
    interpretation: g,
    rgbaChannels: d
  }) {
    return this.#e.read(
      this.#n,
      {
        dir: e,
        subifd: t,
        planes: r,
        sx0: i,
        sy0: s,
        sx1: o,
        sy1: a,
        outWidth: l ?? o - i,
        outHeight: c ?? a - s,
        output: ue[f] ?? Ie,
        // The file-level selection applies here too, as it does in readTile.
        channels: h !== void 0 ? G(h, this.#i) : this.#s.format?.channels ?? void 0,
        resample: pe(p ?? this.#s.resample, this.#i),
        interpretation: de[g ?? this.#s.format?.interpretation ?? "auto"] ?? 0,
        rgbaChannels: this.#h(d),
        packFlags: ge(this.#s.format),
        padAlpha: this.#s.format?.gpu?.padAlpha ?? 1
      },
      { signal: u }
    );
  }
  /**
   * Subscribe to the diagnostics this file produces while it is open.
   *
   * Filtered to this file, so a host with several slides open gets each one's
   * own. Returns an unsubscribe function; `close()` calls every outstanding one,
   * because a callback that outlives its file would fire against an id that has
   * been handed to something else.
   *
   * The open-time layout diagnostics are on `warnings` rather than here: they
   * were produced before a caller could have subscribed.
   *
   * @param {(d: import("./diagnostics.js").Diagnostic) => void} fn
   * @returns {() => void}
   */
  onWarning(e) {
    const t = [De(e, this.#i)];
    typeof this.#e.onWarning == "function" && t.push(
      this.#e.onWarning((i) => {
        i.file === this.#n && e(i);
      })
    );
    const r = () => {
      for (const i of t) i();
    };
    return this.#l.add(r), () => {
      this.#l.delete(r), r();
    };
  }
  close() {
    for (const e of this.#l) e();
    this.#l.clear(), He(this.#i), this.#e.close(this.#n);
  }
}
class pt {
  #e;
  constructor(e) {
    this.#e = e instanceof Uint8Array ? e : new Uint8Array(e);
  }
  async getSize() {
    return this.#e.length;
  }
  async read(e, t) {
    const r = Math.min(e, this.#e.length), i = Math.min(e + t, this.#e.length);
    return this.#e.subarray(r, i);
  }
}
class gt {
  #e;
  constructor(e) {
    this.#e = e;
  }
  async getSize() {
    return this.#e.size;
  }
  async read(e, t, r) {
    if (r?.aborted) throw new DOMException("aborted", "AbortError");
    const i = Math.min(e + t, this.#e.size);
    if (i <= e) return new Uint8Array(0);
    const s = await this.#e.slice(e, i).arrayBuffer();
    return new Uint8Array(s);
  }
}
function X(n) {
  return n != null && typeof n == "object" && typeof n.getSize == "function" && typeof n.read == "function";
}
async function wt(n, e = {}) {
  if (n == null) throw new TypeError("openTiff needs a source");
  if (typeof n == "string" || n instanceof URL) {
    const { HttpSource: t } = await Promise.resolve().then(() => Ct);
    return new t(n, e);
  }
  if (typeof Blob < "u" && n instanceof Blob) return new gt(n);
  if (n instanceof Uint8Array || n instanceof ArrayBuffer)
    return new pt(n);
  if (X(n)) return n;
  throw new TypeError(
    "openTiff needs a url, a Blob, a File, bytes, or an object with getSize() and read()"
  );
}
const mt = xe(
  new URL(
    "./",
    import.meta.url
  ).href
);
function xe(n) {
  return n.endsWith("/") ? n : `${n}/`;
}
function Le(n, e) {
  const t = e ? xe(String(e)) : mt;
  return new URL(`webtiff-${n}.mjs`, t).href;
}
function yt() {
  return typeof SharedArrayBuffer == "function" && globalThis.crossOriginIsolated === !0 && typeof Atomics?.waitAsync == "function";
}
function Re(n = {}) {
  return n.threads === !0 && yt() ? "mt" : "st";
}
let C = null, O = null, U = null;
async function we(n) {
  const e = Re(n), t = Le(e, n.wasmBaseUrl), { default: r } = await import(
    /* @vite-ignore */
    t
  ), i = await r();
  return new Ye(i, { cacheBudget: n.cacheBudget });
}
async function bt(n) {
  return n.wasmBaseUrl ? we(n) : (C || (C = we(n), C.catch(() => {
    C = null;
  })), C);
}
function _t(n) {
  return O || (O = (async () => {
    const { createDecoderPool: e } = await Promise.resolve().then(() => Ht), { onWarning: t, fetch: r, ...i } = n;
    return U = await e(i), U;
  })(), O.catch(() => {
    O = null;
  })), O;
}
function At(n) {
  return typeof n == "string" || n instanceof URL || typeof Blob < "u" && n instanceof Blob || n instanceof Uint8Array || n instanceof ArrayBuffer || X(n);
}
async function St(n, e) {
  if (e.decoder) return { decoder: e.decoder, viaWorker: !1 };
  if (e.pool) return { decoder: e.pool, viaWorker: !0 };
  if (e.workers !== !1 && At(n) && typeof Worker < "u") {
    const t = await _t(e);
    if (t) return { decoder: t, viaWorker: !0 };
  }
  return { decoder: await bt(e), viaWorker: !1 };
}
async function Zt(n) {
  return U ? U.recycleIdle(n) : 0;
}
async function Gt() {
  return U ? U.stats() : [];
}
function Et(n, e) {
  return n ? {
    ...R,
    ...n,
    channels: G(n.channels, e),
    gpu: { ...R.gpu, ...n.gpu },
    image: {
      ...R.image,
      ...n.image,
      rgbaChannels: Oe(n.image?.rgbaChannels)
    }
  } : R;
}
async function Tt(n, e = {}) {
  const t = e.label ?? Pt(n), r = [], i = { file: null, label: t, report: (h) => r.push(h) }, s = Et(e.format, i), { decoder: o, viaWorker: a } = await St(n, e), l = a ? n : await wt(n, e), { id: c, meta: f } = await o.open(l, {
    blockSize: e.blockSize,
    cacheBytes: e.cacheBytes,
    signal: e.signal,
    label: t,
    headers: e.headers,
    credentials: e.credentials,
    captureErrorBody: e.captureErrorBody,
    allowFullDownload: e.allowFullDownload,
    // Only a pool reads this: a url with a fetch is served from this thread.
    fetch: e.fetch
  });
  let u;
  try {
    u = new dt({
      decoder: o,
      id: c,
      meta: f,
      options: { ...e, label: t, format: s },
      diagnostics: r
    });
  } catch (h) {
    throw o.close(c), h;
  }
  return e.onWarning && u.onWarning(e.onWarning), o.flushWarnings?.(), u;
}
function Pt(n) {
  if (typeof n == "string" || n instanceof URL)
    try {
      const e = new URL(String(n), "http://localhost/").pathname;
      return decodeURIComponent(e.split("/").filter(Boolean).pop() ?? "") || String(n);
    } catch {
      return String(n);
    }
  return typeof n?.name == "string" && n.name ? n.name : null;
}
const kt = 1, k = {
  WhiteIsZero: 0,
  BlackIsZero: 1,
  RGB: 2,
  Palette: 3,
  TransparencyMask: 4,
  CMYK: 5,
  YCbCr: 6,
  CIELab: 8
}, T = {
  UINT: 1,
  INT: 2,
  FLOAT: 3,
  UNDEFINED: 4,
  COMPLEX_INT: 5,
  COMPLEX_FLOAT: 6
};
function z(n, e, t) {
  if (n == null) return t;
  if (Array.isArray(n) || ArrayBuffer.isView(n)) {
    if (n.length === 0) return t;
    const r = e < n.length ? n[e] : n[0];
    return r ?? t;
  }
  return n;
}
function Vt(n) {
  const e = n || {}, t = (r) => r == null ? null : Array.isArray(r) ? r.length ? r : null : ArrayBuffer.isView(r) ? r.length ? Array.from(r) : null : [r];
  return {
    sMinSampleValue: t(e.SMinSampleValue),
    sMaxSampleValue: t(e.SMaxSampleValue)
  };
}
function H(n, e, t, r) {
  const i = z(n.sMinSampleValue, e, null), s = z(n.sMaxSampleValue, e, null);
  if (i === null || s === null) return null;
  const o = Number(i), a = Number(s);
  return !Number.isFinite(o) || !Number.isFinite(a) || a <= o || t !== null && (o < t || a > r) ? null : { min: o, max: a };
}
function me(n, e) {
  return e ? [-Math.pow(2, n - 1), Math.pow(2, n - 1) - 1] : [0, Math.pow(2, n) - 1];
}
function Kt(n) {
  const e = n || {}, t = e.bitsPerSample, r = e.sampleFormat;
  let i = e.samplesPerPixel;
  i > 0 || (i = Array.isArray(t) || ArrayBuffer.isView(t) ? t.length : 1), i = Math.max(1, i | 0);
  const s = [];
  for (let o = 0; o < i; o++) {
    const a = z(t, o, 8) || 8, l = z(r, o, T.UINT) || T.UINT;
    let c, f = 0, u = !1;
    switch (l) {
      case T.UINT: {
        const h = H(e, o, ...me(a, !1));
        h ? (c = h.max - h.min, f = h.min) : c = Math.pow(2, a) - 1;
        break;
      }
      case T.INT: {
        const h = H(e, o, ...me(a, !0));
        h ? (c = h.max - h.min, f = h.min) : (c = Math.pow(2, a - 1) - 1, u = !0);
        break;
      }
      case T.FLOAT: {
        const h = H(e, o, null, null);
        h ? (c = h.max - h.min, f = h.min) : (c = 1, u = !0);
        break;
      }
      default:
        throw new Error(
          `[web-tiff] Unsupported SampleFormat ${l} on channel ${o}; only 1 (unsigned int), 2 (signed int) and 3 (float) are supported.`
        );
    }
    c > 0 || (c = 1), s.push({ scale: c, offset: f, signed: u, bits: a, sampleFormat: l });
  }
  return { version: kt, channels: s };
}
const ye = Object.freeze({
  scale: 1,
  offset: 0,
  signed: !1,
  bits: 8,
  sampleFormat: T.UINT
});
function It(n, e, t) {
  const r = n && n.channels || [], i = r[e];
  return i ?? (r.length === 0 || V(
    new E({
      code: `encoding_channel_${e}_of_${r.length}`,
      message: `[web-tiff] Channel ${e} has no entry in this read's encoding table, which has ${r.length}; an identity transform was used. For a stacked read that count is every plane's channels combined, not one directory's SamplesPerPixel.`,
      file: t?.file ?? null,
      label: t?.label ?? null
    }),
    t
  ), ye);
}
function Mt(n, e) {
  if (n == null) return 0;
  const t = Number(n);
  return Number.isNaN(t) ? 0 : (t - e.offset) / e.scale;
}
function Xt(n, e) {
  const t = Mt(n, e);
  return t <= 0 ? 0 : t >= 1 ? 255 : Math.round(t * 255);
}
function $t(n) {
  return n.bits === 8 && (n.sampleFormat === T.UINT || n.sampleFormat === T.INT);
}
function Yt(n) {
  return n.bits === 8 && n.sampleFormat === T.UINT && n.scale === 255 && n.offset === 0;
}
function Jt(n, e, t) {
  const r = n || {}, i = r.photometricInterpretation, s = r.encoding;
  if (i === k.Palette && r.hasColorMap) return "image";
  const o = r.samplesPerPixel || s && s.channels.length || 1;
  return (i === k.RGB || i === k.YCbCr || i === k.CMYK || i === k.CIELab || (i === k.BlackIsZero || i === k.WhiteIsZero) && o === 1) && (Array.isArray(e) && e.length ? e.filter((f) => f != null && f >= 0) : s.channels.map((f, u) => u)).every(
    (f) => $t(It(s, f, t))
  ) ? "image" : "data";
}
const Qt = "0.2.0-beta.0", be = /\.(tiff?|qptiff|btf|svs|ndpi|scn)(\?|#|$)/i;
function Bt(n, e = {}) {
  let t = 0;
  class r extends n.TileSource {
    constructor(s, o = {}) {
      const a = typeof s == "object" && s !== null ? { ...s } : {}, l = typeof s == "string" ? s : a.url ?? s;
      super(typeof l == "string" ? l : `webtiff://${t}`), this._instance = t++, this._options = { ...e, ...a, ...o }, this._file = null, this.ready = !1;
      let c, f;
      this.promises = {
        ready: {
          promise: new Promise((u, h) => {
            c = u, f = h;
          })
        }
      }, this.promises.ready.resolve = c, this.promises.ready.reject = f, this.promises.ready.promise.catch(() => {
      }), this.#e(l);
    }
    async #e(s) {
      try {
        const o = await Tt(s, this._options);
        this._file = o;
        const a = o.levels, l = a[a.length - 1];
        this.width = l.width, this.height = l.height, this.aspectRatio = this.width / this.height, this.dimensions = new n.Point(this.width, this.height), this.tileOverlap = 0, this.minLevel = 0, this.maxLevel = a.length - 1, this.levels = a, this.tileWidth = a[0].tileWidth, this.tileHeight = a[0].tileHeight, this.ready = !0, this._ready = !0, this.promises.ready.resolve(this), this.raiseEvent("ready", { tileSource: this });
      } catch (o) {
        this.promises.ready.reject(o), this.raiseEvent("open-failed", { message: o.message, source: s });
      }
    }
    /**
     * No-op by design.
     *
     * The base class would otherwise GET the image url expecting an info document
     * and download the whole slide to parse it as JSON.
     */
    getImageInfo() {
    }
    supports(s, o) {
      if (s?.type && /^(web|geo)?tiff$/i.test(s.type) || typeof s == "string" && be.test(s) || typeof o == "string" && be.test(o)) return !0;
      const a = s instanceof ArrayBuffer ? new Uint8Array(s) : ArrayBuffer.isView(s) ? new Uint8Array(s.buffer, s.byteOffset, s.byteLength) : null;
      if (a && a.length >= 4) {
        const l = a[0] === 73 && a[1] === 73, c = a[0] === 77 && a[1] === 77;
        if (l || c) {
          const f = l ? a[2] | a[3] << 8 : a[2] << 8 | a[3];
          return f === 42 || f === 43;
        }
      }
      return !1;
    }
    configure(s, o) {
      return typeof s == "string" ? { url: s } : { ...s, url: s.url ?? o };
    }
    /**
     * OpenSeadragon pyramid level -> index into `this.levels`.
     *
     * The two numberings coincide only as long as nothing inserts an OSD level.
     * Consumers do: a viewer may prepend a synthetic single-tile level 0 built
     * from a thumbnail, which shifts every real level up by one. Measuring from
     * the FINEST end is correct either way, because `maxLevel` moves with the
     * insertion while `levels.length` does not.
     *
     * Indexing absolutely instead fails silently -- no error, no missing tile,
     * just a level too coarse, which reads as a resampling choice rather than a
     * bug. Every site below goes through here for that reason.
     */
    _decoderLevel(s) {
      return this.levels.length - 1 - (this.maxLevel - s);
    }
    getTileWidth(s) {
      return this.levels?.[this._decoderLevel(s)]?.tileWidth;
    }
    getTileHeight(s) {
      return this.levels?.[this._decoderLevel(s)]?.tileHeight;
    }
    getLevelScale(s) {
      const o = this.levels, a = this._decoderLevel(s);
      return o?.[a] ? o[a].width / o[o.length - 1].width : NaN;
    }
    /**
     * Per-instance so two sources over one file keep separate cache entries.
     *
     * Deliberately keyed by the OSD level, not the decoder level: an inserted
     * level and the level it displaced are different pictures and must not share
     * a cache entry.
     */
    getTileHashKey(s, o, a) {
      return `webtiff${this._instance}_${s}_${o}_${a}`;
    }
    /** Never fetched; it is only the identity string for the download request. */
    getTileUrl(s, o, a) {
      return `${s}/${o}_${a}`;
    }
    downloadTileStart(s) {
      const o = new AbortController();
      s.userData.abortController = o;
      const a = s.tile;
      this._file.readTile(this._decoderLevel(a.level), a.x, a.y, {
        output: "rgba8",
        signal: o.signal
      }).then(async ({ header: l, packs: c }) => {
        const f = new ImageData(
          new Uint8ClampedArray(c[0].data.buffer),
          l.width,
          l.height
        ), u = await createImageBitmap(f);
        s.finish(u, `${s.src}`, "imageBitmap");
      }).catch((l) => {
        l?.name !== "AbortError" && s.fail(l.message, l);
      });
    }
    downloadTileAbort(s) {
      s.userData.abortController?.abort();
    }
    destroy() {
      this._file?.close(), this._file = null;
    }
  }
  return r;
}
function qt(n, e = {}) {
  if (!n?.TileSource)
    throw new TypeError("enableWebTiff needs the OpenSeadragon namespace");
  const t = n.version?.major ?? 0;
  if (t && t < 6)
    throw new Error(
      `web-tiff needs OpenSeadragon 6 or newer (found ${n.version.versionStr}). Use the geotiff-tilesource package for OpenSeadragon 4 and 5.`
    );
  if (n.WebTiffTileSource) return n.WebTiffTileSource;
  const r = Bt(n, e);
  return n.WebTiffTileSource = r, r;
}
function We(n) {
  return n == null ? n : typeof n == "object" && !Array.isArray(n) && !(typeof Headers < "u" && n instanceof Headers) && typeof n[Symbol.iterator] != "function" ? { ...n } : Object.fromEntries(typeof Headers < "u" ? new Headers(n) : n);
}
const Ut = /* @__PURE__ */ new Set([408, 429, 500, 502, 503, 504]);
class Ne {
  #e;
  #n;
  #r;
  #t;
  #o;
  #s;
  #i = null;
  #a = null;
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
  constructor(e, {
    fetch: t,
    headers: r = {},
    credentials: i,
    captureErrorBody: s = !1,
    allowFullDownload: o = !1
  } = {}) {
    this.#e = String(e), this.#n = t ?? globalThis.fetch.bind(globalThis), this.#r = We(r) ?? {}, this.#t = i, this.#o = s, this.#s = typeof o == "number" && o > 0 ? o : 0;
  }
  /**
   * The error for a server that answered a range request with the whole file.
   *
   * Thrown before the body is read, so refusing costs one response header and not
   * the download it would have taken to find out.
   */
  #c(e, t) {
    try {
      e.body?.cancel()?.catch?.(() => {
      });
    } catch {
    }
    return new F(
      `[web-tiff] ${this.#e} ignored the Range header and answered 200 with the whole file${t}. web-tiff reads files in ranges and will not hold a whole slide in memory; enable byte ranges on the server, or pass \`allowFullDownload: <max bytes>\` for a small file.`,
      { status: 200, statusText: e.statusText, url: this.#e, range: { start: 0, end: 65536 } }
    );
  }
  /** Read a body, giving up as soon as it passes `limit` bytes. */
  async #h(e, t) {
    if (!e.body?.getReader) {
      const l = new Uint8Array(await e.arrayBuffer());
      if (l.length > t) throw this.#c(e, ` (${l.length} bytes)`);
      return l;
    }
    const r = e.body.getReader(), i = [];
    let s = 0;
    for (; ; ) {
      const { done: l, value: c } = await r.read();
      if (l) break;
      if (s += c.length, s > t)
        throw await r.cancel().catch(() => {
        }), this.#c(e, ` (more than the ${t} bytes allowed)`);
      i.push(c);
    }
    const o = new Uint8Array(s);
    let a = 0;
    for (const l of i)
      o.set(l, a), a += l.length;
    return o;
  }
  get url() {
    return this.#e;
  }
  async #d(e, t) {
    const r = { ...this.#r };
    e && (r.Range = `bytes=${e.start}-${e.end - 1}`);
    let i;
    try {
      i = await this.#n(this.#e, {
        headers: r,
        signal: t,
        credentials: this.#t
      });
    } catch (s) {
      throw s?.name === "AbortError" ? s : new F(`[web-tiff] cannot reach ${this.#e}: ${s.message}`, {
        url: this.#e,
        range: e,
        cause: s
      });
    }
    if (!i.ok) {
      let s = null;
      if (this.#o)
        try {
          const o = await i.clone().text();
          s = o.replace(/\s+/g, " ").slice(0, 200), o.length > 200 && (s += "...");
        } catch {
        }
      throw new F(
        `[web-tiff] HTTP ${i.status} for ${this.#e}${s ? `: ${s}` : ""}`,
        {
          status: i.status,
          statusText: i.statusText,
          url: this.#e,
          range: e,
          body: s
        }
      );
    }
    return i;
  }
  async #p(e, t) {
    try {
      return await this.#d(e, t);
    } catch (r) {
      if (r?.name === "AbortError" || !(r.status == null || Ut.has(r.status))) throw r;
      return await new Promise((s) => setTimeout(s, 250)), this.#d(e, t);
    }
  }
  /**
   * Learn the size, and get the first block in the same round trip.
   *
   * A HEAD would cost a request and answer only half the question. The first
   * range request answers both: `Content-Range` carries the total length, and the
   * bytes are exactly the header region that is about to be parsed.
   */
  async getSize(e) {
    if (this.#i != null) return this.#i;
    const t = await this.#p({ start: 0, end: 65536 }, e);
    if (t.status === 200) {
      const s = this.#s, o = Number(t.headers.get("Content-Length")), a = t.headers.has("Content-Length") && Number.isFinite(o);
      if (!s)
        throw this.#c(t, a ? ` (${o} bytes)` : "");
      if (a && o > s)
        throw this.#c(
          t,
          ` (${o} bytes, more than the ${s} allowed)`
        );
      const l = await this.#h(t, s);
      return this.#a = l, this.#i = l.length, this.#i;
    }
    const r = t.headers.get("Content-Range"), i = r ? Number(r.split("/")[1]) : NaN;
    if (!Number.isFinite(i))
      throw new F(
        `[web-tiff] ${this.#e} answered a range request without a usable Content-Range; the server must support byte ranges`,
        { status: t.status, url: this.#e }
      );
    return this.#i = i, this.#f = new Uint8Array(await t.arrayBuffer()), i;
  }
  #f = null;
  async read(e, t, r) {
    this.#i == null && await this.getSize(r);
    const i = Math.min(e, this.#i), s = Math.min(e + t, this.#i);
    if (s <= i) return new Uint8Array(0);
    if (this.#a) return this.#a.subarray(i, s);
    if (this.#f && s <= this.#f.length)
      return this.#f.subarray(i, s);
    if (r?.aborted) throw new DOMException("aborted", "AbortError");
    const o = `${i}-${s}`;
    let a = this.#l.get(o);
    return (!a || a.controller.signal.aborted) && (a = this.#g(o, i, s)), this.#u(a, r);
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
  #g(e, t, r) {
    const i = new AbortController(), s = { controller: i, waiters: 0, promise: null };
    return s.promise = this.#p({ start: t, end: r }, i.signal).then(async (o) => new Uint8Array(await o.arrayBuffer())).finally(() => {
      this.#l.get(e) === s && this.#l.delete(e);
    }), s.promise.catch(() => {
    }), this.#l.set(e, s), s;
  }
  /** Wait on a shared request, leaving it early if this caller's signal fires. */
  #u(e, t) {
    return e.waiters++, t ? new Promise((r, i) => {
      let s = !1;
      const o = () => s ? !1 : (s = !0, e.waiters--, t.removeEventListener("abort", a), !0), a = () => {
        o() && (e.waiters === 0 && e.controller.abort(), i(new DOMException("aborted", "AbortError")));
      };
      t.addEventListener("abort", a, { once: !0 }), e.promise.then(
        (l) => {
          o() && r(l);
        },
        (l) => {
          o() && i(l);
        }
      );
    }) : e.promise.finally(() => {
      e.waiters--;
    });
  }
}
const Ct = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.defineProperty({
  __proto__: null,
  HttpSource: Ne
}, Symbol.toStringTag, { value: "Module" })), b = {
  INIT: "init",
  OPEN: "open",
  READ: "read",
  CLOSE: "close",
  ABORT: "abort",
  STATS: "stats",
  /** Host to worker: the bytes (or the error) for one PULL. Not a request. */
  PUSH: "push"
}, x = {
  READY: "ready",
  WARN: "warn",
  /** Worker to host: read from a host-side source. See proxy.js. */
  PULL: "pull",
  /** Worker to host: the read behind that PULL is no longer wanted. */
  PULL_ABORT: "pull-abort"
}, Ot = (n) => typeof n == "string" || n instanceof URL;
function Ft(n, e = {}) {
  if (Ot(n))
    return typeof e.fetch == "function" ? {
      descriptor: { kind: "proxy", key: null },
      transfer: [],
      hostSource: new Ne(Ae(n), {
        fetch: e.fetch,
        headers: e.headers,
        credentials: e.credentials,
        captureErrorBody: e.captureErrorBody,
        allowFullDownload: e.allowFullDownload
      })
    } : {
      descriptor: {
        kind: "url",
        url: Ae(n),
        headers: We(e.headers),
        credentials: e.credentials,
        captureErrorBody: e.captureErrorBody,
        allowFullDownload: e.allowFullDownload
      },
      transfer: []
    };
  if (typeof Blob < "u" && n instanceof Blob)
    return { descriptor: { kind: "blob", blob: n }, transfer: [] };
  if (n instanceof Uint8Array) {
    const r = n.byteOffset === 0 && n.byteLength === n.buffer.byteLength && n.buffer instanceof ArrayBuffer ? n : n.slice();
    return {
      descriptor: { kind: "bytes", bytes: r },
      transfer: [r.buffer]
    };
  }
  if (n instanceof ArrayBuffer)
    return {
      descriptor: { kind: "bytes", bytes: new Uint8Array(n) },
      transfer: [n]
    };
  if (X(n))
    return { descriptor: { kind: "proxy", key: null }, transfer: [], hostSource: n };
  throw new TypeError(
    "openTiff needs a url, a Blob, a File, bytes, or an object with getSize() and read()"
  );
}
function _e(n) {
  return {
    name: n?.name ?? "Error",
    message: n?.message ?? String(n),
    status: n?.status ?? null,
    url: n?.url ?? null,
    code: n?.code ?? null,
    // Set by Decoder.open on failure: the id its diagnostics were raised under.
    file: n?.fileId ?? null
  };
}
function xt({ name: n, message: e, status: t, url: r, code: i, file: s = null }) {
  let o;
  return n === "WebTiffHttpError" ? o = new F(e, { status: t, url: r }) : n === "WebTiffUnsupportedError" ? o = new Pe(e, { code: i }) : n === "AbortError" ? o = new DOMException(e, "AbortError") : o = new m(e, { code: i }), s != null && Object.defineProperty(o, "remoteFile", { value: s }), o;
}
function Ae(n) {
  const e = globalThis.document?.baseURI ?? globalThis.location?.href;
  try {
    return e ? new URL(String(n), e).href : String(n);
  } catch {
    return String(n);
  }
}
function Lt(n) {
  const e = n instanceof Uint8Array ? n : n instanceof ArrayBuffer ? new Uint8Array(n) : ArrayBuffer.isView(n) ? new Uint8Array(n.buffer, n.byteOffset, n.byteLength) : null;
  if (!e) throw new TypeError("a source's read() must return a Uint8Array or ArrayBuffer");
  return e.slice();
}
const Rt = "./decode.worker.mjs";
function Wt() {
  const n = new URL(Rt, import.meta.url);
  return new Worker(n, { type: "module" });
}
function Nt() {
  const n = globalThis.navigator?.hardwareConcurrency ?? 4;
  return Math.min(4, Math.max(1, Math.ceil(n / 2)));
}
const zt = 32;
class vt {
  #e;
  #n = /* @__PURE__ */ new Map();
  #r = 1;
  ready;
  inFlight = 0;
  /** Files open on this worker. A worker with none can be recycled. */
  files = 0;
  /** Heap size as of the last answer that reported it; 0 when unknown. */
  heapBytes = 0;
  /** Set while this worker is being replaced; it takes no new files. */
  retiring = !1;
  /**
   * Set by the pool once it owns this worker.
   *
   * Receives the raw WARN message, whose `file` is this worker's own file id.
   * Only the pool can turn that into the id the caller holds, so the translation
   * lives there rather than here.
   *
   * @type {((msg: object) => void) | undefined}
   */
  onWarning;
  /**
   * Set by the pool: receives this worker's PULL and PULL_ABORT messages, the
   * reads of host-side sources. See proxy.js.
   *
   * @type {((msg: object) => void) | undefined}
   */
  onPull;
  /** pull id -> AbortController, for the host reads this worker is waiting on. */
  pulls = /* @__PURE__ */ new Map();
  constructor(e) {
    this.#e = e, this.ready = new Promise((t, r) => {
      const i = () => {
        e.removeEventListener("message", s), e.removeEventListener("error", o);
      }, s = (a) => {
        a.data?.kind === x.READY && (i(), t());
      }, o = (a) => {
        i(), r(new m(a?.message || "decode worker failed to start"));
      };
      e.addEventListener("message", s), e.addEventListener("error", o);
    }), this.ready.catch(() => {
    }), e.addEventListener("message", (t) => {
      const r = t.data;
      if (r?.kind === x.WARN) {
        this.onWarning?.(r);
        return;
      }
      if (r?.kind === x.PULL || r?.kind === x.PULL_ABORT) {
        this.onPull?.(r);
        return;
      }
      if (r?.kind) return;
      const i = this.#n.get(r.id);
      i && (this.#t(r.id, i), r.ok ? i.resolve(r.result) : i.reject(xt(r.error)));
    }), e.addEventListener("error", (t) => {
      const r = new m(t.message ?? "decode worker failed");
      for (const [i, s] of [...this.#n])
        this.#t(i, s), s.reject(r);
    });
  }
  /** Forget a request: it is answered, failed or abandoned. */
  #t(e, t) {
    this.#n.delete(e), this.inFlight--, t.detach?.();
  }
  /**
   * Post a request and wait for its answer.
   *
   * With a `signal`, aborting releases the caller at once with an AbortError and
   * tells the worker to stop the request by its id -- the id the worker keyed
   * it under, which is the only one it can look up. Whatever the worker sends
   * back afterwards is dropped. The ABORT itself is not a request: it expects no
   * answer and does not count as work in flight.
   */
  send(e, t = [], { signal: r, waitForAnswer: i = !1 } = {}) {
    if (r?.aborted)
      return Promise.reject(new DOMException("aborted", "AbortError"));
    const s = this.#r++;
    return this.inFlight++, new Promise((o, a) => {
      const l = { resolve: o, reject: a };
      if (r) {
        const c = () => {
          this.#n.get(s) === l && (this.#e.postMessage({ op: b.ABORT, target: s }), !i && (this.#t(s, l), a(new DOMException("aborted", "AbortError"))));
        };
        r.addEventListener("abort", c, { once: !0 }), l.detach = () => r.removeEventListener("abort", c);
      }
      this.#n.set(s, l);
      try {
        this.#e.postMessage({ ...e, id: s }, t);
      } catch (c) {
        this.#t(s, l), a(c);
      }
    });
  }
  /** Post something that is not a request. A worker that cannot take it is dead. */
  post(e, t = []) {
    try {
      this.#e.postMessage(e, t);
    } catch {
    }
  }
  terminate() {
    this.#e.terminate();
    for (const t of this.pulls.values()) t.abort();
    this.pulls.clear();
    const e = new m("decode worker terminated");
    for (const [t, r] of [...this.#n])
      this.#t(t, r), r.reject(e);
  }
}
class ze {
  #e = [];
  #n = /* @__PURE__ */ new Map();
  /** `${workerIndex}:${remoteId}` -> the caller's file id. */
  #r = /* @__PURE__ */ new Map();
  /** Warnings that arrived before that mapping existed, by the same key. */
  #t = /* @__PURE__ */ new Map();
  /** Mapped, waiting for a subscriber. Released by flushWarnings. */
  #o = [];
  #s = 1;
  #i = /* @__PURE__ */ new Set();
  /** How to make a replacement worker; set by createDecoderPool. */
  #a = null;
  /** The pool-wide default for a url's `fetch`; see createDecoderPool. */
  #l = null;
  /** key -> { source, reads: Set<AbortController> }: host sources workers read. */
  #c = /* @__PURE__ */ new Map();
  #h = 1;
  constructor(e, { spawn: t = null, fetch: r = null } = {}) {
    this.#e = e, this.#a = t, this.#l = typeof r == "function" ? r : null;
    for (const i of e) this.#d(i);
  }
  /** Route a worker's unsolicited messages to this pool. */
  #d(e) {
    e.onWarning = (t) => this.#g(e, t), e.onPull = (t) => this.#p(e, t);
  }
  /**
   * Answer a worker's read of a host-side source.
   *
   * The source's own signal is aborted when the worker gives up on the read, when
   * the file is closed, and when the worker is terminated; an answer to a read
   * nobody waits for is not sent.
   */
  #p(e, t) {
    if (t.kind === x.PULL_ABORT) {
      e.pulls.get(t.pull)?.abort(), e.pulls.delete(t.pull);
      return;
    }
    const { pull: r, key: i, what: s, offset: o, length: a } = t, l = this.#c.get(i);
    if (!l) {
      e.post({
        op: b.PUSH,
        pull: r,
        ok: !1,
        error: _e(new m(`[web-tiff] no host source ${i}; was the file closed?`))
      });
      return;
    }
    const c = new AbortController();
    e.pulls.set(r, c), l.reads.add(c), (async () => {
      try {
        if (s === "size") {
          const f = await l.source.getSize(c.signal);
          c.signal.aborted || e.post({ op: b.PUSH, pull: r, ok: !0, result: f });
        } else {
          const f = Lt(
            await l.source.read(o, a, c.signal)
          );
          c.signal.aborted || e.post({ op: b.PUSH, pull: r, ok: !0, result: f }, [f.buffer]);
        }
      } catch (f) {
        c.signal.aborted || e.post({ op: b.PUSH, pull: r, ok: !1, error: _e(f) });
      } finally {
        e.pulls.delete(r), l.reads.delete(c);
      }
    })();
  }
  /** Forget a host source, stopping any read of it still running. */
  #f(e) {
    const t = this.#c.get(e);
    if (t) {
      this.#c.delete(e);
      for (const r of t.reads) r.abort();
    }
  }
  /**
   * Subscribe to diagnostics from every file on this pool. Returns an
   * unsubscribe function.
   *
   * A set rather than one callback captured at construction: the pool is shared
   * and memoized across every `openTiff` call in the process, so a single slot
   * would keep the first caller's callback forever and silently drop the rest.
   *
   * @param {(d: Diagnostic) => void} fn
   * @returns {() => void}
   */
  onWarning(e) {
    return this.#i.add(e), () => this.#i.delete(e);
  }
  /** Retranslate a worker-local file id into the one the caller was given. */
  #g(e, t) {
    if (t.file == null) {
      this.#u(new E({ ...t, file: null }));
      return;
    }
    const r = `${this.#e.indexOf(e)}:${t.file}`;
    if (!this.#r.has(r)) {
      const i = this.#t.get(r) ?? [];
      i.length < zt && i.push(t), this.#t.set(r, i);
      return;
    }
    this.#u(new E({ ...t, file: this.#r.get(r) }));
  }
  #u(e) {
    for (const t of this.#i) W(t, e);
  }
  /**
   * Deliver what was raised while opening.
   *
   * The mirror of Decoder.flushWarnings, and called the same way: a caller
   * subscribes once it has the file id, and this hands over what could not be
   * delivered before that existed.
   */
  flushWarnings() {
    const e = this.#o;
    this.#o = [];
    for (const t of e) this.#u(t);
  }
  /**
   * Where a new file goes: the worker holding the fewest files, then the least
   * busy. A file stays on the worker that opened it, so spreading files is what
   * spreads both the decode load and the heap growth; a worker left with none
   * can then be recycled.
   */
  #w() {
    let e = null;
    for (const t of this.#e)
      t.retiring || (!e || t.files < e.files || t.files === e.files && t.inFlight < e.inFlight) && (e = t);
    return e ?? this.#e[0];
  }
  async open(e, t = {}) {
    const { signal: r, fetch: i, ...s } = t;
    if (r?.aborted) throw new DOMException("aborted", "AbortError");
    const { descriptor: o, transfer: a, hostSource: l } = Ft(e, {
      ...s,
      fetch: i ?? this.#l
    });
    let c = null;
    l && (c = this.#h++, o.key = c, this.#c.set(c, { source: l, reads: /* @__PURE__ */ new Set() }));
    const f = this.#w();
    f.files++;
    let u;
    try {
      const w = { blockSize: s.blockSize, cacheBytes: s.cacheBytes, label: s.label };
      u = await f.send({ op: b.OPEN, src: o, options: w }, a, {
        signal: r,
        waitForAnswer: !0
      });
    } catch (w) {
      if (f.files--, c !== null && this.#f(c), w?.remoteFile != null) {
        const A = `${this.#e.indexOf(f)}:${w.remoteFile}`, M = this.#t.get(A);
        this.#t.delete(A);
        for (const L of M ?? []) this.#u(new E({ ...L, file: null }));
      }
      throw w;
    }
    const { id: h, meta: p } = u, g = this.#s++, d = `${this.#e.indexOf(f)}:${h}`;
    if (this.#n.set(g, { worker: f, remoteId: h, sourceKey: c }), this.#r.set(d, g), r?.aborted)
      throw this.close(g), new DOMException("aborted", "AbortError");
    const y = this.#t.get(d);
    if (y) {
      this.#t.delete(d);
      for (const w of y) this.#o.push(new E({ ...w, file: g }));
    }
    return { id: g, meta: p };
  }
  async read(e, t, { signal: r } = {}) {
    const i = this.#n.get(e);
    if (!i) throw new m(`unknown file ${e}`);
    return i.worker.send({ op: b.READ, file: i.remoteId, req: t }, [], { signal: r });
  }
  close(e) {
    const t = this.#n.get(e);
    if (!t) return;
    const { worker: r } = t;
    r.files = Math.max(0, r.files - 1), r.send({ op: b.CLOSE, file: t.remoteId }).then((s) => {
      s?.heapBytes && (r.heapBytes = s.heapBytes);
    }).catch(() => {
    }), this.#n.delete(e), t.sourceKey != null && this.#f(t.sourceKey);
    const i = `${this.#e.indexOf(t.worker)}:${t.remoteId}`;
    this.#r.delete(i), this.#t.delete(i), this.#o = this.#o.filter((s) => s.file !== e);
  }
  /**
   * What each worker holds: its open files, their block-cache bytes, and its heap.
   *
   * @returns {Promise<Array<{files: number, cacheBytes: number, heapBytes: number}>>}
   */
  async stats() {
    return Promise.all(
      this.#e.map(async (e) => {
        const t = await e.send({ op: b.STATS });
        return e.heapBytes = t.heapBytes, { files: t.files.length, cacheBytes: t.cacheBytes, heapBytes: t.heapBytes };
      })
    );
  }
  /**
   * Give back the memory of workers that hold no files.
   *
   * A WebAssembly heap grows to its high-water mark and never shrinks: closing
   * every file on a worker frees the blocks inside the heap, not the heap. The
   * only way to return it to the browser is to end the worker. This replaces each
   * worker that has no open files and a heap of at least `minHeapBytes` with a
   * fresh one. A worker with a file open is never touched.
   *
   * Call it when the host knows it is idle -- after closing a slide, say.
   *
   * @param {{minHeapBytes?: number}} [options] default 64 MB
   * @returns {Promise<number>} how many workers were replaced
   */
  async recycleIdle({ minHeapBytes: e = 64 * 1024 * 1024 } = {}) {
    if (!this.#a) return 0;
    let t = 0;
    return await Promise.all(
      this.#e.map(async (r, i) => {
        if (r.files > 0 || r.retiring) return;
        try {
          const o = await r.send({ op: b.STATS });
          r.heapBytes = o.heapBytes;
        } catch {
        }
        if (r.files > 0 || r.inFlight > 0 || r.retiring || r.heapBytes < e) return;
        r.retiring = !0;
        let s;
        try {
          s = await this.#a();
        } catch {
          r.retiring = !1;
          return;
        }
        if (r.files > 0 || r.inFlight > 0) {
          r.retiring = !1, s.terminate();
          return;
        }
        this.#d(s), this.#e[i] = s, r.terminate(), t++;
      })
    ), t;
  }
  terminate() {
    for (const e of this.#e) e.terminate();
    this.#e = [];
    for (const e of [...this.#c.keys()]) this.#f(e);
    this.#n.clear(), this.#r.clear(), this.#t.clear(), this.#o = [], this.#i.clear();
  }
}
async function Dt(n = {}) {
  if (typeof Worker > "u") return null;
  const e = Re(n), t = Le(e, n.wasmBaseUrl), r = n.size ?? Nt(), i = n.createWorker ?? (n.workerUrl ? () => new Worker(n.workerUrl, { type: "module" }) : Wt), s = n.cacheBudget > 0 ? Math.floor(n.cacheBudget / r) : 0, o = async () => {
    const u = new vt(i());
    try {
      await u.ready, await u.send({ op: b.INIT, wasmUrl: t, cacheBudget: s });
    } catch (h) {
      throw u.terminate(), h;
    }
    return u;
  }, a = await Promise.allSettled(Array.from({ length: r }, o)), l = a.find((u) => u.status === "rejected");
  if (l) {
    for (const u of a) u.status === "fulfilled" && u.value.terminate();
    throw l.reason;
  }
  const c = a.map((u) => u.value), f = new ze(c, { spawn: o, fetch: n.fetch });
  return n.onWarning && f.onWarning(n.onWarning), f;
}
const Ht = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.defineProperty({
  __proto__: null,
  DecoderPool: ze,
  createDecoderPool: Dt
}, Symbol.toStringTag, { value: "Module" }));
export {
  gt as BlobSource,
  pt as BytesSource,
  Ke as DEFAULT_CACHE_BYTES,
  Ye as Decoder,
  E as Diagnostic,
  oe as MAX_CHANNELS,
  D as MAX_PLANES,
  k as PHOTOMETRIC,
  $ as RESAMPLE,
  kt as SAMPLE_ENCODING_VERSION,
  T as SAMPLE_FORMAT,
  dt as TiffFile,
  Qt as VERSION,
  je as WebTiffAbortError,
  m as WebTiffDecodeError,
  _ as WebTiffError,
  F as WebTiffHttpError,
  Pe as WebTiffUnsupportedError,
  lt as buildLevels,
  It as channelEncodingAt,
  R as defaultFormat,
  qt as enableWebTiff,
  Jt as inferInterpretation,
  st as isCompanionPage,
  $t as isDisplayReadyChannel,
  Yt as isIdentityChannel,
  fe as looksLikeIFDPyramid,
  Bt as makeTileSource,
  G as normalizeChannels,
  et as omeChannelsForPlanes,
  Je as omeColorToHex,
  De as onDiagnostic,
  Tt as openTiff,
  jt as parseOmeChannels,
  N as planeKey,
  Vt as readSampleRangeTags,
  Zt as recycleIdleWorkers,
  at as resolveLayout,
  Kt as resolveSampleEncoding,
  Xt as sampleToByte,
  Mt as sampleToUnit,
  Re as selectBuild,
  wt as toSource,
  Gt as workerStats
};
