/**
 * Cross-layer tile batching over WSI-Service `/v3/files`.
 *
 * Each overlay is its own TiledImage, so N overlays cost N tile requests per
 * position. OSD's ImageLoader hands jobs of `batchCompatible` sources to
 * `downloadTileBatchStart`; the source issues them as one
 * `/files/batch/?paths=…&levels=…&xs=…&ys=…`, answered by a ZIP `t1…tN` in
 * request order (`tN.err` for a failed entry).
 */
import { test, expect } from "@xopat/test-harness";

globalThis.window = globalThis.window ?? globalThis;
const OSD = globalThis.window.OpenSeadragon = globalThis.window.OpenSeadragon ?? {};
if (typeof OSD.TileSource !== "function") {
    OSD.TileSource = class TileSource {};
    OSD.TileSource.prototype.downloadTileStart = function () {};
}
globalThis.OpenSeadragon = OSD;

await import("../../tile-source.js");
const WSI = OSD.RationaiStandaloneV3TileSource;

const CLIENT = { fetchRaw() {} };
const TILES = "/wsi-service/v3/slides";

/** An instance without running the constructor (it needs a DOM and options). */
function wsiSource(fileId, state = {}) {
    const s = Object.assign(Object.create(WSI.prototype), {
        tilesUrl: TILES, fileId, maxLevel: 5, _qArgs: "", _dataFormat: "rasterBlob", ...state,
    });
    s.resolveHttpClient = () => state.client ?? CLIENT;
    s.singles = [];
    s.downloadTileStart = (job) => s.singles.push(job);
    return s;
}

function job(source, level, x, y) {
    const j = {
        source, src: source.getUrl(level, x, y), userData: {},
        settled: [], finish(...a) { j.settled.push(["finish", ...a]); }, fail(...a) { j.settled.push(["fail", ...a]); },
    };
    return j;
}

/** unzipit stand-in: entries named as WSI-Service names them. */
function zipOf(parts) {
    return parts.map(([name, body]) => ({
        name,
        blob: async (type) => new Blob(body ? [body] : [], { type }),
        text: async () => String(body ?? ""),
    }));
}

function installZip(parts) {
    window.unzipit = { unzipRaw: async () => ({ entries: zipOf(parts) }) };
}

const flush = () => new Promise(r => setTimeout(r, 0));

test("sources on one service and client batch; other services or clients do not", () => {
    const a = wsiSource("a"), b = wsiSource("b");
    expect(a.batchEnabled()).toBe(true);
    expect(a.batchCompatible(b)).toBe(true);
    expect(a.batchCompatible(wsiSource("c", { tilesUrl: "/other/v3/slides" }))).toBe(false);
    expect(a.batchCompatible(wsiSource("c", { client: { fetchRaw() {} } }))).toBe(false);
    expect(wsiSource("v", { _isVector: true }).batchEnabled()).toBe(false);
    expect(wsiSource("m", { multifetch: true }).batchEnabled()).toBe(false);
});

test("tiles of any layer, level and position go out as one /files/batch request, in order", async () => {
    const a = wsiSource("data/a.mrxs"), b = wsiSource("mflow/b.tiff"), c = wsiSource("mflow/c.tiff");
    const urls = [];
    a._fetch = async (url) => { urls.push(url); return { blob: async () => new Blob(["zip"]) }; };
    installZip([["t1.jpeg", "A"], ["t2.err", "boom"], ["t3.png", "C"]]);

    const ja = job(a, 3, 1, 2), jb = job(b, 3, 1, 2), jc = job(c, 5, 4, 4);
    await a.downloadTileBatchStart({ jobs: [ja, jb, jc], timeout: 1000 });

    const e = encodeURIComponent;
    expect(urls).toEqual([`/wsi-service/v3/files/batch/?paths=${e("data/a.mrxs")},${e("mflow/b.tiff")},${e("mflow/c.tiff")}&levels=2,2,0&xs=1,1,4&ys=2,2,4`]);
    expect(ja.settled[0][0]).toBe("finish");
    expect(ja.settled[0][1].type).toBe("image/jpeg");
    expect(ja.settled[0][3]).toBe("rasterBlob");
    expect(jb.settled[0][0]).toBe("fail");
    expect(jc.settled[0][1].type).toBe("image/png");
});

