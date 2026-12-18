/**
 * The public, stable contract of the annotation engine.
 *
 * Everything another element may rely on is declared here and nothing else:
 * the module (`AnnotationsEngine`), one viewer's layer (`AnnotationLayer`),
 * the statics (`AnnotationsEngineStatics`), the tool contract (`ToolHost`,
 * `ToolDescriptor`) and the data shapes they exchange. The implementing
 * classes declare `implements` against these interfaces, so a change of a
 * signature fails the type check here instead of drifting from the docs; the
 * ambient `annotations-gl.ext.d.ts` only aliases these types for elements that
 * may not import across boundaries.
 *
 * Rules the shape follows:
 * - **Ids, not slots.** Every annotation is named by its runtime id (page-
 *   unique; `locate(id)` finds its viewer). Slots exist only on `ToolHost`.
 * - **Viewers are explicit.** `layerFor(viewer)`; events carry `viewer`/`layer`;
 *   `on(name, fn, {viewer})` scopes a handler. Never `window.VIEWER`.
 * - **Edits are applied when the call returns.** `add`/`update`/`remove`/…
 *   change the store synchronously and return what was applied (guards may
 *   refuse part of a change). The undo step is recorded afterwards
 *   (`whenSettled`).
 * - **Shared state has owners.** Switches (`setEditingEnabled` …), filters and
 *   per-annotation hiding take an `owner`; a value is "on" unless some owner
 *   turned it off, so callers never overwrite each other. The owner defaults
 *   to `"user"`: the word of the user's own controls. Integrations pass their
 *   own id.
 * - **Data management is not editing.** `load`/`evict`/`setGroup`/`setUid`/
 *   `setProps` bypass guards, undo, "unsaved" and per-item persistence.
 * - **Naming.** Annotation fields, options and event payloads say `presetId`.
 *   A class object (`Preset`/`PresetRecord`) keeps the persisted wire names
 *   `presetID`/`factoryID`: it *is* the stored record (native format and the
 *   `crud:preset` payload).
 */
import type {AnnotationComment, AnnotationRecord, Bounds, ColumnBatch, CommentAuthor, GLAnnotationModel, LockState, PresetRecord} from "./types";
import type {AnnotationFilter, AnnotationRow, ChangeOrigin, FilterValue, FilterValues, LayerSettings, MutationOptions} from "./layer";
import type {AnnotationFilterSpec, FilterType} from "./filters";
import type {Layer as LayerInfo, LayerRegistry, Preset, PresetRegistry} from "./presets";
import type {ToolRegistry, ToolDescriptor, RegisteredTool, ToolControlsContext} from "./tool-registry";
import type {CreateOptions, SelectMode, Tool, ToolHost, ToolNavigation} from "./tools";
import type {ShapeKind, RegisteredKind, KindBase} from "./kinds";
import type {StyleSpec} from "./styles";
import type {Guard, GuardChange, ChangeSource} from "./guards";
import type {LockPolicy} from "./policies";
import type {PropType} from "./props";
import type {ActiveVocabulary, VocabularyEntry, VocabularySpec} from "./vocabulary";
import type {LabelProvider, LabelValue, Metrics} from "./labels";
import type {PillSlot} from "./pill";
import type {NativeFormat} from "./formats/native-bridge";
import type {Mask} from "./brush";
import type {ScreenView} from "./overlay";
import type {SwitchName} from "./switches";
import type {DensityMode} from "./density";
import type {RoiClassStats, RoiStats, RoiStatsCalibrated} from "./roi";

export type {
    AnnotationComment, AnnotationRecord, Bounds, CommentAuthor, GLAnnotationModel, LockState, PresetRecord,
    AnnotationFilter, AnnotationRow, ChangeOrigin, FilterValue, FilterValues, LayerSettings, MutationOptions,
    AnnotationFilterSpec, FilterType, LayerInfo, Preset, ToolDescriptor, RegisteredTool, ToolControlsContext,
    CreateOptions, SelectMode, Tool, ToolHost, ToolNavigation, ShapeKind, RegisteredKind, KindBase, StyleSpec,
    Guard, GuardChange, ChangeSource, LockPolicy, PropType, ActiveVocabulary, VocabularyEntry, VocabularySpec,
    LabelProvider, LabelValue, Metrics, PillSlot, NativeFormat, Mask, ScreenView, SwitchName, DensityMode,
    RoiClassStats, RoiStats, RoiStatsCalibrated,
};

