/**
 * Ambient types of the annotations-gl extension surface, for elements that
 * extend it without importing it (plugins and modules may not import across
 * boundaries). Reach the module with `singletonModule("annotations-gl")`.
 *
 * Source of truth: `src/kinds.ts`, `src/tool-registry.ts`, `src/tools.ts`,
 * `src/styles.ts`, `src/props.ts`, `src/guards.ts`. See README → "Extending".
 */
declare namespace AnnotationsGL {
    type Point = { x: number; y: number };

    /** Coordinates are image pixels. `rings` are flat: `[[x0, y0, x1, y1, …], …]`. */
    interface AnnotationRecord {
        id?: number;
        uid?: string | number;
        /** Type code: `Module.Shape.*`, or what `registerKind` returned. */
        type: number;
        presetId: string;
        layerId?: string;
        rings: number[][];
        params?: Record<string, any>;
        private?: boolean;
        locked?: boolean;
        readOnly?: boolean;
        meta?: Record<string, { name?: string; value: string | number | boolean | null }>;
        label?: string | number;
        /** Custom properties declared with `registerProps`. */
        props?: Record<string, unknown>;
        /** Group tag (see `Layer.load`). Runtime only. */
        group?: string;
    }

    type ChangeOrigin = "user" | "api" | "load" | "history";

    interface FilterSpec {
        id: string;
        type: "preset" | "kind" | "author" | "id" | "uid" | "group" | "layer" | "rect";
        values?: (string | number)[];
        rect?: { x: number; y: number; width: number; height: number };
    }

    interface VocabularyEntry { value: string; label?: string; color?: string }

    interface VocabularySpec {
        ownerId: string;
        metaKey?: string;
        values: (VocabularyEntry | string)[];
        allowFreeform?: boolean;
        allowUnclassified?: boolean;
    }

    /** `data` row-major, non-zero = inside; `x0`/`y0` image position of the corner; `cell` image size of one cell. */
    interface Mask { w: number; h: number; data: Uint8Array; x0: number; y0: number; cell: number }

    // ---------------------------------------------------------------- kinds

    interface KindHandle {
        kind: "vertex" | "mid" | "rect" | "ellipse" | "custom";
        ring: number;
        index: number;
        x: number;
        y: number;
        data?: unknown;
    }

    interface KindGeometry {
        rings: ArrayLike<number>[];
        /** Numbers in `paramLayout` order. */
        params?: ArrayLike<number>;
    }

    type KindRecord = Pick<AnnotationRecord, "type" | "rings" | "params">;

    interface ShapeKind {
        /** Persisted name, `[a-z0-9][a-z0-9_-]*`, at most 64 characters. */
        id: string;
        base: "area" | "path" | "marker";
        /** Phosphor icon class. */
        icon?: string;
        /** Full translation key of the title. */
        titleKey?: string;
        multiRing?: boolean;
        /** At most 6 numeric parameters; requires `normalize`. */
        paramLayout?: string[];
        minVertices?: number;
        insertable?: boolean;
        normalize?(rec: KindRecord): KindGeometry | null;
        /** Decoration strokes `[x0, y0, x1, y1, …]`. */
        segments?(rings: ArrayLike<number>[]): number[];
        handles?(rec: AnnotationRecord): KindHandle[];
        drag?(rec: AnnotationRecord, handle: KindHandle, p: Point): AnnotationRecord;
        translate?(rec: AnnotationRecord, dx: number, dy: number): AnnotationRecord;
        metrics?(rings: ArrayLike<number>[]): { areaPx?: number; perimeterPx?: number; lengthPx?: number; angleDeg?: number };
        measured?: boolean;
        wire?: {
            to(rec: KindRecord): Record<string, unknown>;
            from(o: any): Omit<KindRecord, "type"> | null;
        };
    }

    interface RegisteredKind extends ShapeKind {
        readonly code: number;
        readonly builtin: boolean;
    }

    // ---------------------------------------------------------------- tools

    interface ScreenView {
        /** image px → CSS px affine `[a, b, c, d, e, f]` */
        m: number[];
        /** CSS px per image px */
        scale: number;
        cssW: number;
        cssH: number;
        dpr: number;
    }

    interface CreateOptions {
        select?: boolean;
        presetId?: string;
        layerId?: string;
        props?: Record<string, unknown>;
    }