test("a different query or a lone tile takes the single path", async () => {
    const a = wsiSource("a"), b = wsiSource("b", { _qArgs: "&image_format=png" });
    expect(a.batchCompatible(b)).toBe(false);
    const ja = job(a, 1, 0, 0), jb = job(b, 1, 0, 0);
    await a.downloadTileBatchStart({ jobs: [ja, jb], timeout: 1000 });
    expect(a.singles).toEqual([ja]);
    expect(b.singles).toEqual([jb]);
});

test("a missing entry fails that tile; a failed request falls back to single requests", async () => {
    const a = wsiSource("a"), b = wsiSource("b");
    a._fetch = async () => ({ blob: async () => new Blob(["zip"]) });
    installZip([["t1.png", "A"]]);
    const ja = job(a, 1, 0, 0), jb = job(b, 1, 0, 0);
    await a.downloadTileBatchStart({ jobs: [ja, jb], timeout: 1000 });
    expect(ja.settled[0][0]).toBe("finish");
    expect(jb.settled[0][0]).toBe("fail");

    const c = wsiSource("c"), d = wsiSource("d");
    c._fetch = async () => { throw Object.assign(new Error("HTTP 500"), { statusCode: 500 }); };
    const jc = job(c, 1, 0, 0), jd = job(d, 1, 0, 0);
    await c.downloadTileBatchStart({ jobs: [jc, jd], timeout: 1000 });
    expect(c.singles).toEqual([jc]);
    expect(d.singles).toEqual([jd]);
    expect(c.batchEnabled()).toBe(true);
});

test("a service without /files stops batching after the first 404", async () => {
    const tilesUrl = "/no-files/v3/slides";
    const a = wsiSource("a", { tilesUrl }), b = wsiSource("b", { tilesUrl });
    a._fetch = async () => { throw Object.assign(new Error("HTTP 404"), { statusCode: 404 }); };
    const ja = job(a, 1, 0, 0), jb = job(b, 1, 0, 0);
    await a.downloadTileBatchStart({ jobs: [ja, jb], timeout: 1000 });
    expect(a.singles).toEqual([ja]);
    expect(b.singles).toEqual([jb]);
    expect(a.batchEnabled()).toBe(false);
});

test("the shared request is aborted only when every layer gave up, and aborted jobs are not settled again", async () => {
    const a = wsiSource("a"), b = wsiSource("b");
    let signal, release;
    a._fetch = (url, init) => { signal = init.signal; return new Promise(r => { release = r; }); };
    installZip([["t1.jpeg", "A"], ["t2.jpeg", "B"]]);
    const ja = job(a, 1, 0, 0), jb = job(b, 1, 0, 0);
    a.downloadTileBatchStart({ jobs: [ja, jb], timeout: 1000 });
    await flush();

    a.downloadTileAbort(ja);
    expect(signal.aborted).toBe(false);
    release({ blob: async () => new Blob(["zip"]) });
    await flush(); await flush();
    expect(ja.settled).toEqual([]);
    expect(jb.settled[0][0]).toBe("finish");

    const c = wsiSource("c"), d = wsiSource("d");
    c._fetch = (url, init) => { signal = init.signal; return new Promise(() => {}); };
    const jc = job(c, 1, 0, 0), jd = job(d, 1, 0, 0);
    c.downloadTileBatchStart({ jobs: [jc, jd], timeout: 1000 });
    await flush();
    c.downloadTileAbort(jc);
    c.downloadTileAbort(jd);
    expect(signal.aborted).toBe(true);
});

test("non-batchable sources and foreign URLs take their own single path", async () => {
    const a = wsiSource("a"), b = wsiSource("x,y");
    const preview = { source: a, src: "xopat-preview://level0", userData: {} };
    const jb = job(b, 1, 0, 0), ja = job(a, 1, 0, 0);
    a.downloadTileBatchStart({ jobs: [preview, jb, ja], timeout: 1000 });
    // preview src and an id holding a comma cannot ride in `paths`; `a` is then alone.
    expect(a.singles).toEqual([preview, ja]);
    expect(b.singles).toEqual([jb]);
});
