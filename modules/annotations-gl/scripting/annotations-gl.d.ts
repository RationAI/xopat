/**
 * A reference to an annotation: its numeric runtime `id`, or its persisted `uid`.
 */
export type AnnotationRef = number | string;

/**
 * The shape of an annotation. Besides the built-in kinds listed here, a
 * deployment may add its own; `getShapeKinds()` lists what is available. The
 * geometry of an added kind is its parameters by name, e.g. `{ cx, cy, r }`.
 */
export type AnnotationKind =
    | "polygon" | "polyline" | "rect" | "ellipse" | "point"
    | "line" | "arrow" | "angle" | "text" | "multipolygon"
    | (string & {});

/** A point in image pixels. */
export type AnnotationPoint = [x: number, y: number];

/** An axis-aligned box in image pixels. */
export type AnnotationBox = { x: number; y: number; width: number; height: number };

/**
 * Geometry by kind. All coordinates are image pixels; angles are degrees.
 * - polygon, polyline: `{ points: [[x, y], ...] }`
 * - multipolygon: `{ rings: [[[x, y], ...], ...] }` (even-odd: a ring inside another is a hole)
 * - rect: `{ x, y, width, height, angle }` (x, y = top-left corner; rotated about it)
 * - ellipse: `{ cx, cy, rx, ry, angle }`
 * - point: `{ x, y }`
 * - line, arrow: `{ from: [x, y], to: [x, y] }` (an arrow points at `to`)
 * - angle: `{ points: [armEnd, vertex, armEnd] }`
 * - text: `{ x, y, fontSize, text }`
 */
export type AnnotationGeometry =
    | { points: AnnotationPoint[] }
    | { rings: AnnotationPoint[][] }
    | { x: number; y: number; width: number; height: number; angle?: number }
    | { cx: number; cy: number; rx: number; ry: number; angle?: number }
    | { x: number; y: number }
    | { from: AnnotationPoint; to: AnnotationPoint }
    | { x: number; y: number; fontSize?: number; text: string };

/** One metadata value. `name` is its display name. */
export type AnnotationMetaEntry = { name?: string; value: string | number | boolean | null };

export type AnnotationCommentRecord = {
    id: string;
    author?: { id?: string | number; name?: string };
    content: string;
    createdAt?: string | number;
    replyTo?: string;
    removed?: boolean;
    /** Id of the annotation the comment belongs to. */
    annotationId?: number;
};

/**
 * What the annotation's label shows on the slide. `source` says where the text
 * came from: `value` (attached display value, provider or class-configured
 * metadata), or the default measurement `area` / `length` / `angle`.
 */
export type AnnotationValue = { text: string; source: "value" | "area" | "length" | "angle" | "" };

export type AnnotationRecord = {
    /** Runtime id, unique within the viewer. Use it to reference the annotation. */
    id: number;
    /** Identity persisted with the data, when the source had one. */
    uid?: string | number;
    kind: AnnotationKind;
    /** The class of the annotation. See `getPresets()`. */
    presetId: string;
    layerId?: string;
    /** Focal planes `[first, last]` of the slide's z-stack the annotation shows on. Absent = every plane. */
    zRange?: [number, number];
    /** Absent when listed with `geometry: false`. */
    geometry?: AnnotationGeometry;
    bbox?: AnnotationBox;
    private: boolean;
    locked: boolean;
    /** Locked by the system; cannot be unlocked or changed. */
    readOnly: boolean;
    /** A region of interest (by its own flag or by its class): see `listRois()` / `roiStats()`. */
    roi?: boolean;
    label?: string | number;
    value?: AnnotationValue;
    meta?: Record<string, AnnotationMetaEntry>;
    comments?: AnnotationCommentRecord[];
    author?: { id?: string | number; name?: string };
    /** Creation time, milliseconds since the epoch. */
    created?: number;
    /** @deprecated same as `id` (fabric-era name). */
    incrementId: number;
    /** @deprecated same as `presetId` (fabric-era name). */
    presetID: string;
    /** @deprecated same as `kind` (fabric-era name). */
    factoryID: AnnotationKind;
};

/** Statistics of one region of interest. */
export type AnnotationRoiStats = {
    roiId: number;
    areaPx: number;
    areaUm2?: number;
    /** Annotations (not ROIs) whose centroid lies in the ROI. */
    total: number;
    densityPerMm2?: number;
    /** Largest count first. `fraction` = share of the ROI's area. */
    byPreset: { presetId: string; name: string; count: number; areaPx: number; areaUm2?: number; fraction: number }[];
};

