/**
 * annotations-legacy — the fabric engine's `OSDAnnotations` API over the WebGL
 * annotation engine, for plugins written against the old API.
 *
 * Opt-in: loaded only by elements that use the old API (they list it in
 * `modules` / `requires`, so the global exists before their script runs) — the
 * engine does not require it. See README → "Loading it". It owns nothing until called: no
 * engine subscription, no object per annotation. When the deprecated fabric
 * engine is the deployment's engine, it defines nothing.
 */
import {gl, SHIM_ID, GL_MODULE_IDS} from "./env";
import {LOG} from "./log";
import {LegacyOSDAnnotations, installForwarders} from "./module";

const g = globalThis as any;

function shimInstance(): any {
    try { return LegacyOSDAnnotations.instance(); } catch { return undefined; }
}

function wireForwarders() {
    const engine = gl();
    if (engine) installForwarders(engine, shimInstance);
}

export function install(): boolean {
    if (g.OSDAnnotations?.engine === "fabric") {
        LOG.once("unsupported", "fabric-present", `[${SHIM_ID}] the fabric engine provides OSDAnnotations; the compatibility layer stays inactive.`);
        return false;
    }
    g.OSDAnnotations = LegacyOSDAnnotations;
    if (typeof g.addModule === "function") g.addModule(SHIM_ID, LegacyOSDAnnotations);
    // The engine loads after this module: forward fabric names onto it once it exists.
    wireForwarders();
    const vm = g.VIEWER_MANAGER;
    if (vm?.addHandler) {
        const onModule = (e: any) => { if ((GL_MODULE_IDS as readonly string[]).includes(e?.id)) wireForwarders(); };
        vm.addHandler("module-loaded", onModule);
        vm.addHandler("module-singleton-created", onModule);
        vm.addHandler("before-app-init", wireForwarders);
    }
    return true;
}

export {LegacyOSDAnnotations};

if (!g.__XOPAT_LEGACY_SHIM_NO_AUTOINSTALL) install();
