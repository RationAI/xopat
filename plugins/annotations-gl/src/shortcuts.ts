import {toast} from "./env";
import type {Button, Host} from "./env";
import {CLASS_SLOTS, slotShortcutId} from "./presets/controller";
import type {PresetController} from "./presets/controller";

/** A composite quick-draw entry as a deployment or a session writes it. */
export interface QuickDrawEntry {
    id: string;
    /** Shape tool to switch to. */
    factory?: string;
    /** Class to draw with: an id, a position in the class list, or `{id?, index?}`. */
    preset?: string | number | {id?: string; index?: number};
    side?: "left" | "right";
    combo?: string | string[];
    titleKey?: string;
    titleArgs?: Record<string, unknown>;
    descriptionKey?: string;
}

export interface QuickDrawSpec {
    id: string;
    shape?: string;
    presetId?: string;
    presetIndex?: number;
    button: Button;
    combos: string[];
    titleKey?: string;
    titleArgs?: Record<string, unknown>;
    descriptionKey?: string;
}

/**
 * Untrusted quick-draw configuration → specs. An entry needs an id and at
 * least a shape or a class; a session entry replaces the deployment's entry
 * with the same id.
 */
export function normalizeQuickDraw(...sources: unknown[]): QuickDrawSpec[] {
    const byId = new Map<string, QuickDrawSpec>();
    for (const source of sources) {
        for (const raw of Array.isArray(source) ? source.slice(0, 64) : []) {
            const e = raw as QuickDrawEntry;
            if (!e || typeof e !== "object" || typeof e.id !== "string" || !/^[\w.-]{1,64}$/.test(e.id)) continue;
            const spec: QuickDrawSpec = {id: e.id, button: e.side === "right" ? "secondary" : "primary", combos: []};
            if (typeof e.factory === "string" && e.factory) spec.shape = e.factory.slice(0, 64);
            const pr = e.preset;
            if (typeof pr === "string" && pr) spec.presetId = pr.slice(0, 256);
            else if (typeof pr === "number" && Number.isInteger(pr) && pr >= 0) spec.presetIndex = pr;
            else if (pr && typeof pr === "object") {
                if (typeof pr.id === "string" && pr.id) spec.presetId = pr.id.slice(0, 256);
                if (typeof pr.index === "number" && Number.isInteger(pr.index) && pr.index >= 0) spec.presetIndex = pr.index;
            }
            if (!spec.shape && spec.presetId === undefined && spec.presetIndex === undefined) continue;
            const combos = Array.isArray(e.combo) ? e.combo : e.combo ? [e.combo] : [];
            spec.combos = combos.filter((c): c is string => typeof c === "string" && c.length > 0 && c.length <= 64).slice(0, 4);
            if (typeof e.titleKey === "string") spec.titleKey = e.titleKey.slice(0, 128);
            if (e.titleArgs && typeof e.titleArgs === "object") spec.titleArgs = {...e.titleArgs};
            if (typeof e.descriptionKey === "string") spec.descriptionKey = e.descriptionKey.slice(0, 128);
            byId.set(spec.id, spec);
        }
    }
    return Array.from(byId.values());
}

export interface ShortcutOptions {
    classSlots: boolean;
    quickDrawShapes: boolean;
    quickDraw: QuickDrawSpec[];
}

/**
 * Keyboard shortcuts the UI adds to the engine's own tool keys: class slots,
 * select-all and quick-draw. Everything goes through the central registry, so
 * the user can remap it in the Keymap panel.
 */
export class AnnotationShortcuts {
    /** Disarms the pending "return to selecting after one annotation". */
    private _disarm: (() => void) | null = null;
    /** The shape tool last switched to: what the "draw" hold key brings back. */
    private _lastShape = "";

