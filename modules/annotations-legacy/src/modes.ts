/**
 * Modes of the fabric engine (`OSDAnnotations.AnnotationState` and the shipped
 * states) over the WebGL engine's tools.
 *
 * - The shipped modes are facades naming a WebGL tool (`AUTO` → `select`, …).
 * - A mode an external element registers (`setCustomModeUsed`) runs inside a
 *   WebGL tool (`ModeToolAdapter`): OpenSeadragon gestures arrive as the old
 *   `handleClickDown/MouseMove/ClickUp` calls with image points.
 * - A subclass of a shipped mode that calls `super.handleX` reaches the WebGL
 *   tool the shipped mode stands for.
 */
import {gl, glStatics, t as tr} from "./env";
import {LOG} from "./log";

export class AnnotationState {
    static CLICK_CONSUMED = true;
    static CLICK_NOT_CONSUMED = false;

    _id: string;
    icon: string;
    context: any;
    description: string;
    isZooming = false;
    /** The WebGL tool a call of a shipped mode goes to (set by the adapter, per viewer). */
    _delegate: any = null;
    /** Navigation the adapter gives the tool (`setOSDTracking(true)` turns it on). */
    _navigation: "on" | "zoom" | "off" = "zoom";

    constructor(context: any, id: string, icon = "", description = "") {
        this._id = id;
        this.icon = icon;
        this.context = context;
        this.description = description;
    }

    /** The WebGL tool this mode stands for, when it is a shipped one. */
    get toolId(): string | undefined { return undefined; }

    handleClickUp(_o: any, point: any, _isLeftClick?: boolean, _objectFactory?: any): boolean {
        this._delegate?.onRelease?.(point, _o);
        return AnnotationState.CLICK_NOT_CONSUMED;
    }
    clickUpResult(produced: unknown): boolean {
        return produced ? AnnotationState.CLICK_CONSUMED : AnnotationState.CLICK_NOT_CONSUMED;
    }
    handleClickDown(o: any, point: any, _isLeftClick?: boolean, _objectFactory?: any) {
        this._delegate?.onPress?.(point, o);
    }
    handleMouseMove(o: any, point: any) { this._delegate?.onDrag?.(point, o); }
    handleMouseHover(_event: any, point: any) { this._delegate?.onMove?.(point); }
    scroll(_event: any, _delta: number) { /* not consumed */ }
    scrollZooming(_event: any, _delta: number) { /* not consumed */ }
    objectDeselected(_event: any, _object: any) {}
    objectSelected(_event: any, _object: any) {}
    customControls(): any { return undefined; }
    customHtml(): string { return ""; }
    getDescription(): string { return this.description; }
    getIcon(): string { return this.icon; }
    getId(): string { return this._id; }
    abortClick(isLeftClick: boolean, noPresetError = false) {
        if (this.context?.cursor) { this.context.cursor.mouseTime = 0; this.context.cursor.isDown = false; }
        if (noPresetError) {
            const viewer = this.context?.fabric?.viewer;
            if (viewer) gl()?.notify?.(viewer, tr("errors.noPreset"));
        }
        void isLeftClick;
    }
    getHistoryDelegate(): any { return undefined; }
    discard(_withWarning = true) { this._delegate?.cancel?.(); }
    default() { this.context?.fabric?.layer?.removeSelection?.(); }
    setFromAuto(): boolean | void { return this._delegate?.onActivate?.(); }
    setToAuto(_temporary?: boolean): boolean | void { this._delegate?.onDeactivate?.(); return true; }
    get defaultKeyCombo(): string | undefined { return undefined; }
    get keymapShortcutId(): string { return `annotations-legacy.mode.${this._id}`; }
    accepts(_e: any): boolean { return false; }
    rejects(_e: any): boolean { return false; }
    locksViewer(_old: any, _new: any): boolean { return true; }
    supportsZoomAnimation(): boolean { return false; }
    onZoomStart() {}
    onZoomEnd() {}
}

/** A shipped mode: a name for a WebGL tool. */
export class BuiltinState extends AnnotationState {
    constructor(context: any, id: string, private readonly _tool: string | (() => string), icon = "", description = "") {
        super(context, id, icon, description);
    }
    get toolId(): string { return typeof this._tool === "function" ? this._tool() : this._tool; }
    getDescription(): string { return this.description || gl()?.toolTitle?.(this.toolId) || this._id; }
    getIcon(): string { return this.icon || gl()?.tools?.get?.(this.toolId)?.icon || "ph-cursor"; }
}

export class StateAuto extends BuiltinState {
    constructor(context: any) { super(context, "auto", "select"); }
}
export class StateCustomCreate extends BuiltinState {
    constructor(context: any) {
        super(context, "custom", () => context?.getActiveFactory?.(true)?.factoryID ?? "polygon");
    }
}
export class StateFreeFormToolAdd extends BuiltinState {
    constructor(context: any) { super(context, "fft-add", "brush-add"); }
}
export class StateFreeFormToolRemove extends BuiltinState {
    constructor(context: any) { super(context, "fft-remove", "brush-remove"); }
}
export class StateCorrectionTool extends BuiltinState {
    constructor(context: any) { super(context, "fft-correct", "brush-correct"); }
}
export class StateEditSelection extends BuiltinState {
    constructor(context: any) { super(context, "edit-selection", "edit"); }
}
export class MagicWand extends BuiltinState {
    constructor(context: any) { super(context, "magic-wand", "magic-wand"); }
}
export class ViewportSegmentation extends BuiltinState {
    constructor(context: any) { super(context, "viewport-segmentation", "viewport-segmentation"); }
}
export class FixedAreaMode extends BuiltinState {
    constructor(context: any) { super(context, "fixed-area", "fixed-area"); }
}
/** fabric's free-form tool base (subclassed by the add/remove states). */
export const StateFreeFormTool = StateFreeFormToolAdd;

