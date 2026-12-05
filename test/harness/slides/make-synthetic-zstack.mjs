/**
 * Generates a synthetic Z-STACK: one DeepZoom pyramid per focal plane, sharing
 * geometry, so focal-plane features (the depth ruler, plane switching, plane-
 * scoped annotations) can be exercised with no external data.
 *
 * ## Layout
 *
 *     generated/synthetic-z.json              descriptor (see below)
 *     generated/synthetic-z_files/p<z>/<level>/<col>_<row>.png
 *
 * The descriptor is the DZI `Image` object wrapped in a `ZStack` envelope:
 *
 *     {"ZStack": {"planes": 5, "spacingUm": 1.5, "Image": {…DZI JSON…}}}
 *
 * The envelope is deliberate: OpenSeadragon's stock `DziTileSource` claims any
 * payload with an `Image` root, so a plain DZI could never be told apart. Only
 * `OpenSeadragon.ZStackDziTileSource` (core, `src/classes/tile-sources/zstack-dzi-tile-source.ts`)
 * claims this shape — an xOpat extension of DZI, not a standard (`src/ZSTACK.md`).
 *
 * ## The content changes with the plane
 *
 * Every plane is the same checkerboard (tinted per plane) carrying a set of
 * "cells" — filled discs — that sit at plane-dependent positions and sizes. An
 * annotation drawn around a cell on one plane visibly does not match the next
 * plane, which is the point: it is what plane-scoped annotations are for. A
 * plane-coloured bar along the top edge names the plane at a glance (plane 0
 * red … plane 4 blue).
 *
 * Output is content-addressed by its parameters and cached, like
 * `make-synthetic.mjs`; it lands in the same gitignored directory.
 */
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { encodePng } from "./png.mjs";
import { SLIDES_DIR } from "./make-synthetic.mjs";

const DEFAULTS = { name: "synthetic-z", width: 2048, height: 1536, tileSize: 256, planes: 5, spacingUm: 1.5, cells: 14 };

const maxLevelFor = (width, height) => Math.ceil(Math.log2(Math.max(width, height)));

function levelSize(width, height, level, maxLevel) {
    const scale = 2 ** (maxLevel - level);
    return { width: Math.ceil(width / scale), height: Math.ceil(height / scale) };
}

/** Deterministic pseudo-random in [0, 1) from integers. */
function hash(...n) {
    let h = 2166136261;
    for (const v of n) { h ^= v; h = Math.imul(h, 16777619); }
    return ((h >>> 0) % 100000) / 100000;
}

/** Cells of one plane, in full-resolution image pixels. */
function cellsOf(plane, { width, height, cells, planes }) {
    const out = [];
    for (let i = 0; i < cells; i++) {
        // A cell drifts and swells with depth: in focus on its own plane, gone two planes away.
        const home = Math.floor(hash(i, 7) * planes);
        const dist = Math.abs(plane - home);
        if (dist > 1) continue;
        out.push({
            x: (0.08 + 0.84 * hash(i, 1)) * width + dist * 40,
            y: (0.1 + 0.8 * hash(i, 2)) * height - dist * 25,
            r: (40 + 90 * hash(i, 3)) * (dist ? 0.7 : 1),
            hue: i % 3,
            faint: dist > 0,
        });
    }
    return out;
}

const PLANE_COLOURS = [[220, 40, 40], [230, 150, 30], [60, 170, 60], [40, 160, 200], [70, 70, 220]];