    constructor(private readonly host: Host, private readonly presets: PresetController, private readonly options: ShortcutOptions) {
        const shortcuts = (globalThis as any).APPLICATION_CONTEXT?.shortcuts;
        if (!shortcuts?.register) return;
        const ns = host.id;
        const base = {
            owner: host.id,
            type: "press",
            // "down": Primary+A must beat the browser's own select-all.
            trigger: "down",
            scope: {requiresCanvasFocus: true, allowInInputs: false},
        };
        const classes = ["keymap.cat.annotations", "keymap.cat.annotationClasses"];
        const quick = ["keymap.cat.annotations", "keymap.cat.annotationQuickDraw"];

        if (options.classSlots) {
            for (let n = 1; n <= CLASS_SLOTS; n++) {
                shortcuts.register({...base, id: slotShortcutId("select", n), titleKey: `${ns}:keymap.classSelect`, titleArgs: {n},
                    categoryPath: classes, defaultCombos: [`Digit${n}`], handler: () => this.selectSlot(n - 1)});
                shortcuts.register({...base, id: slotShortcutId("assign", n), titleKey: `${ns}:keymap.classAssign`, titleArgs: {n},
                    categoryPath: classes, defaultCombos: [`Shift+Digit${n}`], handler: (ctx: any) => this.assignSlot(n - 1, ctx?.viewer)});
            }
        }
        shortcuts.register({...base, id: "annotations-gl.selectAll", titleKey: `${ns}:keymap.selectAll`,
            categoryPath: ["keymap.cat.annotations"], defaultCombos: ["Primary+KeyA"],
            handler: (ctx: any) => {
                const gl = host.gl;
                if (!ctx?.viewer || !gl.visible || !gl.interactionEnabled) return;
                gl.layerFor(ctx.viewer)?.selectAll();
            }});
        if (options.quickDrawShapes) {
            for (const shape of host.shapes) {
                const spec: QuickDrawSpec = {id: shape, shape, button: "primary", combos: []};
                shortcuts.register({...base, id: `annotations-gl.quickdraw.shape.${shape}`, titleKey: `${ns}:keymap.quickDrawShape`,
                    titleArgs: {shape: host.gl.toolTitle(shape)}, categoryPath: quick, defaultCombos: [], handler: () => this.fire(spec)});
            }
        }
        // The keys the fabric UI taught its users. The engine ships its tools
        // unbound; this plugin is the only annotation UI on the page, so it may bind them.
        host.gl.setToolKeys({
            "select": "KeyQ",
            "brush-add": {combo: "KeyE", hold: true},
            "brush-remove": {combo: "KeyR", hold: true},
            "brush-correct": {combo: "KeyZ", hold: true},
            "magic-wand": {combo: "KeyT", hold: true},
            "viewport-segmentation": {combo: "KeyU", hold: true},
            "fixed-area": {combo: "KeyF", hold: true},
        });
        // Hold to draw with the shape last used, release to be back where you were.
        let heldFrom: string | null = null;
        shortcuts.register({
            owner: host.id, id: "annotations-gl.draw", titleKey: `${ns}:keymap.draw`, categoryPath: ["keymap.cat.annotations"],
            defaultCombos: ["KeyW"], type: "hold", scope: {requiresCanvasFocus: true, allowInInputs: false},
            onPress: () => {
                const gl = host.gl;
                if (heldFrom !== null || !presets.enabled) return;
                const shape = host.shapes.includes(this._lastShape) ? this._lastShape : host.shapes[0];
                if (!shape || gl.toolId === shape) return;
                const from = gl.toolId;
                presets.ensureBound("primary");
                if (gl.setTool(shape)) heldFrom = from;
            },
            onRelease: () => {
                const from = heldFrom;
                heldFrom = null;
                if (from !== null && host.shapes.includes(host.gl.toolId)) host.gl.setTool(from);
            },
        });
        const rememberShape = (e: any) => { if (host.shapes.includes(e.tool)) this._lastShape = e.tool; };
        host.gl.addHandler("tool", rememberShape);
        host.onDispose(() => host.gl.removeHandler("tool", rememberShape));
        for (const spec of options.quickDraw) {
            shortcuts.register({...base, id: `annotations-gl.quickdraw.custom.${spec.id}`,
                titleKey: spec.titleKey ?? `${ns}:keymap.${spec.shape ? "quickDrawShape" : "quickDrawPreset"}`,
                titleArgs: spec.titleArgs ?? {shape: spec.shape ? host.gl.toolTitle(spec.shape) : "", preset: spec.presetId ?? spec.presetIndex ?? ""},
                ...(spec.descriptionKey ? {descriptionKey: spec.descriptionKey} : {}),
                categoryPath: quick, defaultCombos: spec.combos, handler: () => this.fire(spec)});
        }
        host.onDispose(() => {
            this._disarm?.();
            shortcuts.unregisterAll?.(host.id);
        });
    }

