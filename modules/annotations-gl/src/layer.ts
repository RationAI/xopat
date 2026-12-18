/**
 * One viewer's annotation layer: store + chunk index + GPU renderer + 2D overlay
 * + interaction tools + history. Also the record-based public API (the surface
 * Phase 2 migrates the fabric consumers onto).
 *
 * Bound to a viewer (never `window.VIEWER`); one instance per OSD viewer.
 */
import {AnnotationStore} from "./store";
import {ChunkIndex} from "./chunks";
import type {Chunk} from "./chunks";
import type {AnnotationLayer, SimilarityCriterion} from "./api";
import {pointPxAt} from "./marker-size";
import {GLRenderer} from "./gl/renderer";
import type {RenderSettings, ViewState} from "./gl/renderer";
import {GroupRegistry, LayerRegistry} from "./presets";
import type {PresetRegistry} from "./presets";
import {boxQuery, hitTest, regionQuery} from "./hit-test";
import type {Region} from "./hit-test";
import {applyGeometry, flagsOf, geometryOf, insertRecord, normalizeRecord, recordOf, zRangeOf} from "./records";
import {PROPS} from "./props";
import {maskToRings} from "./brush";
import {brushEngine, splitIslands} from "./brush-engine";
import {areaEvenOdd} from "./geometry";
import type {BrushSession} from "./brush-engine";
import type {Mask} from "./brush";
import type {AnnotationFilterSpec, FilterSubject} from "./filters";
import {OwnedFilters, compileFilters, normalizeFilters} from "./filters";
import {RoiIndex, constrainToRois} from "./roi";
import type {RoiStatsCalibrated, RoiStats} from "./roi";
import {presetIsRoi} from "./presets";
import {baseLockState, lockAllows} from "./policies";
import type {PolicyRegistry} from "./policies";
import {drawRecord, drawText, toScreen} from "./overlay";
import type {ScreenView} from "./overlay";
import {SelectTool} from "./tools";
import {TextEditor} from "./text-editor";
import {createToolHost} from "./tool-host";
import type {CreateOptions, Pt, SelectMode, Tool, ToolHost} from "./tools";
import type {ToolRegistry} from "./tool-registry";
import type {Style, StyleRegistry} from "./styles";
import type {ChangeSource, GuardRegistry, GuardVerdict} from "./guards";
import type {AnnotationSync} from "./sync";
import {Extra, NO_REGION} from "./gl/renderer";
import type {ViewPass} from "./gl/renderer";
import {attributeBox, hasCoreFrames, isSplit, regionViewsOf, splitParentOf, viewAt, viewMatrix} from "./region-views";
import type {RegionView} from "./region-views";
import {Z_ALL} from "./store";
import {Suppress, isWithheld, planDensity} from "./density";
import type {DensityPlan} from "./density";
import type {LabelProviders, LabelValue, Metrics} from "./labels";
import {EMPTY_LABEL, measurementSummary, metricsOf, resolveLabel, scalebarUnits} from "./labels";
import type {PillSlots, PillZone, Tint, ToolbarLayout} from "./pill";
import {
    COUNT_PILL_ICON, ValuePillCache, canvasMeasure, drawLeader, drawPillBitmap, drawToolbar, hasLiveComments, layoutToolbar,
    placeToolbar, tintOf, whenIconFontReady, zoneAt,
} from "./pill";
import type {AnnotationComment, AnnotationRecord, Bounds, ColumnBatch, CommentAuthor, GLAnnotationModel, LockState} from "./types";
import {COLUMN_TYPES, Flag, PERSISTENT_FLAGS, Shape} from "./types";
import {KINDS, MAX_VERTICES, containsKind, handlesOfKind, isAreaCode, isMarkerCode, isVertexKind, kindTitle} from "./kinds";

/** What a list row shows of an annotation (see `layer.rowOf`). */
export interface AnnotationRow {
    id: number;
    type: number;
    presetId: string;
    layerId?: string;
    locked: boolean;
    readOnly: boolean;
    private: boolean;
    selected: boolean;
    /** Hidden by a filter or a visibility owner (not: by its layer or class). */
    hidden: boolean;
    created?: number;
    /** Live (not removed) comments. */
    comments: number;
    label?: string | number;
    author?: CommentAuthor;
}

/** One choice of a filter: the value a filter spec takes and the text to show for it. */
export interface FilterValue { value: string; label: string; }
export interface FilterValues {
    presets: FilterValue[];
    kinds: FilterValue[];
    authors: FilterValue[];
    layers: FilterValue[];
    groups: FilterValue[];
}

/**
 * The renderer's own tuning (frame build budget, GPU memory budget): deployment
 * config read from `include.json`/ENV, never a display setting — another
 * renderer would have different knobs or none. Kept out of `LayerSettings`, so
 * the public settings describe only what the user sees. @internal
 */
export type RenderTuningKey = "buildBudgetMs" | "gpuBudgetBytes";
export type RenderTuning = Pick<RenderSettings, RenderTuningKey>;

/** Display and interaction settings shared by every viewer (`module.settings`, `updateSettings`). */
export interface LayerSettings extends Omit<RenderSettings, RenderTuningKey> {
    brushPx: number;
    /** The boolean behind the brush and the area tools: `"vector"` (default) or `"raster"`. See `brush-engine.ts`. */
    brushEngine?: "vector" | "raster";
    textPx: number;
    /** Drawing tools snap new vertices to existing ones. */
    snapEnabled: boolean;
    /** Snap radius, screen pixels. */
    snapPx: number;
    hitTolerancePx: number;
    /** Draw outlines only. The fill opacity the user chose is kept and comes back when this is switched off. */
    outlineOnly: boolean;
    /** Above this many labelled annotations in view, value pills are not drawn at all. */
    labelMaxCount: number;
    /** Annotations smaller than this on screen get no value pill. */
    labelMinPx: number;
    /** Value pills on annotations, and the value slot of the toolbar pill. */
    showLabels: boolean;
    /** Comment slot of the toolbar pill and the comment mark of value pills. */
    commentsEnabled: boolean;
    /**
     * Annotations pinned to other focal planes of a z-stack: `"hide"` (default)
     * or `"ghost"` (drawn faded, not pickable).
     */
    zOffPlane?: "hide" | "ghost";
    /**
     * `"clip"`: while the viewer has regions of interest, new and reshaped
     * annotations are cut to them (see `roi.ts`). `"off"` (default): no constraint.
     */
    roiConstraint?: "off" | "clip";
}

/** Opacity factor of an off-plane annotation in `"ghost"` mode. */
const Z_GHOST_ALPHA = 0.25;

/** Events a layer raises on the module (see README, "Events"). */
export type LayerEventName = "annotation-create" | "annotation-delete" | "annotation-update"
    | "annotation-selection-changed" | "comments-control-clicked" | "annotation-more-clicked"
    | "annotation-drawn" | "annotation-refused" | "annotation-edit-start" | "annotation-edit-end"
    | "annotation-hover" | "import" | "annotation-filter-change" | "roi-changed" | "roi-stats";

/**
 * Why a change happened. `user`: a tool gesture, menu or key. `api`: a call on
 * the layer. `load`: data management — `load()`, `evict()`, an import, IO
 * restore; not an edit. `history`: undo or redo of an earlier change.
 */
export type ChangeOrigin = ChangeSource | "load" | "history";

/**
 * Options every edit takes. `history: false` applies without an undo step (a
 * change that mirrors outside state); `source` says who asked — `"user"` for a
 * gesture or a command the user gave, `"api"` (default) for code. Guards see
 * it, and a refusal of a `"user"` change is shown to the user.
 */
export interface MutationOptions {
    history?: boolean;
    source?: ChangeSource;
}

/** Id lists above this size are reported as a count only. */
export const EVENT_IDS_LIMIT = 10_000;

/** Selector shared by `find` and `records`. All given conditions must hold. */
export interface AnnotationFilter {
    /** Annotations whose bounding box intersects this box (image px). */
    bounds?: Bounds;
    presetId?: string;
    layerId?: string;
    /** Shape code (`Shape.*`). */
    type?: number;
    /** Group name (see `layer.load`). */
    group?: string;
    /** Restrict to these ids. */
    ids?: number[];
}

/** What a layer needs from the module (no import of the module class itself). */
export interface LayerHost {
    readonly presets: PresetRegistry;
    readonly settings: LayerSettings & RenderTuning;
    readonly chunkCapacity: number;
    readonly labelProviders: LabelProviders;
    readonly pillSlots: PillSlots;
    readonly tools: ToolRegistry;
    readonly styles: StyleRegistry;
    readonly guards: GuardRegistry;
    /** Lock policies and privacy providers (see `policies.ts`); absent = the flags alone decide. */
    readonly policies?: PolicyRegistry;
    /** Is a class bound to the right mouse button (not: falling back to the primary one). */
    hasSecondaryPreset?(): boolean;
    /** A tool changed a shared setting. */
    settingsChanged?(): void;
    /** Is the active tool held by its hold-to-activate key right now. */
    toolHeld?(): boolean;
    /** False when the deployment switched layers off (`"layers": false`). Default on. */
    readonly layersEnabled?: boolean;
    /** Per-item persistence (see `sync.ts`); absent when the module runs without IO. */
    readonly sync?: AnnotationSync;
    /** Tell the user about something in one viewport (a refused edit). */
    notify?(viewer: any, text: string): void;
    /** Switch the module-wide tool (a layer alone must not, or the toolbar would disagree). */
    requestTool?(id: string): boolean;
    /** Raise a module event for this layer. */
    emit(name: LayerEventName, payload: Record<string, unknown>): void;
    /** The class new annotations get; `secondary` is the one bound to the other mouse button. */
    activePresetId(button?: "primary" | "secondary"): string;
    /** May the user create/modify annotations (capability + module switch). */
    readonly editingEnabled: boolean;
    /** Does the layer react to pointer input at all. */
    readonly interactive: boolean;
    t(key: string, opts?: any): string;
    onLayerChanged(layer: GLAnnotationLayer, kind: string): void;
    /** The layer's region views changed (a split slide opened, or its crop became known). */
    onRegionViewsChanged?(layer: GLAnnotationLayer): void;
    markDirty(viewer: any): void;
    log(level: "warn" | "error", ...args: any[]): void;
}

/** Style the module defines for regions of interest (see `index.ts`). */
export const ROI_STYLE = "annotations-gl.roi";

/** Changes above this many annotations are applied without an undo entry. */
export const HISTORY_LIMIT = 50_000;

type State = Map<number, AnnotationRecord | null>;

/** Cached labels kept before the cache is dropped and refilled from what is in view. */
const LABEL_CACHE_LIMIT = 20_000;
/** How far a release may be from its press and still be a click while the slide is held still. */
const CLICK_TOLERANCE_PX = 5;
/** A piece a boolean cuts off smaller than this many screen pixels is a crumb, not an annotation. */
const MIN_PIECE_CELLS = 16;
/**
 * Priority of the handlers that decide whether a gesture reaches the viewer.
 * They must run before anything that acts on the answer: the core kinetic-pan
 * controller launches its glide from `canvas-drag-end` at priority 100 and
 * reads `preventDefaultAction` there and on `canvas-drag` — after a handler
 * of ordinary priority it would coast the slide out of a stroke the tool kept.
 */
const GESTURE_GATE_PRIORITY = 1000;

function sameGeometry(store: AnnotationStore, slot: number, rec: AnnotationRecord): boolean {
    if (store.type[slot] !== rec.type) return false;
    const g = geometryOf(rec);
    if (!g) return true;
    if (store.ringCount(slot) !== g.rings.length) return false;
    for (let i = 0; i < g.rings.length; i++) {
        const a = store.ringView(slot, i), b = g.rings[i];
        if (a.length !== b.length) return false;
        for (let k = 0; k < a.length; k++) if (a[k] !== Math.fround(b[k])) return false;
    }
    const p = store.paramsOf(slot);
    const q = g.params || [];
    for (let i = 0; i < q.length; i++) if (p[i] !== Math.fround(q[i])) return false;
    if (rec.type === Shape.TEXT && (store.extra(slot)?.text ?? "") !== String((rec.params as any)?.text ?? "")) return false;
    return true;
}

export class GLAnnotationLayer implements AnnotationLayer {
    readonly store = new AnnotationStore();
    readonly layers = new LayerRegistry();
    readonly groups = new GroupRegistry();
    readonly chunks: ChunkIndex;
    /** Regions of interest of this viewer (see `roi.ts`). @internal */
    readonly roiIndex: RoiIndex;
    private _roiTimer: any = 0;
    readonly renderer: GLRenderer;
    readonly root: HTMLDivElement;
    private readonly _overlay: HTMLCanvasElement;
    private readonly _ctx: CanvasRenderingContext2D | null;

    private readonly _selection = new Set<number>();
    private _hover = -1;
    private _editing: Map<number, AnnotationRecord> | null = null;
    private _editBefore: Map<number, AnnotationRecord> | null = null;
    /** The brush stroke being painted: its engine session, the record drawn meanwhile, and the points not applied yet. */
    private _brush: {session: BrushSession; target: number; rec: AnnotationRecord; pending: number[]; cell: number} | null = null;
    /** id → working record shown until the GPU caught up with the committed edit. */
    private readonly _ghosts = new Map<number, AnnotationRecord>();
    /** id → armed (the change has been applied to the store). */
    private readonly _pendingReveal = new Map<number, boolean>();
    private readonly _textSlots = new Set<number>();
    /** The text annotation being typed into, in place. */
    private _textEdit: {slot: number; id: number; editor: TextEditor} | null = null;
    private _generation = 0;
    /**
     * Ids whose create a destination refused for good (and rolled back). The
     * item never existed there, so nothing may bring it back here: not a later
     * rollback, not an undo or redo of a step that touched it.
     */
    private readonly _lost = new Set<number>();
    private _destroyed = false;
    private _raf = 0;
    private _changeRaf = 0;
    private _changeKinds = new Set<string>();
    private _pressed = false;
    /** The current press gesture is withheld from the viewer (claimed, or the tool holds the slide). */
    private _gestureHeld = false;
    /** Where the current gesture was pressed, viewer-element pixels. */
    private _pressAt: {x: number; y: number} | null = null;
    /** The pointer moved away from the press during this gesture. */
    private _strayed = false;
    /** The navigate key is down: the active tool is bypassed, the viewer navigates. */
    private _navHeld = false;
    private _tracker: any = null;
    private readonly _handlers: [string, (e: any) => void][] = [];
    private _lastView: ScreenView | null = null;
    /** Coordinate warnings already logged (once per layer each). */
    private _viewWarned = {fallback: false, none: false};
    /** What annotations are seen through: one view, or one per region of a split slide (`region-views.ts`). */
    private _views: RegionView[] = [];
    private _viewsKey = "";
    /** Screen view per entry of `_views`, this frame. */
    private _screenViews: (ScreenView | null)[] = [];
    /** The view the pointer works in: picked under the pointer, held for a whole gesture. */
    private _activeView = 0;
    private _viewLocked = false;
    private _hoverPending: Pt | null | undefined = undefined;
    private _offPresets: (() => void) | null = null;
    private readonly _offs: (() => void)[] = [];
    /** slot → attached display value (transient, never exported). */
    private readonly _displayValues = new Map<number, string>();
    private readonly _labelCache = new Map<number, LabelValue>();
    private readonly _pills = new ValuePillCache();
    /** The toolbar pill as last drawn (CSS px), for pointer routing. */
    private _pill: {x: number; y: number; id: number; layout: ToolbarLayout} | null = null;
    private _pillPressed = false;
    private _pillHover = false;
    /** The pointer is on the toolbar pill (anywhere, not only on a button). */
    private _pillOver = false;
    private _pillRec: {slot: number; revision: number; rec: AnnotationRecord} | null = null;
    private _primary = -1;
    private _lastCommit: Promise<void> = Promise.resolve();
    private _primaryDirty = true;
    private readonly _tints = new Map<string, Tint>();
    /** What density handling withheld in the last frame (`density.ts`); picking follows it. */
    private _density: DensityPlan | null = null;
    /** Class and layer table revisions the chunks' drawable counts were taken at. */
    private _densityRev = "";
    private _countFormat: Intl.NumberFormat | null = null;

    /** Annotations carrying each style index (index 0 unused); drives the animation loop. */
    private readonly _styleCount = new Uint32Array(256);
    /** owner id → slots that owner hides. An annotation shows only when no owner hides it. */
    private readonly _hidden = new Map<string, Set<number>>();
    private _highlight = -1;
    /** Origin of the store mutations being applied right now (read by the store listeners). */
    private _origin: ChangeOrigin = "api";
    /** Mutations being applied are data management: they must not mark the slide unsaved. */
    private _silent = false;
    private _secondary = false;
    /** The right button is driving the tool as the left one would (`Tool.secondaryGesture`). */
    private _secondaryDraw = false;
    private _secondaryPressed = false;
    private _button: "primary" | "secondary" = "primary";
    /** Every filter in force: the module's page-wide ones, then each owner's. */
    private _filters: AnnotationFilterSpec[] = [];
    private _pageFilters: AnnotationFilterSpec[] = [];
    private readonly _filterOwners = new OwnedFilters();
    private _compiledFilters: ReturnType<typeof compileFilters> | null = null;
    /** 1 = rejected by the declarative filters. */
    private _filterHidden = new Uint8Array(0);
    /** owner id → preview records (rings already derived). */
    private readonly _previews = new Map<string, AnnotationRecord[]>();
    /** Tool instances of this layer, created on first use. */
    private readonly _toolInstances = new Map<string, Tool>();
    private _tool: Tool;
    /** What this layer's tools are handed (slot-based); the layer's own API is id-based. @internal */
    readonly toolHost: ToolHost = createToolHost(this);

    constructor(private host: LayerHost, readonly viewer: any) {
        const s = host.settings;
        this.chunks = new ChunkIndex(this.store, host.chunkCapacity);
        this.roiIndex = new RoiIndex(this.store, this.chunks, host.presets);
        this.layers.enabled = host.layersEnabled !== false;

        const doc = viewer.canvas.ownerDocument as Document;
        this.root = doc.createElement("div");
        this.root.className = "annotations-gl-layer";
        Object.assign(this.root.style, {position: "absolute", left: "0", top: "0", width: "100%", height: "100%",
            pointerEvents: "none", overflow: "hidden"});
        const glCanvas = doc.createElement("canvas");
        const overlay = doc.createElement("canvas");
        for (const c of [glCanvas, overlay]) {
            Object.assign(c.style, {position: "absolute", left: "0", top: "0", width: "100%", height: "100%", pointerEvents: "none"});
            this.root.appendChild(c);
        }
        this._overlay = overlay;
        this._ctx = overlay.getContext("2d");
        viewer.canvas.appendChild(this.root);

        this.renderer = new GLRenderer(glCanvas, this.store, this.chunks, host.presets, () => this.layers, s, host.styles);
        this.chunks.onRetire = c => this.renderer.freeChunk(c);
        this.renderer.onBuilt = built => this._onBuilt(built);

        // `toolById` reads the map above; the fallback only serves a host without tools.
        this._tool = this.toolById("select") ?? new SelectTool(this.toolHost);
        this._offs.push(host.tools.on((ev, desc) => {
            if (ev !== "removed") return;
            const inst = this._toolInstances.get(desc.id);
            if (!inst) return;
            if (inst === this._tool) this.setTool("select");
            this._toolInstances.delete(desc.id);
        }));

        this._wireStore();
        this._offs.push(this.roiIndex.on((added, removed) => this._onRoisChanged(added, removed)));
        this._offs.push(() => this.roiIndex.destroy());
        this._wireViewer();
        this._offPresets = host.presets.on(() => { this._labelCache.clear(); this.requestRender(); });
        this._offs.push(host.labelProviders.on(() => this.invalidateLabels()));
        this._offs.push(host.styles.on((ev, style) => {
            // A removed style's column is free for the next definition: nothing may keep pointing at it.
            if (ev === "removed") this._dropStyleIndex(style.index);
            this.requestRender();
        }));
        this._offs.push(host.pillSlots.on(() => this.requestRender()));
        whenIconFontReady(doc).then(() => this.requestRender());
        this.layers.on(() => { this.requestRender(); this._changed("layers"); });
    }

    // ================================================================ wiring