/** All given conditions must hold. */
export type AnnotationFilter = {
    /** Annotations whose bounding box intersects this box. */
    bounds?: AnnotationBox;
    presetId?: string;
    layerId?: string;
    kind?: AnnotationKind;
    ids?: AnnotationRef[];
};

export type AnnotationListOptions = AnnotationFilter & {
    /** Page size. Default 200, at most 2000. */
    limit?: number;
    offset?: number;
    /** Set false to leave out `geometry` (much smaller results). Default true. */
    geometry?: boolean;
};

export type AnnotationPage = {
    items: AnnotationRecord[];
    /** Number of annotations matching the filter, across all pages. */
    total: number;
    offset: number;
    /** True when more matches follow this page. */
    truncated: boolean;
};

export type AnnotationMeasurement = {
    /** Area in image pixels² (closed shapes). */
    areaPx?: number;
    /** Outline length in image pixels (closed shapes). */
    perimeterPx?: number;
    /** Length in image pixels (polyline, line, arrow). */
    lengthPx?: number;
    /** Angle in degrees (angle). */
    angleDeg?: number;
    /** The measurement formatted in the slide's physical units when calibrated. */
    text: string;
};

export type AnnotationPresetRecord = {
    presetId: string;
    /** The class name. */
    name: string;
    color: string;
    /** Shape drawn by default for this class. */
    kind: AnnotationKind;
    meta: Record<string, AnnotationMetaEntry>;
    /** True for the class new annotations of this script get by default. */
    active: boolean;
    /** @deprecated same as `presetId` (fabric-era name). */
    presetID: string;
    /** @deprecated same as `kind` (fabric-era name). */
    factoryID: AnnotationKind;
};

export type AnnotationLayerRecord = {
    id: string;
    name: string;
    /** Stacking position, 0 = bottom. */
    position: number;
    visible: boolean;
    opacity: number;
    /** True for the layer new annotations are added to. */
    active: boolean;
};

export type AnnotationCreateInput = {
    /** Defaults to the class's default kind. */
    kind?: AnnotationKind;
    geometry: AnnotationGeometry;
    /** Defaults to the preset chosen by `selectPreset()`, else the one active in the UI. */
    presetId?: string;
    /** Defaults to the active layer. */
    layerId?: string;
    label?: string | number;
    /** Values may be bare (`{ grade: 2 }`) or `{ name, value }`. */
    meta?: Record<string, AnnotationMetaEntry | string | number | boolean>;
    private?: boolean;
    locked?: boolean;
    /** Focal planes `[first, last]`. Defaults to the current plane on a z-stack; `null` = every plane. */
    zRange?: [number, number] | null;
};

export type AnnotationPatch = {
    /** New geometry. Pass `kind` too when the shape changes. */
    geometry?: AnnotationGeometry;
    kind?: AnnotationKind;
    presetId?: string;
    layerId?: string;
    /** `null` removes the label. */
    label?: string | number | null;
    /** Merged into the existing metadata; a key set to `null` is removed. */
    meta?: Record<string, AnnotationMetaEntry | string | number | boolean | null>;
    private?: boolean;
    /** A locked annotation accepts other changes only together with `locked: false`. */
    locked?: boolean;
    /** Focal planes `[first, last]`; `null` = every plane. */
    zRange?: [number, number] | null;
};

export type AnnotationBatchResult = {
    requested: number;
    created: number;
    /** Indices of the inputs that were refused (malformed or zero-size geometry). */
    skipped: number[];
    ids: number[];
};

export type AnnotationPresetInput = {
    name?: string;
    color?: string;
    kind?: AnnotationKind;
    meta?: Record<string, AnnotationMetaEntry | string | number | boolean | null>;
    /** Create only: make it the default class for this script. */
    activate?: boolean;
};

export type AnnotationLayerInput = {
    name?: string;
    visible?: boolean;
    opacity?: number;
    /** Make it the layer new annotations are added to. */
    active?: boolean;
    /** Create only: same as `active`. */
    activate?: boolean;
};

export type AnnotationPageOptions = { limit?: number; offset?: number; geometry?: boolean };

export type AnnotationCommentListOptions = { includeRemoved?: boolean; limit?: number };

export type AnnotationCommentInput = { content: string; replyTo?: string };

