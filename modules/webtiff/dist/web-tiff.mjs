class S {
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
  constructor({ code: e, message: t, severity: r = "warn", file: s = null, label: i = null }) {
    this.code = e, this.message = t, this.severity = r, this.file = s, this.label = i;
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
function I(n, e, t = "warn", r = {}) {
  return new S({ code: n, message: e, severity: t, ...r });
}
const O = /* @__PURE__ */ new Set(), Ie = /* @__PURE__ */ new Set(), ge = /* @__PURE__ */ new WeakMap(), pe = /* @__PURE__ */ new WeakMap();
function we(n, e) {
  let t = n.get(e);
  return t === void 0 && (t = /* @__PURE__ */ new Set(), n.set(e, t)), t;
}
function Be(n, e) {
  if (e) {
    const t = we(ge, e);
    return t.add(n), () => t.delete(n);
  }
  return O.add(n), () => O.delete(n);
}
function z(n, e) {
  if (typeof e?.report == "function") {
    e.report(n);
    return;
  }
  const t = e ? we(pe, e) : Ie, r = e ? n.code : `${n.file ?? n.label ?? ""} ${n.code}`;
  if (t.has(r)) return;
  t.add(r);
  const i = [...(e ? ge.get(e) : void 0) ?? [], ...O];
  if (i.length === 0) {
    console[n.severity === "info" ? "info" : "warn"](n.message);
    return;
  }
  for (const o of i) o(n);
}
function $e(n) {
  n && pe.delete(n);
}
class b extends Error {
  constructor(e, t) {
    super(e, t), this.name = "WebTiffError";
  }
}
class $ extends b {
  constructor(e, { status: t = null, statusText: r = "", url: s = null, range: i = null, body: o = null, cause: a } = {}) {
    super(e, a ? { cause: a } : void 0), this.name = "WebTiffHttpError", this.status = t, this.statusText = r, this.url = s, this.range = i, this.body = o;
  }
}
class m extends b {
  constructor(e, { code: t = null, cause: r } = {}) {
    super(e, r ? { cause: r } : void 0), this.name = "WebTiffDecodeError", this.code = t;
  }
}
class me extends b {
  constructor(e, { code: t = null } = {}) {
    super(e), this.name = "WebTiffUnsupportedError", this.code = t;
  }
}
class Me extends b {
  constructor(e = "aborted") {
    super(e), this.name = "AbortError";
  }
}
function We(n, e) {
  const t = e || `web-tiff status ${n}`;
  switch (n) {
    case -4:
      return new me(t, { code: n });
    case -7:
      return new Me(t);
    default:
      return new m(t, { code: n });
  }
}
const K = 0, Y = 1, ye = 0, be = 1, v = 2, Fe = {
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
}, Re = 4294967295, x = 32, X = 32, J = 2, Z = 8, Q = 4096, Ue = 8 * 1024 * 1024, q = 16384;
class Ne {
  #e;
  #t;
  #n = /* @__PURE__ */ new Map();
  /** Native handle -> the entry it belongs to, for attributing a drained record. */
  #s = /* @__PURE__ */ new Map();
  #i = /* @__PURE__ */ new Set();
  #o = 1;
  /** Byte budget across every file open on this decoder; 0 for none. */
  #r = 0;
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
    this.#e = e, this.#r = t > 0 ? t : 0, e._wt_init(0), this.#t = {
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
    for (const [s, i] of this.#n) {
      const o = typeof e._wt_cache_bytes == "function" ? e._wt_cache_bytes(i.handle) : 0;
      r += o, t.push({ id: s, label: i.label, cacheBytes: o });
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
    if (typeof t._wt_cache_trim != "function" || (e.reading === 0 && t._wt_cache_trim(e.handle), !this.#r || typeof t._wt_cache_bytes != "function")) return;
    let r = 0;
    for (const i of this.#n.values()) r += t._wt_cache_bytes(i.handle);
    if (r <= this.#r) return;
    const s = this.#r / Math.max(1, this.#n.size);
    for (const i of this.#n.values())
      i.reading === 0 && t._wt_cache_trim_to(i.handle, s);
  }
  /** Ranges the decoder is waiting on, already block-aligned and coalesced. */
  #a(e) {
    const t = this.#e, r = t._wt_wants_count(e), s = t._wt_wants_ptr(e), i = [];
    for (let o = 0; o < r; o++) {
      const a = s + o * this.#t.range;
      i.push({
        offset: t.HEAPF64[a / 8],
        length: t.HEAPU32[(a + 8) / 4]
      });
    }
    return i;
  }
  async #c(e, t, r) {
    const s = this.#e;
    for (const { offset: i, length: o } of this.#a(e)) {
      const a = await t.read(i, o, r);
      if (!a.length) continue;
      const l = s._wt_cache_reserve(e, i, a.length);
      if (l === 0) throw new m("out of memory reserving a block");
      s.HEAPU8.set(a, l), s._wt_cache_commit(e, i, a.length);
    }
  }
  #f(e, t) {
    const r = this.#e.UTF8ToString(this.#e._wt_last_error(e));
    return We(t, r);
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
  #u(e) {
    const t = this.#e;
    if (typeof t._wt_progress == "function")
      return () => t._wt_progress(e);
    let r = 0, s = null;
    return () => {
      const i = this.#a(e).map((o) => `${o.offset}:${o.length}`).join(",");
      return i !== s && (s = i, r++), r;
    };
  }
  /**
   * Bound the round trips that achieve nothing, and say which bound was hit.
   *
   * Returns a `step(progress)` to call once per round with the current progress
   * value; it throws when the operation has stopped resolving.
   */
  #d(e) {
    let t = -1, r = 0, s = 0;
    return (i) => {
      if (s++, i > t)
        t = i, r = 0;
      else if (++r > Z)
        throw new m(
          `${e} stopped resolving: ${Z} fetches in a row advanced nothing, after ${s} fetches in total. The source is not returning the ranges being asked for.`
        );
      if (s > Q)
        throw new m(
          `${e} did not resolve within ${Q} fetches, which is the runaway limit rather than a budget; the file is deeper than anything this library expects to see.`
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
  async open(e, { blockSize: t = 65536, cacheBytes: r = Ue, signal: s, label: i = null } = {}) {
    const o = this.#e, a = await e.getSize(), l = o._wt_file_create(a, t, r);
    if (l <= 0) throw new m(`cannot open: status ${l}`);
    const c = this.#o++, h = { id: c, handle: l, source: e, label: i, reading: 0 };
    this.#s.set(l, h);
    try {
      const u = this.#u(l), f = this.#d("the header");
      let d = o._wt_open(l);
      for (; d === Y; )
        await this.#c(l, e, s), d = o._wt_open(l), f(u());
      if (d !== K) throw this.#f(l, d);
      const g = JSON.parse(o.UTF8ToString(o._wt_meta_json(l)));
      if (g.abi !== J)
        throw new m(
          `[web-tiff] this build speaks ABI ${J} but the WebAssembly module speaks ${g.abi}. The .mjs and the .wasm are versioned together; re-copy the whole folder rather than one file of it.`
        );
      return this.#n.set(c, h), this.#l(h), { id: c, meta: g };
    } catch (u) {
      throw this.#p(), o._wt_file_close(l), this.#s.delete(l), u;
    } finally {
      this.#p();
    }
  }
  close(e) {
    const t = this.#n.get(e);
    t && (this.#e._wt_file_close(t.handle), this.#n.delete(e), this.#s.delete(t.handle));
  }
  #h(e, t) {
    const r = this.#e, s = r.HEAPU32, i = r.HEAP32, o = r.HEAPF32, a = e / 4;
    r.HEAPU8.fill(0, e, e + this.#t.req), s[a + 0] = t.dir ?? 0, i[a + 1] = t.subifd ?? -1, s[a + 2] = t.sx0, s[a + 3] = t.sy0, s[a + 4] = t.sx1, s[a + 5] = t.sy1, s[a + 6] = t.outWidth ?? t.sx1 - t.sx0, s[a + 7] = t.outHeight ?? t.sy1 - t.sy0, s[a + 8] = t.resample ?? 0, s[a + 9] = t.interpretation ?? 0, s[a + 10] = t.packFlags ?? 0, s[a + 11] = t.output ?? ye, o[a + 12] = t.padAlpha ?? 1;
    const l = t.channels ?? [];
    s[a + 13] = Math.min(l.length, x);
    for (let p = 0; p < x; p++) i[a + 14 + p] = l[p] ?? -1;
    const c = a + 14 + x;
    for (let p = 0; p < 4; p++)
      s[c + p] = t.rgbaChannels?.[p] ?? Re;
    const h = t.planes ?? [], u = Math.min(h.length, X), f = c + 4, d = f + 1, g = d + X;
    s[f] = u;
    for (let p = 0; p < u; p++)
      s[d + p] = h[p].dir ?? 0, i[g + p] = h[p].subifd ?? -1;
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
  #g(e, t) {
    const r = new ArrayBuffer(t);
    return new Uint8Array(r).set(this.#e.HEAPU8.subarray(e, e + t)), r;
  }
  #w(e) {
    const t = this.#e, r = t.HEAPU32, s = t.HEAP32, i = t.HEAPF64, o = t._wt_result_header_ptr(e) / 4, a = {
      width: r[o + 0],
      height: r[o + 1],
      mode: r[o + 2] === 0 ? "image" : "data",
      channelCount: r[o + 3],
      encodingVersion: r[o + 4],
      output: r[o + 5],
      packCount: r[o + 6],
      bandCount: r[o + 7],
      flags: r[o + 8]
    }, l = [], c = t._wt_result_bands_ptr(e), h = [];
    for (let d = 0; d < a.bandCount; d++) {
      const g = (c + d * this.#t.band) / 4, p = r[g + 0], y = r[g + 1], w = r[g + 2], T = Fe[w] ?? Uint8Array, W = this.#g(p, y);
      h.push({
        data: new T(W),
        sampleType: w,
        flags: r[g + 3],
        channel: s[g + 4]
      }), l.push(W);
    }
    const u = t._wt_result_packs_ptr(e), f = [];
    for (let d = 0; d < a.packCount; d++) {
      const g = u + d * this.#t.pack, p = g / 4, y = r[p + 0] === 0 ? "RGBA8" : "RGBA16F", w = r[p + 1], T = r[p + 2], W = y === "RGBA8" ? Uint8Array : Uint16Array, H = this.#g(w, T), j = [];
      for (let A = 0; A < 4; A++) j.push(s[p + 4 + A]);
      const G = [], V = [];
      for (let A = 0; A < 4; A++)
        G.push(i[(g + 32) / 8 + A]), V.push(i[(g + 64) / 8 + A]);
      f.push({
        format: y,
        data: new W(H),
        channels: j,
        normalized: r[p + 3] === 1,
        scale: G,
        offset: V
      }), l.push(H);
    }
    return { header: a, bands: h, packs: f, transfer: l };
  }
  /** Read a window. Fetches whatever the decode needs first. */
  async read(e, t, { signal: r } = {}) {
    const s = this.#n.get(e);
    if (!s) throw new m(`unknown file ${e}`);
    s.reading++;
    try {
      return await this.#m(s, t, r);
    } finally {
      s.reading--, this.#n.get(e) === s && this.#l(s);
    }
  }
  async #m(e, t, r) {
    const s = this.#e, i = s._malloc(this.#t.req), o = s._malloc(4);
    try {
      const a = this.#u(e.handle), l = this.#d("the tile");
      for (; ; ) {
        if (r?.aborted) throw new DOMException("aborted", "AbortError");
        this.#h(i, t), s._wt_plan_region(e.handle, i, 0), await this.#c(e.handle, e.source, r), this.#h(i, t);
        const h = s._wt_read(e.handle, i, o);
        if (h === K) break;
        if (h !== Y) throw this.#f(e.handle, h);
        l(a());
      }
      const c = s.HEAPU32[o / 4];
      try {
        return this.#w(c);
      } finally {
        s._wt_result_free(c);
      }
    } finally {
      s._free(i), s._free(o), this.#p();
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
    return this.#i.add(e), () => this.#i.delete(e);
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
    this.#p();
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
  #p() {
    if (this.#i.size === 0) return;
    let e;
    try {
      e = this.drainWarnings();
    } catch {
      return;
    }
    for (const t of e)
      for (const r of this.#i) r(t);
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
    const e = this.#e, t = e._malloc(q);
    try {
      return e._wt_drain_warnings(t, q) <= 0 ? [] : JSON.parse(e.UTF8ToString(t)).map((i) => {
        const o = i.file ? this.#s.get(i.file) : void 0;
        return new S({
          code: i.code,
          message: i.message,
          // Defaulted rather than required: new JavaScript over an old .wasm is
          // a combination this library already ships into, and a diagnostic that
          // arrives without a severity is still worth showing.
          severity: i.severity ?? "warn",
          file: o?.id ?? null,
          label: o?.label ?? null
        });
      });
    } finally {
      e._free(t);
    }
  }
}
function _e(n, e) {
  const t = new RegExp(`<(?:\\w+:)?${e}\\b([^>]*)>`, "g"), r = [];
  for (const s of n.matchAll(t)) r.push(s[1]);
  return r;
}
function M(n, e) {
  const t = new RegExp(`\\b${e}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(n);
  return t ? t[2] !== void 0 ? t[2] : t[3] : null;
}
function xe(n) {
  if (n == null || n === "") return null;
  const e = Number(n);
  return Number.isFinite(e) ? `#${(e >>> 0 >>> 8 & 16777215).toString(16).padStart(6, "0")}` : null;
}
function Ce(n) {
  const e = _e(n, "TiffData"), t = /* @__PURE__ */ new Map();
  for (const r of e) {
    const s = M(r, "IFD"), i = M(r, "FirstC");
    s === null || i === null || t.set(Number(s), Number(i));
  }
  return t.size ? t : null;
}
function Ae(n) {
  if (typeof n != "string" || !/<(?:\w+:)?OME\b/.test(n)) return null;
  const e = /<(?:\w+:)?Image\b[\s\S]*?(?=<(?:\w+:)?Image\b|$)/.exec(
    n
  ), t = e ? e[0] : n, r = _e(t, "Channel").map((s) => ({
    name: M(s, "Name"),
    color: xe(M(s, "Color")),
    samplesPerPixel: Number(M(s, "SamplesPerPixel") ?? 1) || 1
  }));
  return r.length ? { scope: t, channels: r } : null;
}
function Tt(n) {
  return Ae(n)?.channels ?? null;
}
function Le(n, e) {
  const t = Ae(n);
  if (!t) return null;
  const r = t.channels, s = Ce(t.scope), i = [];
  return e.forEach((o, a) => {
    const l = s?.get(o.index) ?? a, c = r[l] ?? null, h = o.samplesPerPixel || 1;
    for (let u = 0; u < h; u++)
      i.push(c ? { name: c.name, color: c.color } : null);
  }), i;
}
const F = {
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
}, ee = 32, te = { r: 0, g: 1, b: 2, a: 3, x: -1 }, ne = 4;
function D(n, e) {
  if (n == null) return null;
  if (typeof n == "string") {
    const t = n.trim().toLowerCase();
    if (t === "all")
      return z(
        new S({
          code: "channels_all",
          message: '[web-tiff] format.channels: "all" is accepted as an alias for null (every channel). Prefer null, or omit the option.',
          severity: "info",
          file: e?.file ?? null,
          label: e?.label ?? null
        }),
        e
      ), null;
    if (t.length === 0 || t.length > ne)
      throw new b(
        `[web-tiff] format.channels: a swizzle names 1 to ${ne} lanes; got ${JSON.stringify(n)}. Use an array to name more.`
      );
    const r = [];
    for (const s of t) {
      if (!(s in te))
        throw new b(
          `[web-tiff] format.channels: ${JSON.stringify(n)} is not a channel swizzle. Letters are r g b a x (0 1 2 3 padding), or use "all", null, or an array of indices.`
        );
      r.push(te[s]);
    }
    return r;
  }
  if (!Array.isArray(n))
    throw new b(
      `[web-tiff] format.channels must be an array of indices, a swizzle string, "all", or null; got ${typeof n}.`
    );
  if (n.length === 0) return null;
  if (n.length > ee)
    throw new b(
      `[web-tiff] format.channels names ${n.length} channels; at most ${ee} can be read in one request.`
    );
  for (let t = 0; t < n.length; t++) {
    const r = n[t];
    if (!Number.isInteger(r) || r < -1)
      throw new b(
        `[web-tiff] format.channels[${t}] must be a channel index, or -1 for a padding lane; got ${JSON.stringify(r)}.`
      );
  }
  return n;
}
const Oe = 1;
function ve(n) {
  const t = ((n?.imageDescription ?? "").split(`
`)[1] ?? "").toLowerCase();
  return t.includes("macro") || t.includes("label");
}
function re(n, e, t) {
  return {
    min: n / (e + t),
    max: e - t > 0 ? n / (e - t) : 1 / 0
  };
}
function De(n, e, t, r, s = Oe) {
  const i = re(n, t, s), o = re(e, r, s);
  return i.min <= o.max && o.min <= i.max;
}
function se(n) {
  if (n.length < 2) return !1;
  for (let r = 1; r < n.length; r++)
    if (n[r].width >= n[r - 1].width || n[r].height >= n[r - 1].height) return !1;
  const { width: e, height: t } = n[0];
  return n.every((r, s) => s === 0 || De(e, t, r.width, r.height));
}
function U(n) {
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
function ze(n, e) {
  return e.width - n.width;
}
function ie(n) {
  const e = /* @__PURE__ */ new Set();
  return [...n].sort(ze).filter((t) => {
    const r = `${t.width}x${t.height}`;
    return e.has(r) ? !1 : (e.add(r), !0);
  });
}
const R = 32;
function He(n, e = {}) {
  const t = e.pyramid ?? "auto", r = e.planeIndex, s = [];
  if (e.prefer !== void 0 && s.push(
    I(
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
      warnings: s
    };
  const i = /* @__PURE__ */ new Map();
  for (const w of n) {
    const T = U(w);
    i.has(T) || i.set(T, []), i.get(T).push(w);
  }
  const o = ie(n), a = n.filter((w) => !ve(w)), l = ie(a);
  let c = o;
  l.length !== o.length && se(l) && (c = l);
  const h = se(c), u = c[0] ?? o[0];
  let f = i.get(U(u)) ?? [u];
  const d = n.some((w) => (w.subIFDs?.length ?? 0) > 0);
  let g;
  t === "ifd" ? g = h ? "ifd" : "single" : t === "subifd" ? (g = d ? "subifd" : "single", d || s.push(
    I("layout_subifd_none", "subifd requested but the file declares none")
  )) : g = h ? "ifd" : d ? "subifd" : "single";
  const p = r != null;
  let y = 0;
  return p ? (y = Math.min(Math.max(r, 0), f.length - 1), f.length > 1 && s.push(
    I(
      "layout_plane_pinned",
      `layout.planeIndex pinned plane ${y} of ${f.length}; the other planes are not read. Leave it unset to read them as channels.`,
      "info"
    )
  ), f = [f[y]]) : f.length > R && (s.push(
    I(
      "layout_plane_cap",
      `the file has ${f.length} same-size directories; only the first ${R} can be read as one stack and the rest are dropped.`
    )
  ), f = f.slice(0, R)), {
    strategy: g,
    planes: f,
    pinned: p,
    // Which plane was pinned, kept because an IFD pyramid OF planes has a group
    // at every level and the same plane has to be chosen from each of them. 0
    // when nothing was pinned, where it is unused.
    planeIndex: y,
    // The plane whose SubIFDs and tags describe the level set. Plane 0 of the
    // stack, not a substitute for it.
    chosenPlane: f[0],
    ifdLevels: c,
    warnings: s
  };
}
function je(n, e) {
  const t = [...e.warnings], r = e.planes.length > 1, s = (a, l) => ({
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
  let i;
  if (e.strategy === "ifd") {
    const a = /* @__PURE__ */ new Map();
    for (const l of n) {
      const c = U(l);
      a.has(c) || a.set(c, []), a.get(c).push(l);
    }
    i = e.ifdLevels.map((l) => {
      const c = a.get(U(l)) ?? [l], h = e.pinned ? [c[Math.min(e.planeIndex, c.length - 1)]] : c.slice(0, R);
      return s(h[0], h.map((u) => ({ dir: u.index, subifd: -1 })));
    });
  } else if (e.strategy === "subifd") {
    const a = e.chosenPlane, l = a.subIFDLevels ?? [];
    l.length || t.push(
      I(
        "subifd_levels_unreadable",
        "the file declares SubIFDs but none could be read; using the full-size directory only"
      )
    );
    const c = (u) => e.planes.map((f) => {
      const d = (f.subIFDLevels ?? [])[u];
      return !d || d.width !== l[u].width ? null : { dir: f.index, subifd: u };
    });
    i = [s(a, e.planes.map((u) => ({ dir: u.index, subifd: -1 })))];
    let h = 0;
    l.forEach((u, f) => {
      const d = c(f);
      if (d.some((g) => g === null)) {
        h++;
        return;
      }
      i.push(
        s(
          {
            ...u,
            index: a.index,
            imageDescription: a.imageDescription,
            subIFDs: []
          },
          d
        )
      );
    }), h > 0 && t.push(
      I(
        "subifd_levels_dropped",
        `${h} SubIFD level(s) were dropped: not every one of the ${e.planes.length} planes has a matching level there.`
      )
    );
  } else
    i = [
      s(e.chosenPlane, e.planes.map((a) => ({ dir: a.index, subifd: -1 })))
    ];
  if (r) {
    const a = e.planes.reduce(
      (l, c) => l + (c.samplesPerPixel || 1),
      0
    );
    t.push(
      I(
        "layout_stack",
        `${e.planes.length} same-size directories are read as a stack of ${a} channel(s). Set layout.planeIndex to read one plane instead.`,
        "info"
      )
    );
  }
  i.sort((a, l) => a.width - l.width);
  const o = i.reduce((a, l) => a.width >= l.width ? a : l).directory;
  return { levels: i, full: o, warnings: t };
}
const oe = {
  gpuTextureSet: ye,
  tiffRaster: be,
  rgba8: v,
  imageBitmap: v
}, ae = { auto: 0, image: 1, data: 2 }, B = Object.freeze({ auto: 0, nearest: 1, bilinear: 2, box: 3 }), Ge = new Set(Object.values(B));
function le(n, e) {
  return n == null ? B.auto : typeof n == "number" && Ge.has(n) ? n : typeof n == "string" && Object.hasOwn(B, n) ? B[n] : (z(
    new S({
      code: "resample_unknown",
      message: `[web-tiff] resample: ${JSON.stringify(n)} is not a filter; reading with "auto". Use one of ${Object.keys(B).join(", ")} (or 0 to 3).`,
      severity: "warn",
      file: e?.file ?? null,
      label: e?.label ?? null
    }),
    e
  ), B.auto);
}
function Ee(n) {
  if (n === null || typeof n != "object" || Object.isFrozen(n)) return n;
  for (const e of Object.keys(n)) Ee(n[e]);
  return Object.freeze(n);
}
const Ve = 1, Ke = 2, Ye = 4;
function ce(n = {}) {
  const e = n.gpu ?? {};
  let t = 0;
  return e.preferRGBA8 !== !1 && (t |= Ve), e.forceRGBA16F && (t |= Ke), n.image?.strictGray && (t |= Ye), t;
}
class Xe {
  #e;
  #t;
  #n;
  #s;
  #i;
  #o;
  #r;
  #l = null;
  #a = /* @__PURE__ */ new Set();
  constructor({ decoder: e, id: t, meta: r, options: s, diagnostics: i = [] }) {
    this.#e = e, this.#t = t, this.#n = r, this.#o = s, this.#r = { file: t, label: s.label ?? null };
    const o = He(r.directories, s.layout), a = je(r.directories, o);
    this.#s = a.levels, this.#i = [...i, ...a.warnings].map(
      (l) => new S({ ...l, file: t, label: s.label ?? null })
    ), this.layout = o.strategy;
  }
  get meta() {
    return this.#n;
  }
  get directories() {
    return this.#n.directories;
  }
  /** Ascending: index 0 is the smallest. This is the order viewers index by. */
  get levels() {
    return this.#s;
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
    return this.#i;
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
    return this.#l || (this.#l = Ee(this.#c())), this.#l;
  }
  #c() {
    const e = this.#s[this.#s.length - 1], t = e.directory, r = e.planes.map((l) => this.#n.directories[l.dir]), s = r.length > 1, i = s ? r.flatMap((l) => l.encoding.channels) : t.encoding.channels, o = s ? i.length : t.samplesPerPixel, a = Le(
      this.#n.directories[0]?.imageDescription,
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
      interpretationResolved: s ? "data" : t.interpretationAuto,
      // A copy, decorated. The metadata is the file's own account of itself and
      // must not be reachable through the descriptor; the copy is frozen with the
      // rest, so no caller can change what the next reader of it sees.
      encoding: {
        ...s ? { version: t.encoding.version } : t.encoding,
        channels: i.map(
          (l, c) => a?.[c] ? { ...l, name: a[c].name, color: a[c].color } : { ...l }
        )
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
  async readTile(e, t, r, s = {}) {
    const i = this.#s[e];
    if (!i) throw new RangeError(`no level ${e} (have ${this.#s.length})`);
    const o = i.scaleFactor, a = {
      dir: i.dir,
      subifd: i.subifd,
      // Every directory carrying a channel of this level. One request, not one per
      // plane: the tile data live at N offsets either way, so the bytes cost the
      // same, but a single call avoids N decoder round trips and an N-way merge
      // here.
      planes: i.planes,
      sx0: Math.round(t * i.tileWidth * o),
      sy0: Math.round(r * i.tileHeight * o),
      sx1: Math.round((t + 1) * i.tileWidth * o),
      sy1: Math.round((r + 1) * i.tileHeight * o),
      outWidth: i.tileWidth,
      outHeight: i.tileHeight,
      resample: le(s.resample ?? this.#o.resample, this.#r),
      output: oe[s.output ?? "rgba8"] ?? v,
      // A per-read override never passed through mergeFormat, so it is validated
      // here; the file-level default already was.
      channels: s.channels !== void 0 ? D(s.channels, this.#r) : this.#o.format?.channels ?? void 0,
      interpretation: ae[s.interpretation ?? this.#o.format?.interpretation ?? "auto"] ?? 0,
      packFlags: ce(this.#o.format),
      padAlpha: this.#o.format?.gpu?.padAlpha ?? 1
    };
    return this.#e.read(this.#t, a, { signal: s.signal });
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
    x0: s,
    y0: i,
    x1: o,
    y1: a,
    outWidth: l,
    outHeight: c,
    output: h = "tiffRaster",
    signal: u,
    channels: f,
    resample: d,
    interpretation: g
  }) {
    return this.#e.read(
      this.#t,
      {
        dir: e,
        subifd: t,
        planes: r,
        sx0: s,
        sy0: i,
        sx1: o,
        sy1: a,
        outWidth: l ?? o - s,
        outHeight: c ?? a - i,
        output: oe[h] ?? be,
        channels: D(f, this.#r),
        resample: le(d ?? this.#o.resample, this.#r),
        interpretation: ae[g ?? this.#o.format?.interpretation ?? "auto"] ?? 0,
        packFlags: ce(this.#o.format),
        padAlpha: this.#o.format?.gpu?.padAlpha ?? 1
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
    const t = [Be(e, this.#r)];
    typeof this.#e.onWarning == "function" && t.push(
      this.#e.onWarning((s) => {
        s.file === this.#t && e(s);
      })
    );
    const r = () => {
      for (const s of t) s();
    };
    return this.#a.add(r), () => {
      this.#a.delete(r), r();
    };
  }
  close() {
    for (const e of this.#a) e();
    this.#a.clear(), $e(this.#r), this.#e.close(this.#t);
  }
}
class Je {
  #e;
  constructor(e) {
    this.#e = e instanceof Uint8Array ? e : new Uint8Array(e);
  }
  async getSize() {
    return this.#e.length;
  }
  async read(e, t) {
    const r = Math.min(e, this.#e.length), s = Math.min(e + t, this.#e.length);
    return this.#e.subarray(r, s);
  }
}
class Ze {
  #e;
  constructor(e) {
    this.#e = e;
  }
  async getSize() {
    return this.#e.size;
  }
  async read(e, t, r) {
    if (r?.aborted) throw new DOMException("aborted", "AbortError");
    const s = Math.min(e + t, this.#e.size);
    if (s <= e) return new Uint8Array(0);
    const i = await this.#e.slice(e, s).arrayBuffer();
    return new Uint8Array(i);
  }
}
async function Qe(n, e = {}) {
  if (n == null) throw new TypeError("openTiff needs a source");
  if (typeof n == "string" || n instanceof URL) {
    const { HttpSource: t } = await Promise.resolve().then(() => gt);
    return new t(n, e);
  }
  if (typeof Blob < "u" && n instanceof Blob) return new Ze(n);
  if (n instanceof Uint8Array || n instanceof ArrayBuffer)
    return new Je(n);
  if (typeof n.getSize == "function" && typeof n.read == "function")
    return n;
  throw new TypeError(
    "openTiff needs a url, a Blob, a File, bytes, or an object with getSize() and read()"
  );
}
const qe = Se(
  new URL(
    "./",
    import.meta.url
  ).href
);
function Se(n) {
  return n.endsWith("/") ? n : `${n}/`;
}
function Te(n, e) {
  const t = e ? Se(String(e)) : qe;
  return new URL(`webtiff-${n}.mjs`, t).href;
}
function et() {
  return typeof SharedArrayBuffer == "function" && globalThis.crossOriginIsolated === !0 && typeof Atomics?.waitAsync == "function";
}
function ke(n = {}) {
  return n.threads === !0 && et() ? "mt" : "st";
}
let C = null, E = null;
async function tt(n) {
  if (C && !n.wasmBaseUrl) return C;
  const e = ke(n), t = Te(e, n.wasmBaseUrl), { default: r } = await import(
    /* @vite-ignore */
    t
  ), s = await r(), i = new Ne(s, { cacheBudget: n.cacheBudget });
  return n.wasmBaseUrl || (C = i), i;
}
function nt(n, e) {
  return e.fetch ? !1 : typeof n == "string" || n instanceof URL || typeof Blob < "u" && n instanceof Blob || n instanceof Uint8Array || n instanceof ArrayBuffer;
}
async function rt(n, e) {
  if (e.decoder) return { decoder: e.decoder, viaWorker: !1 };
  if (e.pool) return { decoder: e.pool, viaWorker: !0 };
  if (e.workers !== !1 && nt(n, e) && typeof Worker < "u") {
    if (!E) {
      const { createDecoderPool: t } = await Promise.resolve().then(() => St);
      E = await t(e);
    }
    if (E) return { decoder: E, viaWorker: !0 };
  }
  return { decoder: await tt(e), viaWorker: !1 };
}
async function kt(n) {
  return E ? E.recycleIdle(n) : 0;
}
async function Pt() {
  return E ? E.stats() : [];
}
function st(n, e) {
  return n ? {
    ...F,
    ...n,
    channels: D(n.channels, e),
    gpu: { ...F.gpu, ...n.gpu },
    image: { ...F.image, ...n.image }
  } : F;
}
async function it(n, e = {}) {
  const t = e.label ?? ot(n), r = [], s = { file: null, label: t, report: (f) => r.push(f) }, i = st(e.format, s), { decoder: o, viaWorker: a } = await rt(n, e), l = a ? n : await Qe(n, e), { id: c, meta: h } = await o.open(l, {
    blockSize: e.blockSize,
    cacheBytes: e.cacheBytes,
    signal: e.signal,
    label: t,
    headers: e.headers,
    credentials: e.credentials,
    captureErrorBody: e.captureErrorBody,
    allowFullDownload: e.allowFullDownload
  });
  let u;
  try {
    u = new Xe({
      decoder: o,
      id: c,
      meta: h,
      options: { ...e, label: t, format: i },
      diagnostics: r
    });
  } catch (f) {
    throw o.close(c), f;
  }
  return e.onWarning && (u.onWarning(e.onWarning), o.flushWarnings?.()), u;
}
function ot(n) {
  if (typeof n == "string" || n instanceof URL)
    try {
      const e = new URL(String(n), "http://localhost/").pathname;
      return decodeURIComponent(e.split("/").filter(Boolean).pop() ?? "") || String(n);
    } catch {
      return String(n);
    }
  return typeof n?.name == "string" && n.name ? n.name : null;
}
const at = 1, k = {
  WhiteIsZero: 0,
  BlackIsZero: 1,
  RGB: 2,
  Palette: 3,
  TransparencyMask: 4,
  CMYK: 5,
  YCbCr: 6,
  CIELab: 8
}, _ = {
  UINT: 1,
  INT: 2,
  FLOAT: 3,
  UNDEFINED: 4,
  COMPLEX_INT: 5,
  COMPLEX_FLOAT: 6
};
function N(n, e, t) {
  if (n == null) return t;
  if (Array.isArray(n) || ArrayBuffer.isView(n)) {
    if (n.length === 0) return t;
    const r = e < n.length ? n[e] : n[0];
    return r ?? t;
  }
  return n;
}
function It(n) {
  const e = n || {}, t = (r) => r == null ? null : Array.isArray(r) ? r.length ? r : null : ArrayBuffer.isView(r) ? r.length ? Array.from(r) : null : [r];
  return {
    sMinSampleValue: t(e.SMinSampleValue),
    sMaxSampleValue: t(e.SMaxSampleValue)
  };
}
function L(n, e, t, r) {
  const s = N(n.sMinSampleValue, e, null), i = N(n.sMaxSampleValue, e, null);
  if (s === null || i === null) return null;
  const o = Number(s), a = Number(i);
  return !Number.isFinite(o) || !Number.isFinite(a) || a <= o || t !== null && (o < t || a > r) ? null : { min: o, max: a };
}
function he(n, e) {
  return e ? [-Math.pow(2, n - 1), Math.pow(2, n - 1) - 1] : [0, Math.pow(2, n) - 1];
}
function Bt(n) {
  const e = n || {}, t = e.bitsPerSample, r = e.sampleFormat;
  let s = e.samplesPerPixel;
  s > 0 || (s = Array.isArray(t) || ArrayBuffer.isView(t) ? t.length : 1), s = Math.max(1, s | 0);
  const i = [];
  for (let o = 0; o < s; o++) {
    const a = N(t, o, 8) || 8, l = N(r, o, _.UINT) || _.UINT;
    let c, h = 0, u = !1;
    switch (l) {
      case _.UINT: {
        const f = L(e, o, ...he(a, !1));
        f ? (c = f.max - f.min, h = f.min) : c = Math.pow(2, a) - 1;
        break;
      }
      case _.INT: {
        const f = L(e, o, ...he(a, !0));
        f ? (c = f.max - f.min, h = f.min) : (c = Math.pow(2, a - 1) - 1, u = !0);
        break;
      }
      case _.FLOAT: {
        const f = L(e, o, null, null);
        f ? (c = f.max - f.min, h = f.min) : (c = 1, u = !0);
        break;
      }
      default:
        throw new Error(
          `[web-tiff] Unsupported SampleFormat ${l} on channel ${o}; only 1 (unsigned int), 2 (signed int) and 3 (float) are supported.`
        );
    }
    c > 0 || (c = 1), i.push({ scale: c, offset: h, signed: u, bits: a, sampleFormat: l });
  }
  return { version: at, channels: i };
}
const fe = Object.freeze({
  scale: 1,
  offset: 0,
  signed: !1,
  bits: 8,
  sampleFormat: _.UINT
});
function lt(n, e, t) {
  const r = n && n.channels || [], s = r[e];
  return s ?? (r.length === 0 || z(
    new S({
      code: `encoding_channel_${e}_of_${r.length}`,
      message: `[web-tiff] Channel ${e} has no entry in this read's encoding table, which has ${r.length}; an identity transform was used. For a stacked read that count is every plane's channels combined, not one directory's SamplesPerPixel.`,
      file: t?.file ?? null,
      label: t?.label ?? null
    }),
    t
  ), fe);
}
function ct(n, e) {
  if (n == null) return 0;
  const t = Number(n);
  return Number.isNaN(t) ? 0 : (t - e.offset) / e.scale;
}
function $t(n, e) {
  const t = ct(n, e);
  return t <= 0 ? 0 : t >= 1 ? 255 : Math.round(t * 255);
}
function ht(n) {
  return n.bits === 8 && (n.sampleFormat === _.UINT || n.sampleFormat === _.INT);
}
function Mt(n) {
  return n.bits === 8 && n.sampleFormat === _.UINT && n.scale === 255 && n.offset === 0;
}
function Wt(n, e, t) {
  const r = n || {}, s = r.photometricInterpretation, i = r.encoding;
  if (s === k.Palette && r.hasColorMap) return "image";
  const o = r.samplesPerPixel || i && i.channels.length || 1;
  return (s === k.RGB || s === k.YCbCr || s === k.CMYK || s === k.CIELab || (s === k.BlackIsZero || s === k.WhiteIsZero) && o === 1) && (Array.isArray(e) && e.length ? e.filter((h) => h != null && h >= 0) : i.channels.map((h, u) => u)).every(
    (h) => ht(lt(i, h, t))
  ) ? "image" : "data";
}
const Ft = "0.2.0", ue = /\.(tiff?|qptiff|btf|svs|ndpi|scn)(\?|#|$)/i;
function ft(n, e = {}) {
  let t = 0;
  class r extends n.TileSource {
    constructor(i, o = {}) {
      const a = typeof i == "object" && i !== null ? { ...i } : {}, l = typeof i == "string" ? i : a.url ?? i;
      super(typeof l == "string" ? l : `webtiff://${t}`), this._instance = t++, this._options = { ...e, ...a, ...o }, this._file = null, this.ready = !1;
      let c, h;
      this.promises = {
        ready: {
          promise: new Promise((u, f) => {
            c = u, h = f;
          })
        }
      }, this.promises.ready.resolve = c, this.promises.ready.reject = h, this.promises.ready.promise.catch(() => {
      }), this.#e(l);
    }
    async #e(i) {
      try {
        const o = await it(i, this._options);
        this._file = o;
        const a = o.levels, l = a[a.length - 1];
        this.width = l.width, this.height = l.height, this.aspectRatio = this.width / this.height, this.dimensions = new n.Point(this.width, this.height), this.tileOverlap = 0, this.minLevel = 0, this.maxLevel = a.length - 1, this.levels = a, this.tileWidth = a[0].tileWidth, this.tileHeight = a[0].tileHeight, this.ready = !0, this._ready = !0, this.promises.ready.resolve(this), this.raiseEvent("ready", { tileSource: this });
      } catch (o) {
        this.promises.ready.reject(o), this.raiseEvent("open-failed", { message: o.message, source: i });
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
    supports(i, o) {
      if (i?.type && /^(web|geo)?tiff$/i.test(i.type) || typeof i == "string" && ue.test(i) || typeof o == "string" && ue.test(o)) return !0;
      const a = i instanceof ArrayBuffer ? new Uint8Array(i) : ArrayBuffer.isView(i) ? new Uint8Array(i.buffer, i.byteOffset, i.byteLength) : null;
      if (a && a.length >= 4) {
        const l = a[0] === 73 && a[1] === 73, c = a[0] === 77 && a[1] === 77;
        if (l || c) {
          const h = l ? a[2] | a[3] << 8 : a[2] << 8 | a[3];
          return h === 42 || h === 43;
        }
      }
      return !1;
    }
    configure(i, o) {
      return typeof i == "string" ? { url: i } : { ...i, url: i.url ?? o };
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
    _decoderLevel(i) {
      return this.levels.length - 1 - (this.maxLevel - i);
    }
    getTileWidth(i) {
      return this.levels?.[this._decoderLevel(i)]?.tileWidth;
    }
    getTileHeight(i) {
      return this.levels?.[this._decoderLevel(i)]?.tileHeight;
    }
    getLevelScale(i) {
      const o = this.levels, a = this._decoderLevel(i);
      return o?.[a] ? o[a].width / o[o.length - 1].width : NaN;
    }
    /**
     * Per-instance so two sources over one file keep separate cache entries.
     *
     * Deliberately keyed by the OSD level, not the decoder level: an inserted
     * level and the level it displaced are different pictures and must not share
     * a cache entry.
     */
    getTileHashKey(i, o, a) {
      return `webtiff${this._instance}_${i}_${o}_${a}`;
    }
    /** Never fetched; it is only the identity string for the download request. */
    getTileUrl(i, o, a) {
      return `${i}/${o}_${a}`;
    }
    downloadTileStart(i) {
      const o = new AbortController();
      i.userData.abortController = o;
      const a = i.tile;
      this._file.readTile(this._decoderLevel(a.level), a.x, a.y, {
        output: "rgba8",
        signal: o.signal
      }).then(async ({ header: l, packs: c }) => {
        const h = new ImageData(
          new Uint8ClampedArray(c[0].data.buffer),
          l.width,
          l.height
        ), u = await createImageBitmap(h);
        i.finish(u, `${i.src}`, "imageBitmap");
      }).catch((l) => {
        l?.name !== "AbortError" && i.fail(l.message, l);
      });
    }
    downloadTileAbort(i) {
      i.userData.abortController?.abort();
    }
    destroy() {
      this._file?.close(), this._file = null;
    }
  }
  return r;
}
function Rt(n, e = {}) {
  if (!n?.TileSource)
    throw new TypeError("enableWebTiff needs the OpenSeadragon namespace");
  const t = n.version?.major ?? 0;
  if (t && t < 6)
    throw new Error(
      `web-tiff needs OpenSeadragon 6 or newer (found ${n.version.versionStr}). Use the geotiff-tilesource package for OpenSeadragon 4 and 5.`
    );
  if (n.WebTiffTileSource) return n.WebTiffTileSource;
  const r = ft(n, e);
  return n.WebTiffTileSource = r, r;
}
const ut = /* @__PURE__ */ new Set([408, 429, 500, 502, 503, 504]);
class dt {
  #e;
  #t;
  #n;
  #s;
  #i;
  #o;
  #r = null;
  #l = null;
  // set when the server ignored Range and sent everything
  #a = /* @__PURE__ */ new Map();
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
    credentials: s,
    captureErrorBody: i = !1,
    allowFullDownload: o = !1
  } = {}) {
    this.#e = String(e), this.#t = t ?? globalThis.fetch.bind(globalThis), this.#n = r ?? {}, this.#s = s, this.#i = i, this.#o = typeof o == "number" && o > 0 ? o : 0;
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
    return new $(
      `[web-tiff] ${this.#e} ignored the Range header and answered 200 with the whole file${t}. web-tiff reads files in ranges and will not hold a whole slide in memory; enable byte ranges on the server, or pass \`allowFullDownload: <max bytes>\` for a small file.`,
      { status: 200, statusText: e.statusText, url: this.#e, range: { start: 0, end: 65536 } }
    );
  }
  /** Read a body, giving up as soon as it passes `limit` bytes. */
  async #f(e, t) {
    if (!e.body?.getReader) {
      const l = new Uint8Array(await e.arrayBuffer());
      if (l.length > t) throw this.#c(e, ` (${l.length} bytes)`);
      return l;
    }
    const r = e.body.getReader(), s = [];
    let i = 0;
    for (; ; ) {
      const { done: l, value: c } = await r.read();
      if (l) break;
      if (i += c.length, i > t)
        throw await r.cancel().catch(() => {
        }), this.#c(e, ` (more than the ${t} bytes allowed)`);
      s.push(c);
    }
    const o = new Uint8Array(i);
    let a = 0;
    for (const l of s)
      o.set(l, a), a += l.length;
    return o;
  }
  get url() {
    return this.#e;
  }
  async #u(e, t) {
    const r = { ...this.#n };
    e && (r.Range = `bytes=${e.start}-${e.end - 1}`);
    let s;
    try {
      s = await this.#t(this.#e, {
        headers: r,
        signal: t,
        credentials: this.#s
      });
    } catch (i) {
      throw i?.name === "AbortError" ? i : new $(`[web-tiff] cannot reach ${this.#e}: ${i.message}`, {
        url: this.#e,
        range: e,
        cause: i
      });
    }
    if (!s.ok) {
      let i = null;
      if (this.#i)
        try {
          const o = await s.clone().text();
          i = o.replace(/\s+/g, " ").slice(0, 200), o.length > 200 && (i += "...");
        } catch {
        }
      throw new $(
        `[web-tiff] HTTP ${s.status} for ${this.#e}${i ? `: ${i}` : ""}`,
        {
          status: s.status,
          statusText: s.statusText,
          url: this.#e,
          range: e,
          body: i
        }
      );
    }
    return s;
  }
  async #d(e, t) {
    try {
      return await this.#u(e, t);
    } catch (r) {
      if (r?.name === "AbortError" || !(r.status == null || ut.has(r.status))) throw r;
      return await new Promise((i) => setTimeout(i, 250)), this.#u(e, t);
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
    if (this.#r != null) return this.#r;
    const t = await this.#d({ start: 0, end: 65536 }, e);
    if (t.status === 200) {
      const i = this.#o, o = Number(t.headers.get("Content-Length")), a = t.headers.has("Content-Length") && Number.isFinite(o);
      if (!i)
        throw this.#c(t, a ? ` (${o} bytes)` : "");
      if (a && o > i)
        throw this.#c(
          t,
          ` (${o} bytes, more than the ${i} allowed)`
        );
      const l = await this.#f(t, i);
      return this.#l = l, this.#r = l.length, this.#r;
    }
    const r = t.headers.get("Content-Range"), s = r ? Number(r.split("/")[1]) : NaN;
    if (!Number.isFinite(s))
      throw new $(
        `[web-tiff] ${this.#e} answered a range request without a usable Content-Range; the server must support byte ranges`,
        { status: t.status, url: this.#e }
      );
    return this.#r = s, this.#h = new Uint8Array(await t.arrayBuffer()), s;
  }
  #h = null;
  async read(e, t, r) {
    this.#r == null && await this.getSize(r);
    const s = Math.min(e, this.#r), i = Math.min(e + t, this.#r);
    if (i <= s) return new Uint8Array(0);
    if (this.#l) return this.#l.subarray(s, i);
    if (this.#h && i <= this.#h.length)
      return this.#h.subarray(s, i);
    if (r?.aborted) throw new DOMException("aborted", "AbortError");
    const o = `${s}-${i}`;
    let a = this.#a.get(o);
    return (!a || a.controller.signal.aborted) && (a = this.#g(o, s, i)), this.#w(a, r);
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
    const s = new AbortController(), i = { controller: s, waiters: 0, promise: null };
    return i.promise = this.#d({ start: t, end: r }, s.signal).then(async (o) => new Uint8Array(await o.arrayBuffer())).finally(() => {
      this.#a.get(e) === i && this.#a.delete(e);
    }), i.promise.catch(() => {
    }), this.#a.set(e, i), i;
  }
  /** Wait on a shared request, leaving it early if this caller's signal fires. */
  #w(e, t) {
    return e.waiters++, t ? new Promise((r, s) => {
      let i = !1;
      const o = () => i ? !1 : (i = !0, e.waiters--, t.removeEventListener("abort", a), !0), a = () => {
        o() && (e.waiters === 0 && e.controller.abort(), s(new DOMException("aborted", "AbortError")));
      };
      t.addEventListener("abort", a, { once: !0 }), e.promise.then(
        (l) => {
          o() && r(l);
        },
        (l) => {
          o() && s(l);
        }
      );
    }) : e.promise.finally(() => {
      e.waiters--;
    });
  }
}
const gt = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.defineProperty({
  __proto__: null,
  HttpSource: dt
}, Symbol.toStringTag, { value: "Module" })), P = {
  INIT: "init",
  OPEN: "open",
  READ: "read",
  CLOSE: "close",
  ABORT: "abort",
  STATS: "stats"
}, de = {
  READY: "ready",
  WARN: "warn"
};
function pt(n, e = {}) {
  if (typeof n == "string" || n instanceof URL)
    return {
      descriptor: {
        kind: "url",
        url: String(n),
        headers: e.headers,
        credentials: e.credentials,
        captureErrorBody: e.captureErrorBody,
        allowFullDownload: e.allowFullDownload
      },
      transfer: []
    };
  if (typeof Blob < "u" && n instanceof Blob)
    return { descriptor: { kind: "blob", blob: n }, transfer: [] };
  if (n instanceof Uint8Array)
    return {
      descriptor: { kind: "bytes", bytes: n },
      transfer: [n.buffer]
    };
  if (n instanceof ArrayBuffer)
    return {
      descriptor: { kind: "bytes", bytes: new Uint8Array(n) },
      transfer: [n]
    };
  throw new TypeError(
    "a worker source must be a Blob, a File, or bytes; custom sources only work with an in-process decoder"
  );
}
const wt = "./decode.worker.mjs";
function mt() {
  const n = new URL(wt, import.meta.url);
  return new Worker(n, { type: "module" });
}
function yt() {
  const n = globalThis.navigator?.hardwareConcurrency ?? 4;
  return Math.min(4, Math.max(1, Math.ceil(n / 2)));
}
const bt = 32;
function _t({ name: n, message: e, status: t, url: r, code: s }) {
  return n === "WebTiffHttpError" ? new $(e, { status: t, url: r }) : n === "WebTiffUnsupportedError" ? new me(e, { code: s }) : n === "AbortError" ? new DOMException(e, "AbortError") : new m(e, { code: s });
}
class At {
  #e;
  #t = /* @__PURE__ */ new Map();
  #n = 1;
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
  constructor(e) {
    this.#e = e, this.ready = new Promise((t) => {
      const r = (s) => {
        s.data?.kind === de.READY && (e.removeEventListener("message", r), t());
      };
      e.addEventListener("message", r);
    }), e.addEventListener("message", (t) => {
      const r = t.data;
      if (r?.kind === de.WARN) {
        this.onWarning?.(r);
        return;
      }
      if (r?.kind) return;
      const s = this.#t.get(r.id);
      s && (this.#s(r.id, s), r.ok ? s.resolve(r.result) : s.reject(_t(r.error)));
    }), e.addEventListener("error", (t) => {
      const r = new m(t.message ?? "decode worker failed");
      for (const [s, i] of [...this.#t])
        this.#s(s, i), i.reject(r);
    });
  }
  /** Forget a request: it is answered, failed or abandoned. */
  #s(e, t) {
    this.#t.delete(e), this.inFlight--, t.detach?.();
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
  send(e, t = [], { signal: r } = {}) {
    if (r?.aborted)
      return Promise.reject(new DOMException("aborted", "AbortError"));
    const s = this.#n++;
    return this.inFlight++, new Promise((i, o) => {
      const a = { resolve: i, reject: o };
      if (r) {
        const l = () => {
          this.#t.get(s) === a && (this.#s(s, a), this.#e.postMessage({ op: P.ABORT, target: s }), o(new DOMException("aborted", "AbortError")));
        };
        r.addEventListener("abort", l, { once: !0 }), a.detach = () => r.removeEventListener("abort", l);
      }
      this.#t.set(s, a), this.#e.postMessage({ ...e, id: s }, t);
    });
  }
  terminate() {
    this.#e.terminate();
  }
}
class Pe {
  #e = [];
  #t = /* @__PURE__ */ new Map();
  /** `${workerIndex}:${remoteId}` -> the caller's file id. */
  #n = /* @__PURE__ */ new Map();
  /** Warnings that arrived before that mapping existed, by the same key. */
  #s = /* @__PURE__ */ new Map();
  /** Mapped, waiting for a subscriber. Released by flushWarnings. */
  #i = [];
  #o = 1;
  #r = /* @__PURE__ */ new Set();
  /** How to make a replacement worker; set by createDecoderPool. */
  #l = null;
  constructor(e, { spawn: t = null } = {}) {
    this.#e = e, this.#l = t;
    for (const r of e) r.onWarning = (s) => this.#a(r, s);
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
    return this.#r.add(e), () => this.#r.delete(e);
  }
  /** Retranslate a worker-local file id into the one the caller was given. */
  #a(e, t) {
    const r = `${this.#e.indexOf(e)}:${t.file}`;
    if (!this.#n.has(r)) {
      const s = this.#s.get(r) ?? [];
      s.length < bt && s.push(t), this.#s.set(r, s);
      return;
    }
    this.#c(new S({ ...t, file: this.#n.get(r) }));
  }
  #c(e) {
    for (const t of this.#r) t(e);
  }
  /**
   * Deliver what was raised while opening.
   *
   * The mirror of Decoder.flushWarnings, and called the same way: a caller
   * subscribes once it has the file id, and this hands over what could not be
   * delivered before that existed.
   */
  flushWarnings() {
    const e = this.#i;
    this.#i = [];
    for (const t of e) this.#c(t);
  }
  /**
   * Where a new file goes: the worker holding the fewest files, then the least
   * busy. A file stays on the worker that opened it, so spreading files is what
   * spreads both the decode load and the heap growth; a worker left with none
   * can then be recycled.
   */
  #f() {
    let e = null;
    for (const t of this.#e)
      t.retiring || (!e || t.files < e.files || t.files === e.files && t.inFlight < e.inFlight) && (e = t);
    return e ?? this.#e[0];
  }
  async open(e, t = {}) {
    const { signal: r, ...s } = t;
    if (r?.aborted) throw new DOMException("aborted", "AbortError");
    const { descriptor: i, transfer: o } = pt(e, s), a = this.#f();
    a.files++;
    let l;
    try {
      l = await a.send({ op: P.OPEN, src: i, options: s }, o);
    } catch (g) {
      throw a.files--, g;
    }
    const { id: c, meta: h } = l, u = this.#o++, f = `${this.#e.indexOf(a)}:${c}`;
    if (this.#t.set(u, { worker: a, remoteId: c }), this.#n.set(f, u), r?.aborted)
      throw this.close(u), new DOMException("aborted", "AbortError");
    const d = this.#s.get(f);
    if (d) {
      this.#s.delete(f);
      for (const g of d) this.#i.push(new S({ ...g, file: u }));
    }
    return { id: u, meta: h };
  }
  async read(e, t, { signal: r } = {}) {
    const s = this.#t.get(e);
    if (!s) throw new m(`unknown file ${e}`);
    return s.worker.send({ op: P.READ, file: s.remoteId, req: t }, [], { signal: r });
  }
  close(e) {
    const t = this.#t.get(e);
    if (!t) return;
    const { worker: r } = t;
    r.files = Math.max(0, r.files - 1), r.send({ op: P.CLOSE, file: t.remoteId }).then((i) => {
      i?.heapBytes && (r.heapBytes = i.heapBytes);
    }).catch(() => {
    }), this.#t.delete(e);
    const s = `${this.#e.indexOf(t.worker)}:${t.remoteId}`;
    this.#n.delete(s), this.#s.delete(s), this.#i = this.#i.filter((i) => i.file !== e);
  }
  /**
   * What each worker holds: its open files, their block-cache bytes, and its heap.
   *
   * @returns {Promise<Array<{files: number, cacheBytes: number, heapBytes: number}>>}
   */
  async stats() {
    return Promise.all(
      this.#e.map(async (e) => {
        const t = await e.send({ op: P.STATS });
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
    if (!this.#l) return 0;
    let t = 0;
    return await Promise.all(
      this.#e.map(async (r, s) => {
        if (r.files > 0 || r.retiring) return;
        try {
          const o = await r.send({ op: P.STATS });
          r.heapBytes = o.heapBytes;
        } catch {
        }
        if (r.files > 0 || r.inFlight > 0 || r.retiring || r.heapBytes < e) return;
        r.retiring = !0;
        let i;
        try {
          i = await this.#l();
        } catch {
          r.retiring = !1;
          return;
        }
        i.onWarning = (o) => this.#a(i, o), this.#e[s] = i, r.terminate(), t++;
      })
    ), t;
  }
  terminate() {
    for (const e of this.#e) e.terminate();
    this.#e = [], this.#t.clear(), this.#n.clear(), this.#s.clear(), this.#i = [], this.#r.clear();
  }
}
async function Et(n = {}) {
  if (typeof Worker > "u") return null;
  const e = ke(n), t = Te(e, n.wasmBaseUrl), r = n.size ?? yt(), s = n.createWorker ?? (n.workerUrl ? () => new Worker(n.workerUrl, { type: "module" }) : mt), i = n.cacheBudget > 0 ? Math.floor(n.cacheBudget / r) : 0, o = async () => {
    const c = new At(s());
    try {
      await c.ready, await c.send({ op: P.INIT, wasmUrl: t, cacheBudget: i });
    } catch (h) {
      throw c.terminate(), h;
    }
    return c;
  }, a = await Promise.all(Array.from({ length: r }, o)), l = new Pe(a, { spawn: o });
  return n.onWarning && l.onWarning(n.onWarning), l;
}
const St = /* @__PURE__ */ Object.freeze(/* @__PURE__ */ Object.defineProperty({
  __proto__: null,
  DecoderPool: Pe,
  createDecoderPool: Et
}, Symbol.toStringTag, { value: "Module" }));
export {
  Ze as BlobSource,
  Je as BytesSource,
  Ue as DEFAULT_CACHE_BYTES,
  Ne as Decoder,
  S as Diagnostic,
  ee as MAX_CHANNELS,
  R as MAX_PLANES,
  k as PHOTOMETRIC,
  B as RESAMPLE,
  at as SAMPLE_ENCODING_VERSION,
  _ as SAMPLE_FORMAT,
  Xe as TiffFile,
  Ft as VERSION,
  Me as WebTiffAbortError,
  m as WebTiffDecodeError,
  b as WebTiffError,
  $ as WebTiffHttpError,
  me as WebTiffUnsupportedError,
  je as buildLevels,
  lt as channelEncodingAt,
  F as defaultFormat,
  Rt as enableWebTiff,
  Wt as inferInterpretation,
  ve as isCompanionPage,
  ht as isDisplayReadyChannel,
  Mt as isIdentityChannel,
  se as looksLikeIFDPyramid,
  ft as makeTileSource,
  D as normalizeChannels,
  Le as omeChannelsForPlanes,
  xe as omeColorToHex,
  Be as onDiagnostic,
  it as openTiff,
  Tt as parseOmeChannels,
  U as planeKey,
  It as readSampleRangeTags,
  kt as recycleIdleWorkers,
  He as resolveLayout,
  Bt as resolveSampleEncoding,
  $t as sampleToByte,
  ct as sampleToUnit,
  ke as selectBuild,
  Qe as toSource,
  Pt as workerStats
};
