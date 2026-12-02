/**
 * Where the shim meets the page: the WebGL engine (found lazily, never imported),
 * the viewer registry, and the shim's own logging channel.
 *
 * The engine id lives here only. Before the engine rename it is
 * `annotations-gl`; after it, `annotations`. Both are tried — `annotations`
 * first, and only when that module is the WebGL engine (it has `layerFor` and a
 * `fabric` static); before the rename that id still names the fabric engine.
 */

const g = globalThis as any;

/** Module ids the WebGL engine may answer to, newest first. */
export const GL_MODULE_IDS = ["annotations", "annotations-gl"] as const;
export const SHIM_ID = "annotations-legacy";

function isGLEngine(m: any): boolean {
    return !!m && typeof m.layerFor === "function" && !!m.constructor?.fabric;
}

let _override: any = null;

/** Tests inject an engine; the page never calls this. */
export function setEngineForTests(engine: any) {
    _override = engine;
}

/** The WebGL engine module, or undefined when it is not on the page. */
export function gl(): any {
    if (_override) return _override;
    const find = g.singletonModule;
    if (typeof find !== "function") return undefined;
    for (const id of GL_MODULE_IDS) {
        let m: any;
        try { m = find(id); } catch { m = undefined; }
        if (isGLEngine(m)) return m;
    }
    return undefined;
}

/** Statics of the engine class (`Shape`, `Tool`, `geometry`, `brush`, `fabric`, …). */
export function glStatics(): any {
    return gl()?.constructor ?? {};
}

/** A viewer from a viewer, a viewer id or a `uniqueId`; never the focused viewer by default. */
export function viewerOf(viewerOrId: any): any {
    if (!viewerOrId) return undefined;
    if (typeof viewerOrId === "object") return viewerOrId;
    const vm = g.VIEWER_MANAGER;
    const list: any[] = vm?.viewers || [];
    return list.find(v => v?.uniqueId === viewerOrId || v?.id === viewerOrId)
        ?? (typeof vm?.getViewer === "function" ? vm.getViewer(viewerOrId) : undefined);
}

/** The viewer of the layer the user last worked in (what fabric's `module.fabric` meant). */
export function implicitViewer(): any {
    const engine = gl();
    return engine?.activeLayer?.()?.viewer;
}

export function t(key: string, options?: any): string {
    const tr = g.$?.t;
    return typeof tr === "function" ? tr(`${SHIM_ID}:${key}`, options) : key;
}

/** Tuning read from the deployment (static meta), with a clamp. */
export function tuning(meta: (k: string, d?: any) => any, key: string, lo: number, hi: number, d: number): number {
    const v = Number(meta(key, d));
    return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d;
}