/** `usedOnly` keeps the classes some annotation uses. */
export type AnnotationPresetQuery = { usedOnly?: boolean };

export type AnnotationShapeKind = { kind: AnnotationKind; title: string };

export interface AnnotationsReadScriptApi extends ScriptApiObject {
    /**
     * Number of annotations in the bound viewer, optionally only those matching a filter.
     */
    count(filter?: AnnotationFilter): number;

    /**
     * One page of annotations. A slide can hold millions: narrow the result
     * with `bounds`, `presetId`, `layerId` or `kind`, pass `geometry: false`
     * when coordinates are not needed, and page with `offset` while `truncated`.
     *
     * Example:
     * `const page = await annotationsRead.list({ kind: "polygon", limit: 100, geometry: false })`
     */
    list(options?: AnnotationListOptions): AnnotationPage;

    /**
     * One annotation by id or uid, or null.
     */
    get(ref: AnnotationRef): AnnotationRecord | null;

    /**
     * The annotations the user has selected, paged like `list`.
     */
    getSelected(options?: AnnotationPageOptions): AnnotationPage;

    /**
     * Annotations under an image point, topmost first (at most 50, without geometry).
     */
    hitTest(x: number, y: number): AnnotationRecord[];

    /**
     * Geometry numbers of one annotation in image pixels, plus the formatted text.
     */
    measure(ref: AnnotationRef): AnnotationMeasurement;

    /**
     * Comments across all annotations of the bound viewer.
     */
    listComments(options?: AnnotationCommentListOptions): AnnotationCommentRecord[];

    /**
     * Comments of one annotation.
     */
    getComments(ref: AnnotationRef, includeRemoved?: boolean): AnnotationCommentRecord[];

    /**
     * Whether commenting is switched on.
     */
    getCommentsEnabled(): boolean;

    /**
     * Annotation classes. `usedOnly` keeps those some annotation uses.
     */
    getPresets(options?: AnnotationPresetQuery): AnnotationPresetRecord[];

    /**
     * One class by id, or null.
     */
    getPreset(id: string): AnnotationPresetRecord | null;

    /**
     * The class new annotations of this script get when none is given.
     */
    getActivePreset(): AnnotationPresetRecord | null;

    /**
     * Layers of the bound viewer, bottom to top.
     */
    getLayers(): AnnotationLayerRecord[];

    /**
     * The annotation kinds that can be created.
     */
    getShapeKinds(): AnnotationShapeKind[];

    /**
     * Regions of interest of the bound viewer (without geometry). An annotation is
     * an ROI by its own flag or because its class is an ROI class.
     */
    listRois(): AnnotationRecord[];

    /**
     * Counts and areas per class inside ROIs — every ROI, or one. An annotation is
     * counted in an ROI when its centroid lies inside; areas are clipped to the ROI.
     * µm² and density per mm² are absent on an uncalibrated slide.
     */
    roiStats(ref?: AnnotationRef): AnnotationRoiStats[];

    /**
     * Annotations whose centroid lies in an ROI, paged like `list`.
     */
    listInRoi(ref: AnnotationRef, options?: AnnotationPageOptions): AnnotationPage;

    /**
     * @deprecated Use `count()`.
     */
    getAnnotationCount(): number;

    /**
     * @deprecated Use `list()`, which is paged. Returns the first page only.
     */
    getAnnotations(): AnnotationRecord[];

    /**
     * @deprecated Use `getSelected()`.
     */
    getSelectedAnnotations(): AnnotationRecord[];

    /**
     * @deprecated Use `get()`.
     */
    getAnnotation(ref: AnnotationRef): AnnotationRecord | null;

    /**
     * @deprecated Use `getShapeKinds()`.
     */
    getAvailableFactories(): { factoryID: string; title: string }[];
}

export interface AnnotationsWriteScriptApi extends ScriptApiObject {
    /**
     * Create one annotation. Throws when the geometry is malformed or has zero size.
     *
     * Example:
     * `await annotationsWrite.create({ kind: "rect", geometry: { x: 100, y: 100, width: 500, height: 300 } })`
     */
    create(input: AnnotationCreateInput): Promise<AnnotationRecord>;

    /**
     * Create many annotations as one undoable step. Refused inputs are
     * reported in `skipped`, the rest are created. More than 10 at once asks
     * the user for permission.
     */
    createMany(inputs: AnnotationCreateInput[]): Promise<AnnotationBatchResult>;