    /** Bind the n-th class (zero-based) to the left button. An empty slot does nothing. */
    selectSlot(index: number): boolean {
        const preset = this.presets.ordered()[index];
        return !!preset && this.presets.enabled && (this.presets.bind(preset.presetID, "primary") || this.presets.boundId("primary") === preset.presetID);
    }

    /** Give the n-th class to the annotations selected in `viewer`. Returns how many changed class. */
    assignSlot(index: number, viewer: unknown): number {
        const preset = this.presets.ordered()[index];
        const layer = viewer ? this.host.gl.layerFor(viewer) : undefined;
        if (!preset || !layer || !this.presets.enabled) return 0;
        const ids = layer.selectedIds().filter(id => layer.get(id)?.presetId !== preset.presetID);
        if (ids.length) layer.updateMany(ids, r => ({...r, presetId: preset.presetID}), {label: "preset", source: "user"});
        return ids.length;
    }

    /** The class a quick-draw entry names, resolved now: by id first, then by position. */
    private _resolvePreset(spec: QuickDrawSpec): string | null | undefined {
        if (spec.presetId === undefined && spec.presetIndex === undefined) return undefined;
        const gl = this.host.gl;
        if (spec.presetId !== undefined && gl.presets.byId(spec.presetId)) return spec.presetId;
        if (spec.presetIndex !== undefined) return this.presets.ordered()[spec.presetIndex]?.presetID ?? null;
        return null;
    }

    /**
     * Quick-draw: switch to a shape (and class), draw one annotation, and be
     * back in the select tool. False when the entry cannot be honoured — a
     * toast says why.
     */
    fire(spec: QuickDrawSpec): boolean {
        const {host, presets} = this;
        const gl = host.gl;
        if (!presets.enabled) return false;
        const presetId = this._resolvePreset(spec);
        if (presetId === null) {
            toast(host.t("quickDraw.presetUnavailable"), "warn");
            return false;
        }
        if (spec.shape && (!host.shapes.includes(spec.shape) || !gl.tools.get(spec.shape))) {
            toast(host.t("quickDraw.shapeUnavailable"), "warn");
            return false;
        }
        if (presetId) presets.bind(presetId, spec.button);
        else if (!presets.ensureBound(spec.button)) {
            toast(host.t("quickDraw.noPreset"), "warn");
            return false;
        }
        // A class alone keeps the shape the user last drew with.
        const tool = spec.shape ?? (host.shapes.includes(gl.toolId) ? gl.toolId : host.shapes[0]);
        if (!tool || !gl.setTool(tool)) return false;
        this._armAutoReturn(tool);
        return true;
    }

    private _armAutoReturn(tool: string) {
        this._disarm?.();
        const gl = this.host.gl;
        const onDrawn = () => {
            disarm();
            // After the engine finished with the new annotation (selection, text editing).
            queueMicrotask(() => { if (gl.toolId === tool) gl.setTool("select"); });
        };
        const onTool = (e: any) => { if (e.tool !== tool) disarm(); };
        const disarm = () => {
            gl.removeHandler("annotation-drawn", onDrawn);
            gl.removeHandler("tool", onTool);
            if (this._disarm === disarm) this._disarm = null;
        };
        gl.addHandler("annotation-drawn", onDrawn);
        gl.addHandler("tool", onTool);
        this._disarm = disarm;
    }

    /** Is a quick-draw waiting to return to selecting. */
    get armed(): boolean { return this._disarm !== null; }
}