export type Button = "primary" | "secondary";
export type Point = {x: number; y: number};
export type Dispose = () => void;

// ===================================================================== registries

/** The classes ("presets") of the page. Fields keep the persisted names (`presetID`, `factoryID`). */
export type AnnotationClasses = Pick<PresetRegistry,
    "size" | "revision" | "all" | "byId" | "nameOf" | "upsert" | "create" | "update" | "addMeta" | "removeMeta"
    | "remove" | "setVisible" | "isVisible" | "setOpacity" | "ensureDefault" | "toRecords" | "on" | "setRoi">;

/**
 * The annotation layers of one viewer (groups the user arranges; not the
 * viewer layer). Removing one goes through `AnnotationLayer.removeLayer`,
 * which takes its annotations with it.
 */
export type AnnotationLayerList = Pick<LayerRegistry,
    "enabled" | "activeId" | "revision" | "size" | "ordered" | "byId" | "create" | "rename" | "setVisible" | "setOpacity"
    | "move" | "setActive" | "unsetActive" | "setCollapsed" | "select" | "selected" | "isSelected" | "on">;

/** Registered interaction tools. Add one with `AnnotationsEngine.registerTool`. */
export type ToolList = Pick<ToolRegistry, "get" | "has" | "list" | "on">;

// ===================================================================== one viewer

/** Records: read and edit annotations by id. */
export interface LayerRecords {
    /** The OpenSeadragon viewer this layer belongs to. */
    readonly viewer: any;
    /** False once the viewer was destroyed; a held reference then does nothing. */
    readonly destroyed: boolean;
    /** Live annotations on this viewer. */
    readonly count: number;

    /** Add records (untrusted input is validated) as one undo step. Returns the new ids — only those guards accepted. */
    add(records: unknown[], options?: MutationOptions): number[];
    get(id: number): AnnotationRecord | null;
    update(id: number, patch: Partial<AnnotationRecord>, options?: MutationOptions): boolean;
    updateMany(ids: number[], fn: (rec: AnnotationRecord) => AnnotationRecord, options?: MutationOptions & {label?: string}): number[];
    remove(ids: number[], options?: MutationOptions): number[];
    /** Persistent flags; `readOnly` is a lock the user cannot lift. */
    setFlags(ids: number[], flags: {locked?: boolean; private?: boolean; readOnly?: boolean}, options?: MutationOptions): number[];
    /** Move annotations to an annotation layer. False when layers are off or the layer is unknown. */
    setLayer(ids: number[], layerId: string, options?: MutationOptions): boolean;
    /**
     * Pin annotations to focal planes `[first, last]` of the viewer's z-stack;
     * `null` = every plane (one undo step). See `zRange` on the record.
     */
    setZRange(ids: number[], range: [number, number] | null, options?: MutationOptions): boolean;
    /** Current focal plane of the viewer's z-stack, or -1 when it has none. */
    currentPlane(): number;
    /** Restack within the annotation layer (saved with the data, undoable). False when nothing moved. */
    moveOrder(ids: number[], where: "up" | "down" | "front" | "back", options?: {history?: boolean}): boolean;
    /** Add a comment (undoable); the author defaults to the current user. */
    addComment(id: number, input: {content: string; author?: CommentAuthor; replyTo?: string}): AnnotationComment | null;
    removeComment(id: number, commentId: string): boolean;
    /** Resolves when the undo steps of the edits made so far are recorded. Reading back never needs it. */
    whenSettled(): Promise<void>;

    /** Every id, in slot order. */
    ids(): IterableIterator<number>;
    /** Lazily iterate matching records. Do not edit while iterating. */
    records(filter?: AnnotationFilter): IterableIterator<AnnotationRecord>;
    /** One page of ids matching a filter, and how many match in all. */
    find(filter?: AnnotationFilter & {limit?: number; offset?: number}): {ids: number[]; total: number};
    /** All matching ids as one typed array, bottom of the stack first. */
    idsOf(filter?: AnnotationFilter): Uint32Array;
    /** Ids whose bounding box intersects a box (image px). */
    query(bounds: Bounds, limit?: number): number[];
    bbox(id: number): Bounds | null;
    /** Copied rings, image px. */
    ringsOf(id: number): number[][] | null;
    /** Raw geometry numbers (image px, degrees). */
    metrics(id: number): Metrics | null;
    /** "area · perimeter", a length or an angle, in the slide's units. */
    measure(rec: AnnotationRecord): string;
    lockStateOf(id: number): LockState | null;
}

