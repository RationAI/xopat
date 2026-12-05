/**
 * `OpenSeadragon.ZStackDziTileSource` — static multi-plane DeepZoom (an xOpat
 * extension of DZI, see `src/ZSTACK.md`). Pins the z-stack contract the depth
 * controller relies on: the envelope is claimed and plain DZI is not, each plane
 * has its own URL, and the tile hash key ignores the plane but carries `fileId`.
 */
import { test, expect } from "@xopat/test-harness";

globalThis.window = globalThis.window ?? globalThis;
globalThis.$ = globalThis.$ ?? { t: (key) => key };

// Minimal stand-in for OSD's DziTileSource: the class under test only relies on
// its constructor storing options and `configure` turning `{Image}` into options.
class DziTileSource {
    constructor(options) { Object.assign(this, options); }
    configure(data) {
        const img = data.Image;
        return {
            width: Number(img.Size.Width), height: Number(img.Size.Height),
            tileSize: Number(img.TileSize), tileOverlap: Number(img.Overlap),
            fileFormat: img.Format, maxLevel: 12,
        };
    }
}
globalThis.window.OpenSeadragon = { ...(globalThis.window.OpenSeadragon || {}), DziTileSource };

await import("../../../src/classes/tile-sources/zstack-dzi-tile-source.ts");
const ZStackDziTileSource = globalThis.window.OpenSeadragon.ZStackDziTileSource;

const IMAGE = { Format: "png", Overlap: "0", TileSize: "256", Size: { Width: "4096", Height: "4096" } };
const URL = "http://host/slides/synthetic-z.json?v=1";

/** What OSD does: `configure` on a generic instance, then `new Class(options)`. */
function open(envelope) {
    const options = ZStackDziTileSource.prototype.configure.call({}, envelope, URL, null);
    return new ZStackDziTileSource(options);
}

test("claims only the ZStack envelope", { tag: ["@unit"] }, () => {
    const probe = ZStackDziTileSource.prototype.supports;
    expect(probe({ ZStack: { planes: 3, Image: IMAGE } }, URL)).toBe(true);
    expect(probe({ Image: IMAGE }, URL)).toBe(false);          // plain DZI stays with DziTileSource
    expect(probe({ ZStack: { planes: 3 } }, URL)).toBe(false);
    expect(probe(null, URL)).toBe(false);
});

test("configure builds the z-stack descriptor and tile root", { tag: ["@unit"] }, () => {
    const src = open({ ZStack: { planes: "5", spacingUm: 1.5, labels: ["a", "b", "c", "d", "e"], Image: IMAGE } });
    expect(src.zStack).toEqual({ count: 5, index: 0, spacingUm: 1.5, labels: ["a", "b", "c", "d", "e"] });
    expect(src.tilesUrl).toBe("http://host/slides/synthetic-z_files/");
    expect(src.fileId).toBe("zstack-dzi:http://host/slides/synthetic-z.json");

    // Untrusted descriptor fields degrade to absent, never to garbage.
    const bad = open({ ZStack: { planes: "nope", spacingUm: -2, labels: ["x", "y"], Image: IMAGE } });
    expect(bad.zStack).toEqual({ count: 1, index: 0 });
    expect(open({ ZStack: { planes: 2, labels: [1, 2], Image: IMAGE } }).zStack.labels).toBeUndefined();
});

test("every plane has its own URL, one hash key across planes", { tag: ["@unit"] }, () => {
    const src = open({ ZStack: { planes: 3, Image: IMAGE } });
    const key0 = src.getTileHashKey(4, 1, 2);
    expect(src.getTileUrl(4, 1, 2)).toBe("http://host/slides/synthetic-z_files/p0/4/1_2.png");

    src.setZDepth(2);
    expect(src.getTileUrl(4, 1, 2)).toBe("http://host/slides/synthetic-z_files/p2/4/1_2.png");
    expect(src.getTileHashKey(4, 1, 2)).toBe(key0);
    expect(key0).toContain(src.fileId);

    src.setZDepth(99);
    expect(src.zStack.index).toBe(2);      // clamped
    src.setZDepth(-1);
    expect(src.zStack.index).toBe(0);
});

test("display metadata says it is not a standard", { tag: ["@unit"] }, () => {
    const [card] = open({ ZStack: { planes: 4, spacingUm: 2, Image: IMAGE } }).getDisplayMetadata();
    expect(card.description).toBe($.t("main.zStackDzi.notStandard"));
    expect(card.fields).toContainEqual({ label: $.t("main.zStackDzi.planes"), value: 4 });
});