    /**
     * Change an annotation. Only the given fields change.
     */
    update(ref: AnnotationRef, patch: AnnotationPatch): Promise<AnnotationRecord>;

    /**
     * Remove annotations. Locked and read-only ones are left alone. Returns how many were removed.
     */
    remove(refs: AnnotationRef | AnnotationRef[]): Promise<number>;

    /**
     * Show a value on the annotation's label in place of its measurement, e.g. a
     * score. Pass text already formatted with its unit. Not saved with the
     * annotation. Passing `null` restores the measurement.
     */
    setDisplayValue(ref: AnnotationRef, value: string | number | boolean | null): boolean;

    /**
     * Select annotations in the viewer (replaces the selection). Returns how many were found.
     */
    select(refs: AnnotationRef | AnnotationRef[]): number;

    /**
     * Pan and zoom the viewer onto an annotation.
     */
    focus(ref: AnnotationRef): boolean;

    /**
     * Add a comment to an annotation, authored by the current user.
     */
    addComment(ref: AnnotationRef, comment: string | AnnotationCommentInput): Promise<AnnotationCommentRecord>;

    /**
     * Remove a comment. Returns false when there is no such comment.
     */
    deleteComment(ref: AnnotationRef, commentId: string): Promise<boolean>;

    /**
     * Create an annotation class.
     */
    createPreset(input?: AnnotationPresetInput): AnnotationPresetRecord;

    /**
     * Change a class. `meta` is merged, and a key set to `null` is removed.
     */
    updatePreset(id: string, patch: AnnotationPresetInput): AnnotationPresetRecord;

    /**
     * Delete a class. Throws while any annotation uses it.
     */
    deletePreset(id: string): boolean;

    /**
     * Choose the class new annotations of this script get. Does not change the user's choice in the UI.
     */
    selectPreset(id: string): AnnotationPresetRecord;

    /**
     * Forget the class chosen with `selectPreset`.
     */
    clearSelectedPreset(): null;

    /**
     * Create a layer on top of the others.
     */
    createLayer(input?: AnnotationLayerInput): AnnotationLayerRecord;

    /**
     * Rename a layer, show or hide it, set its opacity or make it the active one.
     */
    updateLayer(id: string, patch: AnnotationLayerInput): AnnotationLayerRecord;

    /**
     * Move annotations to a layer. Returns how many were found.
     */
    moveToLayer(refs: AnnotationRef | AnnotationRef[], layerId: string): Promise<number>;

    /**
     * Mark annotations as regions of interest (`true`) or take the mark back.
     * An annotation of an ROI class stays an ROI. Returns how many changed.
     */
    setRoi(refs: AnnotationRef | AnnotationRef[], value: boolean): Promise<number>;

    /**
     * `"clip"`: new and reshaped annotations are cut to the ROIs while the slide has any; `"off"`: no constraint.
     */
    setRoiConstraint(mode: "off" | "clip"): "off" | "clip";

    /**
     * Set a display property shared by all annotations: `fillOpacity`,
     * `strokeOpacity` (0..1), `strokePx`, `showLabels`, `commentsEnabled`.
     * Returns the value now in effect.
     */
    setVisualProperty(name: string, value: number | boolean): number | boolean;

    /**
     * @deprecated Use `create()`.
     */
    createAnnotation(input: AnnotationCreateInput): Promise<AnnotationRecord>;

    /**
     * @deprecated Use `createMany()`.
     */
    createAnnotations(inputs: AnnotationCreateInput[]): Promise<AnnotationBatchResult>;

    /**
     * @deprecated Use `update()`.
     */
    updateAnnotation(ref: AnnotationRef, patch: AnnotationPatch): Promise<AnnotationRecord>;

    /**
     * @deprecated Use `remove()`.
     */
    deleteAnnotation(ref: AnnotationRef): Promise<boolean>;

    /**
     * @deprecated Use `remove()`.
     */
    deleteAnnotations(refs: AnnotationRef[]): Promise<number>;

    /**
     * @deprecated Use `update(ref, { presetId })`.
     */
    setAnnotationPreset(ref: AnnotationRef, presetId: string): Promise<AnnotationRecord>;

    /**
     * @deprecated Use `update(ref, { private })`.
     */
    setAnnotationPrivate(ref: AnnotationRef, value: boolean): Promise<AnnotationRecord>;

    /**
     * @deprecated Use `setVisualProperty()`.
     */
    setCommonVisualProperty(name: string, value: number | boolean): number | boolean;
}