/** Bookkeeping: data the user did not edit. No undo, no guards, not "unsaved", never sent to a destination. */
export interface LayerDataManagement {
    /**
     * Bring in annotations that are not the user's edits (a job's results, a
     * page fetched from a server); `group` tags the batch. Takes records or a
     * decoded model. Events carry `origin: "load"`. `persist: false` marks the
     * group as reference data that exports leave out (default: exported).
     */
    load(records: unknown[] | GLAnnotationModel, options?: {group?: string; persist?: boolean}): number[];
    /**
     * `load` for typed arrays: many single-ring annotations of one kind and one
     * class with no per-annotation object (DICOM Bulk Simple Annotations, cell
     * segmentation output). Read-only and not exported unless the batch says
     * otherwise. Returns the ids added.
     */
    addColumns(batch: ColumnBatch): number[];
    /** Drop annotations from this viewer only (the opposite of `load`). Returns how many. */
    evict(what: number[] | {group: string}): number;
    /** Move annotations into a group (null takes them out). */
    setGroup(ids: number[], group: string | null): void;
    setGroupVisible(group: string, visible: boolean): void;
    isGroupVisible(group: string): boolean;
    groupCounts(): {group: string; count: number; visible: boolean}[];
    /** The persisted id a destination answered a create with. */
    setUid(id: number, uid: string | number | null): boolean;
    idOfUid(uid: string | number): number | undefined;
    getByUid(uid: string | number): AnnotationRecord | null;
    /** Write custom properties declared with `registerProps`; `null` removes one. Returns how many annotations changed. */
    setProps(ids: number | number[], patch: Record<string, unknown>): number;
    idsWithProp(name: string): number[];
    /** Everything (or `onlyIds`) as a model, for a format to encode. */
    exportModel(onlyIds?: number[], includePrivate?: boolean): GLAnnotationModel;
    /** Load a decoded model; `replace` wipes the viewer first (no undo). Returns how many were added. */
    importModel(model: GLAnnotationModel, replace: boolean, info?: {format?: string; source?: "restore" | "file" | "api"}): number;
    /** Wipe this viewer (no undo). */
    clearAll(): void;
}

/** What is shown: per-owner hiding, declarative filters, styles, labels. Transient: never saved, never undone. */
export interface LayerDisplay {
    /** Hide annotations on behalf of `owner`; they show again only when no owner hides them. */
    hide(ids: number[], owner: string): void;
    /** Take back `owner`'s hiding. */
    show(ids: number[], owner: string): void;
    /** Take back everything `owner` hid; without an owner, every owner's hiding. */
    showAll(owner?: string): void;
    /** Hidden by an owner, a filter or its group (not by its class or annotation layer). */
    isHidden(id: number): boolean;
    /** Drawn: not hidden, its class and annotation layer shown, on the current focal plane. */
    isShown(id: number): boolean;

    /** Replace one owner's filters on this viewer (default owner `"user"`). */
    setFilters(specs: unknown, owner?: string): AnnotationFilterSpec[];
    getFilters(owner?: string): AnnotationFilterSpec[];
    addFilter(spec: unknown, owner?: string): AnnotationFilterSpec[];
    removeFilter(id: string, owner?: string): AnnotationFilterSpec[];
    clearFilters(owner?: string): void;
    /** Everything in force here: the page-wide filters and every owner's. */
    activeFilters(): AnnotationFilterSpec[];

    /** Give annotations a style defined with `defineStyle` (null clears). False when it is not defined. */
    setStyle(ids: number[], styleId: string | null): boolean;
    styleOf(id: number): string | null;
    idsWithStyle(styleId: string): number[];
    clearStyle(styleId?: string): void;

    /** A pre-formatted value shown in place of the measurement (a model's score); null takes it back. */
    setDisplayValue(ids: number | number[], value: string | number | boolean | null | undefined): void;
    displayValueOf(id: number): string | undefined;
    /** What the annotation's pill shows, and where it came from. */
    labelOf(id: number): LabelValue;
    /** Only for a label provider whose answer depends on outside state. */
    invalidateLabels(ids?: number[]): void;
    /** Emphasise one annotation (a hovered list row); null clears. */
    highlight(id: number | null): void;
    /** Redraw on the next frame (after outside state a label provider or style reads changed). */
    requestRender(): void;
}

