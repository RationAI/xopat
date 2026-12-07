/**
 * WSI-Service tiles may back a virtual-region split only when they are plain
 * browser-decodable images.
 *
 * The source overrides `downloadTileStart` (a raster / MVT dispatcher), so
 * `canCompositeRegions` cannot derive the verdict from the download path and
 * used to refuse every WSI-Service slide — a split session then failed each
 * border tile with "virtual-region: parent unavailable". The source declares
 * the verdict itself through `supportsRegionCompositing`, read live because
 * the transfer format and vector/multiplex mode are only known after
 * `setSourceOptions` / the info request.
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
const { canCompositeRegions } = await import("../../../../src/classes/virtual-region-protocol.ts");

/** An instance without running the constructor (it needs a DOM and options). */
function wsiSource(state) {
    return Object.assign(Object.create(OSD.RationaiStandaloneV3TileSource.prototype), state);
}

test("jpeg/png raster tiles may be split", () => {
    expect(canCompositeRegions(wsiSource({ _dataFormat: "rasterBlob" }))).toBe(true);
});

test("raw TIFF transfer is refused", () => {
    expect(canCompositeRegions(wsiSource({ _dataFormat: "rawTiff" }))).toBe(false);
});

test("multiplex ZIP and MVT vector tiles are refused", () => {
    expect(canCompositeRegions(wsiSource({ _dataFormat: "rasterBlob", _multiplex: true }))).toBe(false);
    expect(canCompositeRegions(wsiSource({ _dataFormat: "rasterBlob", _isVector: true }))).toBe(false);
});