    /** What a tool may call. Slots are a layer's internal row numbers; ids are what the record API uses. */
    interface ToolHost {
        readonly viewer: any;
        readonly selection: ReadonlySet<number>;
        readonly editing: Map<number, AnnotationRecord> | null;
        readonly settings: { strokePx: number; fillOpacity: number; brushPx: number; textPx: number };
        view(): ScreenView | null;
        /** `reach` (image px) widens the point into a disc. */
        hitAll(x: number, y: number, reach?: number): number[];
        select(slots: number[], mode: "replace" | "add" | "toggle" | "remove"): void;
        selectInBox(x0: number, y0: number, x1: number, y1: number, additive: boolean): void;
        /** Select what lies entirely within a rectangle, or within the closed outline `ring` it bounds. */
        selectInRegion(region: { minX: number; minY: number; maxX: number; maxY: number } & { ring?: ArrayLike<number> }, mode: "replace" | "add" | "remove"): void;
        /** Ask for another tool (in every viewer). */
        requestTool(id: string): boolean;
        setHover(slot: number): void;
        isEditable(slot: number): boolean;
        recordOf(slot: number): AnnotationRecord | null;
        beginEdit(slots: number[]): Map<number, AnnotationRecord>;
        editChanged(): void;
        commitEdit(): void;
        cancelEdit(): void;
        /** Returns the new id, or -1 when refused. */
        create(rec: KindRecord, options?: boolean | CreateOptions): number;
        replaceGeometry(slot: number, rec: KindRecord | null): void;
        removeSelection(): void;
        brush(target: number, path: number[], radius: number, mode: "add" | "remove", cell: number): void;
        /** A stroke painted live: begin, extend with centre points as the pointer moves, then end (one undo step) or cancel. */
        beginBrush(target: number, radius: number, mode: "add" | "remove", cell: number): boolean;
        extendBrush(points: number[]): void;
        endBrush(): void;
        cancelBrush(): void;
        requestRender(): void;
        setCursor(cursor: string): void;
        presetColor(slot?: number): string;
        t(key: string): string;
        activePresetId(button?: "primary" | "secondary"): string;
        readViewport(options?: Record<string, unknown>): Promise<{ width: number; height: number; data: Uint8ClampedArray; isComplete: boolean }>;
        snap(x: number, y: number, radiusPx?: number): { x: number; y: number; id: number } | null;
        setPreview(ownerId: string, records: unknown[] | null): number;
        /** Turn the previews of an owner into annotations (one undo step). */
        promotePreview(ownerId: string, indices?: number[]): number[];
        /** Add a filled shape to an area annotation or cut it out (`target` -1 with `add` creates one). */
        combine(target: number, rings: number[][], mode: "add" | "remove", cell: number): void;
        /** A tool changed a shared setting: let the UI follow. */
        settingsChanged(): void;
        /** Tell the user something about this viewport. Pass translated text. */
        notify(text: string): void;
        /** The mouse button of the gesture in progress. */
        readonly button: "primary" | "secondary";
    }

    /** Base class: `Module.Tool`. Positions are image pixels; `e` is the OpenSeadragon event. */
    interface Tool {
        readonly id: string;
        cursor: string;
        /**
         * What the viewer may do while the tool is active. `"zoom"` (default): the
         * slide does not pan and clicks do not zoom, the wheel still does.
         * `"off"`: it does not move at all. `"on"`: it navigates as usual and only
         * gestures the tool claims are withheld — for tools that inspect, not draw.
         */
        navigation: "on" | "zoom" | "off";
        /**
         * What the right button does: `"none"` (secondary press/release hooks
         * only), `"preset"` (drives the tool like the left one while a class is
         * bound to it) or `"always"` (the tool gives it a meaning of its own).
         */
        secondaryGesture: "none" | "preset" | "always";
        readonly busy: boolean;
        /** Return false to refuse the switch. */
        onActivate(): boolean | void;
        onDeactivate(): void;
        /** Return true to receive the drag and release of this press. With `navigation: "on"` that also keeps the viewer from panning. */
        onPress(p: Point, e: any): boolean;
        onDrag(p: Point, e: any): void;
        onRelease(p: Point, e: any): void;
        onClick(p: Point, e: any): boolean;
        onDoubleClick(p: Point, e: any): boolean;
        onMove(p: Point | null): void;
        /** Return true to keep the viewer from zooming (`navigation: "off"` does so anyway). `e.scroll` is ±1. */
        onWheel(p: Point, e: any): boolean;
        /** Return true to claim the non-primary button (no context menu then). */
        onSecondaryPress(p: Point, e: any): boolean;
        onSecondaryRelease(p: Point, e: any): void;
        /** Steps inside an unfinished drawing; while true, the application's undo/redo comes here. */
        canUndo(): boolean;
        undo(): boolean;
        canRedo(): boolean;
        redo(): boolean;
        /** Escape, Enter, Backspace, Delete. */
        onKey(key: string): boolean;
        draw(ctx: CanvasRenderingContext2D, view: ScreenView): void;
        cancel(): void;
    }