    private _wireStore() {
        const st = this.store;
        st.on("added", slots => {
            this.chunks.insert(slots);
            this.renderer.markSlots(slots);
            if (this.split) this._attributeRegions(slots);
            for (const s of slots) {
                if (st.type[s] === Shape.TEXT) this._textSlots.add(s);
                if (st.group[s] && this.groups.hidden[st.group[s]]) this.renderer.setTransient(s, Flag.FILTERED, true);
            }
            if (this._compiledFilters) this._refilter(slots);
            this.requestRender();
            this._changed("added");
            this._emitSlots("annotation-create", slots);
        });
        st.on("removed", slots => {
            this.chunks.remove(slots);
            this.renderer.markSlots(slots);
            let sel = false;
            for (const s of slots) {
                this._textSlots.delete(s);
                if (this._textEdit?.slot === s) this._closeTextEdit(false);
                this._displayValues.delete(s);
                this._labelCache.delete(s);
                if (this._selection.delete(s)) sel = true;
                if (this._hover === s) this._hover = -1;
                if (this._highlight === s) this._highlight = -1;
                const style = this.renderer.setStyle(s, 0);
                if (style) this._styleCount[style]--;
                this.renderer.setExtra(s, 0xff, false);
                for (const set of this._hidden.values()) set.delete(s);
            }
            this.requestRender();
            this._changed("removed");
            this._emitSlots("annotation-delete", slots);
            if (sel) this._selectionChanged(false);
        });
        st.on("updated", slots => {
            this.chunks.update(slots, true);
            this.renderer.markSlots(slots);
            if (this.split) this._attributeRegions(slots);
            for (const s of slots) {
                if (st.type[s] === Shape.TEXT) this._textSlots.add(s); else this._textSlots.delete(s);
                this._labelCache.delete(s);
            }
            if (this._compiledFilters) this._refilter(slots);
            this.requestRender();
            this._changed("updated");
            this._emitSlots("annotation-update", slots, {kind: "geometry"});
        });
        st.on("flags", slots => {
            this.renderer.markSlots(slots);
            for (const s of slots) this._labelCache.delete(s);
            if (this._compiledFilters) this._refilter(slots);
            this.requestRender();
            this._changed("updated");
            this._emitSlots("annotation-update", slots, {kind: "properties"});
        });
        st.on("meta", slots => {
            for (const s of slots) this._labelCache.delete(s);
            if (this._compiledFilters?.needsAuthor) this._refilter(slots);
            this.requestRender();
            this._changed("meta");
            this._emitSlots("annotation-update", slots, {kind: "meta"});
        });
        st.on("cleared", () => {
            this.chunks.rebuild(c => this.renderer.freeChunk(c));
            this.renderer.transient.fill(0);
            this.renderer.style.fill(0);
            this.renderer.extra.fill(0);
            this.renderer.region.fill(NO_REGION);
            this._styleCount.fill(0);
            this._hidden.clear();
            this._highlight = -1;
            this._filterHidden.fill(0);
            this._previews.clear();
            this.renderer.markAll();
            this._selection.clear();
            this._textSlots.clear();
            this._closeTextEdit(false);
            this._displayValues.clear();
            this._labelCache.clear();
            this._hover = -1;
            this.requestRender();
            this._changed("cleared");
            this._selectionChanged(false);
        });
    }

    private _on(name: string, fn: (e: any) => void, priority?: number) {
        if (priority === undefined) this.viewer.addHandler(name, fn);
        else this.viewer.addHandler(name, fn, null, priority);
        this._handlers.push([name, fn]);
    }

    private _wireViewer() {
        this._on("update-viewport", () => this.render());
        this._on("resize", () => this.requestRender());
        // A new slide may bring another scale, hence other units.
        this._on("open", () => { this._labelCache.clear(); this._syncPlane(); this.requestRender(); });
        // The focal plane is a uniform: switching it touches no geometry (see renderer.ts).
        this._on("z-depth-changed", () => this._syncPlane());
        this._on("canvas-press", e => {
            this._gestureHeld = false;
            this._pressAt = null;
            this._strayed = false;
            if (!this._enabled()) return;
            if (this._pillZoneAt(e.position)) {
                // The pill is chrome: a press on it never reaches the tool or pans the slide.
                this._pillPressed = true;
                e.preventDefaultAction = true;
                return;
            }
            // Navigation is held by the key: the gesture belongs to the viewer.
            if (this._navHeld) return;
            // The viewer keeps a press from moving focus, so the editor never blurs: finish it here.
            this._closeTextEdit(true);
            this._button = "primary";
            this._secondaryDraw = false;
            this._pressAt = e.position ? {x: e.position.x, y: e.position.y} : null;
            // A gesture stays in the region it started in.
            this._viewLocked = false;
            const p = this._toImage(e.position);
            this._viewLocked = this.split;
            this._pressed = !!p && this._tool.onPress(p, e);
            // A tool that holds the slide still does so for the whole gesture,
            // whether or not it has a use for this particular press.
            // An unmappable press (no view yet) leaves the slide to the viewer.
            this._gestureHeld = !!p && (this._pressed || this._navLocked());
            if (this._gestureHeld) e.preventDefaultAction = true;
        }, GESTURE_GATE_PRIORITY);
        this._on("canvas-drag", e => {
            if (this._pillPressed || this._gestureHeld) e.preventDefaultAction = true;
            // Once the pointer has left the press it is a drag for good: a lasso
            // closed back onto its starting point is not a click.
            if (!this._strayed && !this._nearPress(e.position)) this._strayed = true;
            if (!this._pressed) return;
            const p = this._toImage(e.position);
            if (p) this._tool.onDrag(p, e);
        }, GESTURE_GATE_PRIORITY);
        this._on("canvas-drag-end", e => {
            // No flick out of a gesture the tool kept.
            if (this._pillPressed || this._gestureHeld) e.preventDefaultAction = true;
        }, GESTURE_GATE_PRIORITY);
        this._on("canvas-pinch", e => {
            if (!this._enabled() || !this._navLocked()) return;
            e.preventDefaultPanAction = true;
            if (this._tool.navigation === "off") {
                e.preventDefaultZoomAction = true;
                e.preventDefaultRotateAction = true;
            }
        }, GESTURE_GATE_PRIORITY);
        this._on("canvas-release", e => {
            this._pillPressed = false;
            if (!this._pressed) { this._viewLocked = false; return; }
            this._pressed = false;
            const p = this._toImage(e.position);
            this._viewLocked = false;
            if (p) this._tool.onRelease(p, e);
        });
        this._on("canvas-click", e => {
            if (!this._enabled()) return;
            const pos = this._clickPos(e);
            if (this._pillClick(e, pos)) { e.preventDefaultAction = true; return; }
            if (this._navHeld) return;
            const locked = this._navLocked();
            if (locked) e.preventDefaultAction = true;
            // With the slide held still there is no pan to tell a click from, so
            // distance alone decides: OSD's `quick` also wants the release within
            // 300 ms, which would drop a slow, careful click on a vertex.
            if (!(locked && this._pressAt ? !this._strayed && this._nearPress(pos) : e.quick)) return;
            const p = this._toImage(pos);
            if (p && this._tool.onClick(p, e)) e.preventDefaultAction = true;
        }, GESTURE_GATE_PRIORITY);
        this._on("canvas-double-click", e => {
            if (!this._enabled()) return;
            if (this._pillZoneAt(e.position)) { e.preventDefaultAction = true; return; }
            if (this._navHeld) return;
            if (this._navLocked()) e.preventDefaultAction = true;
            const p = this._toImage(e.position);
            if (p && this._tool.onDoubleClick(p, e)) e.preventDefaultAction = true;
        }, GESTURE_GATE_PRIORITY);
        this._on("canvas-scroll", e => {
            if (!this._enabled() || this._pillZoneAt(e.position) || this._navHeld) return;
            const p = this._toImage(e.position);
            if ((p && this._tool.onWheel(p, e)) || this._tool.navigation === "off") {
                e.preventDefaultAction = true;
                // Keep the page from scrolling under a wheel the tool used.
                e.preventDefault = true;
            }
        }, GESTURE_GATE_PRIORITY);
        this._on("canvas-nonprimary-press", e => {
            this._secondary = false;
            this._secondaryDraw = false;
            this._secondaryPressed = false;
            if (!this._enabled() || this._pillZoneAt(e.position)) return;
            const p = this._toImage(e.position);
            if (!p) return;
            const mode = this._tool.secondaryGesture;
            // The right button draws: with the class bound to it, or with the tool's own meaning for it.
            if (e.button === 2 && !this._navHeld && this.host.editingEnabled === true
                && (mode === "always" || (mode === "preset" && this.host.hasSecondaryPreset?.() === true))) {
                this._closeTextEdit(true);
                this._button = "secondary";
                this._pressAt = {x: e.position.x, y: e.position.y};
                this._strayed = false;
                this._secondary = this._secondaryDraw = true;
                this._secondaryPressed = this._tool.onPress(p, e);
                return;
            }
            this._secondary = this._tool.onSecondaryPress(p, e);
        });
        this._on("canvas-nonprimary-release", e => {
            if (!this._secondary) return;
            const p = this._toImage(e.position);
            if (this._secondaryDraw) {
                // The same order a left-button gesture arrives in: release, then click.
                const pressed = this._secondaryPressed;
                this._secondaryDraw = this._secondaryPressed = false;
                if (!p) return;
                if (pressed) this._tool.onRelease(p, e);
                if (!this._strayed && this._nearPress(e.position)) this._tool.onClick(p, e);
                return;
            }
            if (p) this._tool.onSecondaryRelease(p, e);
        });
        this._on("canvas-exit", () => {
            this._setPillHover(false);
            this._setPillOver(false);
            // Only a frame already scheduled may carry the exit: `undefined` means
            // none is, and anything else would keep the next move from scheduling one.
            if (this._hoverPending !== undefined) this._hoverPending = null;
            this._tool.onMove(null);
        });
        const OSD = (globalThis as any).OpenSeadragon;
        if (OSD?.MouseTracker) {
            this._tracker = new OSD.MouseTracker({
                element: this.viewer.canvas,
                moveHandler: (e: any) => {
                    if (!this._enabled()) return;
                    if (this._secondaryDraw) {
                        // The viewer raises no drag for the right button: its moves are the drag.
                        if (!this._strayed && !this._nearPress(e.position)) this._strayed = true;
                        const q = this._toImage(e.position);
                        if (q && this._secondaryPressed) this._tool.onDrag(q, e);
                        else this._tool.onMove(q);
                        return;
                    }
                    const zone = this._pillZoneAt(e.position);
                    this._setPillHover(!!zone?.slot.slot.onClick);
                    this._setPillOver(this._onPill(e.position));
                    if (zone) return;
                    // Coalesce hover hit-tests to one per frame.
                    const first = this._hoverPending === undefined;
                    this._hoverPending = this._toImage(e.position);
                    if (first) requestAnimationFrame(() => {
                        const p = this._hoverPending;
                        this._hoverPending = undefined;
                        if (!this._destroyed) this._tool.onMove(p ?? null);
                    });
                },
            });
        }
    }

    private _enabled(): boolean {
        return !this._destroyed && this.host.interactive;
    }

    /** The active tool keeps the slide from navigating. */
    private _navLocked(): boolean {
        return this._tool.navigation !== "on" && !this._navHeld;
    }

    /** Was the pointer released where it was pressed (a click, however slow). */
    private _nearPress(pos: {x: number; y: number} | undefined): boolean {
        const a = this._pressAt;
        return !!a && !!pos && (pos.x - a.x) ** 2 + (pos.y - a.y) ** 2 <= CLICK_TOLERANCE_PX ** 2;
    }

    /**
     * Hand the pointer back to the viewer while a key is held, without leaving
     * the tool: an unfinished drawing stays as it is and resumes on release.
     * Refused in the middle of a stroke.
     */
    setNavigationHeld(on: boolean): boolean {
        if (on && this._pressed) return false;
        if (this._navHeld === !!on) return true;
        this._navHeld = !!on;
        this.setCursor(on ? "grab" : this._tool.cursor);
        return true;
    }

    get navigationHeld(): boolean { return this._navHeld; }

    // ================================================================ view

    private _referenceImage(): any {
        return this.viewer.scalebar?.getReferencedTiledImage?.() || this.viewer.world?.getItemAt?.(0);
    }

    /**
     * Re-read the views (a handful of world items: cheap enough per frame, and it
     * follows a split, a reopen or a region whose size arrived late without any
     * event wiring). A changed set re-attributes annotations to regions.
     */
    private _syncViews() {
        if (!this._viewWarned.fallback && !hasCoreFrames(this.viewer)) {
            this._viewWarned.fallback = true;
            this.host.log("warn", "[annotations-gl] core has no viewer.regionFrames: un-split fallback, split slides unsupported");
        }
        const views = regionViewsOf(this.viewer);
        const key = views.map(v => v.rect ? `${v.index}:${v.rect.minX},${v.rect.minY},${v.rect.maxX},${v.rect.maxY}` : "-").join("|");
        this._views = views;
        if (key === this._viewsKey) return;
        this._viewsKey = key;
        if (this._activeView >= views.length) this._activeView = 0;
        this._attributeRegions(this.store.slots());
        this.host.onRegionViewsChanged?.(this);
    }

    /**
     * The parent slide's id when this viewer shows split regions of it (also
     * before the crop is known), else null.
     */
    splitParent(): string | null {
        return this._views[0]?.parentId ?? splitParentOf(this.viewer);
    }

    /** Whether the slide is shown split into regions. */
    get split(): boolean {
        return isSplit(this._views);
    }

    /** The views annotations are shown through (parent-global coordinates). */
    regionViews(): readonly RegionView[] {
        return this._views;
    }

    private _attributeRegions(slots: Iterable<number>) {
        const split = isSplit(this._views), bb = this.store.bbox, r = this.renderer;
        // One region per viewer (`sidebyside`): everything this viewer holds is its region's.
        if (split && this._views.length === 1) {
            for (const s of slots) r.setRegion(s, this._views[0].index);
            return;
        }
        for (const s of slots) {
            const b = s * 4;
            r.setRegion(s, split ? attributeBox(this.viewer, bb[b], bb[b + 1], bb[b + 2], bb[b + 3]) : NO_REGION);
        }
    }

    private _screenView(m: number[] | null): ScreenView | null {
        if (!m) return null;
        return {
            m, scale: Math.hypot(m[0], m[1]),
            cssW: this.root.clientWidth, cssH: this.root.clientHeight,
            dpr: (globalThis as any).devicePixelRatio || 1,
        };
    }

    /** The screen view of the view the pointer works in (the only one when not split). */
    view(): ScreenView | null {
        this._syncViews();
        this._screenViews = this._views.map(v => this._screenView(viewMatrix(this.viewer, v)));
        return this._screenViews[this._activeView] ?? this._screenViews.find(Boolean) ?? null;
    }

    /** Image box the overlay covers: every region's on a split slide. */
    private _overlayBounds(v: ScreenView, marginPx: number) {
        const one = (sv: ScreenView) => GLRenderer.viewBounds({matrix: sv.m, cssW: sv.cssW, cssH: sv.cssH, dpr: sv.dpr}, marginPx);
        if (this._screenViews.length < 2) return one(v);
        let out: Bounds | null = null;
        for (const sv of this._screenViews) {
            const b = sv && one(sv);
            if (!b) continue;
            out = out ? {minX: Math.min(out.minX, b.minX), minY: Math.min(out.minY, b.minY),
                maxX: Math.max(out.maxX, b.maxX), maxY: Math.max(out.maxY, b.maxY)} : b;
        }
        return out;
    }

    /** Screen view an annotation is drawn through: its region's on a split slide. */
    private _viewOfSlot(slot: number, fallback: ScreenView): ScreenView {
        if (this._screenViews.length < 2) return fallback;
        const r = this.renderer.region[slot];
        const i = this._views.findIndex(v => v.index === r);
        return (i >= 0 && this._screenViews[i]) || fallback;
    }

    /** Region index the pointer works in, or -1 when the slide is not split. */
    private _activeRegion(): number {
        return this.split ? this._views[this._activeView]?.index ?? -1 : -1;
    }

    /** On a split slide, make the view under a screen point the active one. */
    private _pickView(pos: any) {
        if (!pos || !this.split || this._viewLocked) return;
        const hit = viewAt(this.viewer, this._views, pos.x, pos.y);
        if (!hit) return;
        const i = this._views.indexOf(hit.view);
        if (i !== this._activeView) {
            this._activeView = i;
            this._lastView = this._screenViews[i] ?? this._lastView;
        }
    }

    /**
     * A `canvas-click` position as raw canvas px. Vendored OSD mirrors it under a
     * viewport flip before raising the event (press/drag/release it does not),
     * while view matrices map to raw canvas px. See UPSTREAM.md.
     */
    private _clickPos(e: any): {x: number; y: number} | undefined {
        const pos = e?.position, vp = this.viewer?.viewport;
        if (!pos || !vp?.getFlip?.()) return pos;
        return {x: (vp.getContainerSize?.()?.x ?? 0) - pos.x, y: pos.y};
    }

    private _toImage(pos: any): Pt | null {
        if (!this._lastView) this._lastView = this.view();
        this._pickView(pos);
        const v = this._lastView;
        if (!v && pos && !this._viewWarned.none && this.viewer?.world?.getItemCount?.() > 0) {
            // A slide is open but nothing maps the canvas to it: say so once instead of
            // silently dropping every gesture.
            this._viewWarned.none = true;
            this.host.log("warn", "[annotations-gl] no region frames, pointer input disabled"
                + (hasCoreFrames(this.viewer) ? "" : " (core lacks viewer.regionFrames)"));
        }
        if (!v || !pos) return null;
        const [a, b, c, d, e, f] = v.m;
        const det = a * d - b * c;
        if (!det) return null;
        const X = pos.x - e, Y = pos.y - f;
        return {x: (d * X - c * Y) / det, y: (-b * X + a * Y) / det};
    }

