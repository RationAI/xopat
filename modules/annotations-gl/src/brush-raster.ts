/**
 * Raster brush engine: the grid boolean of `brush.ts` behind the engine
 * interface. A stroke is recomputed from the untouched target and the whole
 * path each time it grows, so the result is the one a single pass would give.
 */
import {applyBrush} from "./brush";
import type {BrushEngine, BrushSession} from "./brush-engine";

const hasCanvas = () => typeof OffscreenCanvas !== "undefined" || typeof document !== "undefined";

export const rasterEngine: BrushEngine = {
    id: "raster",
    begin({rings, radius, mode, cell}) {
        if (!hasCanvas()) return null;
        const path: number[] = [];
        let last: number[][] = rings;
        const run = () => {
            if (path.length) last = applyBrush({rings, path, radius, mode, cell}) ?? last;
            return last;
        };
        const session: BrushSession = {
            extend(points) {
                for (const p of points) path.push(p);
                return run();
            },
            finish: () => last,
        };
        return session;
    },
    combine(rings, shape, mode, cell) {
        return applyBrush({rings, path: [], radius: 0, shape, mode, cell});
    },
};