    interface ToolDescriptor {
        id: string;
        icon: string;
        titleKey?: string;
        hintKey?: string;
        order?: number;
        defaultCombos?: string[];
        /** Press-and-hold shortcut: active while the key is down. */
        hold?: boolean;
        /** The tool never changes annotations, so it stays available while editing is off. */
        readOnly?: boolean;
        create(host: ToolHost): Tool;
        controls?(ctx: { host: ToolHost; tool: Tool; refresh(): void }): unknown;
    }

    // ---------------------------------------------------------------- styles, props, guards

    interface StyleSpec {
        color?: string;
        fillOpacity?: number;
        strokeOpacity?: number;
        strokeScale?: number;
        /** `[on, off]` in CSS pixels. */
        dash?: [number, number];
        /** CSS pixels per second. */
        dashSpeed?: number;
    }

    type PropType = "string" | "number" | "boolean" | "json" | ((value: unknown) => boolean);

    interface GuardChange {
        kind: "create" | "update" | "delete";
        source: "user" | "api";
        viewer: any;
        layer: Layer;
        before: AnnotationRecord | null;
        after: AnnotationRecord | null;
    }

    type Guard = (change: GuardChange) => boolean | void | { reason?: string } | AnnotationRecord;

    // ---------------------------------------------------------------- layer + module (extension-relevant part)

    interface Layer {
        readonly viewer: any;
        add(records: unknown[], options?: { history?: boolean }): number[];
        get(id: number): AnnotationRecord | null;
        update(id: number, patch: Partial<AnnotationRecord>): boolean;
        remove(ids: number[]): void;
        whenSettled(): Promise<void>;
        setStyle(ids: number[], styleId: string | null): boolean;
        styleOf(id: number): string | null;
        idsWithStyle(styleId: string): number[];
        clearStyle(styleId?: string): void;
        setVisible(ids: number[], visible: boolean, ownerId?: string): void;
        isFiltered(id: number): boolean;
        clearFilter(ownerId?: string): void;
        setFlags(ids: number[], flags: { locked?: boolean; private?: boolean; readOnly?: boolean },
                 options?: { history?: boolean; source?: "user" | "api" }): void;
        setDisplayValue(ids: number[], value: string | number | null): void;
        highlight(id: number | null): void;
        hitTestAt(at: { clientX: number; clientY: number } | Point): number[];
        focus(id: number): void;
        setTool(id: string): boolean;
        toolById(id: string): Tool | undefined;
        /** Switch to the edit tool with this annotation selected. */
        edit(id: number): boolean;
        /** Select what lies entirely within a rectangle or a closed outline (flat `[x, y, …]`). Returns the ids. */
        selectWithin(area: { bounds: { minX: number; minY: number; maxX: number; maxY: number } } | { polygon: ArrayLike<number> }, mode?: "replace" | "add" | "remove"): number[];