    /** Image (parent-global) box → OSD viewport rectangle, through the view that shows it. */
    private _viewportRect(b: Bounds): any {
        const OSD = (globalThis as any).OpenSeadragon;
        if (!OSD) return null;
        this._syncViews();
        const r = attributeBox(this.viewer, b.minX, b.minY, b.maxX, b.maxY);
        const view = this._views.find(v => v.index === r) ?? this._views[this._activeView] ?? this._views[0];
        const m = view && viewMatrix(this.viewer, view);
        if (!m) return null;
        // Through the region's screen matrix, so its offset, rotation and flip all count.
        // The matrix mirrors the canvas for a viewport flip and `pointFromPixel` does not
        // undo that: un-mirror first, or the rectangle lands mirrored about the centre.
        const vp = this.viewer.viewport;
        const cw = typeof vp.getFlip === "function" && vp.getFlip() === true ? vp.getContainerSize?.()?.x ?? 0 : null;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const [x, y] of [[b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY]]) {
            const sx = m[0] * x + m[2] * y + m[4];
            const p = vp.pointFromPixel(new OSD.Point(cw === null ? sx : cw - sx, m[1] * x + m[3] * y + m[5]), true);
            minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
            minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
        }
        return new OSD.Rect(minX, minY, maxX - minX, maxY - minY);
    }

    // ================================================================ focal plane (z-stack)

    /** Current focal plane of the viewer's z-stack, or -1 when it has none. */
    currentPlane(): number {
        const r = this.viewer.__depthController?.getRange?.();
        return r && r.count > 1 && Number.isInteger(r.index) ? r.index : -1;
    }

    private _syncPlane() {
        const z = this.currentPlane();
        if (this.renderer.zPlane === z) return;
        this.renderer.zPlane = z;
        // Every chunk's drawable count (density) changes with the plane.
        for (const c of this.chunks.chunks) c.drawn = -1;
        // Nothing hidden by the plane may stay selected or hovered.
        if (z >= 0) {
            const off = Array.from(this._selection).filter(s => !this._onPlane(s));
            if (off.length) this.select(off, "remove", false);
            if (this._hover >= 0 && !this._onPlane(this._hover)) this.setHover(-1);
        }
        this.requestRender();
    }

    /** Whether an annotation is on the current focal plane (always, without a z-stack). */
    private _onPlane(slot: number): boolean {
        const z = this.renderer.zPlane;
        if (z < 0) return true;
        const a = this.store.zMin[slot];
        return a === Z_ALL || (z >= a && z <= this.store.zMax[slot]);
    }

    /** The plane range a new annotation gets: the current plane, or every plane without a z-stack. */
    private _newZRange(): [number, number] | undefined {
        const z = this.currentPlane();
        return z >= 0 ? [z, z] : undefined;
    }

    /** Image point under a client (page) position, through this layer's transform. */
    imagePointFromClient(clientX: number, clientY: number): Pt | null {
        const r = this.root.getBoundingClientRect();
        return this._toImage({x: clientX - r.left, y: clientY - r.top});
    }

    /** Image size of the referenced slide, when known. */
    imageSize(): {w: number; h: number} | null {
        const ti = this._referenceImage();
        // A region's own size is a crop: annotations live in the parent slide's pixels.
        const parent = ti?.source?.getParentId?.() ? ti.source.getParentDimensions?.() : null;
        if (parent && parent.x > 0 && parent.y > 0) return {w: parent.x, h: parent.y};
        const d = ti?.source?.dimensions;
        return d && d.x > 0 && d.y > 0 ? {w: d.x, h: d.y} : null;
    }

    requestRender() {
        if (this._raf || this._destroyed) return;
        this._raf = requestAnimationFrame(() => {
            this._raf = 0;
            this.render();
        });
    }

    render() {
        if (this._destroyed) return;
        this._flushBrush();
        const v = this.view();
        this._lastView = v;
        const ctx = this._ctx;
        const W = Math.max(1, Math.round(this.root.clientWidth * (v?.dpr ?? 1)));
        const H = Math.max(1, Math.round(this.root.clientHeight * (v?.dpr ?? 1)));
        if (this._overlay.width !== W || this._overlay.height !== H) {
            this._overlay.width = W;
            this._overlay.height = H;
        }
        if (ctx) {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, W, H);
        }
        if (!v) {
            this.renderer.draw({matrix: [0, 0, 0, 0, 0, 0], cssW: 1, cssH: 1, dpr: 1});
            return;
        }
        this.renderer.zGhost = this.host.settings.zOffPlane === "ghost" ? Z_GHOST_ALPHA : 0;
        const view: ViewState = {matrix: v.m, cssW: v.cssW, cssH: v.cssH, dpr: v.dpr};
        if (this.split) {
            const passes: ViewPass[] = [];
            this._views.forEach((rv, i) => {
                const sv = this._screenViews[i];
                if (sv && rv.rect) passes.push({matrix: sv.m, region: rv.index, rect: rv.rect});
            });
            view.passes = passes;
        }
        this._density = this._planDensity(v, view);
        this.renderer.draw(view, this._density, this._density ? this._markedChunks() : null);
        if (ctx) {
            ctx.setTransform(v.dpr, 0, 0, v.dpr, 0, 0);
            this._drawOverlay(ctx, v);
        }
        this._placeTextEdit(v);
        if (this.renderer.needsAnotherFrame || this._animating()) this.requestRender();
    }

    private _drawOverlay(ctx: CanvasRenderingContext2D, v: ScreenView) {
        const s = this.host.settings;
        // Text annotations (their glyphs are not GPU geometry).
        const vb = this._overlayBounds(v, 64);
        if (vb && this._textSlots.size) {
            let n = 0;
            for (const slot of this._textSlots) {
                if (n >= s.labelMaxCount) break;
                if (!this._drawable(slot) || slot === this._textEdit?.slot) continue;
                const b = slot * 4, bb = this.store.bbox;
                if (bb[b + 2] < vb.minX || bb[b] > vb.maxX || bb[b + 3] < vb.minY || bb[b + 1] > vb.maxY) continue;
                const rec = recordOf(this.store, this.host.presets, this.layers, slot, this.groups);
                if (!rec) continue;
                drawText(ctx, this._viewOfSlot(slot, v), rec, this._color(rec.presetId));
                n++;
            }
        }
        const style = (rec: AnnotationRecord, selected: boolean) => {
            const slot = rec.id === undefined ? -1 : this.store.slotOf(rec.id);
            const st = slot >= 0 ? this.host.styles.byIndex(this.renderer.style[slot] ?? 0) : undefined;
            return {
                color: st?.color ?? this._color(rec.presetId),
                fillOpacity: st?.fillOpacity ?? s.fillOpacity,
                strokePx: s.strokePx * (st?.strokeScale ?? 1),
                selected,
                dashed: !!rec.private || !!st?.dash,
            };
        };
        const viewOf = (rec: AnnotationRecord) => {
            const slot = rec.id === undefined ? -1 : this.store.slotOf(rec.id);
            return slot >= 0 ? this._viewOfSlot(slot, v) : v;
        };
        for (const rec of this._ghosts.values()) drawRecord(ctx, viewOf(rec), rec, style(rec, this._isSelectedId(rec.id)));
        if (this._editing) {
            const many = this._editing.size > 2000;
            for (const rec of this._editing.values()) {
                if (many) {
                    const b = rec.rings[0];
                    if (!b?.length) continue;
                    drawRecord(ctx, viewOf(rec), {...rec, type: Shape.POLYLINE, rings: [b.slice(0, 4)]}, style(rec, true));
                } else {
                    drawRecord(ctx, viewOf(rec), rec, style(rec, true));
                }
            }
        }
        // A stroke that starts a new annotation: there is no slot to edit yet.
        const fresh = this._brush && this._brush.target < 0 ? this._brush.rec : null;
        if (fresh?.rings.length) drawRecord(ctx, v, fresh, style(fresh, false));
        for (const recs of this._previews.values()) {
            for (const rec of recs) {
                drawRecord(ctx, v, rec, {color: this._color(rec.presetId || this.host.activePresetId()),
                    fillOpacity: s.fillOpacity * 0.6, strokePx: s.strokePx, dashed: true});
            }
        }
        this._tool.draw(ctx, v);
        this._drawPills(ctx, v);
    }

    // ================================================================ labels + pills

    private _warned = new Set<string>();

    private _warnOnce(what: string, id: string, e: unknown) {
        const key = `${what}:${id}`;
        if (this._warned.has(key)) return;
        this._warned.add(key);
        this.host.log("warn", `[annotations-gl] ${what} '${id}' failed:`, e);
    }

    private _metricsOfSlot(slot: number): Metrics {
        const st = this.store;
        const rings: Float32Array[] = [];
        for (let i = 0, n = st.ringCount(slot); i < n; i++) rings.push(st.ringView(slot, i));
        return metricsOf(st.type[slot], rings);
    }

    private _labelOfSlot(slot: number): LabelValue {
        const hit = this._labelCache.get(slot);
        if (hit) return hit;
        const st = this.store;
        if (!st.isLive(slot)) return EMPTY_LABEL;
        const value = resolveLabel({
            type: st.type[slot],
            displayValue: this._displayValues.get(slot),
            providers: this.host.labelProviders,
            record: () => this.recordOf(slot),
            ctx: {viewer: this.viewer, layer: this},
            presetMeta: this.host.presets.byIndex(st.preset[slot])?.meta,
            meta: st.extra(slot)?.meta,
            metrics: () => this._metricsOfSlot(slot),
            units: scalebarUnits(this.viewer.scalebar),
            onProviderError: (id, e) => this._warnOnce("label provider", id, e),
        });
        // Bounded: only what was on screen is ever cached, but panning a slide of
        // millions would otherwise accumulate every label ever shown.
        if (this._labelCache.size >= LABEL_CACHE_LIMIT) this._labelCache.clear();
        this._labelCache.set(slot, value);
        return value;
    }

    private _tintOfSlot(slot: number) {
        const color = this.host.presets.byIndex(this.store.preset[slot])?.color ?? "";
        let t = this._tints.get(color);
        if (!t) {
            if (this._tints.size > 512) this._tints.clear();
            this._tints.set(color, t = tintOf(color));
        }
        return t;
    }

    /** The selected annotation that carries the toolbar pill: the last one selected. */
    private _primarySlot(): number {
        if (this._primaryDirty) {
            let last = -1;
            for (const s of this._selection) last = s;
            this._primary = last;
            this._primaryDirty = false;
        }
        return this._primary;
    }

    private _drawPills(ctx: CanvasRenderingContext2D, v: ScreenView) {
        this._pill = null;
        const s = this.host.settings;
        const alpha = Math.min(1, s.strokeOpacity * 2);
        if (alpha <= 0) return;
        // No toolbar while a shape is being dragged or drawn: it would sit on stale geometry.
        const primary = !this._editing && !this._tool.busy ? this._primarySlot() : -1;
        this._drawClusterPills(ctx, v, alpha);
        if (s.showLabels || s.commentsEnabled) this._drawValuePills(ctx, v, primary, alpha);
        if (primary >= 0 && this._drawable(primary)) this._drawToolbarPill(ctx, v, primary, alpha);
    }

    private _drawValuePills(ctx: CanvasRenderingContext2D, v: ScreenView, primary: number, alpha: number) {
        const s = this.host.settings;
        const max = s.labelMaxCount;
        const vb = this._overlayBounds(v, 0);
        if (!vb || !(v.scale > 0) || max <= 0) return;
        const st = this.store, bb = st.bbox;
        const minImg = s.labelMinPx / v.scale;
        const valued = this._displayValues;
        const picked: number[] = [];
        for (const c of this.chunks.query(vb.minX, vb.minY, vb.maxX, vb.maxY)) {
            // Chunks of features too small to label are skipped whole, which is
            // what keeps this loop cheap over a slide of nuclei. Points have no
            // size, so they are labelled only when a value was attached to them.
            if (c.maxSize < minImg && !valued.size) continue;
            for (let i = 0; i < c.count; i++) {
                const slot = c.members[i];
                const b = slot * 4;
                if (bb[b + 2] - bb[b] < minImg && bb[b + 3] - bb[b + 1] < minImg
                    && !(isMarkerCode(st.type[slot]) && valued.has(slot))) continue;
                if (bb[b + 2] < vb.minX || bb[b] > vb.maxX || bb[b + 3] < vb.minY || bb[b + 1] > vb.maxY) continue;
                const t = st.type[slot];
                if (!t || t === Shape.TEXT || slot === primary) continue;
                if (!this._drawable(slot) || this._editing?.has(slot)) continue;
                picked.push(slot);
                // Too many to read: draw none, rather than an arbitrary subset that
                // flickers as the view moves.
                if (picked.length > max) return;
            }
        }
        if (!picked.length) return;
        const doc = this.root.ownerDocument;
        ctx.save();
        ctx.globalAlpha = alpha;
        for (const slot of picked) {
            const text = s.showLabels ? this._labelOfSlot(slot).text : "";
            const commented = s.commentsEnabled && hasLiveComments(st.extra(slot)?.comments);
            const bmp = this._pills.get(doc, text, this._tintOfSlot(slot), commented, v.dpr);
            if (!bmp) continue;
            const b = slot * 4;
            const [cx, cy] = toScreen(this._viewOfSlot(slot, v), (bb[b] + bb[b + 2]) / 2, (bb[b + 1] + bb[b + 3]) / 2);
            // A point's pill sits above its marker instead of covering it.
            drawPillBitmap(ctx, bmp, cx, isMarkerCode(st.type[slot]) ? cy - pointPxAt(s, v.scale) - bmp.h / 2 - 2 : cy, v.dpr);
        }
        ctx.restore();
    }

    /** Record of the toolbar annotation, re-read only when the store changed. */
    private _pillRecord(slot: number): AnnotationRecord | null {
        const c = this._pillRec;
        if (c && c.slot === slot && c.revision === this.store.revision) return c.rec;
        const rec = this.recordOf(slot);
        this._pillRec = rec ? {slot, revision: this.store.revision, rec} : null;
        return rec;
    }

    private _drawToolbarPill(ctx: CanvasRenderingContext2D, v: ScreenView, slot: number, alpha: number) {
        const rec = this._pillRecord(slot);
        if (!rec) return;
        const slots = this.host.pillSlots.resolve(
            {viewer: this.viewer, layer: this, id: rec.id!, record: rec, label: this._labelOfSlot(slot)},
            (id, e) => this._warnOnce("pill slot", id, e));
        // A drawing tool needs the area next to the annotation: the pill docks to the viewport top.
        const placement = this._tool.pillPlacement === "anchored" ? "anchored" : "docked";
        const docked = placement === "docked";
        const layout = layoutToolbar(slots, canvasMeasure(ctx), {swatch: docked});
        if (!layout.zones.length) return;
        // The annotation's box as seen on screen (the view may be rotated).
        const b = this.store.bounds(slot);
        const sv = this._viewOfSlot(slot, v);
        let minX = Infinity, maxX = -Infinity, minY = Infinity;
        for (const [ix, iy] of [[b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY]]) {
            const [sx, sy] = toScreen(sv, ix, iy);
            if (sx < minX) minX = sx;
            if (sx > maxX) maxX = sx;
            if (sy < minY) minY = sy;
        }
        const {x, y} = placeToolbar(layout, {minX, maxX, minY}, v.cssW, v.cssH, placement);
        const tint = this._tintOfSlot(slot);
        // Hovering a docked pill points at what it belongs to.
        if (docked && this._pillOver) drawLeader(ctx, x + layout.w / 2, y + layout.h, (minX + maxX) / 2, minY, tint, alpha);
        drawToolbar(ctx, x, y, layout, tint, alpha);
        this._pill = {x, y, id: rec.id!, layout};
    }

    /** Whether a viewer-relative position lies on the toolbar pill. */
    private _onPill(pos: any): boolean {
        const p = this._pill;
        return !!p && !!pos && pos.x >= p.x && pos.x <= p.x + p.layout.w && pos.y >= p.y && pos.y <= p.y + p.layout.h;
    }

    private _setPillOver(on: boolean) {
        if (on === this._pillOver) return;
        this._pillOver = on;
        // Only a docked pill draws anything for it (the leader line).
        if (this._pill?.layout.swatch) this.requestRender();
    }

    /** Slot of the toolbar pill under a viewer-relative position, if the pill is there. */
    private _pillZoneAt(pos: any): PillZone | null {
        const p = this._pill;
        if (!p || !pos) return null;
        if (pos.x < p.x || pos.x > p.x + p.layout.w || pos.y < p.y || pos.y > p.y + p.layout.h) return null;
        const zones = p.layout.zones;
        // The pill's own padding belongs to the nearest slot.
        return zoneAt(p.layout, pos.x - p.x) ?? (pos.x - p.x < p.layout.w / 2 ? zones[0] : zones[zones.length - 1]) ?? null;
    }

    private _pillClick(e: any, pos: any = e.position): boolean {
        const p = this._pill;
        const zone = this._pillZoneAt(pos);
        if (!p || !zone) return false;
        const fn = zone.slot.slot.onClick;
        const rec = fn ? this.get(p.id) : null;
        if (fn && rec) {
            const o = e.originalEvent;
            const r = this.root.getBoundingClientRect();
            try {
                fn({
                    viewer: this.viewer, layer: this, id: p.id, record: rec, label: this.labelOf(p.id), event: o,
                    clientX: Number.isFinite(o?.clientX) ? o.clientX : r.left + e.position.x,
                    clientY: Number.isFinite(o?.clientY) ? o.clientY : r.top + e.position.y,
                });
            } catch (err) {
                this._warnOnce("pill slot", zone.slot.slot.id, err);
            }
        }
        return true;
    }

    private _setPillHover(on: boolean) {
        if (on === this._pillHover) return;
        this._pillHover = on;
        this.setCursor(on ? "pointer" : this._tool.cursor);
    }

    // ================================================================ events

    /** True while `setProps` writes: its update events carry `bookkeeping: true`. */
    private _bookkeeping = false;

    /** The state a committed change replaces, while it is being applied (see `_emitSlots`). */
    private _prior: State | null = null;

    private _withPrior(prior: State, apply: () => void) {
        const outer = this._prior;
        this._prior = prior;
        try { apply(); } finally { this._prior = outer; }
    }

    private _emitSlots(name: LayerEventName, slots: number[], extra: Record<string, unknown> = {}) {
        const n = slots.length;
        if (!n) return;
        const prior = this._prior;
        this.host.emit(name, {
            viewer: this.viewer, layer: this, count: n,
            ids: n > EVENT_IDS_LIMIT ? null : slots.map(s => this.store.rid[s]),
            origin: this._origin,
            // What an update or a delete replaced: one lookup per asked id, no copy per
            // event. Only for changes that went through `commit` (edits, undo, redo);
            // `load` / `evict` / imports keep no prior state.
            ...(prior && (name === "annotation-update" || name === "annotation-delete")
                ? {previous: (id: number) => prior.get(id) ?? null} : {}),
            ...(this._bookkeeping ? {bookkeeping: true} : {}),
            ...extra,
        });
    }

    private _selectionChanged(fromCanvas: boolean) {
        this._primaryDirty = true;
        this._changed("selection");
        const n = this._selection.size;
        this.host.emit("annotation-selection-changed", {
            viewer: this.viewer, layer: this, count: n,
            ids: n > EVENT_IDS_LIMIT ? null : this.selectedIds(), fromCanvas,
        });
    }

    private _isSelectedId(id: number | undefined): boolean {
        if (id === undefined) return false;
        const s = this.store.slotOf(id);
        return s >= 0 && this._selection.has(s);
    }

    private _color(presetId: string): string {
        return this.host.presets.byId(presetId)?.color ?? "#808080";
    }

    /**
     * `committed`: also true for an annotation that is hidden only because its
     * committed edit is still drawn as a ghost — it is on screen and its new
     * geometry is in the store, so it can be picked (a second brush stroke right
     * after the first must find it).
     */
    private _drawable(slot: number, committed = false): boolean {
        if (!this.store.isLive(slot)) return false;
        const t = this.renderer.transient[slot] ?? 0;
        if (t & Flag.FILTERED) return false;
        if ((t & Flag.HIDDEN) && !(committed && this._pendingReveal.get(this.store.idOf(slot)) === true)) return false;
        if (this.host.presets.byIndex(this.store.preset[slot])?.visible === false) return false;
        if (!this._onPlane(slot)) return false;
        const l = this.layers.byIndex(this.store.layer[slot]);
        return !l || (l.visible && !l.removed);
    }

    /** On a split slide the pointer reaches only annotations of the region it works in. */
    private _inActiveRegion(slot: number): boolean {
        const r = this._activeRegion();
        return r < 0 || this.renderer.region[slot] === r;
    }

    // ================================================================ density

    private _planDensity(v: ScreenView, view: ViewState): DensityPlan | null {
        const s = this.host.settings;
        if (!s.densityMode || s.densityMode === "off") return null;
        // A class or layer switched on or off changes every count at once.
        const rev = `${this.host.presets.revision}:${this.layers.revision}`;
        if (rev !== this._densityRev) {
            this._densityRev = rev;
            for (const c of this.chunks.chunks) c.drawn = -1;
        }
        return planDensity(this.chunks, {scale: v.scale, bounds: GLRenderer.viewBounds(view, 32)}, s,
            c => this._chunkStats(c));
    }

    /** Drawable members, drawable markers and median member size of a chunk (`Chunk.drawn` was stale). */
    private _chunkStats(c: Chunk) {
        const st = this.store, bb = st.bbox;
        const sizes = new Float32Array(c.count);
        let n = 0, points = 0;
        for (let i = 0; i < c.count; i++) {
            const slot = c.members[i];
            if (!this._drawable(slot)) continue;
            if (isMarkerCode(st.type[slot])) { points++; n++; continue; }
            const b = slot * 4;
            sizes[n++ - points] = Math.max(bb[b + 2] - bb[b], bb[b + 3] - bb[b + 1]);
        }
        const shapes = n - points;
        c.drawn = n;
        c.drawnPoints = points;
        c.medSize = shapes ? sizes.subarray(0, shapes).sort()[shapes >> 1] : 0;
    }

    /**
     * Chunks holding a selected, hovered or highlighted annotation — those draw
     * even where density handling withholds the rest. `null` when the selection
     * is too large to be worth listing.
     */
    private _markedChunks(): Set<Chunk> | null {
        if (this._selection.size > 4096) return null;
        const out = new Set<Chunk>();
        const add = (slot: number) => {
            const c = slot >= 0 ? this.chunks.chunkOf(slot) : undefined;
            if (c) out.add(c);
        };
        for (const slot of this._selection) add(slot);
        add(this._hover);
        add(this._highlight);
        return out;
    }

    /** Drawable and not withheld by density handling: what the pointer can reach. */
    private _pickable(slot: number): boolean {
        if (!this._drawable(slot, true) || !this._inActiveRegion(slot)) return false;
        const plan = this._density;
        if (!plan || this._selection.has(slot)) return true;
        const c = this.chunks.chunkOf(slot);
        const v = this._lastView;
        if (!c || !v) return true;
        const s = this.host.settings;
        const b = slot * 4, bb = this.store.bbox;
        const sizePx = Math.max(bb[b + 2] - bb[b], bb[b + 3] - bb[b + 1]) * v.scale;
        return !isWithheld(plan.mode, plan.suppressed.get(c) ?? Suppress.NONE, isMarkerCode(this.store.type[slot]),
            sizePx, s.lodPx, Math.min(s.cullPx ?? 0, s.lodPx));
    }

    /** Count pills of crowded regions (`cluster` density mode). Render-only: clicks pass through. */
    private _drawClusterPills(ctx: CanvasRenderingContext2D, v: ScreenView, alpha: number) {
        const pills = this._density?.pills;
        if (!pills?.length) return;
        if (!this._countFormat) {
            const lang = (globalThis as any).$?.i18n?.language;
            const opts: Intl.NumberFormatOptions = {notation: "compact", maximumFractionDigits: 1};
            try { this._countFormat = new Intl.NumberFormat(lang || undefined, opts); }
            catch { this._countFormat = new Intl.NumberFormat(undefined, opts); }
        }
        const doc = this.root.ownerDocument;
        const tint = tintOf(null);
        ctx.save();
        ctx.globalAlpha = alpha;
        for (const p of pills) {
            const bmp = this._pills.get(doc, this._countFormat.format(p.count), tint, false, v.dpr, COUNT_PILL_ICON);
            if (!bmp) continue;
            const [cx, cy] = toScreen(v, p.x, p.y);
            if (cx < -bmp.w || cy < -bmp.h || cx > v.cssW + bmp.w || cy > v.cssH + bmp.h) continue;
            drawPillBitmap(ctx, bmp, cx, cy, v.dpr);
        }
        ctx.restore();
    }

    private _onBuilt(built: Chunk[]) {
        if (!this._pendingReveal.size) return;
        const set = new Set(built);
        const v = this._lastView;
        const scale = (v?.scale ?? 1) * (v?.dpr ?? 1);
        const lod = this.host.settings.lodPx * (v?.dpr ?? 1);
        let changed = false;
        for (const [id, armed] of this._pendingReveal) {
            if (!armed) continue;
            const slot = this.store.slotOf(id);
            if (slot < 0) {
                this._pendingReveal.delete(id);
                this._ghosts.delete(id);
                changed = true;
                continue;
            }
            const c = this.chunks.chunkOf(slot);
            if (!c || !set.has(c) || c.dotsDirty) continue;
            if (c.dirty && c.maxSize * scale >= lod) continue;
            this.renderer.setTransient(slot, Flag.HIDDEN, false);
            this._pendingReveal.delete(id);
            this._ghosts.delete(id);
            changed = true;
        }
        if (changed) this.requestRender();
    }

    // ================================================================ change events

    private _changed(kind: string) {
        this._changeKinds.add(kind);
        if (kind !== "selection" && kind !== "layers" && kind !== "cleared" && !this._silent) this.host.markDirty(this.viewer);
        if (this._changeRaf) return;
        this._changeRaf = requestAnimationFrame(() => {
            this._changeRaf = 0;
            const kinds = Array.from(this._changeKinds);
            this._changeKinds.clear();
            if (!this._destroyed) for (const k of kinds) this.host.onLayerChanged(this, k);
        });
    }

    // ================================================================ state application (history)

    private _overwrite(slot: number, rec: AnnotationRecord) {
        const st = this.store;
        if (!sameGeometry(st, slot, rec)) applyGeometry(st, slot, rec);
        st.setPreset(slot, this.host.presets.indexFor(rec.presetId || undefined));
        st.setLayer(slot, this.layers.indexFor(rec.layerId));
        st.setGroup(slot, this.groups.indexFor(rec.group));
        st.setZ(slot, rec.zRange ?? null);
        const f = flagsOf(rec);
        for (const bit of [Flag.PRIVATE, Flag.LOCKED, Flag.READ_ONLY]) st.setFlag(slot, bit, (f & bit) !== 0);
        if (st.explicitOrder(slot) !== rec.order) {
            st.setOrder(slot, rec.order);
            for (const c of this.chunks.update([slot], false)) c.dirty = true;
        }
        st.patchExtra(slot, {
            // The persisted id is bookkeeping (`setUid`), not part of an edit: a
            // snapshot taken before the destination answered must not erase it.
            uid: rec.uid ?? st.extra(slot)?.uid, author: rec.author, created: rec.created,
            comments: rec.comments?.length ? rec.comments : undefined,
            meta: rec.meta && Object.keys(rec.meta).length ? rec.meta : undefined,
            label: rec.label, sessionID: rec.sessionID, foreign: rec.foreign,
            props: rec.props && Object.keys(rec.props).length ? rec.props : undefined,
            carry: rec.carry && Object.keys(rec.carry).length ? rec.carry : undefined,
            text: rec.type === Shape.TEXT ? String((rec.params as any)?.text ?? "") : undefined,
            roi: rec.roi ? true : undefined,
        });
    }

    private _applyState(state: State, origin: ChangeOrigin = "api", silent = false) {
        const prevOrigin = this._origin, prevSilent = this._silent;
        this._origin = origin;
        this._silent = silent;
        try {
            this._applyStateNow(state);
        } finally {
            this._origin = prevOrigin;
            this._silent = prevSilent;
        }
    }

    private _applyStateNow(state: State) {
        this.store.batch(() => {
            for (const [id, rec] of state) {
                const slot = this.store.slotOf(id);
                if (!rec) {
                    if (slot >= 0) this.store.remove(slot);
                } else if (slot < 0) {
                    insertRecord(this.store, this.host.presets, this.layers, {...rec, id}, undefined, this.groups);
                } else {
                    this._overwrite(slot, rec);
                }
                if (this._pendingReveal.has(id)) this._pendingReveal.set(id, true);
            }
        });
    }

    /** With layers switched off no record carries a layer: guards, history and persistence never see one. */
    private _dropLayerIds(state: State) {
        if (this.layers.enabled) return;
        for (const rec of state.values()) if (rec && rec.layerId !== undefined) delete rec.layerId;
    }

    /**
     * Ask the registered guards about every record of a change. Refused records
     * are taken out of `before`/`after` (the rest still goes through) and
     * reported once; a record a guard returned replaces the one in `after`.
     */
    private _guard(before: State, after: State, source: ChangeSource) {
        const guards = this.host.guards;
        const sync = this.host.sync?.active ? this.host.sync : undefined;
        const policies = this.host.policies;
        const refused: number[] = [];
        let reason: string | undefined, ownerId: string | undefined, kindOf: string | undefined;
        for (const [id, next] of Array.from(after)) {
            const prev = before.get(id) ?? null;
            if (!prev && !next) continue;
            const kind = !prev ? "create" : !next ? "delete" : "update";
            // The lock is enforced here, for every caller — not only the tools that ask `isEditable`.
            const lock = prev && (policies?.hasLockPolicies
                ? policies.lockState(prev, (owner, e) => this._warnOnce("lock policy", owner, e))
                : baseLockState(!!prev.locked, !!prev.readOnly));
            const verdict: GuardVerdict = lock && !lockAllows(lock, prev, next)
                ? {ok: false, after: next, reason: lock.reason || this.host.t("messages.locked"), ownerId: "lock"}
                : guards.run({kind, source, viewer: this.viewer, layer: this, before: prev, after: next},
                    (owner, e) => this.host.log("error", `[annotations-gl] guard of '${owner}' threw; the change is refused:`, e));
            let accepted: AnnotationRecord | null = next;
            let ok = verdict.ok;
            if (ok && next && verdict.after !== next) {
                // A guard supplied the record: it is input like any other.
                const norm = verdict.after ? normalizeRecord({...verdict.after, id}) : null;
                if (norm && geometryOf(norm)) accepted = norm;
                else ok = false;
            }
            if (ok && sync) {
                // The pipeline's own guards (role gates, a platform's locks) judge what the local ones let through.
                const probe = sync.probe(this, id, prev, accepted, source);
                if (!probe.ok) {
                    ok = false;
                    verdict.reason = probe.reason;
                    verdict.ownerId = "io";
                }
            }
            if (ok) {
                if (accepted !== next) after.set(id, accepted);
                continue;
            }
            refused.push(id);
            reason ??= verdict.reason;
            ownerId ??= verdict.ownerId;
            kindOf ??= kind;
            after.delete(id);
            before.delete(id);
            // An interactive edit hid the annotation and drew a ghost of the new shape: undo that.
            this._ghosts.delete(id);
            this._pendingReveal.delete(id);
            const slot = this.store.slotOf(id);
            if (slot >= 0) this.renderer.setTransient(slot, Flag.HIDDEN, false);
        }
        if (!refused.length) return;
        this.requestRender();
        this.host.emit("annotation-refused", {
            viewer: this.viewer, layer: this, count: refused.length,
            ids: refused.length > EVENT_IDS_LIMIT ? null : refused, kind: kindOf, source, reason, ownerId,
        });
        if (source === "user") this.host.notify?.(this.viewer, reason || this.host.t("messages.refused"));
    }

    /**
     * Apply a change as one undoable step. `before`/`after` map runtime id to
     * the full record (null = absent). Large changes skip the undo stack.
     * Guards (`module.registerGuard`) may take records out of the change first.
     *
     * The change is in the store when this returns: a caller reads it back at
     * once. The undo step is recorded afterwards — the application history runs
     * its queue asynchronously, and waiting for it is what used to make a fresh
     * id unreadable and a follow-up `update` a silent no-op.
     *
     * @internal
     */
    commit(name: string, before: State, after: State, options: {source?: ChangeSource; history?: boolean} = {}): void {
        this._dropLayerIds(after);
        this._guard(before, after, options.source ?? "api");
        if (!after.size) return;
        const gen = this._generation;
        const sync = this.host.sync;
        const apply = (origin: ChangeOrigin) => {
            if (this._destroyed || gen !== this._generation) return;
            this._withPrior(before, () => this._applyState(after, origin));
            sync?.mirror(this, before, after, origin === "history" ? "redo" : "do");
        };
        apply(options.source ?? "api");
        // Undo/redo leave out annotations whose create was refused meanwhile (`_lost`).
        const replay = (from: State, to: State, phase: "undo" | "redo") => {
            if (this._destroyed || gen !== this._generation) return;
            const prior = this._live(from), next = this._live(to);
            if (!next.size) return;
            this._withPrior(prior, () => this._applyState(next, "history"));
            sync?.mirror(this, prior, next, phase);
        };
        const history = (globalThis as any).APPLICATION_CONTEXT?.history;
        if (options.history === false || !history?.push || history.isRecordingEnabled === false || after.size > HISTORY_LIMIT) return;
        // `push` runs `forward` once on record: that run is the change already applied above.
        let recorded = false;
        const fwd = () => {
            if (!recorded) { recorded = true; return; }
            replay(before, after, "redo");
        };
        const back = () => replay(after, before, "undo");
        this._record(history.push(fwd, back, {name: this.host.t("history." + name)}));
    }

    /** Track the history's bookkeeping of a change that is already applied (see `whenSettled`). */
    private _record(pending: unknown) {
        const done = Promise.resolve(pending).then(() => undefined, () => undefined);
        const prev = this._lastCommit;
        this._lastCommit = Promise.all([prev, done]).then(() => undefined);
    }

    /**
     * A destination refused one annotation's change after it was applied here:
     * put that annotation back. Not an edit — no undo step, no guards, and it is
     * not dispatched again.
     */
    revertSync(id: number, record: AnnotationRecord | null) {
        if (this._destroyed) return;
        // Its create was refused: a later refusal's rollback must not resurrect it.
        if (record && this._lost.has(id)) return;
        this._applyState(new Map([[id, record]]), "history");
    }

    /**
     * The destination refused this annotation's create and it was rolled back:
     * it never existed there. From now on rollbacks and undo/redo leave it out.
     */
    markLost(id: number) {
        this._lost.add(id);
    }

    /** `state` without the ids in `_lost` (itself when there are none to drop). */
    private _live(state: State): State {
        if (!this._lost.size) return state;
        let out: State | null = null;
        for (const id of state.keys()) {
            if (!this._lost.has(id)) continue;
            out ??= new Map(state);
            out.delete(id);
        }
        return out ?? state;
    }

    /**
     * Resolves once the undo steps of the changes made so far are recorded in
     * the application history. Changes themselves are applied synchronously —
     * reading back needs no wait; this is for code that drives undo/redo.
     */
    whenSettled(): Promise<void> {
        return this._lastCommit;
    }

    private _snapshot(slots: Iterable<number>): State {
        const m: State = new Map();
        for (const s of slots) {
            const r = recordOf(this.store, this.host.presets, this.layers, s, this.groups);
            if (r) m.set(r.id!, r);
        }
        return m;
    }

    // ================================================================ ToolHost

    get selection(): ReadonlySet<number> { return this._selection; }
    get editing(): Map<number, AnnotationRecord> | null { return this._editing; }
    get settings() { return this.host.settings; }

    hitAll(x: number, y: number, reach = 0): number[] {
        const v = this._lastView ?? this.view();
        const scale = v?.scale || 1;
        const rank = new Uint16Array(256);
        this.layers.ordered().forEach((l, k) => { rank[l.index] = k; });
        return hitTest(this.store, this.chunks, x, y, {
            tol: this.host.settings.hitTolerancePx / scale + Math.max(0, reach),
            pointRadius: pointPxAt(this.host.settings, scale) / scale,
            accept: s => this._pickable(s),
            layerRank: rank,
        });
    }

    select(slots: number[], mode: SelectMode, fromCanvas = true) {
        const sel = this._selection;
        if (mode === "replace") {
            for (const s of sel) this.renderer.setTransient(s, Flag.SELECTED, false);
            sel.clear();
        }
        for (const s of slots) {
            if (!this.store.isLive(s)) continue;
            if (mode === "remove" || (mode === "toggle" && sel.has(s))) {
                sel.delete(s);
                this.renderer.setTransient(s, Flag.SELECTED, false);
            } else {
                sel.add(s);
                this.renderer.setTransient(s, Flag.SELECTED, true);
            }
        }
        this.requestRender();
        this._selectionChanged(fromCanvas);
    }

    selectInBox(x0: number, y0: number, x1: number, y1: number, additive: boolean) {
        this.selectInRegion({minX: Math.min(x0, x1), minY: Math.min(y0, y1), maxX: Math.max(x0, x1), maxY: Math.max(y0, y1)},
            additive ? "add" : "replace");
    }

    /** Select the visible annotations lying entirely within the region. Returns their slots. */
    selectInRegion(region: Region, mode: "replace" | "add" | "remove", fromCanvas = true): number[] {
        const hits = regionQuery(this.store, this.chunks, region, s => this._drawable(s) && this._inActiveRegion(s));
        this.select(hits, mode, fromCanvas);
        return hits;
    }

    requestTool(id: string): boolean {
        return this.host.requestTool ? this.host.requestTool(id) : this.setTool(id);
    }

    setHover(slot: number) {
        if (slot === this._hover) return;
        if (this._hover >= 0) this.renderer.setTransient(this._hover, Flag.HOVER, false);
        this._hover = slot;
        if (slot >= 0) this.renderer.setTransient(slot, Flag.HOVER, true);
        this.requestRender();
        this.host.emit("annotation-hover", {viewer: this.viewer, layer: this, id: slot >= 0 ? this.store.idOf(slot) : null});
    }

    isEditable(slot: number): boolean {
        if (this.host.editingEnabled !== true || !this.store.isLive(slot)) return false;
        return this.host.policies?.hasLockPolicies ? this._lockState(slot).mutable : !this.store.isLocked(slot);
    }

    get button(): "primary" | "secondary" { return this._button; }

    get toolHeld(): boolean { return this.host.toolHeld?.() === true; }

    recordOf(slot: number): AnnotationRecord | null {
        return recordOf(this.store, this.host.presets, this.layers, slot, this.groups);
    }

    beginEdit(slots: number[]): Map<number, AnnotationRecord> {
        if (this._editing) this.cancelEdit();
        const work = new Map<number, AnnotationRecord>();
        const before = new Map<number, AnnotationRecord>();
        for (const s of slots) {
            const r = this.recordOf(s);
            if (!r) continue;
            work.set(s, r);
            before.set(s, r);
            // An earlier edit still shown as a ghost: this edit takes over, and nothing must reveal the slot under it.
            this._ghosts.delete(r.id!);
            this._pendingReveal.delete(r.id!);
            this.renderer.setTransient(s, Flag.HIDDEN, true);
        }
        this._editing = work;
        this._editBefore = before;
        this.requestRender();
        this._emitEdit("annotation-edit-start", Array.from(before.values()).map(r => r.id!));
        return work;
    }

    editChanged() {
        this.requestRender();
    }

    cancelEdit() {
        if (!this._editing) return;
        const ids = Array.from(this._editBefore?.values() ?? []).map(r => r.id!);
        for (const s of this._editing.keys()) this.renderer.setTransient(s, Flag.HIDDEN, false);
        this._editing = null;
        this._editBefore = null;
        this.requestRender();
        this._emitEdit("annotation-edit-end", ids, {committed: false});
    }

    /** `extra`: new annotations that belong to the same undo step (the pieces an eraser cut off). */
    commitEdit(extra: AnnotationRecord[] = []) {
        const work = this._editing, before = this._editBefore;
        this._editing = null;
        this._editBefore = null;
        if (!work || !before) return;
        const b: State = new Map(), a: State = new Map();
        for (const [slot, rec] of work) {
            const prev = before.get(slot)!;
            const valid = geometryOf(rec);
            if (!valid || sameGeometry(this.store, slot, rec)) {
                this.renderer.setTransient(slot, Flag.HIDDEN, false);
                continue;
            }
            b.set(prev.id!, prev);
            a.set(rec.id!, rec);
            this._ghosts.set(rec.id!, rec);
            this._pendingReveal.set(rec.id!, false);
        }
        if (a.size) for (const rec of extra) {
            b.set(rec.id!, null);
            a.set(rec.id!, rec);
        }
        this.requestRender();
        const edited = Array.from(before.values()).map(r => r.id!);
        if (a.size) this.commit("edit", b, a, {source: "user"});
        this._emitEdit("annotation-edit-end", edited, {committed: a.size > 0});
    }

    create(rec: Pick<AnnotationRecord, "type" | "rings" | "params">, options: boolean | CreateOptions = true): number {
        if (this.host.editingEnabled !== true) return -1;
        const o: CreateOptions = typeof options === "boolean" ? {select: options} : (options || {});
        const presetId = o.presetId && this.host.presets.byId(o.presetId) ? o.presetId : this.host.activePresetId(this._button);
        const layer = (o.layerId && this.layers.byId(o.layerId)) || this.layers.ensureActive();
        const id = this.store.allocateId();
        const user = (globalThis as any).XOpatUser?.instance?.();
        const full = normalizeRecord({
            ...rec, id, presetId, layerId: layer.id, created: Date.now(), props: o.props, roi: o.roi === true,
            // Drawn on a focal plane: it belongs to that plane (re-scope with `setZRange`).
            zRange: this._newZRange(),
            author: user?.id ? {id: user.id, name: user.name} : undefined,
        });
        if (!full || !geometryOf(full)) return -1;
        const tool = this._tool.id;
        const after: State = new Map([[id, full]]);
        this.commit("create", new Map([[id, null]]), after, {source: "user"});
        if (!after.size) return -1;
        // After the gesture that drew it has returned: a listener of `annotation-drawn`
        // may switch tools (`armTool`), which must not cancel the tool mid-callback.
        queueMicrotask(() => {
            const slot = this.store.slotOf(id);
            if (slot < 0 || this._destroyed) return;
            if (o.select !== false) this.select([slot], "replace");
            this.host.emit("annotation-drawn", {viewer: this.viewer, layer: this, id, tool});
            // A text placed with the text tool is typed straight away.
            if (tool === "text" && full.type === Shape.TEXT && this._tool.id === tool) this.editTextSlot(slot, {selectAll: true});
        });
        return id;
    }

    replaceGeometry(slot: number, rec: Pick<AnnotationRecord, "type" | "rings" | "params"> | null) {
        const prev = this.recordOf(slot);
        if (!prev) return;
        const next = rec ? {...prev, type: rec.type, rings: rec.rings, params: rec.params} : null;
        if (next && !geometryOf(next)) return;
        this.commit(rec ? "edit" : "delete", new Map([[prev.id!, prev]]), new Map([[prev.id!, next]]), {source: "user"});
    }

    removeSelection() {
        const slots = Array.from(this._selection).filter(s => this.isEditable(s));
        if (!slots.length) return;
        this.removeSlots(slots, "user");
    }

    /** @internal */
    removeSlots(slots: number[], source: ChangeSource = "api", options: MutationOptions = {}): number[] {
        const before = this._snapshot(slots);
        const after: State = new Map(Array.from(before.keys()).map(id => [id, null]));
        this.commit("delete", before, after, {...options, source});
        return Array.from(after.keys());
    }

    setCursor(cursor: string) {
        const el = this.viewer.canvas as HTMLElement;
        if (el.style.cursor !== cursor) el.style.cursor = cursor;
    }

    presetColor(slot?: number): string {
        if (slot !== undefined && slot >= 0) return this._color(this.host.presets.byIndex(this.store.preset[slot])?.presetID ?? "");
        return this._color(this.host.activePresetId(this._button));
    }

    get brushing(): boolean { return !!this._brush; }

    beginBrush(target: number, radius: number, mode: "add" | "remove", cell: number): boolean {
        this.cancelBrush();
        if (this.host.editingEnabled !== true) return false;
        if (target >= 0 && !this.store.isLive(target)) return false;
        let session: BrushSession | null = null;
        try {
            session = brushEngine(this.host.settings.brushEngine).begin({rings: target >= 0 ? this.store.rings(target) : [], radius, mode, cell});
        } catch (e) {
            this.host.log("error", "[annotations-gl] brush could not start:", e);
            return false;
        }
        if (!session) {
            this.host.log("warn", "[annotations-gl] brush needs a 2D canvas");
            return false;
        }
        const rec = target >= 0
            ? this.beginEdit([target]).get(target)
            : {type: Shape.POLYGON as any, rings: [], presetId: this.host.activePresetId(this._button)} as AnnotationRecord;
        if (!rec) return false;
        this._brush = {session, target, rec, pending: [], cell};
        return true;
    }

    extendBrush(points: number[]) {
        const b = this._brush;
        if (!b) return;
        for (const p of points) b.pending.push(p);
        // Applied once per frame, however many pointer events arrive in between.
        this.requestRender();
    }

    endBrush() {
        const b = this._brush;
        if (!b) return;
        this._flushBrush();
        this._brush = null;
        let rings: number[][];
        try {
            rings = b.session.finish();
        } catch (e) {
            this.host.log("error", "[annotations-gl] brush stroke failed:", e);
            if (b.target >= 0 && this._editing?.has(b.target)) this.cancelEdit();
            this.requestRender();
            return;
        }
        this._applyBoolean(b.target, rings, b.cell);
        this.requestRender();
    }

    cancelBrush() {
        const b = this._brush;
        if (!b) return;
        this._brush = null;
        if (b.target >= 0 && this._editing?.has(b.target)) this.cancelEdit();
        this.requestRender();
    }

    /** Apply the points gathered since the last frame to the stroke and show the outcome. */
    private _flushBrush() {
        const b = this._brush;
        if (!b || !b.pending.length) return;
        const points = b.pending;
        b.pending = [];
        try {
            const rings = b.session.extend(points);
            // A new object each time: the record an edit started from is the one undo goes back to.
            b.rec = {...b.rec, rings, type: (rings.length === 1 ? Shape.POLYGON : Shape.MULTIPOLYGON) as any, params: undefined};
            if (b.target >= 0 && this._editing?.has(b.target)) this._editing.set(b.target, b.rec);
        } catch (e) {
            // The step is skipped; the stroke goes on from what it had.
            this.host.log("error", "[annotations-gl] brush step failed:", e);
        }
    }

    brush(target: number, path: number[], radius: number, mode: "add" | "remove", cell: number) {
        if (!this.beginBrush(target, radius, mode, cell)) return;
        this.extendBrush(path);
        this.endBrush();
    }

    combine(target: number, rings: number[][], mode: "add" | "remove", cell: number) {
        if (this.host.editingEnabled !== true || !rings.length) return;
        // A new annotation is the shape itself: nothing to combine it with.
        if (target < 0) {
            if (mode === "add") this._applyBoolean(-1, rings, cell);
            return;
        }
        let res: number[][] | null;
        try {
            res = brushEngine(this.host.settings.brushEngine).combine(this.store.rings(target), rings, mode, cell);
        } catch (e) {
            this.host.log("error", "[annotations-gl] combining shapes failed:", e);
            return;
        }
        if (res === null) {
            this.host.log("warn", "[annotations-gl] brush needs a 2D canvas");
            return;
        }
        this._applyBoolean(target, res, cell);
    }

    /**
     * Put the outcome of a boolean in place. An annotation is one outline with
     * holes, never several islands: when the outcome falls apart, the largest
     * piece stays the annotation and every other piece becomes an annotation of
     * its own, in the same undo step. Nothing left means the annotation is removed.
     *
     * Crumbs — pieces under {@link MIN_PIECE_CELLS} cells (`cell`: image size of
     * one screen pixel) — are dropped instead of becoming annotations: an eraser
     * or a wand edge leaves slivers nobody meant to draw, and each one would be
     * an annotation of its own, with its own label and its own save request.
     */
    private _applyBoolean(target: number, rings: number[][], cell: number) {
        const shape = (r: number[][]) => ({type: (r.length === 1 ? Shape.POLYGON : Shape.MULTIPOLYGON) as any, rings: r});
        const minPiece = MIN_PIECE_CELLS * (cell > 0 ? cell * cell : 1);
        const parts = splitIslands(rings).filter((p, i) => i === 0 || areaEvenOdd(p) >= minPiece);
        if (target < 0) {
            for (const p of parts) this.create(shape(p));
            return;
        }
        const editing = !!this._editing?.has(target);
        const prev = editing ? this._editBefore?.get(target) : this.recordOf(target);
        if (!prev) {
            if (editing) this.cancelEdit();
            return;
        }
        if (!parts.length) {
            if (editing) this.cancelEdit();
            this.replaceGeometry(target, null);
            return;
        }
        // The pieces cut off share class and layer; identity, comments, stacking and extension
        // properties stay with the original — props may hold a remote id (a sink's record id),
        // and a piece carrying it would be saved, updated or deleted as the original.
        const {id: _id, uid: _uid, comments: _comments, order: _order, params: _params, foreign: _foreign,
            props: _props, carry: _carry, ...shared} = prev;
        const extra: AnnotationRecord[] = [];
        for (const p of parts.slice(1)) {
            const rec = normalizeRecord({...shared, ...shape(p), id: this.store.allocateId(), created: Date.now()});
            if (rec && geometryOf(rec)) extra.push(rec);
        }
        if (editing) {
            this._editing!.set(target, {...this._editing!.get(target)!, ...shape(parts[0]), params: undefined});
            this.commitEdit(extra);
            return;
        }
        const next: AnnotationRecord = {...prev, ...shape(parts[0]), params: undefined};
        if (!geometryOf(next)) return;
        const before: State = new Map([[prev.id!, prev]]), after: State = new Map([[prev.id!, next]]);
        for (const rec of extra) {
            before.set(rec.id!, null);
            after.set(rec.id!, rec);
        }
        this.commit("edit", before, after, {source: "user"});
    }

    settingsChanged() {
        this.host.settingsChanged?.();
    }

    notify(text: string) {
        this.host.notify?.(this.viewer, text);
    }

    // ================================================================ tools

    get tool(): Tool { return this._tool; }

    t(key: string): string { return this.host.t(key); }

    activePresetId(button: "primary" | "secondary" = "primary"): string { return this.host.activePresetId(button); }

    /** This layer's instance of a registered tool. */
    toolById(id: string): Tool | undefined {
        let tool = this._toolInstances.get(id);
        if (tool) return tool;
        const desc = this.host.tools.get(id);
        if (!desc) return undefined;
        const made = desc.create(this.toolHost);
        this._toolInstances.set(id, made);
        return made;
    }

    /** Switch the active tool. False when the tool is unknown or refused activation. */
    setTool(id: string): boolean {
        const next = this.toolById(id);
        if (!next) return false;
        if (next === this._tool) return true;
        const prev = this._tool;
        this._closeTextEdit(true);
        prev.cancel();
        if (this._editing) this.cancelEdit();
        if (next.onActivate() === false) return false;
        prev.onDeactivate();
        this._tool = next;
        // What the previous tool pointed at (a hover, a wand target) means nothing to the next one.
        this.setHover(-1);
        this.setCursor(this._navHeld ? "grab" : next.cursor);
        this.requestRender();
        return true;
    }

    // ================================================================ in-place text editing

    /**
     * Type into a text annotation where it stands. Blur, a press on the slide or
     * Ctrl/Cmd+Enter commits (one undo step; emptied text removes the
     * annotation), Escape leaves it as it was. False when the annotation is not
     * an editable text.
     */
    editText(id: number, options: {selectAll?: boolean} = {}): boolean {
        return this.editTextSlot(this.store.slotOf(id), options);
    }

    /** `editText` by slot — the tools' side (`ToolHost.editText`). @internal */
    editTextSlot(slot: number, options: {selectAll?: boolean} = {}): boolean {
        if (slot < 0) return false;
        if (this._destroyed || !this.isEditable(slot) || this.store.type[slot] !== Shape.TEXT) return false;
        if (this._textEdit?.slot === slot) return true;
        this._closeTextEdit(true);
        const rec = this.recordOf(slot);
        if (!rec || rec.id === undefined) return false;
        const id = rec.id;
        const editor = new TextEditor(this.root, {
            text: String((rec.params as any)?.text ?? ""),
            color: this._color(rec.presetId),
            label: this.host.t("ui.selection.text"),
            selectAll: options.selectAll,
            onCommit: text => this._finishTextEdit(id, text),
            onCancel: () => this._finishTextEdit(id, null),
        });
        this._textEdit = {slot, id, editor};
        this._placeTextEdit(this._lastView ?? this.view());
        this.requestRender();
        return true;
    }

    /** The annotation being typed into, or -1. */
    get textEditId(): number { return this._textEdit?.id ?? -1; }

    /** Close the open text editor, keeping (`commit`) or dropping what was typed. */
    private _closeTextEdit(commit: boolean) {
        const t = this._textEdit;
        if (!t) return;
        if (commit) {
            t.editor.commit();
        } else {
            this._textEdit = null;
            t.editor.destroy();
            this.requestRender();
        }
    }

    /** `text` null: cancelled. */
    private _finishTextEdit(id: number, text: string | null) {
        if (this._textEdit?.id === id) this._textEdit = null;
        this.requestRender();
        if (text === null || this._destroyed) return;
        const prev = this.get(id);
        const slot = this.store.slotOf(id);
        if (!prev || slot < 0 || !this.isEditable(slot)) return;
        const next = text.replace(/\s+$/, "");
        if (!next) { this.removeSlots([slot], "user"); return; }
        if (next === String((prev.params as any)?.text ?? "")) return;
        this.update(id, {params: {...(prev.params as any), text: next}});
    }

    private _placeTextEdit(v: ScreenView | null) {
        const t = this._textEdit;
        if (!t || !v) return;
        const p: any = this.recordOf(t.slot)?.params;
        if (!p) return;
        v = this._viewOfSlot(t.slot, v);
        const [x, y] = toScreen(v, p.x, p.y);
        t.editor.place(x, y, p.fontSize * v.scale);
    }

    /** Contextual keys routed by the module (Escape, Enter, Backspace, Delete). */
    handleKey(key: string): boolean {
        if (this._tool.onKey(key)) return true;
        if ((key === "Delete") && this._selection.size && !this._tool.busy) {
            this.removeSelection();
            return true;
        }
        // An idle tool that had no use for Escape gives way to the default one: every mode leaves the same way.
        if (key === "Escape" && !this._tool.busy && this._tool.id !== "select") return this.requestTool("select");
        return false;
    }

    // ================================================================ public record API

    /** Add records (untrusted input is validated). Returns the new ids. */
    add(records: unknown[], options: MutationOptions = {}): number[] {
        const recs: AnnotationRecord[] = [];
        const taken = new Set<number>();
        for (const raw of records) {
            const r = normalizeRecord(raw);
            if (!r || !geometryOf(r)) continue;
            // A caller's id is kept only when nobody on the page holds it: ids are page-unique.
            const id = r.id !== undefined && this.store.isUnallocated(r.id) && !taken.has(r.id) ? r.id : this.store.allocateId();
            taken.add(id);
            recs.push({...r, id, presetId: r.presetId || this.host.activePresetId(),
                layerId: r.layerId ?? this.layers.ensureActive().id});
        }
        if (!recs.length) return [];
        const after: State = new Map(recs.map(r => [r.id!, r]));
        this.commit("create", new Map(recs.map(r => [r.id!, null])), after, options);
        // Guards may have refused some: report only what was accepted.
        return recs.map(r => r.id!).filter(id => after.has(id));
    }

    get(id: number): AnnotationRecord | null {
        return this.recordOf(this.store.slotOf(id));
    }

    /**
     * Patch fields of an annotation (geometry, class, layer, flags, meta…) as
     * one undo step. True when the change was applied — false for an unknown
     * id, an invalid result, or a guard's refusal.
     */
    update(id: number, patch: Partial<AnnotationRecord>, options: MutationOptions = {}): boolean {
        return this.updateMany([id], r => ({...r, ...patch}), {label: "edit", ...options}).length === 1;
    }

    /**
     * Patch many annotations as one undo step. `fn` receives a copy of each
     * record and returns the new one. Returns the ids the change was applied to
     * (guards may refuse some). `label` names the undo step (`history.<label>`).
     */
    updateMany(ids: number[], fn: (rec: AnnotationRecord) => AnnotationRecord,
               options: MutationOptions & {label?: string} = {}): number[] {
        const before: State = new Map(), after: State = new Map();
        for (const id of ids) {
            const prev = this.get(id);
            if (!prev) continue;
            const next = normalizeRecord({...fn(JSON.parse(JSON.stringify(prev))), id});
            if (!next || !geometryOf(next)) continue;
            before.set(id, prev);
            after.set(id, next);
        }
        if (after.size) this.commit(options.label || "edit", before, after, options);
        return Array.from(after.keys());
    }

    /** Delete annotations as one undo step. Returns the ids deleted (guards may refuse some). */
    remove(ids: number[], options: MutationOptions = {}): number[] {
        return this.removeSlots(ids.map(id => this.store.slotOf(id)).filter(s => s >= 0), options.source ?? "api", options);
    }

    query(b: Bounds, limit = Infinity): number[] {
        return boxQuery(this.store, this.chunks, b.minX, b.minY, b.maxX, b.maxY, s => this.store.isLive(s), limit)
            .map(s => this.store.idOf(s));
    }

    hitTest(x: number, y: number): number[] {
        return this.hitAll(x, y).map(s => this.store.idOf(s));
    }

    bbox(id: number): Bounds | null {
        const s = this.store.slotOf(id);
        return s >= 0 ? this.store.bounds(s) : null;
    }

    *ids(): IterableIterator<number> {
        for (const s of this.store.slots()) yield this.store.idOf(s);
    }

    get count(): number { return this.store.live; }

    selectedIds(): number[] {
        return Array.from(this._selection).map(s => this.store.idOf(s));
    }

    selectIds(ids: number[], mode: SelectMode = "replace") {
        this.select(ids.map(id => this.store.slotOf(id)).filter(s => s >= 0), mode, false);
    }

    /**
     * Select every visible annotation lying entirely within a rectangle
     * (`{bounds}`) or a closed outline (`{polygon}`: flat `[x, y, …]`, image
     * pixels). Returns the ids that matched. Chunk-indexed, so it stays cheap
     * with millions loaded.
     */
    selectWithin(area: {bounds: Bounds} | {polygon: ArrayLike<number>}, mode: "replace" | "add" | "remove" = "replace"): number[] {
        let region: Region;
        if ("polygon" in area) {
            const ring = area.polygon;
            if (!ring || ring.length < 6) return [];
            region = {minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, ring};
            for (let i = 0; i + 1 < ring.length; i += 2) {
                const x = Number(ring[i]), y = Number(ring[i + 1]);
                if (!Number.isFinite(x) || !Number.isFinite(y)) return [];
                if (x < region.minX) region.minX = x;
                if (x > region.maxX) region.maxX = x;
                if (y < region.minY) region.minY = y;
                if (y > region.maxY) region.maxY = y;
            }
        } else {
            const b = area?.bounds;
            if (!b) return [];
            region = {minX: Number(b.minX), minY: Number(b.minY), maxX: Number(b.maxX), maxY: Number(b.maxY)};
        }
        return this.selectInRegion(region, mode, false).map(s => this.store.idOf(s));
    }

    /*
     * Transient visibility by owner (not persisted, not undoable). Each owner
     * keeps its own set of hidden annotations; an annotation shows only while
     * no owner hides it — nor a filter, its group or its class/layer — so two
     * integrations hiding at once never un-hide each other's.
     */

    /** Hide annotations on behalf of `owner`. */
    hide(ids: number[], owner: string) {
        this._setHidden(ids, true, owner);
    }

    /** Take back `owner`'s hiding of these annotations (another owner may still hide them). */
    show(ids: number[], owner: string) {
        this._setHidden(ids, false, owner);
    }

    /** Take back everything `owner` hid; without an owner, what every owner hid. */
    showAll(owner?: string) {
        const slots = new Set<number>();
        for (const [key, set] of this._hidden) {
            if (owner !== undefined && key !== owner) continue;
            for (const s of set) slots.add(s);
            this._hidden.delete(key);
        }
        for (const s of slots) this.renderer.setTransient(s, Flag.FILTERED, this._isHidden(s));
        this.requestRender();
    }

    /** Is the annotation hidden — by an owner (`hide`), a filter or its group (not: its class or layer). */
    isHidden(id: number): boolean {
        const s = this.store.slotOf(id);
        return s >= 0 && this._isHidden(s);
    }

    /** Is the annotation drawn: not hidden, its class and annotation layer shown, on the current focal plane. */
    isShown(id: number): boolean {
        const s = this.store.slotOf(id);
        return s >= 0 && this._drawable(s);
    }

    private _setHidden(ids: number[], hidden: boolean, owner: string) {
        const key = typeof owner === "string" && owner ? owner : "default";
        let set = this._hidden.get(key);
        if (!set) {
            if (!hidden) return;
            this._hidden.set(key, set = new Set());
        }
        for (const id of ids) {
            const s = this.store.slotOf(id);
            if (s < 0) continue;
            if (hidden) set.add(s); else set.delete(s);
            this.renderer.setTransient(s, Flag.FILTERED, this._isHidden(s));
        }
        if (!set.size) this._hidden.delete(key);
        this.requestRender();
    }

    private _isHidden(slot: number): boolean {
        if (this._filterHidden[slot]) return true;
        if (this.groups.hidden[this.store.group[slot]]) return true;
        for (const set of this._hidden.values()) if (set.has(slot)) return true;
        return false;
    }

    /**
     * Set persistent flags. `readOnly` is an imposed lock the user cannot lift;
     * pass `{history: false}` when it reflects outside state rather than a user action.
     */
    setFlags(ids: number[], flags: {locked?: boolean; private?: boolean; readOnly?: boolean},
             options: MutationOptions = {}): number[] {
        return this.updateMany(ids, r => ({
            ...r,
            locked: flags.locked ?? r.locked,
            private: flags.private ?? r.private,
            readOnly: flags.readOnly ?? r.readOnly,
        }), {...options, label: "flags"});
    }

    private _emitEdit(name: "annotation-edit-start" | "annotation-edit-end", ids: number[], extra: Record<string, unknown> = {}) {
        if (ids.length) this.host.emit(name, {viewer: this.viewer, layer: this, ids, count: ids.length, ...extra});
    }

    // ================================================================ regions of interest

    /** Runtime ids of this viewer's regions of interest, oldest slot first. */
    rois(): number[] {
        return this.roiIndex.slots().map(s => this.store.idOf(s));
    }

    /** An ROI by its own flag or by its class. */
    isRoi(id: number): boolean {
        const s = this.store.slotOf(id);
        return s >= 0 && this.roiIndex.isRoiSlot(s);
    }

    /** An ROI because its class has the ROI role (so its own flag cannot take it back). */
    isRoiByClass(id: number): boolean {
        const s = this.store.slotOf(id);
        return s >= 0 && presetIsRoi(this.host.presets.byIndex(this.store.preset[s]));
    }

    /** Mark annotations as regions of interest, or take the mark back (one undo step). Returns the ids changed. */
    setRoi(ids: number[], on: boolean, options: MutationOptions = {}): number[] {
        const targets = ids.filter(id => !!this.get(id)?.roi !== on);
        if (!targets.length) return [];
        return this.updateMany(targets, r => {
            const {roi: _old, ...rest} = r;
            return on ? {...rest, roi: true} : rest;
        }, {...options, label: "roi"});
    }

    /** Ids (not ROIs) whose centroid lies inside the ROI, on a plane the ROI is on. */
    inRoi(roiId: number, options: {limit?: number} = {}): Uint32Array {
        const s = this.store.slotOf(roiId);
        if (s < 0 || !this.roiIndex.has(s)) return new Uint32Array(0);
        const slots = this.roiIndex.members(s, options.limit ?? Infinity);
        const out = new Uint32Array(slots.length);
        for (let i = 0; i < slots.length; i++) out[i] = this.store.idOf(slots[i]);
        return out;
    }

    /** ROIs whose outline holds the annotation's centroid. */
    roiOf(id: number): number[] {
        const s = this.store.slotOf(id);
        return s < 0 ? [] : this.roiIndex.roisOf(s).map(r => this.store.idOf(r));
    }

    /** Counts and areas per class inside ROIs (all of them by default), computed now. */
    roiStats(ids?: number | number[]): RoiStatsCalibrated[] {
        const list = ids === undefined ? this.rois() : Array.isArray(ids) ? ids : [ids];
        const rev = this.dataRevision;
        const out: RoiStatsCalibrated[] = [];
        for (const id of list) {
            const s = this.store.slotOf(id);
            if (s < 0 || !this.roiIndex.has(s)) continue;
            const st = this.roiIndex.stats(s, rev);
            if (st) out.push(this._calibrate(st));
        }
        return out;
    }

    /**
     * Statistics of one ROI for a display that redraws often (a pill, a panel):
     * the last result at once, recomputed in the background after the data
     * changed (event `roi-stats` when fresh numbers are in).
     */
    roiSummary(id: number): RoiStatsCalibrated | null {
        const s = this.store.slotOf(id);
        if (s < 0 || !this.roiIndex.has(s)) return null;
        const rev = this.dataRevision;
        const cached = this.roiIndex.cachedStats(s);
        if (cached && cached.rev !== rev) {
            this._scheduleRoiRefresh();
            return this._calibrate(cached.stats);
        }
        const st = this.roiIndex.stats(s, rev);
        return st ? this._calibrate(st) : null;
    }

    /** Pixels per metre of the slide, or 0 when it is not calibrated. */
    private _ppm(): number {
        const ppm = this.viewer?.scalebar?.pixelsPerMeter;
        return typeof ppm === "number" && Number.isFinite(ppm) && ppm > 1 ? ppm : 0;
    }

    private _calibrate(s: RoiStats): RoiStatsCalibrated {
        const ppm = this._ppm();
        const um2 = (px: number) => px / (ppm * ppm) * 1e12;
        const out: RoiStatsCalibrated = {
            ...s,
            byPreset: s.byPreset.map(l => ({...l, fraction: s.areaPx > 0 ? l.areaPx / s.areaPx : 0,
                ...(ppm ? {areaUm2: um2(l.areaPx)} : {})})),
        };
        if (ppm) {
            out.areaUm2 = um2(s.areaPx);
            out.densityPerMm2 = out.areaUm2 > 0 ? s.total / (out.areaUm2 / 1e6) : 0;
        }
        return out;
    }

    private _scheduleRoiRefresh() {
        if (this._roiTimer || this._destroyed) return;
        this._roiTimer = setTimeout(() => {
            this._roiTimer = 0;
            if (this._destroyed) return;
            const rev = this.dataRevision;
            for (const s of this.roiIndex.slots()) this.roiIndex.stats(s, rev);
            this.requestRender();
            this.host.emit("roi-stats", {viewer: this.viewer, layer: this});
        }, 250);
    }

    private _onRoisChanged(added: number[], removed: number[]) {
        if (this.host.styles.indexOf(ROI_STYLE)) {
            // Another owner's style on the annotation wins; only our own mark is taken back.
            const mark = added.filter(id => this.styleOf(id) === null);
            if (mark.length) this.setStyle(mark, ROI_STYLE);
            const unmark = removed.filter(id => this.styleOf(id) === ROI_STYLE);
            if (unmark.length) this.setStyle(unmark, null);
        }
        this._labelCache.clear();
        this.requestRender();
        this.host.emit("roi-changed", {viewer: this.viewer, layer: this, added, removed});
    }

    /**
     * What `roiConstraint: "clip"` makes of a record (see `constrainToRois`):
     * itself, a clipped copy, or null to refuse. ROIs are never constrained.
     * @internal
     */
    constrainToRois(rec: AnnotationRecord): AnnotationRecord | null {
        if (rec.roi || presetIsRoi(this.host.presets.byId(rec.presetId))) return rec;
        return constrainToRois(rec, this.roiIndex);
    }

    // ================================================================ load / evict / groups

    /**
     * Bring in annotations that are not the user's edits — results of a job, a
     * page fetched from a server. Unlike `add`: no undo step, no guards, the
     * slide is not marked unsaved and nothing is sent to a persistence sink.
     * `group` tags them, so the whole batch can later be hidden, counted or
     * evicted by name. Events carry `origin: "load"`.
     */
    load(records: unknown[] | (GLAnnotationModel & {colorHints?: Record<string, string>}),
         options: {group?: string; persist?: boolean} = {}): number[] {
        if (options.group && options.persist === false) this.groups.setPersisted(this.groups.indexFor(options.group), false);
        // A decoded model (what `formats.decode` returns): its classes come with it.
        if (records && !Array.isArray(records) && typeof records === "object") {
            const model = records as GLAnnotationModel & {colorHints?: Record<string, string>};
            for (const p of Array.isArray(model.presets) ? model.presets : []) this.host.presets.upsert(p);
            for (const [id, color] of Object.entries(model.colorHints || {})) this.host.presets.indexFor(id, color);
            records = Array.isArray(model.objects) ? model.objects : [];
        }
        const state: State = new Map();
        for (const raw of records as unknown[]) {
            const r = normalizeRecord(raw);
            if (!r || !geometryOf(r)) continue;
            const id = r.id !== undefined && this.store.isUnallocated(r.id) && !state.has(r.id) ? r.id : this.store.allocateId();
            state.set(id, {...r, id, presetId: r.presetId || this.host.activePresetId(),
                layerId: r.layerId ?? this.layers.ensureActive().id, group: options.group ?? r.group});
        }
        if (!state.size) return [];
        this._dropLayerIds(state);
        this.store.ensureCapacity(this.store.used + state.size);
        this._applyState(state, "load", true);
        return Array.from(state.keys()).filter(id => this.store.slotOf(id) >= 0);
    }

    /**
     * `load` for typed-array sources: many single-ring annotations of one kind
     * and one class, straight into the column store with no per-annotation
     * record (see {@link ColumnBatch}). Same contract as `load` — no undo, no
     * guards, not unsaved, `origin: "load"` — and by default the batch is
     * read-only reference data that no export carries (`persist: false`).
     * Returns the ids added.
     */
    addColumns(batch: ColumnBatch): number[] {
        const prevOrigin = this._origin, prevSilent = this._silent;
        this._origin = "load";
        this._silent = true;
        try {
            return this._addColumnsNow(batch);
        } finally {
            this._origin = prevOrigin;
            this._silent = prevSilent;
        }
    }

    private _addColumnsNow(batch: ColumnBatch): number[] {
        const type = COLUMN_TYPES[batch?.type as keyof typeof COLUMN_TYPES];
        const coords = batch?.coords;
        if (!type || !(coords instanceof Float32Array || coords instanceof Float64Array)) return [];
        const offsets = batch.offsets instanceof Uint32Array || Array.isArray(batch.offsets) ? batch.offsets : null;
        if (type !== Shape.POINT && !offsets) return [];
        const gi = this.groups.indexFor(batch.group);
        if (gi) this.groups.setPersisted(gi, batch.persist === true);
        const flags = batch.readOnly === false ? 0 : Flag.READ_ONLY;
        const min = type === Shape.POLYGON ? 3 : type === Shape.POLYLINE ? 2 : 1;
        const slots = this.store.addColumns(type, coords, type === Shape.POINT ? null : offsets,
            this.host.presets.indexFor(batch.presetId || undefined), this.layers.indexFor(batch.layerId ?? this.layers.ensureActive().id),
            flags, gi, min, type === Shape.POINT ? 1 : MAX_VERTICES,
            type === Shape.POINT ? (x, y) => [x, y] : undefined);
        return slots.map(s => this.store.rid[s]);
    }

    /**
     * Drop annotations from this viewer only: the opposite of `load`. Not a
     * delete — nothing reaches guards, undo or a persistence sink. Returns the
     * number dropped.
     */
    evict(what: number[] | {group: string}): number {
        const slots = Array.isArray(what)
            ? what.map(id => this.store.slotOf(id)).filter(s => s >= 0)
            : this._slotsOfGroup(what?.group);
        if (!slots.length) return 0;
        if (this._editing) this.cancelEdit();
        const prevOrigin = this._origin, prevSilent = this._silent;
        this._origin = "load";
        this._silent = true;
        try {
            this.store.batch(() => { for (const s of slots) this.store.remove(s); });
        } finally {
            this._origin = prevOrigin;
            this._silent = prevSilent;
        }
        return slots.length;
    }

    private _slotsOfGroup(group: unknown): number[] {
        const gi = typeof group === "string" ? this.groups.indexOf(group) : 0;
        const out: number[] = [];
        if (!gi) return out;
        const g = this.store.group, t = this.store.type;
        for (let s = 0; s < this.store.used; s++) if (g[s] === gi && t[s]) out.push(s);
        return out;
    }

    /** Show or hide every annotation of a group, also ones loaded into it later. */
    setGroupVisible(group: string, visible: boolean) {
        const gi = this.groups.indexFor(group);
        if (!gi || !!this.groups.hidden[gi] === !visible) return;
        this.groups.hidden[gi] = visible ? 0 : 1;
        for (const s of this._slotsOfGroup(group)) this.renderer.setTransient(s, Flag.FILTERED, this._isHidden(s));
        this.requestRender();
    }

    isGroupVisible(group: string): boolean {
        return !this.groups.hidden[this.groups.indexOf(group)];
    }

    /** Groups present on this layer with their annotation counts. */
    groupCounts(): {group: string; count: number; visible: boolean}[] {
        const counts = new Map<number, number>();
        const g = this.store.group, t = this.store.type;
        for (let s = 0; s < this.store.used; s++) if (g[s] && t[s]) counts.set(g[s], (counts.get(g[s]) ?? 0) + 1);
        return Array.from(counts, ([i, count]) => ({group: this.groups.nameOf(i)!, count, visible: !this.groups.hidden[i]}));
    }

    /** Move annotations into a group (null takes them out). Bookkeeping: no undo, not "unsaved". */
    setGroup(ids: number[], group: string | null) {
        const gi = group === null ? 0 : this.groups.indexFor(group);
        const prevOrigin = this._origin, prevSilent = this._silent;
        this._origin = "load";
        this._silent = true;
        try {
            this.store.batch(() => {
                for (const id of ids) {
                    const s = this.store.slotOf(id);
                    if (s < 0) continue;
                    this.store.setGroup(s, gi);
                    this.renderer.setTransient(s, Flag.FILTERED, this._isHidden(s));
                }
            });
        } finally {
            this._origin = prevOrigin;
            this._silent = prevSilent;
        }
    }

    // ================================================================ declarative filters

    /*
     * Declarative filters (see `filters.ts`), kept per owner: an annotation stays
     * visible only when it passes every filter of every owner, and the module's
     * page-wide filters (`module.setFilters`). `owner` defaults to `"user"`, the
     * word of the user's filter UI; an integration passes its own id, and reads
     * back (`getFilters(owner)`) exactly what it set — the data to store with a
     * recording or session.
     */

    /** Replace one owner's filters. Returns them normalized. */
    setFilters(specs: unknown, owner?: string): AnnotationFilterSpec[] {
        const out = this._filterOwners.set(this._acceptFilters(specs), owner);
        this._recompileFilters(owner);
        return out;
    }

    /** Untrusted specs, normalized; a `layer` filter is refused while annotation layers are off (it would hide everything). */
    private _acceptFilters(specs: unknown): AnnotationFilterSpec[] {
        return normalizeFilters(specs).filter(f => this.layers.enabled || f.type !== "layer");
    }

    /** One owner's filters (default `"user"`). */
    getFilters(owner?: string): AnnotationFilterSpec[] {
        return this._filterOwners.get(owner);
    }

    /** Every filter in force on this viewer — the page-wide ones and every owner's. */
    activeFilters(): AnnotationFilterSpec[] {
        return JSON.parse(JSON.stringify(this._filters));
    }

    /** Drop one owner's filters (default `"user"`). */
    clearFilters(owner?: string) {
        if (this._filterOwners.clear(owner)) this._recompileFilters(owner);
    }

    /** Add one filter for an owner, replacing that owner's filter with the same id. */
    addFilter(spec: unknown, owner?: string): AnnotationFilterSpec[] {
        const [accepted] = this._acceptFilters([spec]);
        if (!accepted) return this.getFilters(owner);
        const out = this._filterOwners.add(accepted, owner);
        this._recompileFilters(owner);
        return out;
    }

    /** Remove one of an owner's filters by id. Returns that owner's remaining filters. */
    removeFilter(id: string, owner?: string): AnnotationFilterSpec[] {
        if (this._filterOwners.remove(id, owner)) this._recompileFilters(owner);
        return this.getFilters(owner);
    }

    /** The module's page-wide filters for this viewer. @internal */
    setPageFilters(specs: AnnotationFilterSpec[]) {
        this._pageFilters = specs;
        this._recompileFilters(undefined);
    }

    private _recompileFilters(owner: string | undefined) {
        this._filters = [...this._pageFilters.filter(f => this.layers.enabled || f.type !== "layer"), ...this._filterOwners.all()];
        const compiled = compileFilters(this._filters);
        this._compiledFilters = compiled.empty ? null : compiled;
        this._refilter();
        this.requestRender();
        // `filters`: everything in force now; `owner`: whose filters changed (null: page-wide, or every owner's).
        this.host.emit("annotation-filter-change", {viewer: this.viewer, layer: this, owner: owner ?? null,
            filters: this.activeFilters()});
    }

    private _filterSubject(slot: number): FilterSubject {
        const st = this.store, ex = st.extra(slot);
        return {
            presetId: this.host.presets.byIndex(st.preset[slot])?.presetID ?? "",
            kind: KINDS.idOf(st.type[slot]),
            id: st.idOf(slot),
            uid: ex?.uid,
            group: this.groups.nameOf(st.group[slot]),
            layerId: this.layers.byIndex(st.layer[slot])?.id,
            author: ex?.author,
            bbox: st.bounds(slot),
            zRange: st.zRange(slot) ?? undefined,
        };
    }

    /** Re-evaluate the filters for some slots (all when omitted). */
    private _refilter(slots?: Iterable<number>) {
        const st = this.store, compiled = this._compiledFilters;
        if (this._filterHidden.length < st.capacity) {
            const next = new Uint8Array(st.capacity);
            next.set(this._filterHidden);
            this._filterHidden = next;
        }
        const one = (s: number) => {
            if (!st.isLive(s)) return;
            const hide = compiled && !compiled.passes(this._filterSubject(s)) ? 1 : 0;
            if (this._filterHidden[s] === hide) return;
            this._filterHidden[s] = hide;
            this.renderer.setTransient(s, Flag.FILTERED, this._isHidden(s));
        };
        if (slots) for (const s of slots) one(s);
        else for (let s = 0; s < st.used; s++) one(s);
    }

    // ================================================================ tools: pixels, snapping, previews, masks

    /** A right-button gesture holds the slide (part of `busy`). @internal */
    get secondaryClaimed(): boolean {
        return this._secondary;
    }

    /** The core visualization API bound to this viewer. The user's own gesture is the request: no consent prompt. */
    private _pixelApi(purpose: string): any {
        const base = (globalThis as any).APPLICATION_CONTEXT?.Scripting?.getApi?.("visualization");
        if (!base?.bindInvocationContext) return null;
        const uid = this.viewer.uniqueId;
        return base.bindInvocationContext({
            scriptingContext: {
                id: `__annotations_gl_${purpose}_${uid}__`,
                getActiveViewerContextId: () => uid,
                activeViewerContextId: uid,
                isConsentDialogBypassed: () => false,
                pixelReadPreapproved: true,
            },
        });
    }

    readViewport(options: Record<string, unknown> = {}): Promise<{width: number; height: number; data: Uint8ClampedArray; isComplete: boolean}> {
        const api = this._pixelApi(this._tool.id);
        if (!api) return Promise.reject(new Error("The visualization API is not available."));
        return api.renderCurrentLayersPixels({...options, pixelFormat: "typed"});
    }

    /**
     * Pixels of a slide region rendered off-screen — the viewport does not move.
     * `region` is in image pixels; give `size` (or `targetPixels`) for the
     * resolution and `layers: "active" | "background"` for what is drawn. For
     * measuring what lies under an annotation. See the core
     * `visualization.renderRegionPixels` for every option.
     */
    readRegion(options: Record<string, unknown>): Promise<{width: number; height: number; data: Uint8ClampedArray; isComplete: boolean; stalled: boolean; scale: number}> {
        const api = this._pixelApi("region");
        if (!api?.renderRegionPixels) return Promise.reject(new Error("The visualization API is not available."));
        return api.renderRegionPixels({...options, ...this._localRegion(options.region), pixelFormat: "typed"});
    }

    /**
     * A global (parent-pixel) region → what the core render takes: the pixels of
     * one world item. On a split slide that is the region holding the box centre,
     * cropped and, when mirrored, flipped. Nothing to change otherwise.
     */
    private _localRegion(region: unknown): {region?: unknown; refIndex?: number} {
        const r = region as {x?: number; y?: number; width?: number; height?: number} | undefined;
        if (!this.split || !r || typeof r !== "object" || !(Number(r.width) > 0) || !(Number(r.height) > 0)) return {};
        const x = Number(r.x) || 0, y = Number(r.y) || 0;
        const target = this.viewer.regionFrames?.renderTarget?.({minX: x, minY: y, maxX: x + Number(r.width), maxY: y + Number(r.height)});
        return target ?? {};
    }

    snap(x: number, y: number, radiusPx = this.host.settings.snapPx): {x: number; y: number; id: number} | null {
        const v = this._lastView ?? this.view();
        const r = radiusPx / (v?.scale || 1);
        const st = this.store, bb = st.bbox;
        let best = r * r, hit: {x: number; y: number; id: number} | null = null;
        const consider = (px: number, py: number, slot: number) => {
            const d = (px - x) ** 2 + (py - y) ** 2;
            if (d <= best) { best = d; hit = {x: px, y: py, id: st.idOf(slot)}; }
        };
        for (const c of this.chunks.query(x - r, y - r, x + r, y + r)) {
            for (let i = 0; i < c.count; i++) {
                const s = c.members[i];
                const b = s * 4;
                if (!st.type[s] || x < bb[b] - r || x > bb[b + 2] + r || y < bb[b + 1] - r || y > bb[b + 3] + r) continue;
                if (!this._drawable(s) || this._editing?.has(s)) continue;
                const kind = KINDS.get(st.type[s]);
                if (!kind) continue;
                if (isVertexKind(kind) || kind.base === "marker") {
                    const n = kind.multiRing ? st.ringCount(s) : Math.min(1, st.ringCount(s));
                    for (let k = 0; k < n; k++) {
                        const ring = st.ringView(s, k);
                        for (let j = 0; j + 1 < ring.length; j += 2) consider(ring[j], ring[j + 1], s);
                    }
                } else {
                    // A parametric shape snaps to its handles (a rect's corners), not to its tessellation.
                    const rec = this.recordOf(s);
                    if (rec) for (const h of handlesOfKind(kind, rec)) consider(h.x, h.y, s);
                }
            }
        }
        return hit;
    }

    /**
     * Transient preview annotations of one owner (null clears): a tool's
     * suggestions before the user accepts them. Drawn dashed on the overlay; not
     * in the store, so not exported, hit-tested, counted or reported by events.
     * At most 5000 per owner. Returns how many are shown.
     */
    setPreview(ownerId: string, records: unknown[] | null): number {
        if (!records || !records.length) {
            if (this._previews.delete(ownerId)) this.requestRender();
            return 0;
        }
        const out: AnnotationRecord[] = [];
        for (const raw of records.slice(0, 5000)) {
            const r = normalizeRecord(raw);
            const g = r && geometryOf(r);
            if (r && g) out.push({...r, rings: g.rings.map(ring => Array.from(ring))});
        }
        if (out.length) this._previews.set(ownerId, out); else this._previews.delete(ownerId);
        this.requestRender();
        return out.length;
    }

    /** Index of the topmost preview of an owner under an image point, or -1. */
    previewAt(ownerId: string, x: number, y: number): number {
        const recs = this._previews.get(ownerId);
        if (!recs) return -1;
        const v = this._lastView ?? this.view();
        const tol = this.host.settings.hitTolerancePx / (v?.scale || 1);
        for (let i = recs.length - 1; i >= 0; i--) {
            const kind = KINDS.get(recs[i].type);
            if (kind && containsKind(kind, recs[i].rings, x, y, tol, pointPxAt(this.host.settings, v?.scale || 1) / (v?.scale || 1))) return i;
        }
        return -1;
    }

    /**
     * Turn previews into real annotations (one undo step) and take them out of
     * the preview. `indices` picks some; omitted = all. Returns the new ids.
     */
    promotePreview(ownerId: string, indices?: number[]): number[] {
        const recs = this._previews.get(ownerId);
        if (!recs) return [];
        const pick = indices ? new Set(indices) : null;
        const chosen = recs.filter((_, i) => !pick || pick.has(i));
        const rest = pick ? recs.filter((_, i) => !pick.has(i)) : [];
        if (rest.length) this._previews.set(ownerId, rest); else this._previews.delete(ownerId);
        this.requestRender();
        return chosen.length ? this.add(chosen.map(r => ({...r, id: undefined}))) : [];
    }

    /**
     * Make an annotation from a binary mask (`brush.ts` `Mask`: `data` row-major,
     * non-zero = inside, `x0`/`y0` image position of its corner, `cell` image
     * size of one cell). With `target` the annotation's outline is replaced by
     * the mask's; otherwise a new one is created. Returns the annotation id, or
     * -1 when the mask is empty or the change was refused.
     */
    applyMask(mask: Mask, options: {target?: number; presetId?: string; mode?: "replace" | "add" | "remove"} = {}): number {
        if (!mask || !(mask.w > 0) || !(mask.h > 0) || !mask.data || mask.data.length < mask.w * mask.h || !(mask.cell > 0)) return -1;
        const rings = maskToRings(mask);
        if (!rings.length) return -1;
        const shape = {type: rings.length === 1 ? Shape.POLYGON : Shape.MULTIPOLYGON, rings};
        if (options.target === undefined) return this.create(shape, {presetId: options.presetId});
        const slot = this.store.slotOf(options.target);
        if (slot < 0 || !this.isEditable(slot)) return -1;
        // `add` unites the mask with the annotation, `remove` cuts it out; the default replaces the outline.
        if (options.mode === "add" || options.mode === "remove") this.combine(slot, rings, options.mode, mask.cell);
        else this.replaceGeometry(slot, shape);
        return options.target;
    }

    // ================================================================ edit + order

    /**
     * Put one annotation into interactive editing: switches to the edit tool
     * and selects it, so its handles show. False when it is locked or editing is off.
     */
    edit(id: number): boolean {
        const slot = this.store.slotOf(id);
        if (slot < 0 || !this.isEditable(slot)) return false;
        if (this._tool.id !== "edit" && !this.requestTool("edit")) return false;
        this.select([slot], "replace", false);
        return true;
    }

    /** Is an interactive edit (a drag of a shape or a handle) in progress. */
    get isEditing(): boolean {
        return this._editing !== null;
    }

    /**
     * A gesture or an unfinished drawing is in progress in this viewer (a
     * polygon being clicked out, a drag, a right-button stroke). A context menu
     * or a command that would interrupt it waits — or calls `finishDrawing`.
     */
    get busy(): boolean {
        return this._tool.busy || this._secondary;
    }

    /** Complete an unfinished drawing as Enter would. False when there was none to finish. */
    finishDrawing(): boolean {
        return this._tool.busy ? this._tool.onKey("Enter") : false;
    }

    /** Drop an unfinished drawing, an interactive edit or an open text editor, keeping nothing of it. */
    cancelDrawing() {
        this._closeTextEdit(false);
        if (this._editing) this.cancelEdit();
        this._tool.cancel();
    }

    // ================================================================ styles + highlight

    /**
     * Give annotations a style defined with `module.defineStyle` (null clears).
     * Transient: not exported, not undoable. False when the style is not defined.
     */
    setStyle(ids: number[], styleId: string | null): boolean {
        const index = styleId === null ? 0 : this.host.styles.indexOf(styleId);
        if (styleId !== null && !index) return false;
        for (const id of ids) {
            const s = this.store.slotOf(id);
            if (s < 0) continue;
            const prev = this.renderer.setStyle(s, index);
            if (prev === index) continue;
            if (prev) this._styleCount[prev]--;
            if (index) this._styleCount[index]++;
        }
        this.requestRender();
        return true;
    }

    /** The style id an annotation carries, or null. */
    styleOf(id: number): string | null {
        const s = this.store.slotOf(id);
        return s < 0 ? null : this.host.styles.byIndex(this.renderer.style[s] ?? 0)?.id ?? null;
    }

    /** Ids of the annotations carrying a style. */
    idsWithStyle(styleId: string): number[] {
        const index = this.host.styles.indexOf(styleId);
        const out: number[] = [];
        if (!index || !this._styleCount[index]) return out;
        const st = this.renderer.style;
        for (let s = 0; s < st.length && s < this.store.used; s++) if (st[s] === index && this.store.isLive(s)) out.push(this.store.idOf(s));
        return out;
    }

    /** Remove one style from every annotation; without an argument, every style. */
    clearStyle(styleId?: string) {
        if (styleId === undefined) {
            for (let i = 1; i < 256; i++) if (this._styleCount[i]) this._dropStyleIndex(i);
        } else {
            const index = this.host.styles.indexOf(styleId);
            if (index) this._dropStyleIndex(index);
        }
        this.requestRender();
    }

    private _dropStyleIndex(index: number) {
        if (!this._styleCount[index]) return;
        const st = this.renderer.style;
        for (let s = 0; s < st.length; s++) if (st[s] === index) this.renderer.setStyle(s, 0);
        this._styleCount[index] = 0;
    }

    /** Is a style with a moving dash pattern on some annotation (keeps frames coming). */
    private _animating(): boolean {
        for (const style of this.host.styles.list() as Style[]) {
            if (style.dashSpeed && this._styleCount[style.index]) return true;
        }
        return false;
    }

    /** Emphasise one annotation (a list row being hovered); null clears. One at a time. */
    highlight(id: number | null) {
        const slot = id === null ? -1 : this.store.slotOf(id);
        if (slot === this._highlight) return;
        if (this._highlight >= 0) this.renderer.setExtra(this._highlight, Extra.HIGHLIGHT, false);
        this._highlight = slot;
        if (slot >= 0) this.renderer.setExtra(slot, Extra.HIGHLIGHT, true);
        this.requestRender();
    }

    /**
     * Annotations under a pointer position, topmost first. Takes a DOM event
     * (`clientX`/`clientY`) or an OpenSeadragon position relative to the viewer
     * element (`{x, y}`).
     */
    hitTestAt(at: {clientX: number; clientY: number} | {x: number; y: number}): number[] {
        const a: any = at;
        const p = a && Number.isFinite(a.clientX) && Number.isFinite(a.clientY)
            ? this.imagePointFromClient(a.clientX, a.clientY)
            : this._toImage(a);
        return p ? this.hitTest(p.x, p.y) : [];
    }

    /**
     * Bring an annotation into view. `padding` is the margin around it as a
     * fraction of its larger side (default 0.5); `zoom: false` only pans to its
     * centre and leaves the zoom level alone.
     */
    focus(id: number, options: {padding?: number; zoom?: boolean} = {}) {
        const b = this.bbox(id);
        if (b) this.focusBounds(b, options);
    }

    /**
     * Bring an image region into view: the same framing as `focus`, for a region
     * that is not (or no longer) an annotation — a stored ROI, a search hit.
     * Takes `{minX, minY, maxX, maxY}` or `{x, y, width, height}` in image px.
     */
    focusBounds(region: Bounds | {x: number; y: number; width: number; height: number},
                options: {padding?: number; zoom?: boolean} = {}) {
        const r: any = region;
        const b: Bounds | null = r && [r.minX, r.minY, r.maxX, r.maxY].every(Number.isFinite)
            ? r as Bounds
            : r && [r.x, r.y, r.width, r.height].every(Number.isFinite)
                ? {minX: Math.min(r.x, r.x + r.width), minY: Math.min(r.y, r.y + r.height),
                    maxX: Math.max(r.x, r.x + r.width), maxY: Math.max(r.y, r.y + r.height)}
                : null;
        if (!b) return;
        if (options.zoom === false) {
            const rect = this._viewportRect(b);
            if (rect) this.viewer.viewport.panTo(rect.getCenter());
            return;
        }
        const factor = typeof options.padding === "number" && options.padding >= 0 ? options.padding : 0.5;
        const pad = Math.max(b.maxX - b.minX, b.maxY - b.minY) * factor + 20;
        const rect = this._viewportRect({minX: b.minX - pad, minY: b.minY - pad, maxX: b.maxX + pad, maxY: b.maxY + pad});
        if (rect) this.viewer.viewport.fitBoundsWithConstraints(rect);
    }

    // ================================================================ measurements + labels

    /** Raw geometry numbers of an annotation (image px, degrees), or null. */
    metrics(id: number): Metrics | null {
        const s = this.store.slotOf(id);
        return s >= 0 ? this._metricsOfSlot(s) : null;
    }

    /** Human readable measurement of a record ("area · perimeter", length or angle). */
    measure(rec: AnnotationRecord): string {
        return measurementSummary(rec.type, metricsOf(rec.type, rec.rings), scalebarUnits(this.viewer.scalebar));
    }

    /** What the annotation's pill shows, and where the value came from. */
    labelOf(id: number): LabelValue {
        const s = this.store.slotOf(id);
        return s >= 0 ? this._labelOfSlot(s) : EMPTY_LABEL;
    }

    /**
     * Attach a value to show in place of the default measurement (e.g. a model's
     * score). A pre-formatted string: whoever attaches it owns units and
     * precision. Transient — not exported, not undoable; `null` takes it back.
     */
    setDisplayValue(ids: number | number[], value: string | number | boolean | null | undefined) {
        const text = value === null || value === undefined || value === "" ? null : String(value).slice(0, 256);
        for (const id of Array.isArray(ids) ? ids : [ids]) {
            const s = this.store.slotOf(id);
            if (s < 0) continue;
            if (text === null) this._displayValues.delete(s); else this._displayValues.set(s, text);
            this._labelCache.delete(s);
        }
        this.requestRender();
    }

    /**
     * Bookkeeping write of custom properties (declared with `registerProps`):
     * like `setUid` or `setDisplayValue`, not an edit — no undo step, no guards,
     * not "unsaved", never sent to a persistence destination. For data an
     * integration attaches to annotations it does not edit (a server's id for
     * them, values a job computed). `null` removes a property; undeclared names
     * are dropped. Raises `annotation-update` with `kind: "meta"` and
     * `bookkeeping: true`. Returns the number of annotations changed.
     */
    setProps(ids: number | number[], patch: Record<string, unknown>): number {
        if (!patch || typeof patch !== "object") return 0;
        const removed = Object.keys(patch).filter(k => patch[k] === null && PROPS.has(k));
        const values = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== null));
        const accepted = PROPS.sanitize(values) || {};
        if (!Object.keys(accepted).length && !removed.length) return 0;
        let n = 0;
        const prevOrigin = this._origin, prevSilent = this._silent, prevBook = this._bookkeeping;
        this._origin = "api";
        this._silent = true;          // not unsaved work
        this._bookkeeping = true;     // the update event says so
        try {
            this.store.batch(() => {
                for (const id of Array.isArray(ids) ? ids : [ids]) {
                    const s = this.store.slotOf(id);
                    if (s < 0) continue;
                    const cur = {...(this.store.extra(s)?.props || {})} as Record<string, unknown>;
                    for (const k of removed) delete cur[k];
                    Object.assign(cur, accepted);
                    this.store.patchExtra(s, {props: Object.keys(cur).length ? cur : undefined});
                    n++;
                }
            });
        } finally {
            this._origin = prevOrigin;
            this._silent = prevSilent;
            this._bookkeeping = prevBook;
        }
        return n;
    }

    displayValueOf(id: number): string | undefined {
        return this._displayValues.get(this.store.slotOf(id));
    }

    /**
     * Drop cached labels. Needed only by a label provider whose answer depends
     * on something outside the annotation; changes to the annotation, its preset
     * or its display value invalidate by themselves.
     */
    invalidateLabels(ids?: number[]) {
        if (ids) for (const id of ids) this._labelCache.delete(this.store.slotOf(id));
        else this._labelCache.clear();
        this.requestRender();
    }

    // ================================================================ lookup

    /** Copied rings (`[[x0,y0,x1,y1,…], …]`, image px) without the rest of the record. */
    ringsOf(id: number): number[][] | null {
        const s = this.store.slotOf(id);
        return s >= 0 ? this.store.rings(s) : null;
    }

    /** Runtime id of the annotation carrying a persisted `uid`, or undefined. */
    idOfUid(uid: string | number): number | undefined {
        const slot = this.store.slotOfUid(uid);
        return slot < 0 ? undefined : this.store.idOf(slot);
    }

    /**
     * Set the persisted id of an annotation — what a backend answers a create
     * with. Bookkeeping, not an edit: no undo step, no guards, not "unsaved".
     */
    setUid(id: number, uid: string | number | null): boolean {
        const slot = this.store.slotOf(id);
        if (slot < 0) return false;
        const value = typeof uid === "string" ? uid.slice(0, 256) : typeof uid === "number" && Number.isFinite(uid) ? uid : undefined;
        const prevOrigin = this._origin, prevSilent = this._silent;
        this._origin = "load";
        this._silent = true;
        try {
            this.store.patchExtra(slot, {uid: value});
        } finally {
            this._origin = prevOrigin;
            this._silent = prevSilent;
        }
        return true;
    }

    getByUid(uid: string | number): AnnotationRecord | null {
        const id = this.idOfUid(uid);
        return id === undefined ? null : this.get(id);
    }

    private *_matching(f: AnnotationFilter = {}): IterableIterator<number> {
        const st = this.store, bb = st.bbox, b = f.bounds;
        const pi = f.presetId !== undefined ? this.host.presets.byId(f.presetId)?.index : undefined;
        const li = f.layerId !== undefined ? this.layers.byId(f.layerId)?.index : undefined;
        const gi = f.group !== undefined ? this.groups.indexOf(f.group) : undefined;
        if ((f.presetId !== undefined && pi === undefined) || (f.layerId !== undefined && li === undefined) || gi === 0) return;
        const ok = (s: number) => {
            if (!st.isLive(s)) return false;
            if (gi !== undefined && st.group[s] !== gi) return false;
            if (pi !== undefined && st.preset[s] !== pi) return false;
            if (li !== undefined && st.layer[s] !== li) return false;
            if (f.type !== undefined && st.type[s] !== f.type) return false;
            if (b) {
                const k = s * 4;
                if (bb[k + 2] < b.minX || bb[k] > b.maxX || bb[k + 3] < b.minY || bb[k + 1] > b.maxY) return false;
            }
            return true;
        };
        if (f.ids) {
            for (const id of f.ids) {
                const s = st.slotOf(id);
                if (s >= 0 && ok(s)) yield s;
            }
        } else if (b) {
            for (const c of this.chunks.query(b.minX, b.minY, b.maxX, b.maxY)) {
                for (let i = 0; i < c.count; i++) if (ok(c.members[i])) yield c.members[i];
            }
        } else if (st.hasOrder) {
            for (const s of st.slotsOrdered()) if (ok(s)) yield s;
        } else {
            // Nothing was reordered: slot order is the order, and a plain loop is the fastest walk.
            for (let s = 0; s < st.used; s++) if (ok(s)) yield s;
        }
    }

    /**
     * Ids matching a filter, one page at a time. `total` counts every match, so
     * a caller can page through millions without ever holding them all.
     */
    find(filter: AnnotationFilter & {limit?: number; offset?: number} = {}): {ids: number[]; total: number} {
        const limit = filter.limit === undefined ? Infinity : Math.max(0, filter.limit);
        const offset = Math.max(0, filter.offset ?? 0);
        const ids: number[] = [];
        let total = 0;
        for (const s of this._matching(filter)) {
            if (total >= offset && ids.length < limit) ids.push(this.store.idOf(s));
            total++;
        }
        return {ids, total};
    }

    /**
     * Lazily iterate matching annotations as records. Do not mutate the layer
     * while iterating; collect ids first when you need to.
     */
    *records(filter: AnnotationFilter = {}): IterableIterator<AnnotationRecord> {
        for (const s of this._matching(filter)) {
            const r = this.recordOf(s);
            if (r) yield r;
        }
    }


    // ================================================================ locks

    private _lockState(slot: number): LockState {
        const f = this.store.flags[slot];
        const policies = this.host.policies;
        const base = baseLockState((f & Flag.LOCKED) !== 0, (f & Flag.READ_ONLY) !== 0);
        // Without a policy the flags are the whole answer: no record is built.
        if (!policies?.hasLockPolicies) return base;
        const rec = this.recordOf(slot);
        return rec ? policies.lockState(rec, (owner, e) => this._warnOnce("lock policy", owner, e)) : base;
    }

    /**
     * What locking means for an annotation once the registered lock policies
     * (`module.registerLockPolicy`) had their say: whether to show it locked,
     * whether it may be changed, and whether this user may release the lock.
     */
    lockStateOf(id: number): LockState | null {
        const s = this.store.slotOf(id);
        return s >= 0 ? this._lockState(s) : null;
    }

    // ================================================================ layers of annotations

    private _slotsOfLayer(index: number): number[] {
        const out: number[] = [];
        const l = this.store.layer, t = this.store.type;
        for (let s = 0; s < this.store.used; s++) if (t[s] && l[s] === index) out.push(s);
        return out;
    }

    /** Move annotations into a layer (one undo step). False when layers are off or the layer is unknown. */
    setLayer(ids: number[], layerId: string, options: {history?: boolean; source?: ChangeSource} = {}): boolean {
        if (!this.layers.enabled || !this.layers.byId(layerId)) return false;
        this.updateMany(ids, r => ({...r, layerId}), {...options, label: "layer"});
        return true;
    }

    /**
     * Pin annotations to focal planes `[first, last]` of the z-stack, or with
     * `null` show them on every plane (one undo step). The range is clamped to
     * the stack when the viewer has one. False when the range is invalid.
     */
    setZRange(ids: number[], range: [number, number] | null, options: {history?: boolean; source?: ChangeSource} = {}): boolean {
        let z: [number, number] | undefined;
        if (range !== null) {
            z = zRangeOf(range);
            if (!z) return false;
            const count = this.viewer.__depthController?.getRange?.()?.count;
            if (Number.isInteger(count) && count > 0) z = [Math.min(z[0], count - 1), Math.min(z[1], count - 1)];
        }
        this.updateMany(ids, r => ({...r, zRange: z}), {...options, label: "plane"});
        return true;
    }

    /**
     * Remove a layer. Its annotations are deleted with it (one undo step; undo
     * brings the layer back with them) or, with `withAnnotations: false`, moved
     * to another layer first. False when the layer is unknown or some of its
     * annotations could not be taken out (a guard refused).
     */
    removeLayer(layerId: string, options: {withAnnotations?: boolean; source?: ChangeSource} = {}): boolean {
        const l = this.layers.byId(layerId);
        if (!l) return false;
        const slots = this._slotsOfLayer(l.index);
        if (slots.length) {
            if (options.withAnnotations === false) {
                const target = this.layers.ordered().find(x => x.id !== layerId);
                if (!target) return false;
                this.updateMany(slots.map(s => this.store.idOf(s)), r => ({...r, layerId: target.id}), {label: "layer", source: options.source});
            } else {
                this.removeSlots(slots, options.source ?? "api");
            }
            if (this._destroyed || this._slotsOfLayer(l.index).length) return false;
        }
        this.layers.remove(layerId);
        return true;
    }

    /**
     * Collect the annotations that share something with a given one — its shape
     * `kind`, its class (`preset`), its `author`, or the `category` name of its
     * class — out of the same layer, and move them into `target`: an existing
     * layer (`{layerId}`) or a new one (`{name?, collapsed?}`). One undo step.
     * Returns the layer and the ids moved, or null when there is nothing to do.
     */
    groupByCriterion(id: number, criterion: SimilarityCriterion,
                     target: {layerId: string} | {name?: string; collapsed?: boolean},
                     options: {source?: ChangeSource} = {}): {layerId: string; ids: number[]} | null {
        const st = this.store;
        const ref = st.slotOf(id);
        if (ref < 0 || !this.layers.enabled) return null;
        const match = this._similarMatcher(ref, criterion);
        if (!match) return null;
        const from = st.layer[ref];
        const ids: number[] = [];
        for (let s = 0; s < st.used; s++) if (st.type[s] && st.layer[s] === from && match(s)) ids.push(st.idOf(s));
        if (!ids.length) return null;
        let layer = "layerId" in target ? this.layers.byId(target.layerId) : undefined;
        if (!layer) {
            if ("layerId" in target) return null;
            layer = this.layers.create(target.name || this.host.t("ui.layers.defaultName", {n: this.layers.ordered().length + 1}));
            if (target.collapsed) this.layers.setCollapsed(layer.id, true);
        }
        const layerId = layer.id;
        this.updateMany(ids, r => ({...r, layerId}), {label: "layer", source: options.source});
        return {layerId, ids};
    }

    /**
     * Select every visible annotation (of one layer, when given). Returns how
     * many. One pass over the store; nothing is built per annotation.
     */
    selectAll(filter: {layerId?: string} = {}): number {
        const st = this.store;
        const li = filter.layerId !== undefined ? this.layers.byId(filter.layerId)?.index : undefined;
        if (filter.layerId !== undefined && li === undefined) return 0;
        const slots: number[] = [];
        for (let s = 0; s < st.used; s++) {
            if (!st.type[s] || (li !== undefined && st.layer[s] !== li)) continue;
            if (this._drawable(s)) slots.push(s);
        }
        this.select(slots, "replace", false);
        return slots.length;
    }

    /**
     * What "like this one" means for `criterion`: same shape `kind`, same class
     * (`preset`), same class name (`category`) or same `author`. Null when the
     * reference has nothing to compare by (an annotation without an author).
     */
    private _similarMatcher(ref: number, criterion: SimilarityCriterion): ((s: number) => boolean) | null {
        const st = this.store;
        const presets = this.host.presets;
        if (criterion === "kind") {
            const t = st.type[ref];
            return s => st.type[s] === t;
        }
        if (criterion === "preset") {
            const p = st.preset[ref];
            return s => st.preset[s] === p;
        }
        if (criterion === "category") {
            const name = presets.nameOf(presets.byIndex(st.preset[ref]));
            const same = new Set(presets.all().filter(p => presets.nameOf(p) === name).map(p => p.index));
            return s => same.has(st.preset[s]);
        }
        const key = (s: number) => {
            const ex = st.extra(s);
            const v = ex?.author?.id ?? ex?.author?.name ?? ex?.sessionID;
            return v === undefined ? undefined : String(v);
        };
        const who = key(ref);
        if (who === undefined) return null;
        return s => key(s) === who;
    }

    /**
     * Select every visible annotation like a given one (see `groupByCriterion`
     * for the criteria) — across the slide, or only its layer with `sameLayer`.
     * Replaces the selection. Returns how many.
     */
    selectSimilar(id: number, criterion: SimilarityCriterion, filter: {sameLayer?: boolean} = {}): number {
        const st = this.store;
        const ref = st.slotOf(id);
        if (ref < 0) return 0;
        const match = this._similarMatcher(ref, criterion);
        if (!match) return 0;
        const from = filter.sameLayer ? st.layer[ref] : undefined;
        const slots: number[] = [];
        for (let s = 0; s < st.used; s++) {
            if (!st.type[s] || (from !== undefined && st.layer[s] !== from)) continue;
            if (match(s) && this._drawable(s)) slots.push(s);
        }
        this.select(slots, "replace", false);
        return slots.length;
    }

    // ================================================================ stacking order

    private _applyOrder(keys: Map<number, number | undefined>) {
        const st = this.store;
        const slots: number[] = [];
        for (const [id, key] of keys) {
            const s = st.slotOf(id);
            if (s < 0) continue;
            // A key equal to the slot is the default: keep the map sparse.
            st.setOrder(s, key === s ? undefined : key);
            slots.push(s);
        }
        if (!slots.length) return;
        for (const c of this.chunks.update(slots, false)) c.dirty = true;
        this.requestRender();
        this._changed("order");
    }

    /**
     * Move annotations in the stack of their layer: one step `up` or `down`
     * (past the nearest neighbour), or to the `front` / `back`. Undoable, and
     * kept: files store the annotations in this order. Decides what draws on
     * top and which annotation a click picks. False when nothing moved.
     *
     * Costs one pass over the store per call and re-tessellates only the render
     * chunks of the annotations involved; nothing is sorted per frame.
     */
    moveOrder(ids: number[], where: "up" | "down" | "front" | "back", options: {history?: boolean} = {}): boolean {
        const st = this.store;
        const cmp = (a: number, b: number) => st.orderOf(a) - st.orderOf(b) || a - b;
        const moving = Array.from(new Set(ids.map(id => st.slotOf(id)).filter(s => s >= 0))).sort(cmp);
        const n = moving.length;
        if (!n) return false;
        const next = new Map<number, number>();
        if (where === "front") {
            const base = st.frontKey();
            moving.forEach((s, i) => next.set(s, base + i));
        } else if (where === "back") {
            const base = st.backKey() - (n - 1);
            moving.forEach((s, i) => next.set(s, base + i));
        } else {
            // Trade places with the nearest neighbour of the same layer: the keys
            // involved are handed round, so no new key value is ever invented and
            // repeated moves cannot run out of precision.
            const set = new Set(moving);
            const edge = where === "up" ? moving[n - 1] : moving[0];
            const li = st.layer[edge];
            let nb = -1;
            for (let s = 0; s < st.used; s++) {
                if (!st.type[s] || st.layer[s] !== li || set.has(s)) continue;
                const c = cmp(s, edge);
                if (where === "up" ? (c > 0 && (nb < 0 || cmp(s, nb) < 0)) : (c < 0 && (nb < 0 || cmp(s, nb) > 0))) nb = s;
            }
            if (nb < 0) return false;
            const keys = [...moving, nb].map(s => st.orderOf(s)).sort((a, b) => a - b);
            if (where === "up") {
                next.set(nb, keys[0]);
                moving.forEach((s, i) => next.set(s, keys[i + 1]));
            } else {
                moving.forEach((s, i) => next.set(s, keys[i]));
                next.set(nb, keys[n]);
            }
        }
        const before = new Map<number, number | undefined>(), after = new Map<number, number | undefined>();
        for (const [s, key] of next) {
            before.set(st.idOf(s), st.explicitOrder(s));
            after.set(st.idOf(s), key);
        }
        const gen = this._generation;
        const run = (keys: Map<number, number | undefined>) => () => {
            if (!this._destroyed && gen === this._generation) this._applyOrder(keys);
        };
        // Applied now, recorded after (see `commit`).
        run(after)();
        const history = (globalThis as any).APPLICATION_CONTEXT?.history;
        if (options.history !== false && history?.push && history.isRecordingEnabled !== false) {
            let recorded = false;
            const redo = run(after);
            this._record(history.push(() => { if (recorded) redo(); else recorded = true; }, run(before),
                {name: this.host.t("history.order")}));
        }
        return true;
    }

    // ================================================================ summaries for lists

    private _stats: {key: string; byLayer: Map<string, number>; byPreset: Map<string, number>} | null = null;

    /**
     * How many annotations each layer and each class holds. One pass over the
     * store, cached until the data changes — a list shows counts without ever
     * walking the annotations itself.
     */
    stats(): {total: number; byLayer: ReadonlyMap<string, number>; byPreset: ReadonlyMap<string, number>} {
        const st = this.store, presets = this.host.presets;
        const key = `${st.revision}:${this.layers.revision}:${presets.revision}`;
        if (this._stats?.key !== key) {
            const perLayer = new Uint32Array(256), perPreset = new Uint32Array(Math.max(1, presets.size));
            for (let s = 0; s < st.used; s++) {
                if (!st.type[s]) continue;
                perLayer[st.layer[s]]++;
                if (st.preset[s] < perPreset.length) perPreset[st.preset[s]]++;
            }
            const byLayer = new Map<string, number>(), byPreset = new Map<string, number>();
            for (const l of this.layers.ordered()) byLayer.set(l.id, perLayer[l.index]);
            for (const p of presets.all()) byPreset.set(p.presetID, perPreset[p.index] ?? 0);
            this._stats = {key, byLayer, byPreset};
        }
        return {total: st.live, byLayer: this._stats.byLayer, byPreset: this._stats.byPreset};
    }

    /**
     * Ids matching a filter as one typed array, bottom of the stack first. For
     * a list that pages through everything: four bytes per annotation, built in
     * one pass, instead of a scan per page.
     */
    /**
     * Ids of the annotations carrying a custom property (declared with
     * `registerProps`, or carried from a file before its owner registered).
     * Reads the sparse extras only — cost follows the annotations that have
     * extras, not the slide's total.
     */
    idsWithProp(name: string): number[] {
        const out: number[] = [];
        for (const [slot, ex] of this.store.extras) {
            if (!this.store.isLive(slot)) continue;
            if ((ex.props && name in ex.props) || (ex.carry && name in ex.carry)) out.push(this.store.idOf(slot));
        }
        return out;
    }

    idsOf(filter: AnnotationFilter = {}): Uint32Array {
        let out = new Uint32Array(1024), n = 0;
        for (const s of this._matching(filter)) {
            if (n === out.length) {
                const grown = new Uint32Array(out.length * 2);
                grown.set(out);
                out = grown;
            }
            out[n++] = this.store.idOf(s);
        }
        return out.subarray(0, n);
    }

    /** Short name of an annotation for a list row: its class, else its shape kind. */
    describe(id: number): string {
        const s = this.store.slotOf(id);
        if (s < 0) return "";
        const st = this.store, presets = this.host.presets;
        const preset = presets.byIndex(st.preset[s]);
        const name = preset?.meta?.category?.value;
        if (name !== undefined && name !== null && name !== "") return String(name);
        return kindTitle(KINDS.get(st.type[s]), key => this.host.t(key));
    }

    private _filterValues: {key: string; value: FilterValues} | null = null;

    /**
     * What there is to filter by on this slide: the classes, shape kinds,
     * authors, layers and groups actually present. Cached until the data
     * changes; authors cost one walk over the annotations that carry one.
     */
    availableFilterValues(): FilterValues {
        const st = this.store, presets = this.host.presets;
        const key = `${st.revision}:${this.layers.revision}:${presets.revision}`;
        if (this._filterValues?.key === key) return this._filterValues.value;
        const kinds = new Uint8Array(256), groups = new Set<number>();
        const counts = this.stats();
        for (let s = 0; s < st.used; s++) {
            if (!st.type[s]) continue;
            kinds[st.type[s]] = 1;
            if (st.group[s]) groups.add(st.group[s]);
        }
        const authors = new Map<string, string>();
        for (const [slot, ex] of st.extras) {
            const a = ex.author;
            if (!a || !st.isLive(slot)) continue;
            const value = a.id !== undefined ? String(a.id) : a.name;
            if (value !== undefined && !authors.has(value)) authors.set(value, a.name ?? value);
        }
        const value: FilterValues = {
            presets: presets.all().filter(p => (counts.byPreset.get(p.presetID) ?? 0) > 0)
                .map(p => ({value: p.presetID, label: presets.nameOf(p)})),
            kinds: KINDS.list().filter(k => kinds[k.code])
                .map(k => ({value: k.id, label: kindTitle(k, x => this.host.t(x))})),
            authors: Array.from(authors, ([v, label]) => ({value: v, label})),
            layers: this.layers.ordered().map(l => ({value: l.id, label: l.name})),
            groups: Array.from(groups, g => this.groups.nameOf(g)!).filter(Boolean).map(g => ({value: g, label: g})),
        };
        this._filterValues = {key, value};
        return value;
    }


    // ================================================================ listings for a virtual list

    /**
     * Changes whenever what a list of annotations would show may have changed:
     * the data, the stacking order, the layers or the classes. A list rebuilds
     * its index only when this differs.
     */
    get dataRevision(): string {
        return `${this.store.revision}:${this.store.orderRevision}:${this.layers.revision}:${this.host.presets.revision}`;
    }

    /**
     * The annotations of one layer (all of them when layers are off or no layer
     * is given), bottom of the stack first, as parallel typed arrays: runtime
     * id, class index (`Preset.index`) and shape code. One pass over the store
     * and seven bytes per annotation — what a list needs to lay out millions of
     * rows without building a single record.
     */
    listing(filter: {layerId?: string} = {}): {ids: Uint32Array; presets: Uint16Array; types: Uint8Array} {
        const st = this.store;
        const li = filter.layerId !== undefined ? this.layers.byId(filter.layerId)?.index : undefined;
        const n = filter.layerId !== undefined && li === undefined ? 0 : st.live;
        const ids = new Uint32Array(n), presets = new Uint16Array(n), types = new Uint8Array(n);
        let k = 0;
        const take = (s: number) => {
            ids[k] = st.rid[s];
            presets[k] = st.preset[s];
            types[k] = st.type[s];
            k++;
        };
        if (n && st.hasOrder) {
            for (const s of st.slotsOrdered()) if (li === undefined || st.layer[s] === li) take(s);
        } else if (n) {
            // Nothing was reordered: one plain pass over the columns.
            for (let s = 0; s < st.used; s++) if (st.type[s] && (li === undefined || st.layer[s] === li)) take(s);
        }
        return {ids: ids.subarray(0, k), presets: presets.subarray(0, k), types: types.subarray(0, k)};
    }

    /**
     * What one list row shows, without the geometry: cheap enough to call for
     * every row on screen on every repaint.
     */
    rowOf(id: number): AnnotationRow | null {
        const st = this.store;
        const s = st.slotOf(id);
        if (s < 0) return null;
        const f = st.flags[s], ex = st.extra(s);
        let comments = 0;
        if (ex?.comments) for (const c of ex.comments) if (!c.removed) comments++;
        return {
            id,
            type: st.type[s],
            presetId: this.host.presets.byIndex(st.preset[s])?.presetID ?? "",
            layerId: this.layers.byIndex(st.layer[s])?.id,
            locked: (f & Flag.LOCKED) !== 0,
            readOnly: (f & Flag.READ_ONLY) !== 0,
            private: (f & Flag.PRIVATE) !== 0,
            selected: this._selection.has(s),
            hidden: this._isHidden(s),
            created: ex?.created,
            comments,
            label: ex?.label,
            author: ex?.author,
        };
    }

    isSelected(id: number): boolean {
        const s = this.store.slotOf(id);
        return s >= 0 && this._selection.has(s);
    }

    get selectedCount(): number {
        return this._selection.size;
    }

    /**
     * Annotations whose class name, shape name, label, text or id contains
     * `text` (case-insensitive), top of the stack last. Stops at `limit`
     * matches — `more` says there are others — so a search over millions never
     * collects millions.
     */
    search(text: string, options: {limit?: number; layerId?: string} = {}): {ids: number[]; more: boolean} {
        const q = String(text ?? "").trim().toLowerCase();
        const out: number[] = [];
        if (!q) return {ids: out, more: false};
        const limit = Math.max(1, Math.min(options.limit ?? 500, 100_000));
        const st = this.store, presets = this.host.presets;
        const li = options.layerId !== undefined ? this.layers.byId(options.layerId)?.index : undefined;
        if (options.layerId !== undefined && li === undefined) return {ids: out, more: false};
        // Classes and shapes are matched once, not once per annotation.
        const presetHit = new Uint8Array(Math.max(1, presets.size));
        for (const p of presets.all()) if (presets.nameOf(p).toLowerCase().includes(q)) presetHit[p.index] = 1;
        const kindHit = new Uint8Array(256);
        for (const k of KINDS.list()) {
            if (k.id.includes(q) || kindTitle(k, key => this.host.t(key)).toLowerCase().includes(q)) kindHit[k.code] = 1;
        }
        const numeric = /^\d+$/.test(q);
        for (const s of (st.hasOrder ? st.slotsOrdered() : st.slots())) {
            if (li !== undefined && st.layer[s] !== li) continue;
            let hit = presetHit[st.preset[s]] === 1 || kindHit[st.type[s]] === 1 || (numeric && String(st.rid[s]).includes(q));
            if (!hit) {
                const ex = st.extras.get(s);
                if (ex) {
                    hit = (ex.label !== undefined && String(ex.label).toLowerCase().includes(q))
                        || (ex.text !== undefined && ex.text.toLowerCase().includes(q))
                        || (ex.uid !== undefined && String(ex.uid).toLowerCase().includes(q));
                }
            }
            if (!hit) continue;
            if (out.length >= limit) return {ids: out, more: true};
            out.push(st.rid[s]);
        }
        return {ids: out, more: false};
    }

    // ================================================================ comments

    /** Add a comment (undoable). The author defaults to the current user. */
    addComment(id: number, input: {content: string; author?: CommentAuthor; replyTo?: string}): AnnotationComment | null {
        const content = typeof input?.content === "string" ? input.content.trim() : "";
        if (!content || this.store.slotOf(id) < 0) return null;
        const user = (globalThis as any).XOpatUser?.instance?.();
        const comment: AnnotationComment = {
            id: `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
            content,
            createdAt: new Date().toISOString(),
            author: input.author ?? (user?.id ? {id: user.id, name: user.name} : undefined),
        };
        if (typeof input.replyTo === "string") comment.replyTo = input.replyTo;
        this.updateMany([id], r => ({...r, comments: [...(r.comments || []), comment]}), {label: "comment"});
        return comment;
    }

    /** Mark a comment removed (undoable). Returns false when there is no such live comment. */
    removeComment(id: number, commentId: string): boolean {
        const rec = this.get(id);
        if (!rec?.comments?.some(c => c.id === commentId && !c.removed)) return false;
        this.updateMany([id], r => ({...r, comments: (r.comments || []).map(c => c.id === commentId ? {...c, removed: true} : c)}), {label: "comment"});
        return true;
    }


    // ================================================================ bulk

    /** Everything as a model (for IO). `onlyIds` restricts objects. */
    exportModel(onlyIds?: number[], includePrivate = true): GLAnnotationModel {
        const objects: AnnotationRecord[] = [];
        const st = this.store;
        // Files carry the stacking order as the order of their objects.
        const slots = onlyIds
            ? onlyIds.map(id => st.slotOf(id)).filter(s => s >= 0).sort((a, b) => st.orderOf(a) - st.orderOf(b) || a - b)
            : st.slotsOrdered();
        for (const s of slots) {
            if (!includePrivate && (st.flags[s] & Flag.PRIVATE)) continue;
            // Reference data of a non-persisted group belongs to its source, not to this slide's save.
            if (!this.groups.isPersisted(st.group[s])) continue;
            const r = this.recordOf(s);
            if (!r) continue;
            delete r.group;
            delete r.order;
            objects.push(r);
        }
        const used = new Set(objects.map(o => this.host.presets.byId(o.presetId)?.index).filter((x): x is number => x !== undefined));
        return {
            objects,
            presets: this.host.presets.toRecords(used),
            layers: this.layers.toRecords(),
            activeLayerId: this.layers.activeId,
        };
    }

    /**
     * Load a decoded model. `replace` wipes the layer first (no undo: imports of
     * millions do not fit an undo stack). Returns the number of annotations added.
     *
     * `info` travels on the `import` event: `format` the data came in, `source`
     * where from — `"restore"` (the IO pipeline restoring a slide), `"file"` (the
     * user picked a file) or `"api"` (default).
     */
    importModel(model: GLAnnotationModel & {colorHints?: Record<string, string>}, replace: boolean,
                info: {format?: string; source?: "restore" | "file" | "api"} = {}): number {
        if (this._editing) this.cancelEdit();
        this._tool.cancel();
        const presets = this.host.presets;
        for (const p of model.presets || []) presets.upsert(p);
        let added = 0;
        const prevOrigin = this._origin;
        this._origin = "load";
        try {
            added = this._importNow(model, replace);
        } finally {
            this._origin = prevOrigin;
        }
        this.host.emit("import", {viewer: this.viewer, layer: this, count: added, replace,
            format: info.format, source: info.source ?? "api"});
        return added;
    }

    private _importNow(model: GLAnnotationModel & {colorHints?: Record<string, string>}, replace: boolean): number {
        const presets = this.host.presets;
        let added = 0;
        this.store.batch(() => {
            if (replace) {
                this._generation++;
                this._lost.clear();
                this._ghosts.clear();
                this._pendingReveal.clear();
                this.store.clear();
                this.layers.reset();
                this.groups.reset();
            }
            for (const l of model.layers || []) this.layers.upsert(l);
            if (model.activeLayerId && this.layers.byId(model.activeLayerId)) this.layers.setActive(model.activeLayerId);
            const hints = model.colorHints || {};
            this.store.ensureCapacity(this.store.used + (model.objects?.length ?? 0));
            for (const raw of model.objects || []) {
                const rec = normalizeRecord(raw);
                if (!rec) continue;
                if (rec.id !== undefined && !this.store.isUnallocated(rec.id)) delete rec.id;
                if (insertRecord(this.store, presets, this.layers, rec, hints[rec.presetId], this.groups) >= 0) added++;
            }
            // Column batches a format decoded (bulk reference data): after the
            // objects, so a format's own classes are already registered.
            for (const batch of Array.isArray(model.columns) ? model.columns : []) {
                added += this._addColumnsNow(batch).length;
            }
        });
        return added;
    }

    clearAll() {
        this._generation++;
        this._lost.clear();
        if (this._editing) this.cancelEdit();
        this._tool.cancel();
        this._ghosts.clear();
        this._pendingReveal.clear();
        this.store.clear();
        this.groups.reset();
        this.layers.reset();
    }

    /** Synthetic data for load testing: nucleus-like blobs, boxes or points. */
    generate(n: number, kind: "polygon" | "rect" | "point", seed = 1) {
        const size = this.imageSize() ?? {w: 100_000, h: 100_000};
        let x = seed >>> 0 || 1;
        const rnd = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
        const presets = this.host.presets;
        const pIdx = presets.indexFor(this.host.activePresetId());
        const lIdx = this.layers.ensureActive().index;
        const st = this.store;
        st.ensureCapacity(st.used + n);
        // Like drawn ones, generated annotations belong to the plane in view. Written
        // straight into the columns: the batch defers "added", whose listeners read them.
        const plane = this._newZRange();
        const from = st.used;
        st.batch(() => {
            for (let i = 0; i < n; i++) {
                const cx = rnd() * size.w, cy = rnd() * size.h;
                const r = 4 + rnd() * 12;
                if (kind === "point") {
                    st.add({type: Shape.POINT, rings: [[cx, cy]], params: [cx, cy]}, pIdx, lIdx, 0);
                } else if (kind === "rect") {
                    const w = r * 2, h = r * (1 + rnd());
                    st.add({type: Shape.RECT, rings: [[cx, cy, cx + w, cy, cx + w, cy + h, cx, cy + h]],
                        params: [cx, cy, w, h, 0]}, pIdx, lIdx, 0);
                } else {
                    const k = 8 + ((rnd() * 9) | 0);
                    const ring: number[] = [];
                    for (let j = 0; j < k; j++) {
                        const a = (j / k) * Math.PI * 2;
                        const rr = r * (0.75 + rnd() * 0.5);
                        ring.push(cx + rr * Math.cos(a), cy + rr * Math.sin(a));
                    }
                    st.add({type: Shape.POLYGON, rings: [ring]}, pIdx, lIdx, 0);
                }
            }
            if (plane) {
                st.zMin.fill(plane[0], from, st.used);
                st.zMax.fill(plane[1], from, st.used);
            }
        });
    }

    // ================================================================ lifecycle

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        if (this._raf) cancelAnimationFrame(this._raf);
        if (this._changeRaf) cancelAnimationFrame(this._changeRaf);
        if (this._roiTimer) clearTimeout(this._roiTimer);
        for (const [name, fn] of this._handlers) this.viewer.removeHandler(name, fn);
        this._tracker?.destroy?.();
        this._offPresets?.();
        for (const off of this._offs) off();
        this._pills.clear();
        this._textEdit?.editor.destroy();
        this._textEdit = null;
        this.renderer.destroy();
        this.root.remove();
    }

    get destroyed(): boolean { return this._destroyed; }


    isArea(slot: number): boolean {
        return isAreaCode(this.store.type[slot]);
    }
}