/** Selection, interaction and the user's view of this viewer. */
export interface LayerInteraction {
    selectedIds(): number[];
    readonly selectedCount: number;
    isSelected(id: number): boolean;
    selectIds(ids: number[], mode?: SelectMode): void;
    /** Select what lies entirely inside a rectangle or a closed outline (flat image px). Returns the ids. */
    selectWithin(area: {bounds: Bounds} | {polygon: ArrayLike<number>}, mode?: "replace" | "add" | "remove"): number[];
    /** Select every visible annotation (of one annotation layer). Returns how many. */
    selectAll(filter?: {layerId?: string}): number;
    /** Select every visible annotation sharing a kind/class/author/category with `id` (only its layer with `sameLayer`). Returns how many. */
    selectSimilar(id: number, criterion: SimilarityCriterion, filter?: {sameLayer?: boolean}): number;
    /** Delete the selected annotations the user may delete (one undo step, source `"user"`). */
    removeSelection(): void;

    /** Switch to the edit tool with this annotation selected. False when it may not be edited. */
    edit(id: number): boolean;
    /** Type into a text annotation in place. */
    editText(id: number, options?: {selectAll?: boolean}): boolean;
    /** A drag of a shape or handle is in progress. */
    readonly isEditing: boolean;
    /** The text annotation being typed into, or -1. */
    readonly textEditId: number;
    /** A gesture or an unfinished drawing is in progress (a context menu waits). */
    readonly busy: boolean;
    /** Complete an unfinished drawing as Enter would. */
    finishDrawing(): boolean;
    /** Drop an unfinished drawing, edit or text input. */
    cancelDrawing(): void;

    /** Ids under an image point, topmost first. */
    hitTest(x: number, y: number): number[];
    /** Ids under a DOM event (`clientX/Y`) or a viewer-element position. */
    hitTestAt(at: {clientX: number; clientY: number} | Point): number[];
    imagePointFromClient(clientX: number, clientY: number): Point | null;
    imageSize(): {w: number; h: number} | null;
    /** Nearest vertex of an annotation within `radiusPx` screen pixels. */
    snap(x: number, y: number, radiusPx?: number): {x: number; y: number; id: number} | null;
    focus(id: number, options?: {padding?: number; zoom?: boolean}): void;
    focusBounds(region: Bounds | {x: number; y: number; width: number; height: number}, options?: {padding?: number; zoom?: boolean}): void;
    /** Pixels of a slide region rendered off-screen (the view does not move). See core `visualization.renderRegionPixels`. */
    readRegion(options: Record<string, unknown>): Promise<{width: number; height: number; data: Uint8ClampedArray; isComplete: boolean; stalled: boolean; scale: number}>;

    /** Suggestions shown dashed before the user accepts them (null clears). Not data: no events, no export. */
    setPreview(ownerId: string, records: unknown[] | null): number;
    previewAt(ownerId: string, x: number, y: number): number;
    /** Turn previews into annotations (one undo step). Returns the new ids. */
    promotePreview(ownerId: string, indices?: number[]): number[];
    /** Create or reshape an annotation from a binary mask. Returns its id, or -1. */
    applyMask(mask: Mask, options?: {target?: number; presetId?: string; mode?: "replace" | "add" | "remove"}): number;
}

/** What makes two annotations "alike": shape kind, class, author, or class name. */
export type SimilarityCriterion = "kind" | "preset" | "author" | "category";

/** The annotation layers of this viewer (see `AnnotationLayerList`). */
export interface LayerArrangement {
    readonly layers: AnnotationLayerList;
    /** Remove a layer with its annotations (one undo step), or move them elsewhere first (`withAnnotations: false`). */
    removeLayer(layerId: string, options?: {withAnnotations?: boolean; source?: ChangeSource}): boolean;
    /** Gather annotations sharing a kind/class/author/category with `id` into a layer (one undo step). */
    groupByCriterion(id: number, criterion: SimilarityCriterion,
                     target: {layerId: string} | {name?: string; collapsed?: boolean},
                     options?: {source?: ChangeSource}): {layerId: string; ids: number[]} | null;
}

