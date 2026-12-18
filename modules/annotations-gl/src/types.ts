/**
 * Shared vocabulary of the annotations-gl module.
 *
 * Plain objects instead of `const enum`: the module is bundled by esbuild in
 * isolated-module mode, and plain objects survive any bundling mode unchanged.
 */

/**
 * Type codes of the built-in kinds, as stored in the column store (Uint8).
 * 0 = empty slot. Codes above 10 belong to kinds registered at runtime
 * (`kinds.ts`); they are valid for the page session only and never persisted.
 */
export const Shape = {
    POLYGON: 1,
    POLYLINE: 2,
    RECT: 3,
    ELLIPSE: 4,
    POINT: 5,
    LINE: 6,
    ARROW: 7,
    ANGLE: 8,
    TEXT: 9,
    MULTIPOLYGON: 10,
} as const;
export type ShapeCode = number;

/** Factory ids as used by the fabric `annotations` module (native format `factoryID`). */
export const SHAPE_FACTORY_ID: Record<ShapeCode, string> = {
    1: "polygon",
    2: "polyline",
    3: "rect",
    4: "ellipse",
    5: "point",
    6: "line",
    7: "arrow",
    8: "angle",
    9: "text",
    10: "multipolygon",
};

export const FACTORY_ID_SHAPE: Record<string, ShapeCode> = Object.fromEntries(
    Object.entries(SHAPE_FACTORY_ID).map(([k, v]) => [v, Number(k) as ShapeCode])
) as Record<string, ShapeCode>;

/**
 * Per-feature flags. Persistent bits live in the store; transient bits are
 * owned by the viewer layer. Both are OR-ed into the GPU feature texture.
 */
export const Flag = {
    /** Not drawn by the GPU (deleted, or currently being edited in the overlay). */
    HIDDEN: 1,
    SELECTED: 2,
    HOVER: 4,
    PRIVATE: 8,
    LOCKED: 16,
    /** Excluded by a filter (layer/preset visibility handled elsewhere). */
    FILTERED: 32,
    /** Always drawn as a marker (point shape). */
    POINT: 64,
    /** Read-only: imposed lock, the user may not unlock it. */
    READ_ONLY: 128,
} as const;

/** Persistent flag bits (owned by the store, exported). */
export const PERSISTENT_FLAGS = Flag.PRIVATE | Flag.LOCKED | Flag.READ_ONLY;

/** Shape parameters for non-vertex shapes. Angles in degrees. */
export interface RectParams { x: number; y: number; w: number; h: number; angle: number; }
export interface EllipseParams { cx: number; cy: number; rx: number; ry: number; angle: number; }
export interface PointParams { x: number; y: number; }
export interface TextParams { x: number; y: number; fontSize: number; text: string; }
export type ShapeParams = RectParams | EllipseParams | PointParams | TextParams | Record<string, number>;

export interface CommentAuthor { id?: string | number; name?: string; }
export interface AnnotationComment {
    id: string;
    author?: CommentAuthor;
    content: string;
    createdAt?: string | number;
    replyTo?: string;
    removed?: boolean;
}

/** One primitive meta value. Nested structures are rejected on import. */
export type MetaPrimitive = string | number | boolean | null;
export interface MetaEntry { name?: string; value: MetaPrimitive; }

/**
 * A plain, self-contained annotation. What the public API hands out and takes,
 * what history snapshots, and what formats convert. Coordinates are image pixels.
 */