        /** Not an edit: no undo, guards, unsaved mark or persistence. */
        /** Records, or a decoded model (`{objects, presets, colorHints}`) whose classes arrive with it. */
        load(records: unknown[] | { objects: unknown[]; presets?: unknown[]; colorHints?: Record<string, string> },
             options?: { group?: string }): number[];
        /** Ids of the annotations carrying a custom property (sparse: cost follows the annotations that have one). */
        idsWithProp(name: string): number[];
        /**
         * Bookkeeping write of declared custom properties: no undo, no guards, not
         * unsaved, never sent to a persistence destination. `null` removes one.
         * Raises `annotation-update` with `kind: "meta"`, `bookkeeping: true`.
         */
        setProps(ids: number | number[], patch: Record<string, unknown>): number;
        evict(what: number[] | { group: string }): number;
        setGroup(ids: number[], group: string | null): void;
        setGroupVisible(group: string, visible: boolean): void;
        isGroupVisible(group: string): boolean;
        groupCounts(): { group: string; count: number; visible: boolean }[];
        find(filter?: { bounds?: { minX: number; minY: number; maxX: number; maxY: number }; presetId?: string;
            layerId?: string; type?: number; group?: string; ids?: number[]; limit?: number; offset?: number }): { ids: number[]; total: number };
        idOfUid(uid: string | number): number | undefined;
        getByUid(uid: string | number): AnnotationRecord | null;
        setUid(id: number, uid: string | number | null): boolean;
        setFilters(specs: unknown): FilterSpec[];
        getFilters(): FilterSpec[];
        clearFilters(): void;
        setPreview(ownerId: string, records: unknown[] | null): number;
        previewAt(ownerId: string, x: number, y: number): number;
        promotePreview(ownerId: string, indices?: number[]): number[];
        applyMask(mask: Mask, options?: { target?: number; presetId?: string }): number;
        snap(x: number, y: number, radiusPx?: number): { x: number; y: number; id: number } | null;
        edit(id: number): boolean;
        readonly isEditing: boolean;
        setOrder(ids: number[], where: "front" | "back"): void;
    }

    interface Module {
        layerFor(viewer: any): Layer | undefined;
        activeLayer(): Layer | undefined;
        layers(): Layer[];
        /** The layer holding an annotation; ids are unique across viewers. */
        locate(id: number): { layer: Layer; id: number } | undefined;
        /** `addHandler` limited to one viewer's events; returns the remover. */
        on(name: string, fn: (e: any) => void, options?: { viewer?: any }): () => void;
        /** A layer's annotations in the fabric-shaped native model (codecs written for fabric read it). */
        toNativeModel(layer: Layer, ids?: number[]): Record<string, unknown>;
        /** False while the deprecated fabric engine is the deployment's engine. */
        readonly active: boolean;
        layerOfUid(uid: string | number): { layer: Layer; id: number } | undefined;

        registerKind(kind: ShapeKind): number;
        kind(idOrCode: string | number): RegisteredKind | undefined;
        kinds(): RegisteredKind[];

        registerTool(desc: ToolDescriptor): () => void;
        readonly toolId: string;
        setTool(id: string, options?: { presetId?: string }): boolean;
        armTool(id: string, options?: { viewer?: any; presetId?: string; signal?: AbortSignal }): Promise<number | null>;

        defineStyle(id: string, spec: StyleSpec): () => void;
        updateStyle(id: string, spec: StyleSpec): boolean;
        /** `transient`: readable in the page, never written to a file, bundle or destination. */
        registerProps(ownerId: string, schema: Record<string, PropType>, options?: { transient?: boolean }): () => void;
        registerGuard(ownerId: string, guard: Guard): () => void;

        activePresetId(button?: "primary" | "secondary"): string;
        setActivePreset(id: string | null, button?: "primary" | "secondary"): void;
        setVocabulary(spec: VocabularySpec): () => void;
        extendVocabulary(ownerId: string, values: (VocabularyEntry | string)[]): boolean;
        classValueOf(presetId: string): string | undefined;
        unusedVocabularyEntries(): VocabularyEntry[];
        addVocabularyPreset(value: string): string | null;
        requestSelection(options?: { message?: string; viewer?: any; signal?: AbortSignal;
            filter?: (record: AnnotationRecord, layer: Layer) => boolean }): Promise<{ viewer: any; layer: Layer; id: number } | null>;

        addHandler(event: string, handler: (e: any) => void): void;
        removeHandler(event: string, handler: (e: any) => void): void;
    }

    /** Statics of the module class: `singletonModule("annotations-gl").constructor`. */
    interface ModuleStatics {
        readonly Shape: Record<"POLYGON" | "POLYLINE" | "RECT" | "ELLIPSE" | "POINT" | "LINE" | "ARROW" | "ANGLE" | "TEXT" | "MULTIPOLYGON", number>;
        readonly Tool: abstract new (host: ToolHost) => Tool;
        readonly CreateTool: abstract new (host: ToolHost) => Tool & {
            preview(ctx: CanvasRenderingContext2D, view: ScreenView, rec: AnnotationRecord): void;
        };
        readonly PathTool: new (host: ToolHost, closed: boolean) => Tool;
        readonly DragShapeTool: new (host: ToolHost, id: "rect" | "ellipse" | "line" | "arrow") => Tool;
        /** `toScreen`, `toImage`, `drawRecord`, `drawHandles`, `drawBox`, … */
        readonly overlay: Record<string, (...args: any[]) => any>;
        /** `ellipseRing`, `rectRing`, `translateRing`, `pointInRing`, `simplify`, … */
        readonly geometry: Record<string, (...args: any[]) => any>;
        /** `rasterize`, `traceMask`, `maskToRings`, `applyBrush`, `splitIslands`, and `engines` (`vector`, `raster`). */
        readonly brush: Record<string, any>;
    }