/**
 * What a list or a filter dialog needs to show millions of annotations
 * without building records. Cached until the data changes.
 */
export interface LayerListing {
    /** Changes whenever a list of annotations may look different. */
    readonly dataRevision: string;
    /** One annotation layer's (or all) ids, class indices and shape codes as typed arrays, stack order. */
    listing(filter?: {layerId?: string}): {ids: Uint32Array; presets: Uint16Array; types: Uint8Array};
    /** What one list row shows, without geometry. */
    rowOf(id: number): AnnotationRow | null;
    /** Short name: the class, else the shape kind. */
    describe(id: number): string;
    /** Class/shape/label/text/id contains `text`; stops at `limit`. */
    search(text: string, options?: {limit?: number; layerId?: string}): {ids: number[]; more: boolean};
    stats(): {total: number; byLayer: ReadonlyMap<string, number>; byPreset: ReadonlyMap<string, number>};
    /** The classes, kinds, authors, layers and groups actually present. */
    availableFilterValues(): FilterValues;
}

/**
 * Regions of interest: annotations that bound where others are counted (and,
 * with `settings.roiConstraint = "clip"`, drawn). An annotation is an ROI by its
 * own `roi` flag or because its class has the ROI role (`presets.setRoi`).
 * Membership is "centroid inside"; areas are clipped to the ROI.
 */
export interface LayerRois {
    /** Ids of this viewer's ROIs. */
    rois(): number[];
    isRoi(id: number): boolean;
    /** An ROI because of its class (its own flag cannot take that back). */
    isRoiByClass(id: number): boolean;
    /** Mark or unmark annotations as ROIs (one undo step). Returns the ids changed. */
    setRoi(ids: number[], on: boolean, options?: MutationOptions): number[];
    /** Ids (not ROIs) whose centroid lies in the ROI, on a plane it is on. */
    inRoi(roiId: number, options?: {limit?: number}): Uint32Array;
    /** ROIs holding an annotation's centroid. */
    roiOf(id: number): number[];
    /** Counts and areas per class, computed now (every ROI by default). */
    roiStats(ids?: number | number[]): RoiStatsCalibrated[];
    /** The last statistics of one ROI at once; refreshed in the background after edits (event `roi-stats`). */
    roiSummary(id: number): RoiStatsCalibrated | null;
}

/** For a UI that hosts tool options, or a compatibility layer driving tools. */
export interface LayerToolSupport {
    /** This viewer's instance of a registered tool (created on first use). */
    toolById(id: string): Tool | undefined;
    /** The current image→screen mapping, or null before the first frame. */
    view(): ScreenView | null;
    setCursor(cursor: string): void;
}

/** One viewer's annotations. Get it with `AnnotationsEngine.layerFor(viewer)`. */
export interface AnnotationLayer extends LayerRecords, LayerDataManagement, LayerDisplay, LayerInteraction,
    LayerArrangement, LayerListing, LayerToolSupport, LayerRois {}

// ===================================================================== the engine

export interface EngineViewers {
    /** Module id (`singletonModule(id)`), also the event-source id. */
    readonly id: string;
    /**
     * False while another annotation engine is the deployment's: then this
     * module attaches to nothing and registers nothing.
     */
    readonly active: boolean;
    layerFor(viewer: any): AnnotationLayer | undefined;
    /** The focused viewer's layer — for UI acting on "the current slide" only. */
    activeLayer(): AnnotationLayer | undefined;
    layers(): AnnotationLayer[];
    /** The viewer holding an annotation: ids are page-unique. */
    locate(id: number): {layer: AnnotationLayer; id: number} | undefined;
    /** The viewer holding the annotation with this persisted id. */
    locateUid(uid: string | number): {layer: AnnotationLayer; id: number} | undefined;
    /** `addHandler` scoped to one viewer (all without). Returns the function that removes it. */
    on(name: string, fn: (e: any) => void, options?: {viewer?: any}): Dispose;
    addHandler(name: string, fn: (e: any) => void, userData?: unknown, priority?: number): void;
    removeHandler(name: string, fn: (e: any) => void): void;
}