/** The `Modes` a fresh module has, and the WebGL tool each names. */
export function builtinModes(context: any): Record<string, AnnotationState> {
    return {
        AUTO: new StateAuto(context),
        CUSTOM: new StateCustomCreate(context),
        FREE_FORM_TOOL_ADD: new StateFreeFormToolAdd(context),
        FREE_FORM_TOOL_REMOVE: new StateFreeFormToolRemove(context),
        FREE_FORM_TOOL_CORRECT: new StateCorrectionTool(context),
        MAGIC_WAND: new MagicWand(context),
        VIEWPORT_SEGMENTATION: new ViewportSegmentation(context),
        FIXED_AREA: new FixedAreaMode(context),
        EDIT_SELECTION: new StateEditSelection(context),
    };
}

/** Only `[A-Za-z0-9_-]`: a legacy mode's tool id. */
export function toolIdOfMode(id: string): string {
    return `legacy-${String(id).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60)}`;
}

let AdapterClass: any = null;

/** The adapter class, built once the engine's `Tool` base is reachable. */
export function modeToolAdapter(): any {
    if (AdapterClass) return AdapterClass;
    const Tool = glStatics().Tool;
    if (!Tool) return null;
    AdapterClass = class ModeToolAdapter extends Tool {
        readonly id: string;
        private _down = false;
        private _delegates = new Map<string, any>();

        constructor(host: any, readonly mode: AnnotationState, readonly legacy: any, toolId: string) {
            super(host);
            this.id = toolId;
            this.secondaryGesture = "always";
            this.navigation = mode._navigation;
            this.cursor = "crosshair";
        }

        get busy(): boolean { return this._down; }

        /** Point the mode at this viewer before every call (one mode serves every viewer). */
        private _enter() {
            this.legacy._gestureViewer = this.host.viewer;
            const base = (this.mode as any).toolId as string | undefined;
            if (!base) { this.mode._delegate = null; return; }
            let d = this._delegates.get(base);
            if (!d) {
                const desc = gl()?.tools?.get?.(base);
                d = desc?.create ? desc.create(this.host) : null;
                this._delegates.set(base, d);
            }
            this.mode._delegate = d;
        }

        private _isLeft(): boolean { return this.host.button !== "secondary"; }
        private _ev(e: any) { return e?.originalEvent ?? e; }
        private _guard<T>(what: string, fn: () => T, fallback: T): T {
            try { return fn(); } catch (err) {
                LOG.once("unsupported", `mode:${this.mode.getId()}:${what}`,
                    `[annotations-legacy] mode '${this.mode.getId()}' threw in ${what}: ${String((err as any)?.message ?? err)}`);
                return fallback;
            }
        }

        onActivate() {
            this._enter();
            const r = this._guard("setFromAuto", () => this.mode.setFromAuto(), undefined);
            return r === false ? false : undefined;
        }
        onDeactivate() {
            this._enter();
            this._guard("setToAuto", () => this.mode.setToAuto(false), undefined);
        }
        onPress(p: any, e: any): boolean {
            this._enter();
            this._down = true;
            const cursor = this.legacy.cursor;
            if (cursor) { cursor.isDown = true; cursor.mouseTime = Date.now(); }
            const isLeft = this._isLeft();
            this._guard("handleClickDown", () => this.mode.handleClickDown(this._ev(e), p, isLeft, this.legacy.getActiveFactory(isLeft)), undefined);
            return true;
        }
        onDrag(p: any, e: any) {
            this._enter();
            this._guard("handleMouseMove", () => this.mode.handleMouseMove(this._ev(e), p), undefined);
        }
        onRelease(p: any, e: any) {
            this._enter();
            this._down = false;
            const cursor = this.legacy.cursor;
            if (cursor) cursor.isDown = false;
            const isLeft = this._isLeft();
            const r = this._guard("handleClickUp", () => this.mode.handleClickUp(this._ev(e), p, isLeft, this.legacy.getActiveFactory(isLeft)), true);
            if (!r && !this.mode._delegate) {
                // Not consumed: the canvas default — select what is under the pointer.
                const hit = this.host.hitAll(p.x, p.y)[0];
                this.host.select(hit === undefined ? [] : [hit], "replace");
            }
        }
        onMove(p: any) {
            if (!p) return;
            this._enter();
            this._guard("handleMouseHover", () => this.mode.handleMouseHover(null, p), undefined);
        }
        onWheel(_p: any, e: any): boolean {
            this._enter();
            return this._guard("scroll", () => (this.mode.scroll(this._ev(e), e?.scroll ?? 0) as any) === true, false);
        }
        canUndo(): boolean { return !!this._guard("history", () => this.mode.getHistoryDelegate()?.canUndo?.(), false); }
        undo(): boolean { return !!this._guard("history", () => this.mode.getHistoryDelegate()?.undo?.(), false); }
        canRedo(): boolean { return !!this._guard("history", () => this.mode.getHistoryDelegate()?.canRedo?.(), false); }
        redo(): boolean { return !!this._guard("history", () => this.mode.getHistoryDelegate()?.redo?.(), false); }
        onKey(key: string): boolean {
            if (key !== "Escape") return false;
            this._enter();
            this._guard("discard", () => this.mode.discard(false), undefined);
            return true;
        }
        cancel() {
            this._down = false;
            this.mode._delegate?.cancel?.();
        }
        draw(ctx: any, view: any) { this.mode._delegate?.draw?.(ctx, view); }
    };
    return AdapterClass;
}

/** For tests: forget the adapter class (a new engine bundle has a new `Tool`). */
export function resetModeAdapterForTests() {
    AdapterClass = null;
}