export interface AnnotationRecord {
    /** Runtime id, unique per viewer layer. Assigned by the store when absent. */
    id?: number;
    /** Persisted identity from the source data (native `id`), kept verbatim. */
    uid?: string | number;
    type: ShapeCode;
    presetId: string;
    layerId?: string;
    /** Flat rings: [[x0,y0,x1,y1,…], …]. First ring is the outline. */
    rings: number[][];
    params?: ShapeParams;
    private?: boolean;
    locked?: boolean;
    readOnly?: boolean;
    /**
     * The annotation is a region of interest: annotations are counted in it and,
     * with `roiConstraint: "clip"`, drawn only inside ROIs. An annotation whose
     * class has `meta.role = "roi"` is an ROI too (see `roi.ts`).
     */
    roi?: boolean;
    author?: CommentAuthor;
    created?: number;
    comments?: AnnotationComment[];
    meta?: Record<string, MetaEntry>;
    label?: string | number;
    sessionID?: string | number;
    /**
     * Group this annotation belongs to (see `layer.load`): a tag of whoever
     * brought it in — a job, an import. Runtime only, never written to a file.
     */
    group?: string;
    /** Custom properties declared with `registerProps` (see `props.ts`). JSON values only. */
    props?: Record<string, unknown>;
    /**
     * Fields of a stored native object no owner on this page declared (see
     * `carryOf` in props.ts): kept opaque so a re-save does not lose them.
     */
    carry?: Record<string, unknown>;
    /**
     * Explicit order key of an annotation that was moved in the stack (see
     * `layer.moveOrder`). Runtime only: files carry the order as the order of
     * their objects, so undo can restore it but nothing is written.
     */
    order?: number;
    /** Original kind of an annotation imported as plain geometry (see `kinds.ts`). */
    foreign?: {kind: string; params?: Record<string, number | string>};
    /**
     * Focal planes the annotation lives on, `[first, last]` inclusive, as plane
     * indices of the viewer's z-stack (see `src/ZSTACK.md`). Absent = every plane.
     * An interval, so a future true-3D annotation is the same range plus depth.
     */
    zRange?: [number, number];
}

export interface PresetRecord {
    presetID: string;
    color: string;
    factoryID: string;
    meta: Record<string, MetaEntry>;
}

export interface LayerRecord {
    id: string;
    name: string;
    position: number;
    visible?: boolean;
    opacity?: number;
}

/**
 * What locking means for one annotation after the registered lock policies had
 * their say (see `policies.ts`).
 */
export interface LockState {
    /** Draw the padlock closed. */
    locked: boolean;
    /** The annotation may be changed or deleted. */
    mutable: boolean;
    /** This user may turn the lock off. */
    releasable: boolean;
    /** Why it is locked, for the user. */
    reason?: string;
}

export interface Bounds { minX: number; minY: number; maxX: number; maxY: number; }

/** Kinds a {@link ColumnBatch} may carry, by name. */
export const COLUMN_TYPES = {polygon: Shape.POLYGON, polyline: Shape.POLYLINE, point: Shape.POINT} as const;

/**
 * Many single-ring annotations of one kind and one class, as typed arrays:
 * what `layer.addColumns` takes and what a format may return in
 * `GLAnnotationModel.columns`. No per-annotation object is ever built.
 */
export interface ColumnBatch {
    type: keyof typeof COLUMN_TYPES;
    /** Flat `x0,y0,x1,y1,…` in image pixels. */
    coords: Float32Array | Float64Array;
    /**
     * First vertex (not value) of each annotation, ascending; annotation `i`
     * runs to the start of `i+1`, the last to the end of `coords`. Required for
     * polygons and polylines; points are one vertex each and ignore it.
     */
    offsets?: Uint32Array | number[];
    presetId: string;
    layerId?: string;
    /** Group the batch is tagged with (see `layer.load`). */
    group?: string;
    /** Default true: an imposed lock the user cannot lift. */
    readOnly?: boolean;
    /** Default false: the group is reference data that exports leave out. */
    persist?: boolean;
}

/** The in-memory model formats encode/decode. */
export interface GLAnnotationModel {
    objects: AnnotationRecord[];
    presets: PresetRecord[];
    layers: LayerRecord[];
    activeLayerId?: string;
    /**
     * Bulk reference data decoded alongside `objects` (a DICOM Bulk Simple
     * Annotations object, say). Ingested by `addColumns`; never produced by an
     * export. Engines without column ingest ignore it.
     */
    columns?: ColumnBatch[];
}