/** On unless some owner turned them off. `owner` defaults to `"user"`. */
export interface EngineSwitches {
    readonly editingEnabled: boolean;
    setEditingEnabled(on: boolean, owner?: string): void;
    readonly interactionEnabled: boolean;
    setInteractionEnabled(on: boolean, owner?: string): void;
    readonly visible: boolean;
    setVisible(on: boolean, owner?: string): void;
    /** The layer takes pointer input now: interaction is on and the annotations are shown. */
    readonly interactive: boolean;
    /** Owners holding a switch off. */
    switchedOffBy(name: SwitchName): string[];
}

export interface EngineTools {
    readonly tools: ToolList;
    /** The active tool, the same in every viewer. */
    readonly toolId: string;
    /** Switch the tool everywhere (optionally binding a class to the primary button). False when refused. */
    setTool(id: string, options?: {presetId?: string}): boolean;
    /** Add a tool; subclass `statics.Tool` & co. Returns the function that removes it. */
    registerTool(desc: ToolDescriptor): Dispose;
    toolTitle(id: string): string;
    /** Default keys of tools, for the one annotation UI of a page. */
    setToolKeys(keys: Record<string, string | {combo: string | string[]; hold?: boolean}>): void;
    /**
     * Lend the toolbar: switch tool (and class), wait for one drawn annotation,
     * restore both. Resolves with its id, or null (refused, other tool picked, aborted).
     */
    armTool(id: string, options?: {viewer?: any; presetId?: string; signal?: AbortSignal}): Promise<number | null>;
    /** Ask the user to pick an annotation; resolves with it, or null. */
    requestSelection(options?: {message?: string; viewer?: any; signal?: AbortSignal;
        filter?: (record: AnnotationRecord, layer: AnnotationLayer) => boolean}): Promise<{viewer: any; layer: AnnotationLayer; id: number} | null>;
    /** Let the viewers pan and zoom although the tool holds the slide still. */
    setNavigationHeld(on: boolean): void;
}

export interface EngineClasses {
    readonly presets: AnnotationClasses;
    /** The class new annotations get (falls back to the first class). */
    activePresetId(button?: Button): string;
    /** The class bound to a button, or null (no fallback). */
    boundPresetId(button?: Button): string | null;
    hasSecondaryPreset(): boolean;
    setActivePreset(id: string | null, button?: Button): void;
    presetInUse(presetId: string): boolean;

    readonly vocabulary: {readonly active: ActiveVocabulary | null};
    /** Declare the closed set of class values an integration accepts. Returns the function that withdraws it. */
    setVocabulary(spec: VocabularySpec): Dispose;
    extendVocabulary(ownerId: string, values: (VocabularyEntry | string)[]): boolean;
    classValueOf(presetId: string): string | undefined;
    unusedVocabularyEntries(): VocabularyEntry[];
    /** The class standing for a vocabulary value, created when missing. */
    addVocabularyPreset(value: string, opts?: {presetId?: string; kind?: string; color?: string}): string | null;
}

export interface EngineExtension {
    /** Add a shape kind. Returns its type code. */
    registerKind(kind: ShapeKind): number;
    kind(idOrCode: string | number): RegisteredKind | undefined;
    kinds(): RegisteredKind[];
    kindTitle(idOrCode: string | number): string;
    /** Declare custom properties so they survive validation, history and export. */
    registerProps(ownerId: string, schema: Record<string, PropType>, options?: {transient?: boolean}): Dispose;
    /** Judge creates/updates/deletes before they are applied. */
    registerGuard(ownerId: string, guard: Guard): Dispose;
    registerLockPolicy(ownerId: string, policy: LockPolicy): Dispose;
    registerPrivacyProvider(ownerId: string): Dispose;
    isPrivacySupported(): boolean;
    /** Deployment says: private annotations are left out of everything written out. */
    privacyExcludesExport(): boolean;
    defineStyle(id: string, spec: StyleSpec): Dispose;
    updateStyle(id: string, spec: StyleSpec): boolean;
    registerLabelProvider(id: string, fn: LabelProvider, priority?: number): Dispose;
    registerPillSlot(slot: PillSlot): Dispose;
}