    // ---------------------------------------------------------------- what a UI builds on
    //
    // Declarations below merge into the interfaces above. Source of truth:
    // `src/layer.ts`, `src/index.ts`, `src/presets.ts`, `src/policies.ts`.

    type MetaValue = string | number | boolean | null;
    interface MetaEntry { name?: string; value: MetaValue }

    interface AnnotationRecord {
        author?: { id?: string | number; name?: string };
        created?: number;
        comments?: AnnotationComment[];
        sessionID?: string | number;
        /** Explicit stacking key of a moved annotation. Runtime only. */
        order?: number;
    }

    interface AnnotationComment {
        id: string;
        author?: { id?: string | number; name?: string };
        content: string;
        createdAt?: string | number;
        replyTo?: string;
        removed?: boolean;
    }

    interface FilterSpec {
        /** `rect` only: `intersect` (default) or `contain`. */
        mode?: "intersect" | "contain";
    }

    interface FilterValue { value: string; label: string }
    interface FilterValues {
        presets: FilterValue[];
        kinds: FilterValue[];
        authors: FilterValue[];
        layers: FilterValue[];
        groups: FilterValue[];
    }

    interface AnnotationRow {
        id: number;
        type: number;
        presetId: string;
        layerId?: string;
        locked: boolean;
        readOnly: boolean;
        private: boolean;
        selected: boolean;
        filtered: boolean;
        created?: number;
        comments: number;
        label?: string | number;
        author?: { id?: string | number; name?: string };
    }

    interface LockState { locked: boolean; mutable: boolean; releasable: boolean; reason?: string }
    type LockPolicy = (record: AnnotationRecord, state: LockState) => Partial<LockState> | void;

    interface Preset {
        presetID: string;
        color: string;
        factoryID: string;
        meta: Record<string, MetaEntry>;
        readonly index: number;
        visible?: boolean;
        opacity?: number;
    }

    interface PresetRegistry {
        readonly revision: number;
        all(): Preset[];
        byId(id: string): Preset | undefined;
        nameOf(p: Preset | undefined): string;
        create(color: string, name: string, factoryID?: string): Preset;
        update(id: string, patch: { color?: string; name?: string; meta?: Record<string, MetaEntry> }): boolean;
        addMeta(id: string, name: string, value?: MetaValue): string | null;
        removeMeta(id: string, key: string): boolean;
        remove(id: string): boolean;
        setVisible(id: string, visible: boolean): void;
        isVisible(id: string): boolean;
        setOpacity(id: string, opacity: number): void;
        toRecords(): { presetID: string; color: string; factoryID: string; meta: Record<string, MetaEntry> }[];
        upsert(raw: unknown): number;
        on(fn: () => void): () => void;
    }

    interface LayerInfo {
        id: string;
        name: string;
        position: number;
        visible: boolean;
        opacity: number;
        collapsed?: boolean;
        readonly index: number;
    }

    interface LayerRegistry {
        readonly enabled: boolean;
        readonly revision: number;
        readonly activeId: string | undefined;
        ordered(): LayerInfo[];
        byId(id: string | undefined): LayerInfo | undefined;
        create(name: string): LayerInfo;
        ensureActive(): LayerInfo;
        setActive(id: string): void;
        unsetActive(): void;
        rename(id: string, name: string): void;
        setVisible(id: string, visible: boolean): void;
        setOpacity(id: string, opacity: number): void;
        setCollapsed(id: string, collapsed: boolean): void;
        move(id: string, dir: 1 | -1): void;
        select(ids: string[], mode?: "replace" | "add" | "toggle" | "remove"): void;
        selected(): string[];
        isSelected(id: string): boolean;
        on(fn: () => void): () => void;
    }