function renderTile(pxWidth, pxHeight, { level, col, row, maxLevel, plane, cells, tileSize }) {
    const rgba = new Uint8Array(pxWidth * pxHeight * 4);
    const scale = 2 ** (maxLevel - level);
    const ox = col * tileSize, oy = row * tileSize;
    const pc = PLANE_COLOURS[plane % PLANE_COLOURS.length];
    for (let y = 0; y < pxHeight; y++) {
        const gy = (oy + y) * scale;
        for (let x = 0; x < pxWidth; x++) {
            const gx = (ox + x) * scale;
            const i = (y * pxWidth + x) * 4;
            const checker = ((gx >> 6) + (gy >> 6)) % 2 === 0;
            const base = checker ? 225 : 200;
            let r = base, g = base - 8 * plane, b = base - 4 * plane;
            for (const c of cells) {
                const d2 = (gx - c.x) ** 2 + (gy - c.y) ** 2;
                if (d2 > c.r * c.r) continue;
                const edge = d2 > (c.r * 0.8) ** 2;
                const k = c.faint ? 0.45 : 1;
                const col3 = c.hue === 0 ? [130, 40, 150] : c.hue === 1 ? [200, 70, 120] : [90, 60, 170];
                r = Math.round(r + ((edge ? col3[0] - 60 : col3[0]) - r) * k);
                g = Math.round(g + ((edge ? col3[1] - 30 : col3[1]) - g) * k);
                b = Math.round(b + ((edge ? col3[2] - 60 : col3[2]) - b) * k);
            }
            // Plane bar along the top edge of the slide.
            if (gy < 48) { r = pc[0]; g = pc[1]; b = pc[2]; }
            rgba[i] = Math.max(0, Math.min(255, r));
            rgba[i + 1] = Math.max(0, Math.min(255, g));
            rgba[i + 2] = Math.max(0, Math.min(255, b));
            rgba[i + 3] = 255;
        }
    }
    return rgba;
}

/**
 * Create the z-stack if it is not already on disk.
 *
 * @param {Partial<typeof DEFAULTS>} [options]
 */
export function ensureSyntheticZStack(options = {}) {
    const config = { ...DEFAULTS, ...options };
    const { name, width, height, tileSize, planes, spacingUm } = config;
    const maxLevel = maxLevelFor(width, height);
    const descriptor = path.join(SLIDES_DIR, `${name}.json`);
    const tilesDir = path.join(SLIDES_DIR, `${name}_files`);
    const stamp = path.join(SLIDES_DIR, `${name}.stamp.json`);
    const signature = JSON.stringify({ ...config, maxLevel, format: 1 });
    const result = { ...config, maxLevel, descriptor, dir: SLIDES_DIR, dataId: `${name}.json` };

    if (existsSync(stamp) && readFileSync(stamp, "utf8") === signature && existsSync(descriptor)) return result;

    mkdirSync(SLIDES_DIR, { recursive: true });
    writeFileSync(descriptor, JSON.stringify({
        ZStack: {
            planes, spacingUm,
            Image: {
                xmlns: "http://schemas.microsoft.com/deepzoom/2008",
                Format: "png", Overlap: "0", TileSize: String(tileSize),
                Size: { Width: String(width), Height: String(height) },
            },
        },
    }, null, 2), "utf8");

    for (let plane = 0; plane < planes; plane++) {
        const cells = cellsOf(plane, config);
        for (let level = 0; level <= maxLevel; level++) {
            const size = levelSize(width, height, level, maxLevel);
            const cols = Math.ceil(size.width / tileSize);
            const rows = Math.ceil(size.height / tileSize);
            const levelDir = path.join(tilesDir, `p${plane}`, String(level));
            mkdirSync(levelDir, { recursive: true });
            for (let col = 0; col < cols; col++) {
                for (let row = 0; row < rows; row++) {
                    const pxWidth = Math.min(tileSize, size.width - col * tileSize);
                    const pxHeight = Math.min(tileSize, size.height - row * tileSize);
                    if (pxWidth <= 0 || pxHeight <= 0) continue;
                    const rgba = renderTile(pxWidth, pxHeight, { level, col, row, maxLevel, plane, cells, tileSize });
                    writeFileSync(path.join(levelDir, `${col}_${row}.png`), encodePng(pxWidth, pxHeight, rgba));
                }
            }
        }
    }
    writeFileSync(stamp, signature, "utf8");
    return result;
}

// Also usable directly: `node test/harness/slides/make-synthetic-zstack.mjs`
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
    const stack = ensureSyntheticZStack();
    console.log(`synthetic z-stack ready: ${stack.descriptor} (${stack.planes} planes, levels 0..${stack.maxLevel})`);
}