/** Page-wide filters, on top of each layer's. Per owner (default `"user"`). */
export interface EngineFilters {
    setFilters(specs: unknown, owner?: string): AnnotationFilterSpec[];
    getFilters(owner?: string): AnnotationFilterSpec[];
    addFilter(spec: unknown, owner?: string): AnnotationFilterSpec[];
    removeFilter(id: string, owner?: string): AnnotationFilterSpec[];
    clearFilters(owner?: string): void;
    /** One line for a badge: "Class: Tumour, Stroma". */
    describeFilter(spec: AnnotationFilterSpec, layer?: AnnotationLayer): string;
}

export interface EngineFormats {
    /** The format bundles travel in unless a binding names one. */
    defaultFormat(): string;
    formatOptions(format: string): Record<string, unknown>;
    /** `"*"` sets an option of every format. `undefined` restores the default. */
    setFormatOption(format: string, name: string, value: unknown): void;
    encode(layer: AnnotationLayer, format: string,
           what?: number[] | {ids?: number[]; objects?: boolean; presets?: boolean; options?: Record<string, unknown>}): Promise<string | Uint8Array>;
    importInto(layer: AnnotationLayer, data: unknown, replace: boolean, fileName?: string, format?: string):
        Promise<{added: number; skipped: number; format: string}>;
    /** The fabric-era native model `{objects, presets}` of a layer, for codecs written for it. */
    toNativeModel(layer: AnnotationLayer, ids?: number[]): Record<string, unknown>;
    /** Offer a codec that speaks the fabric native model. */
    registerNativeFormat(format: NativeFormat): Dispose;
}

export interface EngineClipboard {
    copy(layer: AnnotationLayer | undefined): void;
    cut(layer: AnnotationLayer | undefined): void;
    /** Centred at `at` (image px), else offset from the originals. */
    paste(layer: AnnotationLayer | undefined, at?: Point): void;
    readonly clipboardSize: number;
}

export interface EngineSettings {
    /** Display settings, shared by every viewer. Change them with `updateSettings`. */
    readonly settings: Readonly<LayerSettings>;
    updateSettings(patch: Partial<LayerSettings>): void;
    /** False when the deployment switched annotation layers off. */
    readonly layersEnabled: boolean;
}

export interface EngineUi {
    /** Switch the module's own right-click menu off (a UI plugin brings its own). */
    setContextMenuEnabled(on: boolean): void;
    /** The developer panel. */
    openPanel(tab?: "tools" | "classes" | "layers" | "list" | "selection" | "data"): void;
    /** A message inside one viewport. */
    notify(viewer: any, text: string): void;
    t(key: string, options?: any): string;
    whenLocaleReady(): Promise<void>;
}

/** The annotation engine: `singletonModule("annotations-gl")`. */
export interface AnnotationsEngine extends EngineViewers, EngineSwitches, EngineTools, EngineClasses, EngineExtension,
    EngineFilters, EngineFormats, EngineClipboard, EngineSettings, EngineUi {}

/** Reached as `engine.constructor` — other elements cannot import the sources. */
export interface AnnotationsEngineStatics {
    /** The IO domain of annotation data (`IO_PIPELINE.formats`). */
    readonly DOMAIN: string;
    /** Built-in shape codes (`record.type`). */
    readonly Shape: Readonly<Record<"POLYGON" | "POLYLINE" | "RECT" | "ELLIPSE" | "POINT" | "LINE" | "ARROW" | "ANGLE" | "TEXT" | "MULTIPOLYGON", number>>;
    /** Base classes for `registerTool`. */
    readonly Tool: abstract new (host: ToolHost) => Tool;
    readonly CreateTool: abstract new (...args: any[]) => Tool;
    readonly PathTool: abstract new (...args: any[]) => Tool;
    readonly DragShapeTool: abstract new (...args: any[]) => Tool;
    /** Screen-space drawing helpers for a tool's `draw()`. */
    readonly overlay: Record<string, (...args: any[]) => any>;
    /** Pure ring geometry (`signedArea`, `simplify`, `pointInRing`, …). */
    readonly geometry: Record<string, (...args: any[]) => any>;
    /** Brush helpers (`rasterize`, `traceMask`, `maskToRings`, `applyBrush`, `engines`, `splitIslands`). */
    readonly brush: Record<string, any>;
    /** Pixel helpers for tools reading the viewport (`floodFill`, `growRegion`, …). */
    readonly raster: Record<string, (...args: any[]) => any>;
    /** The fabric object model without fabric, for compatibility layers and format bridges. */
    readonly fabric: Readonly<Record<string, any>>;
}