    type Bounds = { minX: number; minY: number; maxX: number; maxY: number };
    interface FindFilter { bounds?: Bounds; presetId?: string; layerId?: string; type?: number; group?: string; ids?: number[] }

    interface Layer {
        readonly layers: LayerRegistry;
        readonly count: number;
        readonly tool: Tool;
        readonly destroyed?: boolean;
        readonly secondaryClaimed: boolean;
        /** The mouse button of the gesture in progress (or of the last one). */
        readonly button: "primary" | "secondary";
        selectedIds(): number[];
        selectIds(ids: number[], mode?: "replace" | "add" | "toggle" | "remove"): void;
        /** Select every visible annotation (of one layer). Returns how many. */
        selectAll(filter?: { layerId?: string }): number;
        removeSelection(): void;
        /** Hand a contextual key (Escape, Enter, Backspace, Delete) to the active tool. True when it was used. */
        handleKey(key: string): boolean;
        updateMany(ids: number[], fn: (rec: AnnotationRecord) => AnnotationRecord, name?: string,
                   options?: { history?: boolean; source?: "user" | "api" }): void;
        bbox(id: number): Bounds | null;
        hitTest(x: number, y: number): number[];
        imagePointFromClient(clientX: number, clientY: number): Point | null;
        imageSize(): { w: number; h: number } | null;
        requestRender(): void;
        focus(id: number, options?: { padding?: number; zoom?: boolean }): void;
        /** Frame an image region as `focus` frames an annotation. */
        focusBounds(region: { minX: number; minY: number; maxX: number; maxY: number } | { x: number; y: number; width: number; height: number },
                    options?: { padding?: number; zoom?: boolean }): void;
        /** Class name of an annotation, else its shape kind. */
        describe(id: number): string;
        labelOf(id: number): { text: string; source: string };
        metrics(id: number): { areaPx?: number; perimeterPx?: number; lengthPx?: number; angleDeg?: number } | null;
        measure(rec: AnnotationRecord): string;
        ringsOf(id: number): number[][] | null;
        lockStateOf(id: number): LockState | null;

        /** Move annotations into a layer, one undo step. */
        setLayer(ids: number[], layerId: string, options?: { history?: boolean; source?: "user" | "api" }): boolean;
        removeLayer(layerId: string, options?: { withAnnotations?: boolean; source?: "user" | "api" }): Promise<boolean>;
        groupByCriterion(id: number, criterion: "kind" | "preset" | "author" | "category",
                         target: { layerId: string } | { name?: string; collapsed?: boolean },
                         options?: { source?: "user" | "api" }): { layerId: string; ids: number[] } | null;
        /** One step past the nearest neighbour of the layer, or to the front/back. Undoable and saved. */
        moveOrder(ids: number[], where: "up" | "down" | "front" | "back", options?: { history?: boolean }): boolean;

        /** Changes whenever a list of annotations may show something else. */
        readonly dataRevision: string;
        /** One layer's annotations, bottom first, as parallel typed arrays (id, `Preset.index`, shape code). */
        listing(filter?: { layerId?: string }): { ids: Uint32Array; presets: Uint16Array; types: Uint8Array };
        /** What a list row shows, without the geometry. */
        rowOf(id: number): AnnotationRow | null;
        isSelected(id: number): boolean;
        readonly selectedCount: number;
        /** Bounded text search over class, shape, label, text and id. */
        search(text: string, options?: { limit?: number; layerId?: string }): { ids: number[]; more: boolean };

        /** Pixels of a slide region (image px) rendered off-screen; see the core `visualization.renderRegionPixels`. */
        readRegion(options: Record<string, unknown>): Promise<{ width: number; height: number; data: Uint8ClampedArray;
            isComplete: boolean; stalled: boolean; scale: number }>;

        /** Counts per layer and class, cached until the data changes. */
        stats(): { total: number; byLayer: ReadonlyMap<string, number>; byPreset: ReadonlyMap<string, number> };
        /** Matching ids, bottom of the stack first, as one typed array. */
        idsOf(filter?: FindFilter): Uint32Array;
        records(filter?: FindFilter): IterableIterator<AnnotationRecord>;
        availableFilterValues(): FilterValues;
        addFilter(spec: unknown): FilterSpec[];
        removeFilter(id: string): FilterSpec[];

        addComment(id: number, input: { content: string; author?: { id?: string | number; name?: string }; replyTo?: string }): AnnotationComment | null;
        removeComment(id: number, commentId: string): boolean;

        exportModel(onlyIds?: number[], includePrivate?: boolean): { objects: AnnotationRecord[]; presets: unknown[]; layers: unknown[] };
        clearAll(): void;
    }

    interface Settings {
        fillOpacity: number;
        strokeOpacity: number;
        strokePx: number;
        pointPx: number;
        brushPx: number;
        textPx: number;
        snapEnabled: boolean;
        snapPx: number;
        outlineOnly: boolean;
        showLabels: boolean;
        commentsEnabled: boolean;
        labelMaxCount: number;
        /** What happens where annotations are too dense to tell apart: count pills, hidden, or drawn regardless. */
        densityMode?: "off" | "cull" | "cluster";
    }

    interface RegisteredTool extends ToolDescriptor { readonly builtin?: boolean }

    interface Module {
        readonly id: string;
        readonly presets: PresetRegistry;
        readonly settings: Readonly<Settings>;
        readonly layersEnabled: boolean;
        readonly tools: { list(): RegisteredTool[]; get(id: string): RegisteredTool | undefined };
        readonly vocabulary: { readonly active: (VocabularySpec & { metaKey: string }) | null };
        readonly clipboardSize: number;

        readonly editingEnabled: boolean;
        setEditingEnabled(on: boolean): void;
        readonly interactionEnabled: boolean;
        setInteractionEnabled(on: boolean): void;
        readonly visible: boolean;
        setVisible(on: boolean): void;
        updateSettings(patch: Partial<Settings>): void;

        toolTitle(id: string): string;
        kindTitle(idOrCode: string | number): string;
        /** The class bound to a button, or null (no fallback, unlike `activePresetId`). */
        boundPresetId(button?: "primary" | "secondary"): string | null;
        hasSecondaryPreset(): boolean;
        presetInUse(presetId: string): boolean;

        copy(layer: Layer | undefined): void;
        cut(layer: Layer | undefined): void;
        paste(layer: Layer | undefined, at?: Point): void;

        registerLockPolicy(ownerId: string, policy: LockPolicy): () => void;
        registerPrivacyProvider(ownerId: string): () => void;
        isPrivacySupported(): boolean;

        /** Filters of every viewer (a layer's own `setFilters` is one viewer's). */
        setFilters(specs: unknown): FilterSpec[];
        getFilters(): FilterSpec[];
        addFilter(spec: unknown): FilterSpec[];
        removeFilter(id: string): FilterSpec[];
        clearFilters(): void;
        describeFilter(spec: FilterSpec, layer?: Layer): string;

        /** Default keys of tools: `{toolId: "KeyE"}` or `{toolId: {combo, hold: true}}`. For the one annotation UI of a page. */
        setToolKeys(keys: Record<string, string | { combo: string | string[]; hold?: boolean }>): void;

        /** Switch the module's own right-click menu off (a UI plugin brings a fuller one). */
        setContextMenuEnabled(on: boolean): void;
        registerPillSlot(slot: { id: string; order?: number; visible?(c: any): boolean; icon?(c: any): string;
            text?(c: any): string; count?(c: any): number; color?(c: any): string | undefined; onClick?(c: any): void }): () => void;
        registerLabelProvider(id: string, fn: (record: AnnotationRecord, ctx: any) => string | null | undefined, priority?: number): () => void;

        /**
         * Offer a format whose codec speaks the fabric `annotations` module's
         * native model (`{objects, presets}`) to this module. Returns the
         * function that unregisters it.
         */
        registerNativeFormat(format: { id: string; title: string | (() => string); extensions: string[];
            encode?(model: any, fctx: any): unknown; decode?(data: any, fctx: any): unknown; [key: string]: unknown }): () => void;

        defaultFormat(): string;
        encode(layer: Layer, format: string, what?: number[] | { ids?: number[]; objects?: boolean; presets?: boolean;
            options?: Record<string, unknown> }): Promise<string | Uint8Array>;
        importInto(layer: Layer, data: unknown, replace: boolean, fileName?: string, format?: string):
            Promise<{ added: number; skipped: number; format: string }>;
        formatOptions(format: string): Record<string, unknown>;
        setFormatOption(format: string, name: string, value: unknown): void;

        notify(viewer: any, text: string): void;
        t(key: string, options?: any): string;
        whenLocaleReady(): Promise<void>;
    }
}
