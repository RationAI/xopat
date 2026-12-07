/**
 * Annotations functionality to the viewer - mouse interaction, events, interfaces, exporting...
 * @type {OSDAnnotations}
 *
 * @typedef {{x: number, y: number}} Point
 *
 * @typedef {{
 * 	id: string,
 * 	author: {
 * 		id: string,
 * 		name: string,
 * 	},
 * 	content: string,
 * 	createdAt: Date,
 *  replyTo?: string,
 * 	removed?: boolean,
 * }} AnnotationComment
 *
 * @typedef {{
 * 	shown: boolean,
 * 	borderColor: string,
 * 	borderDashing: number,
 * 	ignoreCustomStyling: boolean
 * }} AuthorConfig
 *
 * @typedef {{
 * 	locked: boolean,
 * 	interactive: boolean,
 * 	mutable: boolean,
 * 	releasable: boolean,
 * 	reason: string,
 * 	code: string|null
 * }} AnnotationLockState
 */

/**
 * Lock states, as frozen singletons.
 *
 * {@link OSDAnnotations#getAnnotationLockState} runs per annotation per visibility
 * evaluation, so the no-policy path must not allocate. `reason` is a getter and not a
 * baked value because this executes at module load, when `$.t` is still the placeholder
 * translator that returns the key's last segment (see AGENTS.md §3).
 * @private
 */
const lockState = (locked, interactive, mutable, releasable, key, code) => Object.freeze({
    locked, interactive, mutable, releasable, code,
    get reason() { return key ? $.t(key, { ns: 'annotations' }) : ''; },
});
/** Not locked: the ordinary annotation. @private */
const LOCK_NONE = lockState(false, true, true, false, null, null);
/** The user's own lock: out of the canvas's way entirely, and releasable again. @private */
const LOCK_USER = lockState(true, false, false, true, 'lock.refused', 'W_ANNOTATION_LOCKED');
/** Imposed from outside: still readable and commentable, never editable, never releasable. @private */
const LOCK_READONLY = lockState(true, true, false, false, 'readOnly.refused', 'W_ANNOTATION_READONLY');
/**
 * Both at once. The restrictive half of each wins: non-interactive from the user's lock,
 * non-releasable from the imposed one — a user may not lift a lock they did not place.
 * @private
 */
const LOCK_BOTH = lockState(true, false, false, false, 'readOnly.refused', 'W_ANNOTATION_READONLY');

window.OSDAnnotations = class extends XOpatModuleSingleton {
    /**
     * Which annotation engine provides `OSDAnnotations`. The WebGL engine's
     * legacy-API layer defines the same global with `engine = "gl"`; code that
     * must know whether THIS (fabric) engine runs asks this, never `typeof`.
     */
    static engine = "fabric";

    constructor() {
        super();
        this.version = "0.0.1";
        this.session = this.version + "_" + Date.now();

        // The gesture owner: the one viewport the shared mode, cursor and factories
        // act on (see `get viewer`). It changes only through `claimGestureViewer`,
        // driven by the manager's activation events here and by the fabric wrapper
        // that actually receives the pointer — never by reading the global VIEWER.
        this._gestureViewer = VIEWER_MANAGER.get();
        this._pendingGestureViewer = undefined;
        this._resolvingGestureViewer = false;
        VIEWER_MANAGER.addHandler('active-viewer-changed', (e) => this.claimGestureViewer(e.viewer));
        VIEWER_MANAGER.addHandler('viewer-destroy', (e) => {
            if (this._pendingGestureViewer === e.viewer) this._pendingGestureViewer = undefined;
            if (this._gestureViewer !== e.viewer) return;
            // A lock cannot outlive its viewer: hand over without consulting the mode.
            const next = VIEWER_MANAGER.get();
            this._gestureViewer = next && next !== e.viewer ? next : undefined;
        });
        this.commentsEnabled = true;

        // Always-on measurement label overlay. Off by default; toggled per
        // session via the annotations plugin. The per-frame count ceiling is a
        // deployment knob (declutter + perf guard) — read from static meta so
        // an imported session bundle cannot raise it (§7).
        this._measurementLabelsEnabled = false;
        const maxCountRaw = Number(this.getStaticMeta('measurementLabelMaxCount', 200));
        this.measurementLabelMaxCount = Number.isFinite(maxCountRaw) && maxCountRaw >= 0
            ? maxCountRaw : 200;

        // Screen-px grab margin around every annotation. Stamped onto each
        // object as fabric `padding` (broad phase, applied after the viewport
        // transform = zoom-invariant) and re-read by the fabric overlay's
        // precise narrow phase, so both hit-test stages agree on one number.
        // Deployment tuning => getStaticMeta, not getOption (AGENTS §3). Read
        // before _init() so factories built there never see it undefined.
        const hitToleranceRaw = Number(this.getStaticMeta('hitTolerancePx', 5));
        this.hitTolerancePx = Number.isFinite(hitToleranceRaw) && hitToleranceRaw >= 0
            ? Math.min(32, hitToleranceRaw) : 5;

        this._init();

        // Point-snap settings. Persisted via cache; clamped on read so a
        // corrupted entry can't make the snap radius absurd.
        // corrupted entry can't make the snap radius absurd.
        const snapEnabledRaw = this.cache?.get?.('snap.enabled');
        this.snapEnabled = snapEnabledRaw === undefined || snapEnabledRaw === null
            ? true : !!snapEnabledRaw;
        const snapRadiusRaw = Number(this.cache?.get?.('snap.radiusPx'));
        this.snapRadiusPx = Number.isFinite(snapRadiusRaw) && snapRadiusRaw > 0
            ? Math.min(64, Math.max(2, snapRadiusRaw)) : 12;

        this.user = XOpatUser.instance();

        this._annotationsHistoryProvider = new OSDAnnotations.HistoryProvider(this);
        this._disposeHistoryProvider = APPLICATION_CONTEXT.history.registerProvider(this._annotationsHistoryProvider);
        this._hasUnsavedAnnotationChanges = false;

        VIEWER_MANAGER.addHandler('before-open', () => this.setMode(this.Modes.AUTO));

        this._editSelectionSyncDepth = 0;

        this.addFabricHandler('annotation-selection-changed', (e) => {
            if (this._editSelectionSyncDepth > 0) return;
            this._syncEditModeToSelection(e.eventSource.viewer, e?.selected || [], e?.deselected || []);
        });

        // TODO: necessary? kinda overkill...
        // const reapplyFilters = () => this._applyAnnotationFiltersToAllViewers();
        // this.addFabricHandler('annotation-create', reapplyFilters);
        // this.addFabricHandler('annotation-replace', reapplyFilters);
        // this.addFabricHandler('annotation-preset-change', reapplyFilters);
        // this.addFabricHandler('annotation-edit-end', reapplyFilters);

        this._initIOPipeline().catch(e => console.error("[annotations] IO pipeline init failed:", e));
    }

    /**
     * Generic IO pipeline integration. Bundle export delegates to the
     * Convertor system once per active viewer (per-viewer scope); bundle
     * import is dispatched to the matching viewer's fabric wrapper.
     * Per-element CRUD resources for `annotation` and `preset` are
     * declared but inert until an admin binds the matching `crud:*`
     * capability to a sink. See src/IO_PIPELINE.md.
     */
    async _initIOPipeline() {
        // Touch `defaultFormat` before reading _ioArgs: it validates the
        // configured id and normalizes _ioArgs.format, so an unknown value from
        // deployment config is reported and downgraded once here instead of
        // throwing inside Convertor.get() on every bundle flush. A runtime
        // choice (setIOOption, itself validated) still wins.
        // `ctx.format` is the pipeline's answer: the format the destination
        // takes, was pinned to, or returned — for a sink that takes any format
        // and has no pin, the deployment `defaultFormat` handed over below.
        // Absent, the CONFIGURED format applies on both routes: `_ioArgs.format`
        // is deployment/session configuration (`convertors.format`, or the
        // annotations plugin's `ioFormat` through setIOOption) — never the pick
        // in the download dialog, which the plugin keeps to itself. A stored
        // destination therefore still never follows a UI preference.
        const configuredFormat = () => this.getExportOptions()?.format || this.defaultFormat;
        const formatOf = (ctx) => ctx.format?.id || configuredFormat();
        await this.initIO({
            // The configured format (validated), else native. What a
            // format-agnostic sink (GitHub, MLflow, http-rest) stores when
            // neither the binding nor the sink's own config pins a format, and
            // what a bound `file-download` writes.
            defaultFormat: () => configuredFormat(),
            // Annotations are bound to their target slide. The pipeline keys
            // bundles by (viewerId, backgroundId) and the viewer-open-pipeline
            // auto-fires flush-on-leave + restore-on-enter when the active
            // slide in a viewer changes — so swapping slides within one viewer
            // swaps the annotation set without leaking from the previous slide.
            // The fabric canvas itself is still per-viewer (one wrapper per
            // OSD viewer); only the IO state-keying axis is per-slide.
            bundleScope: "per-viewer-background",
            // Two viewports showing one slide are two canvases over one stored
            // document: each must be hydrated.
            perViewport: true,
            // The canvas is per VIEWPORT, so it is resolved through
            // `IO_PIPELINE.viewerFor(ctx)`. `ctx.viewerId` names the document and
            // is shared by every viewport showing the slide.
            exportBundle: async (ctx) => {
                if (!ctx.viewerId) return undefined;
                const fabric = this.getFabric(IO_PIPELINE.viewerFor(ctx));
                if (!fabric) return undefined;
                // The binding's `formatOptions` (only those it sets; they win over
                // the user's values) and the dispatch itself go to the format: a format
                // that needs slide-scoped data resolves it from `io`.
                return fabric.export({ ...ctx.format?.options, format: formatOf(ctx), io: ctx }, true, true);
            },
            importBundle: async (ctx, data) => {
                if (!ctx.viewerId) return;
                const fabric = this.getFabric(IO_PIPELINE.viewerFor(ctx));
                if (!fabric) return;
                // Slide-change restore semantics. The fabric canvas is a
                // per-viewer overlay that survives OSD world resets, so when
                // the active slide swaps we have to wipe the canvas ourselves
                // — otherwise the previous slide's annotations stay on screen
                // overlaid on the new slide.
                //
                // CRITICAL: the wipe MUST be synchronous from the pipeline's
                // POV. `deleteAllAnnotations()` and `fabric.import(history=true)`
                // both route through `APPLICATION_CONTEXT.history.push`, which
                // queues forward() on a microtask Promise chain. If we don't
                // wait for the queue to drain, the IO pipeline finishes
                // restore, the renderer paints, and the user sees the previous
                // slide's annotations until the queued delete fires. The
                // history-bypassing fast path on `loadObjects(...,
                // recordHistory=false)` calls `_loadObjects` directly — that
                // does a synchronous `canvas.clear()` + state reset and
                // returns a Promise we can actually await.
                if (ctx.backgroundId) {
                    try {
                        await fabric.loadObjects({ objects: [] }, true, true, false);
                    } catch (e) {
                        console.warn("[annotations] pre-import clear failed:", e);
                    }
                }
                if (data === undefined || data === null) return;
                try {
                    // The pipeline has already resolved what this payload is
                    // (`ctx.format`: the sink's own tag, the binding, or
                    // detection) and merged any decoder-side metadata the sink
                    // returned (slide pixel spacing, FrameOfReferenceUID, …)
                    // into `ctx.meta`.
                    // The binding's `formatOptions` apply both ways, so a value
                    // written with one setting is read back with the same one.
                    const importOptions = { ...ctx.format?.options, format: formatOf(ctx), meta: ctx.meta, io: ctx };
                    // Slide-aware restores aren't user actions; skip history
                    // so the populate is synchronous too (same race that the
                    // clear above was hitting). The legacy per-viewer path
                    // keeps history tracking (ctx.backgroundId is unset).
                    //
                    // Presets hydrate with MERGE semantics: the palette is
                    // session-global while bundles are per-(viewer,background),
                    // so a slide's stored snapshot may only upsert — replace
                    // would delete presets still referenced by other open
                    // viewers' annotations (multi-viewport) or ones the user
                    // just created. User-driven file imports keep 'replace'.
                    if (ctx.backgroundId) {
                        importOptions.history = false;
                        importOptions.presetMode = 'merge';
                    }
                    await fabric.import(data, importOptions, true);
                } catch (e) {
                    // Rethrow so the IO pipeline surfaces the failure to the
                    // user (`failure()` → `surfaceRefusal()` → Dialogs toast).
                    // `userMessage` is honored by `surfaceRefusal` as the
                    // error-level dialog text; bare `reason` falls back to it.
                    const reason = e?.message ?? String(e);
                    console.warn(`[annotations] importBundle (viewer=${ctx.viewerId}) failed:`, e);
                    const wrapped = new Error(`Failed to import annotations for viewer ${ctx.viewerId}: ${reason}`);
                    wrapped.userMessage = `Could not import annotations into viewer ${ctx.viewerId}. ${reason}`;
                    throw wrapped;
                }
            },
        });

        const requireObject = (item, kind) =>
            (!item || typeof item !== "object")
                ? { ok: false, refused: true, reason: `${kind} must be an object` }
                : null;

        this.annotationResource = this.defineResource({
            name: "annotation",
            // Identity for the outbox queue's coalescing pass: incrementId
            // is the canvas-stable id assigned the moment an annotation
            // becomes "real" (post-promote). Helper annotations don't reach
            // the resource API at all.
            identityOf: (item) => String(item?.incrementId ?? ""),
            coalesce: true,
            // Shallow patch merge for the `create + update` rule. Most
            // annotation patches are a small set of property overrides.
            // `prev` may be the live fabric object a `create` was issued with —
            // spreading it would copy its canvas refs and lose the prototype-held
            // `type`, so serialize both sides first.
            merge: (prev, next) => ({
                ...(prev ? this.serializeAnnotation(prev) : {}),
                ...(next ? this.serializeAnnotation(next) : {}),
            }),
            // Persist pending ops to IndexedDB so server sync survives a
            // page reload. Per-resource cap + age guard the storage size.
            persistOutbox: true,
            // Read from one place: `addAnnotationsBulk` consults the same key to
            // decide whether a batch may be dispatched per-item at all, and two
            // independent numbers would silently drift into a partially-stored import.
            persistMaxEntries: this.getStaticMeta("crudOutboxMaxEntries", 5000),
            persistMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
            validate: (item, ctx) => {
                // Delete carries only an itemId — no item to validate.
                if (ctx?.direction === "delete") return { ok: true };
                // History replays (undo/redo of a previously-applied mutation)
                // dispatch a snapshot captured at call time (`inversePayload`
                // for undo, the original payload for redo), not freshly-typed
                // user input — it was already validated on the way in, and a
                // caller that omitted `inversePayload` sends no body at all.
                // Either way there is nothing to refuse on shape here.
                if (ctx?.meta?.fromUndo || ctx?.meta?.fromRedo) return { ok: true };

                const bad = requireObject(item, "annotation");
                if (bad) return bad;
                // Update patches are partial — they carry only the fields
                // being changed (e.g. `{ presetID }` from
                // changeAnnotationPreset). Only enforce shape-identity
                // (factoryID/type) on create, where the full item is
                // submitted. Without this guard, every update was refused
                // for missing factoryID, and `changeAnnotationPreset` silently
                // returned `ok: false`.
                if (ctx?.direction === "create" && !item.factoryID && !item.type) {
                    return {
                        ok: false, refused: true,
                        reason: "missing factoryID/type",
                        userMessage: "Cannot save annotation: unknown shape type.",
                    };
                }
                return { ok: true };
            },
            // Outbox persistence + wire payload must be a plain,
            // structured-clone-safe snapshot, never the live fabric object
            // (its methods / circular canvas refs make IndexedDB structured
            // clone throw). serializeAnnotation is viewer-independent (the
            // property whitelist is module-owned, not per-canvas) and
            // idempotent for both live objects and already-plain patches.
            // Without this the raw fabric object was stored and the whole CRUD
            // dispatch aborted before reaching the sink.
            serialize: (item) => this.serializeAnnotation(item),
            // read()/query() are not used for annotations (bulk-import path,
            // see MIGRATION.md), so the stored/served shape is already the
            // plain snapshot. Passthrough satisfies the persistOutbox
            // round-trip contract; wire a full fabric rebuild here only if a
            // resource-level read/query sink is ever bound.
            deserialize: (raw) => raw,
        });
        this.presetResource = this.defineResource({
            name: "preset",
            identityOf: (item) => String(item?.presetID ?? ""),
            coalesce: true,
            merge: (prev, next) => ({ ...(prev || {}), ...(next || {}) }),
            persistOutbox: true,
            persistMaxEntries: 1000,
            persistMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
            validate: (item, ctx) => {
                if (ctx?.direction === "delete") return { ok: true };
                const bad = requireObject(item, "preset");
                if (bad) return bad;
                // Unknown factory ids are representable: import renders them
                // with a polygon stand-in and round-trips the original id
                // (Preset._factoryIDOverride), so refusing here would only
                // block the CRUD mirror of a preset the module already holds.
                return { ok: true };
            },
            // persistOutbox requires a structured-clone-safe payload. Today's
            // callers already pass p.toJSONFriendlyObject() (plain), but the
            // contract must hold defensively: coerce a live Preset via its own
            // JSON-friendly exporter, deep-copy an already-plain payload. Keeps
            // the outbox from ever storing a live instance if a caller changes.
            serialize: (item) => (item && typeof item.toJSONFriendlyObject === "function")
                ? item.toJSONFriendlyObject()
                : OpenSeadragon.extend(true, Array.isArray(item) ? [] : {}, item),
            deserialize: (raw) => raw,
        });

        // NOTE: preset CRUD is dispatched by `PresetManager` itself (see its
        // `_mutate`), NOT mirrored from `preset-*` events here. Mirroring
        // dispatched *after* the palette had already changed, so a `pre-delete`
        // guard could only toast about a preset that was already gone — and
        // bulk `import()` (which raises the same events per preset) replayed
        // every hydrated preset straight back at the bound sink.

        this._registerLockGuard();
        this._mirrorPipelineFailures();
        this._trackUnsavedChanges();
    }

    /**
     * Tell the IO pipeline which slides hold unsaved annotation work, so Save
     * can be offered and leaving the page warns. The pipeline clears a slide's
     * mark once its bundle reaches a persisting sink (or the file Export), and
     * ignores marks raised while it hydrates us. See "Dirty state" in
     * src/IO_PIPELINE.md.
     *
     * A bound `crud:*` sink stores each edit as it happens; its outbox reports
     * what is still at risk, so marking the bundle too would leave a mark that
     * only an explicit Save could clear.
     * @private
     */
    _trackUnsavedChanges() {
        const pipeline = globalThis.IO_PIPELINE;
        if (!pipeline?.markDirty) return;
        const markFor = (capabilityId) => (e) => {
            if (pipeline.isEnabled(this.uid, capabilityId)) return;
            const viewer = e?.eventSource?.viewer;
            if (viewer) this.io.markDirty(viewer);
        };
        const annotationEdit = markFor("crud:annotation");
        for (const name of [
            'annotation-create', 'annotation-delete', 'annotation-replace', 'annotation-edit-end',
            'annotation-preset-change', 'annotation-add-comment', 'annotation-delete-comment',
            'annotation-readonly-change', 'annotation-lock-change', 'annotation-set-private',
            'layer-added', 'layer-removed',
        ]) this.addFabricHandler(name, annotationEdit);
        // A user file import or a bulk add (scripting, job results) and their
        // undo/redo; restore/hydration loads raise `load-objects` and are
        // suppressed by the pipeline anyway.
        const userLoads = new Set(['import', 'import-undo', 'bulk-add', 'bulk-add-undo', 'bulk-add-redo']);
        this.addFabricHandler('annotation-loaded', (e) => {
            if (userLoads.has(e?.reason)) annotationEdit(e);
        });
        // Layer edits (rename, reorder, moving annotations between layers or
        // within one). Visibility is view state, and a load is not an edit.
        this.addFabricHandler('layer-objects-changed', (e) => {
            if (e?.kind !== 'visibility' && e?.kind !== 'load') annotationEdit(e);
        });
        // The palette is shared by every open slide, and each slide's bundle
        // carries it. `preset-create` is left out: presets are also created
        // implicitly (defaults, auto-select), and a new preset is only work
        // once it is edited or used.
        const presetEdit = (e) => {
            // A merge import (slide hydration, possibly for ANOTHER viewer whose
            // restore guard does not cover this one) is loaded data, not user work.
            if (e?.imported) return;
            if (pipeline.isEnabled(this.uid, "crud:preset")) return;
            for (const viewer of VIEWER_MANAGER.viewers || []) {
                if (viewer?.world?.getItemCount?.()) this.io.markDirty(viewer);
            }
        };
        this.addHandler('preset-update', presetEdit);
        this.addHandler('preset-delete', presetEdit);
    }

    /**
     * Make a lock mean something on every mutation path at once.
     *
     * A locked annotation is one this user may look at but not change — their own
     * lock, an analysis job's output, a record another scope owns, anything a
     * rights resolver has locked. Enforcing that at the IO checkpoint rather than
     * at each UI entry point is what makes it exhaustive — delete, edit commit,
     * preset change and even *entering* edit mode all pass through `pre-update` /
     * `pre-delete` with a consistent `meta.kind`, so one guard covers paths that
     * have not been written yet. What exactly is refused comes from
     * {@link getAnnotationLockState}, so an integration's lock policy is enforced
     * here too.
     *
     * Comments are deliberately allowed through: they are annotation metadata, not
     * the annotation, and a locked finding is still discussable.
     * @private
     */
    _registerLockGuard() {
        const pipeline = globalThis.IO_PIPELINE;
        if (!pipeline?.registerGuard) return;
        this._lockGuard = pipeline.registerGuard({
            ownerId: this.uid,
            resource: "annotation",
            direction: "*",
            // Above integration guards: "you may not touch this at all" is a
            // stronger statement than any domain-specific reason, and hearing it
            // first gives the user the accurate message.
            priority: 1000,
            handler: (ctx) => {
                if (ctx?.direction !== "pre-update" && ctx?.direction !== "pre-delete") return { ok: true };
                if (ctx.meta?.kind === 'comment-add' || ctx.meta?.kind === 'comment-delete') return { ok: true };
                // Which layer an annotation is filed under is organisation, not
                // content: the board never asked the lock before moving one, and
                // this patch only reports that move to the destination.
                if (ctx.meta?.kind === 'layer-change') return { ok: true };
                const target = ctx.meta?.object ?? ctx.meta?.previous;
                const state = this.getAnnotationLockState(target);
                if (state.mutable) return { ok: true };
                // The lock toggle itself is the one mutation a releasable lock must let
                // through — otherwise the flag that makes an annotation immutable also
                // makes itself unwritable and nothing could ever be unlocked. Gated on
                // `releasable` rather than on the kind alone: a blanket exemption (as
                // comments get) would let anyone clear an imposed `readOnly`.
                if (ctx.meta?.kind === 'lock-change' && state.releasable) return { ok: true };
                return {
                    ok: false, refused: true,
                    reason: "annotation is locked",
                    userMessage: state.reason,
                    code: state.code,
                };
            },
        });
    }

    /**
     * Re-raise this module's own IO failures as module events.
     *
     * The pipeline already toasts a refusal, but a toast is not state: the board
     * row, a plugin's list, anything mirroring an annotation has no way to learn
     * that the write behind it failed or was rolled back. Funnelling it here means
     * every consumer subscribes once to this module instead of each parsing raw
     * pipeline events and re-deriving which ones were ours.
     * @event annotation-sync-failed
     * @event annotation-sync-reverted
     * @private
     */
    _mirrorPipelineFailures() {
        const pipeline = globalThis.IO_PIPELINE;
        if (!pipeline?.addHandler) return;
        const mine = (ctx) => ctx?.ownerUid === this.uid && ctx?.resourceName === "annotation";
        const describe = (ctx, result) => ({
            itemId: ctx?.meta?.localId ?? ctx?.itemId,
            direction: ctx?.direction,
            kind: ctx?.meta?.kind,
            object: ctx?.meta?.object ?? ctx?.meta?.previous,
            result,
        });
        pipeline.addHandler("io:refused", (e) => {
            if (!mine(e?.ctx)) return;
            this.raiseEvent('annotation-sync-failed', describe(e.ctx, e.result));
        });
        pipeline.addHandler("io:reverted", (e) => {
            if (!mine(e?.ctx)) return;
            this.raiseEvent('annotation-sync-reverted', describe(e.ctx, e.result));
        });
    }

    /**
     * Fabric wrapper of the gesture owner (see `viewer`). This answers "where does
     * the drawing in progress go", and nothing else: code acting on a particular
     * annotation, menu, board or event must use the wrapper it was given
     * (`getFabric(viewer)`, the event's `eventSource`), not this.
     * The output must not be cached and always accessed for accurate reference.
     * @return {OSDAnnotations.FabricWrapper|undefined} undefined if the viewer is gone
     */
    get fabric() {
        return OSDAnnotations.FabricWrapper.instance(this.viewer);
    }

    /**
     * Get target fabric wrapper instance, creating it on first access.
     *
     * Returns `undefined` for a viewer the manager no longer knows — callers may
     * (and do) rely on that falsy contract. It does NOT require the viewer to have
     * an open slide: the overlay sizes itself from the tiled image per frame and
     * re-resizes on `open`, so a wrapper built for an empty viewer is valid.
     * @param {ViewerLikeItem} viewerOrId
     * @return {OSDAnnotations.FabricWrapper|undefined}
     */
    getFabric(viewerOrId) {
        return OSDAnnotations.FabricWrapper.instance(viewerOrId);
    }

    /**
     * Apply cursor styles to every viewer's fabric canvas so the cursor stays
     * consistent across a multi-viewport grid, regardless of which viewport is
     * hovered. Mode activation must use this rather than `this.context.fabric`
     * (which only targets the active viewer).
     * @param {string} defaultCursor cursor used over empty canvas
     * @param {string} [hoverCursor=defaultCursor] cursor used over annotations
     */
    setCursors(defaultCursor, hoverCursor = defaultCursor) {
        for (let instance of OSDAnnotations.FabricWrapper.instances()) {
            instance.canvas.defaultCursor = defaultCursor;
            instance.canvas.hoverCursor = hoverCursor;
        }
    }

    /**
     * The gesture owner: the viewport the shared mode, cursor and factories act on.
     * There is exactly one, because there is one mode and one cursor. It is NOT
     * "the viewer the user means" for an action on existing data — see `fabric`.
     *
     * A switch the current mode refused (`locksViewer`) stays pending and is
     * retried here, so it takes effect as soon as the lock is released.
     * @return {OpenSeadragon.Viewer|undefined}
     */
    get viewer() {
        if (this._pendingGestureViewer && !this._resolvingGestureViewer) {
            this.claimGestureViewer(this._pendingGestureViewer);
        }
        return this._gestureViewer;
    }

    /**
     * Compatibility shim for an API whose `viewer` argument is required but was
     * historically optional. Reports the offending method once and answers with
     * the gesture owner, which is what the old fallback amounted to. New code
     * must pass the viewer; this goes away with the deprecation.
     * @param {string} method name of the API called without a viewer
     * @return {OpenSeadragon.Viewer|undefined}
     */
    resolveImplicitViewer(method) {
        const reported = this._implicitViewerReported || (this._implicitViewerReported = new Set());
        if (!reported.has(method)) {
            reported.add(method);
            APPLICATION_CONTEXT.log("module.annotations").warn(
                `${method}() called without a viewer; falling back to the gesture owner is deprecated. ` +
                `Pass the viewer the action belongs to.`
            );
        }
        return this.viewer;
    }

    /**
     * Ask for the gesture to move to a viewer. Called with the viewer an input
     * event came from (the fabric wrapper) or the manager activated.
     * The current mode may refuse while it holds work bound to the present owner.
     * @param {OpenSeadragon.Viewer} viewer
     * @return {boolean} true if `viewer` owns the gesture after the call
     */
    claimGestureViewer(viewer) {
        if (!viewer) return false;
        if (viewer === this._gestureViewer) {
            this._pendingGestureViewer = undefined;
            return true;
        }
        // `locksViewer` implementations read `this.viewer`; do not re-enter.
        if (this._resolvingGestureViewer) return false;

        let locked = false;
        if (this._gestureViewer) {
            this._resolvingGestureViewer = true;
            try {
                locked = !!this.mode.locksViewer(this._gestureViewer, viewer);
            } finally {
                this._resolvingGestureViewer = false;
            }
        }
        if (locked) {
            this._pendingGestureViewer = viewer;
            return false;
        }
        this._gestureViewer = viewer;
        this._pendingGestureViewer = undefined;
        return true;
    }


    /**
     * Add handler to all contexts of viewers
     * @param args
     */
    addFabricHandler(...args) {
        OSDAnnotations.FabricWrapper.broadcastHandler(...args);
    }

    /**
     * Cancel broadcasting of viewer-bound events
     * @param args
     */
    removeFabricHandler(...args) {
        OSDAnnotations.FabricWrapper.cancelBroadcast(...args);
    }

	/**
	 * Add pre-defined mode to annotations. Without registering, the mode will not be available.
	 * @param {string} id ID of the mode, can be one of AUTO, CUSTOM, FREE_FORM_TOOL
	 */
	setModeUsed(id) {
		switch (id) {
			case "AUTO":
				if (this.Modes.AUTO instanceof OSDAnnotations.AnnotationState) {
					this.Modes.AUTO = new OSDAnnotations.StateAuto(this);
				}
				this.mode = this.Modes.AUTO;
				break;
			case "CUSTOM":
				if (!this.Modes.hasOwnProperty("CUSTOM")) {
					this.Modes.CUSTOM = new OSDAnnotations.StateCustomCreate(this);
				}
				break;
			case "FREE_FORM_TOOL_ADD":
				if (!this.Modes.hasOwnProperty("FREE_FORM_TOOL_ADD")) {
					this.Modes.FREE_FORM_TOOL_ADD = new OSDAnnotations.StateFreeFormToolAdd(this);
				}
				break;
			case "FREE_FORM_TOOL_REMOVE":
				if (!this.Modes.hasOwnProperty("FREE_FORM_TOOL_REMOVE")) {
					this.Modes.FREE_FORM_TOOL_REMOVE = new OSDAnnotations.StateFreeFormToolRemove(this);
				}
				break;
			default:
				console.error("Invalid mode ", id);
				return;
		}
		this._registerModeShortcut(this.Modes[id]);
	}

	/**
	 * Add custom mode to the annotations and activate
	 * please, thoroughly study other modes when they activate/deactivate so that no behavioral collision occurs
	 * @param {string} id mode id, must not collide with existing mode ID's (e.g. avoid pre-defined mode id's)
	 * @param {function} ModeClass class that extends (and implements) OSDAnnotations.AnnotationState
	 */
	setCustomModeUsed(id, ModeClass) {
		if (this.Modes.hasOwnProperty(id)) {
			throw `The mode ${ModeClass} conflicts with another mode: ${this.Modes[id]._id}`;
		}
		if (!OSDAnnotations.AnnotationState.isPrototypeOf(ModeClass)) {
			throw `The mode ${ModeClass} does not inherit from OSDAnnotations.AnnotationState`;
		}
		this.Modes[id] = new ModeClass(this);
		this._registerModeShortcut(this.Modes[id]);
		// Let UI surfaces (e.g. the gui_annotations toolbar) pick up externally
		// registered modes generically, without hardcoding their ids.
		this.raiseEvent('custom-mode-added', { id, mode: this.Modes[id] });
	}

	/**
	 * Factory IDs that no longer exist, mapped to the factory that replaces
	 * them. Consulted on IMPORT boundaries only (annotation data, presets) so
	 * data written by an older xOpat still loads; the retired ID is never
	 * produced again on export.
	 *
	 * ruler -> line: the ruler was a Group[line, text]; its baked-in text made
	 * it hard to store and reconstruct, and `line` carries the same geometry
	 * now that the measurement label renders the length.
	 * @static
	 * @type {Object<string,string>}
	 */
	static retiredFactoryAliases = {
		"ruler": "line",
	};

	/**
	 * Resolve a possibly-retired factory ID to the one to use.
	 * @static
	 * @param {string} factoryID
	 * @return {string}
	 */
	static resolveFactoryID(factoryID) {
		return this.retiredFactoryAliases[factoryID] ?? factoryID;
	}

	/**
	 * Register Factory for an annotation object type
	 * @static
	 * @param {function} FactoryClass factory that extends AnnotationObjectFactory
	 * @param {boolean} atRuntime true if the factory is registered at runtime
	 */
	static registerAnnotationFactory(FactoryClass, atRuntime=true) {
		if (!OSDAnnotations.AnnotationObjectFactory.isPrototypeOf(FactoryClass)) {
			throw `The factory ${FactoryClass} does not inherit from OSDAnnotations.AnnotationObjectFactory`;
		}

		if (! this.instantiated()) {
			this.__registered = this.__registered ?? [];
			this.__registered.push(FactoryClass);
			return;
		} else if (this.__registered) {
			for (let f of this.__registered) {
				this._registerAnnotationFactory(f, atRuntime);
			}
			delete this.__registered;
		}
		this._registerAnnotationFactory(FactoryClass, atRuntime);
	}

	/******************* EXPORT, IMPORT **********************/

    /**
     * @fires OSDAnnotations.requestExport::save-annotations
     * @return {Promise<string>} returns message from the party that handled the event, or throws if no-one handled it
     */
    async requestExport() {
        let handled = undefined;
        await this.raiseEventAwaiting('save-annotations', {
            setHandled: (message) => {
                handled = message;
            },
            stopPropagation: () => {
                return handled;
            }
        });

        if (handled) {
            return handled;
        }

        throw new Error("Annotation save action was requested but nothing has handled the request.");
    }

    /**
     * The deployment-level default export format, i.e.
     * ENV.modules.annotations.convertors.format (merged over include.json).
     * Validated against the registered convertors: an unknown id is reported
     * once and downgraded to "native" rather than silently swallowed (it would
     * otherwise reach Convertor.get() and throw mid-export).
     *
     * Resolved lazily so convertor registration order cannot matter.
     * @type {string}
     */
    get defaultFormat() {
        if (!this._defaultFormat) {
            const configured = this._rawConfiguredFormat;
            const formats = OSDAnnotations.Convertor.formats;
            if (configured && !formats.includes(configured)) {
                console.warn(
                    `[annotations] Unknown export format '${configured}' configured in ` +
                    `convertors.format — falling back to 'native'. Valid formats: ${formats.join(', ')}`
                );
                this._defaultFormat = "native";
            } else {
                this._defaultFormat = configured || "native";
            }
            // Keep the IO args coherent with the validated value: the generic
            // IO pipeline exports/imports bundles using _ioArgs.format, and an
            // unvalidated id would throw inside Convertor.get() mid-export.
            // Only while nothing has deliberately overridden it since load.
            if (this._ioArgs.format === configured) {
                this._ioArgs.format = this._defaultFormat;
            }
        }
        return this._defaultFormat;
    }

    setIOOption(name, value) {
        // The documented convertor arguments (see include.json "convertors").
        if (!['imageCoordinatesOffset', 'format', 'serialize', 'filter'].includes(name)) {
            console.error('Invalid IO option %s set!', name);
            return;
        }
        if (name === 'format') {
            const formats = OSDAnnotations.Convertor.formats;
            if (!formats.includes(value)) {
                console.warn(
                    `[annotations] Refusing to set unknown export format '${value}'. ` +
                    `Valid formats: ${formats.join(', ')}`
                );
                return;
            }
        }
        this._ioArgs[name] = value;
    }

    getExportOptions() {
        return this._ioArgs;
    }

    /**
     * Set a value for one of a format's own options (those it declares in
     * `IOFormat.options`). Held per format for this session and merged into
     * every export/import that uses the format.
     * @param {string} format registered format id
     * @param {string} name option name
     * @param {*} value
     */
    setFormatOption(format, name, value) {
        if (!this._formatOptions) this._formatOptions = {};
        (this._formatOptions[format] || (this._formatOptions[format] = {}))[name] = value;
    }

    /**
     * The values set through {@link setFormatOption} for one format.
     * Declared defaults are applied by the registry, not here.
     * @param {string?} format
     * @return {object}
     */
    getFormatOptions(format) {
        return (format && this._formatOptions?.[format]) || {};
    }

    /**
     * File extension (with the leading dot) the given format is written with.
     * @param {string?} format default the module's format
     * @return {string}
     */
	getFormatSuffix(format=undefined) {
		const registered = IO_PIPELINE.formats.get(OSDAnnotations.Convertor.DOMAIN,
			format || this._ioArgs.format || this.defaultFormat);
		return registered?.extensions[0] || "";
	}

	/**
	 * Register properties that must survive EVERY serialization this module performs:
	 * bundle export, import normalization ({@link OSDAnnotations.FabricWrapper#_normalizeImportState})
	 * and history capture (`_captureImportState`). This is the contract external systems
	 * rely on to keep their linkage (server ids, ownership markers) attached to the
	 * annotation across a round trip — without it the property is silently dropped the
	 * first time the annotation is imported or undone.
	 *
	 * Idempotent.
	 * @param {...string} names properties to always keep
	 * @return {function(): void} disposer, unregisters the names again
	 */
	registerPersistedProperties(...names) {
		const added = [];
		for (const name of names) {
			if (typeof name !== "string" || !name || this._forcedProps.includes(name)) continue;
			this._forcedProps.push(name);
			added.push(name);
		}
		return () => {
			for (const name of added) {
				const i = this._forcedProps.indexOf(name);
				if (i >= 0) this._forcedProps.splice(i, 1);
			}
		};
	}

	/**
	 * Properties forced by external systems via {@link registerPersistedProperties}.
	 * @return {string[]} copy of the list
	 */
	get persistedProperties() {
		return this._forcedProps.slice();
	}

	/**
	 * Force the module to export additional properties used by external systems
	 * @param {string} value new property to always export
	 * @deprecated use {@link registerPersistedProperties} — it returns a disposer
	 */
	set forceExportsProp(value) {
		this.registerPersistedProperties(value);
	}

	/**
	 * Property whitelist for fabric export/serialization. Viewer-independent:
	 * derived from the static factory whitelist plus every registered object
	 * factory's exports() — module-owned data shared across all viewports, so
	 * no specific canvas/viewer is needed.
	 * @param {boolean} all copiedProperties (true) vs necessaryProperties (false)
	 * @return {string[]}
	 * @private
	 */
	_exportedProps(all = true) {
		const props = new Set(
			all ? OSDAnnotations.AnnotationObjectFactory.copiedProperties
				: OSDAnnotations.AnnotationObjectFactory.necessaryProperties
		);
		for (let fid in this.objectFactories) {
			const newProps = this.objectFactories[fid].exports();
			if (Array.isArray(newProps)) {
				for (let p of newProps) props.add(p);
			}
		}
		return Array.from(props);
	}

	/**
	 * Full property whitelist used when serializing for import/persistence:
	 * the export props, fabric structural keys, and properties forced by external
	 * systems ({@link registerPersistedProperties}).
	 * @return {string[]}
	 * @private
	 */
	_importSerializationProps() {
		// `layer`: a decoder that hands over live objects (DICOM SR) sets the
		// inbound layer descriptor on them, and it has to reach _loadObjects.
		return Array.from(new Set([...this._exportedProps(true), ...this._extraProps, ...this._forcedProps, "layer"]));
	}

	/**
	 * Serialize a single annotation to a plain, structured-clone-safe object.
	 * Viewer-independent (needs no canvas): a live fabric.Object is exported via
	 * toObject(whitelist); an already-plain payload (a partial update patch or a
	 * pre-serialized object) is deep-copied. Idempotent for both. Used by the
	 * CRUD resource serializer so the outbox / wire payload never carries a live
	 * fabric object (whose methods make IndexedDB structured clone throw).
	 * @param {fabric.Object|Object|Array} item
	 * @return {Object|Array} plain snapshot
	 */
	serializeAnnotation(item) {
		if (item instanceof fabric.Object) {
			let owner;
			if (item.canvas) {
				for (const instance of OSDAnnotations.FabricWrapper.instances()) {
					if (instance.canvas === item.canvas) { owner = instance; break; }
				}
			}
			const plain = this.externalizeLayer(item.toObject(this._importSerializationProps()), owner);
			// DEPRECATED dual-write on the CRUD wire, one release: a storage backend
			// written against the old record still finds a bare `layerID`. Files and
			// convertors (externalizeLayer alone) do not get it; inbound, `layer` wins.
			if (plain?.layer?.id !== undefined) plain.layerID = plain.layer.id;
			return plain;
		}
		return OpenSeadragon.extend(true, Array.isArray(item) ? [] : {}, item);
	}

	/**
	 * Layers have no IO resource of their own: a layer travels on the annotations
	 * it holds. In memory an annotation points at its layer with `layerID`; every
	 * record that LEAVES the module (bundle export, CRUD payload) carries the one
	 * property `layer: {id, name, position}` instead, so a destination that keeps
	 * the record keeps the layer. This is the outbound half of that swap, the
	 * inbound half is in `FabricWrapper._loadObjects`.
	 *
	 * @param {object} plain serialized annotation, modified in place
	 * @param {OSDAnnotations.FabricWrapper} [wrapper] owner of the layer; without it
	 *   only the id can be written
	 * @return {object} plain
	 */
	externalizeLayer(plain, wrapper = undefined) {
		if (!plain || typeof plain !== "object") return plain;
		const id = plain.layerID;
		delete plain.layerID;
		if (!this.layersEnabled || id === undefined || id === null || String(id) === "") {
			delete plain.layer;
		} else {
			plain.layer = wrapper?.describeLayer(id) || { id: String(id) };
		}
		return plain;
	}

	/**
	 * Read a layer descriptor that came from outside (a file, a sink, a peer) —
	 * only the known fields, each type-checked and bounded.
	 * @param {*} raw
	 * @return {{id: string, name?: string, position?: number, visible?: boolean}|undefined}
	 *   undefined when it does not identify a layer
	 */
	sanitizeLayerDescriptor(raw) {
		if (!raw || typeof raw !== "object") return undefined;
		if (typeof raw.id !== "string" && typeof raw.id !== "number") return undefined;
		const id = String(raw.id);
		if (!id || id.length > 128) return undefined;

		const result = { id };
		const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 200) : "";
		if (name) result.name = name;
		if (typeof raw.position === "number" && Number.isFinite(raw.position)) result.position = raw.position;
		if (typeof raw.visible === "boolean") result.visible = raw.visible;
		return result;
	}

	/******************* SETTERS, GETTERS **********************/

	/**
	 * Change the interactivity - enable or disable navigation in OpenSeadragon
	 * this is a change meant to be performed from the outside (correctly update pointer etc.)
	 * @event osd-interactivity-toggle
	 * @param {boolean} isOSDInteractive
	 * @param _raise @private
	 */
	setMouseOSDInteractive(isOSDInteractive, _raise=true) {
		if (this.mouseOSDInteractive === isOSDInteractive) return;

        for (let instance of OSDAnnotations.FabricWrapper.instances()) {
            instance.setMouseOSDInteractive(isOSDInteractive);
        }
        if (isOSDInteractive) this.getActiveFactory().finishIndirect();
		this.mouseOSDInteractive = isOSDInteractive;
		if (_raise) this.raiseEvent('osd-interactivity-toggle');
	}

	/**
	 * Check for OSD interactivity
	 * @return {boolean}
	 */
	isMouseOSDInteractive() {
		return this.mouseOSDInteractive;
	}

	/**
	 * Get object factory for given object type (stored in object.factoryID)
	 * @param {string} objectType the type is stored as a factoryID property
	 * @return {OSDAnnotations.AnnotationObjectFactory | undefined}
	 */
	getAnnotationObjectFactory(objectType) {
		if (this.objectFactories.hasOwnProperty(objectType))
			return this.objectFactories[objectType];
		return undefined;
	}

	/**
	 * The drawing tool: the factory a click creates an annotation with. It is
	 * independent of the active preset (class) - selecting a preset never changes
	 * it. Shared by both mouse buttons.
	 *
	 * Resolution: explicitly set factory -> the one cached from the last session
	 * -> the active preset's (deprecated) default factory -> polygon. Whatever is
	 * resolved first is latched, so the tool also stays put for a user who never
	 * picked a shape.
	 * @param {boolean} [isLeftClick=true] which button's preset supplies the default
	 * @return {OSDAnnotations.AnnotationObjectFactory}
	 */
	getActiveFactory(isLeftClick=true) {
		let factory = this._activeFactoryID && this.getAnnotationObjectFactory(this._activeFactoryID);
		if (factory) return factory;

		// Factories may register late; an id that does not resolve (yet) is not latched.
		factory = this.getAnnotationObjectFactory(this.cache.get('tool.factory'));
		if (!factory) {
			const preset = this.presets.getActivePreset(isLeftClick) || this.presets.getActivePreset(!isLeftClick);
			factory = preset?.objectFactory;
			// Nothing to derive from: answer polygon, but leave the latch open for a preset.
			if (!factory) return this.polygonFactory;
		}
		this._activeFactoryID = factory.factoryID;
		return factory;
	}

	/**
	 * Set the drawing tool, see getActiveFactory().
	 * @event active-factory-change
	 * @param {OSDAnnotations.AnnotationObjectFactory|string} factory instance or factoryID
	 * @return {boolean} false if the factory is not registered
	 */
	setActiveFactory(factory) {
		if (typeof factory === "string") factory = this.getAnnotationObjectFactory(factory);
		if (!factory) return false;
		if (this._activeFactoryID === factory.factoryID) return true;

		this._activeFactoryID = factory.factoryID;
		this.cache.set('tool.factory', factory.factoryID);
		this.raiseEvent('active-factory-change', {factory});
		return true;
	}

	/**
	 * Enable or disable interaction with this module,
	 * sets also AUTO mode
	 * @event enabled
	 * @param {boolean} on
	 */
    enableInteraction(on) {
        //return to the default state, always - and when disabling, do it BEFORE
        //the flag: setMode() refuses while disabledInteraction is set, so the
        //reset was a no-op and the previous mode (plus its toolbar highlight)
        //stayed live with interaction already gone.
        if (!on) this.setMode(this.Modes.AUTO);
        this.disabledInteraction = !on;
        this.raiseEvent('enabled', {isEnabled: on});
        if (on) this.setMode(this.Modes.AUTO);
    }

    enableAnnotations(on) {
        this.enableInteraction(on);
        for (let instance of OSDAnnotations.FabricWrapper.instances()) {
            instance.enableAnnotations(on);
            instance.removeHighlight();
        }
    }

    /**
     * Check whether object is full annotation (not a helper or doppelganger)
     * @param {fabric.Object} o
     * @return {boolean}
     */
    isAnnotation(o) {
        return o.hasOwnProperty("incrementId") && o.hasOwnProperty("sessionID");
    }

	/**
	 * Check whether auto, default mode, is on
	 * @return {boolean}
	 */
	isModeAuto() {
		return this.mode === this.Modes.AUTO;
	}

	/**
	 * Set mode by object
	 * @event mode-changed
	 * @param {OSDAnnotations.AnnotationState} mode
	 * @param {boolean} [force=false]
	 */
    setMode(mode, force=false) {
        if (this.disabledInteraction || mode === this.mode) return;

        if (this.mode === this.Modes.AUTO) {
            this._setModeFromAuto(mode);
        } else if (mode !== this.Modes.AUTO || force) {
            this._setModeToAuto(true);
            this._setModeFromAuto(mode);
        } else {
            this._setModeToAuto(false);
        }

        const enteringEditSelection = this.mode === this.Modes.EDIT_SELECTION;

        for (let instance of OSDAnnotations.FabricWrapper.instances()) {
            const keepActiveEditDoppelganger = enteringEditSelection &&
                (instance?.isEditing?.() || instance?.isOngoingEdit?.());

            if (keepActiveEditDoppelganger) {
                continue;
            }

            instance._doppelgangerClear();
        }
    }

	/**
	 * Set current mode by mode id
	 * @event mode-changed
	 * @param {string} id
	 * @param {boolean} [force=false]
	 */
	setModeById(id, force=false) {
		let _this = this;
		for (let mode in this.Modes) {
			if (!this.Modes.hasOwnProperty(mode)) continue;
			mode = this.Modes[mode];
			if (mode.getId() === id) {
				_this.setMode(mode, force);
				break;
			}
		}
	}

	/**
	 * Get a reference to currently active preset
	 * @param left true if left mouse button
	 * @return {OSDAnnotations.Preset|undefined}
	 */
	getPreset(left=true) {
		return left ? this.presets.left : this.presets.right;
	}

	/**
     * Set active preset for mouse button
     * @param {OSDAnnotations.Preset|undefined|boolean|number} preset
     *      either a boolean to control selection (true will try to set any preset
     *      and create one if not present, false will unset); or
     *      object OSDAnnotations.Preset to set, or preset ID to set;
     *        undefined behaves as if false was sent
     * @param {boolean} left true if left mouse button
     * @param {boolean} cached
     * @return {OSDAnnotations.Preset|undefined} original preset that has been replaced
     */
	setPreset(preset=undefined, left=true, cached=true) {
		if (typeof preset === "boolean" && preset) {
			for (let key in this.presets._presets) {
				if (this.presets.exists(key)) {
					preset = this.presets.get(key);
					break;
				}
			}
			if (typeof preset === "boolean") preset = this.presets.addPreset();
		}
		let original = this.presets.getActivePreset(left);
		this.presets.selectPreset(preset?.presetID || preset, left, cached);
		return original;
	}

	checkAnnotation(object, zoom, graphicZoom) {
		let preset;
		if (object.presetID) {
			preset = this.presets.get(object.presetID);
			if (!preset) {
				console.log("Object refers to an invalid preset: using default one.");
				preset = this.presets.left || this.presets.unknownPreset;
				object.presetID = preset.presetID;
			}
		} else {
			//todo maybe try to find a preset with the exact same color...
			preset = this.presets.left || this.presets.unknownPreset;
			object.presetID = preset.presetID;
		}
		const props = this.presets.getCommonProperties(preset);
		if (!isNaN(object.zoomAtCreation)) {
			props.zoomAtCreation = object.zoomAtCreation;
		}
		if (object.layerID !== undefined) {
			props.layerID = String(object.layerID);
		}

		let factory = object._factory();
		if (!factory) {
			factory = this.getAnnotationObjectFactory(object.type);
			if (!factory) {
				throw "TODO: solve factory deduction - accepts method on factory?";
			} else {
				object.factoryID = factory.factoryID;
			}
		}
		const conf = factory.configure(object, props);
		factory.renderAllControls(conf);

        object.internalID = object.internalID || this._generateInternalId();
        this.assignAnnotationIds([object]);
        object.zooming(graphicZoom, zoom);
	}

	/************************ Canvas object modification utilities *******************************/

    _generateInternalId() {
        const MULTIPLIER = 100;
        const now = Date.now();
        // Uniqueness is tracked here, not read off a canvas: ids are handed out to
        // every viewport from this one generator, and a canvas says nothing about
        // an id issued a moment ago for an object on another one.
        if (now === this._lastIdTime) {
            this._idCounter++;
        } else {
            this._idCounter = 0;
            this._lastIdTime = now;
        }

        return now * MULTIPLIER + this._idCounter;
    }

    assignAnnotationIds(objects) {
        if (!Array.isArray(objects)) objects = [objects];

        for (const object of objects) {
            if (!object || typeof object !== "object") continue;

            if (!Object.prototype.hasOwnProperty.call(object, "incrementId")
                || !Number.isFinite(Number(object.incrementId))) {
                object.incrementId = this._annotationAutoIncrement++;
            } else {
                this._annotationAutoIncrement = Math.max(
                    this._annotationAutoIncrement,
                    Number(object.incrementId) + 1
                );
            }

            if (!Object.prototype.hasOwnProperty.call(object, "label")
                || !Number.isFinite(Number(object.label))) {
                object.label = this._annotationLabelIncrement++;
            } else {
                this._annotationLabelIncrement = Math.max(
                    this._annotationLabelIncrement,
                    Number(object.label) + 1
                );
            }
        }
    }

    getDynamicHistoryDelegate() {
        // 1) let the active mode expose a delegate
        const modeDelegate = this.mode.getHistoryDelegate?.();
        if (modeDelegate && (modeDelegate.isActive?.() ?? true)) {
            return modeDelegate;
        }

        // 2) optional: viewer/fabric level edit session can expose one too
        const fabricDelegate = this.fabric?.getDynamicHistoryDelegate?.();
        if (fabricDelegate && (fabricDelegate.isActive?.() ?? true)) {
            return fabricDelegate;
        }

        return null;
    }

	/**
	 * Set annotation visual property to permanent value
	 * @param {string} propertyName one of OSDAnnotations.CommonAnnotationVisuals keys
	 * @param {any} propertyValue value for the property
	 */
	setAnnotationCommonVisualProperty(propertyName, propertyValue) {
        if (this.presets.setCommonVisualProp(propertyName, propertyValue)) {
            for (let instance of OSDAnnotations.FabricWrapper.instances()) {
                instance.module.presets.setCommonVisualProp(propertyName, propertyValue);
                instance.updateAnnotationVisuals();
            }
        }
	}

	/**
	 * Get annotations visual property
	 * @param {string} propertyName one of OSDAnnotations.CommonAnnotationVisuals keys
	 * @return {*}
	 */
	getAnnotationCommonVisualProperty(propertyName) {
		return this.presets.getCommonVisualProp(propertyName);
	}

	/**
	 * Check if comments were declared as enabled
	 * @returns {boolean}
	 */
    getCommentsEnabled() {
        // todo missing set
        return this.commentsEnabled;
    }

    /**
     * Whether the always-on measurement label overlay is active. When true, the
     * fabric render detour draws a small area/length pill on every visible
     * annotation (modules/fabricjs/openseadragon-fabricjs-overlay.js).
     *
     * This toggle controls the *metric text only*. The same pill also carries a
     * comment glyph for any annotation holding at least one live comment, and
     * that glyph is drawn regardless of this flag (a commented annotation is
     * always flagged) as long as {@link getCommentsEnabled} is true.
     *
     * Both are auto-suppressed per-frame when a viewer's visible-annotation
     * count exceeds `measurementLabelMaxCount`.
     * @returns {boolean}
     */
    getMeasurementLabelsVisible() {
        return this._measurementLabelsEnabled;
    }

    /**
     * Toggle the always-on measurement label overlay and repaint every viewer.
     * Global across the multi-viewport grid (mirrors `commentsEnabled`).
     * @param {boolean} visible
     */
    setMeasurementLabelsVisible(visible) {
        visible = !!visible;
        if (this._measurementLabelsEnabled === visible) return;
        this._measurementLabelsEnabled = visible;
        for (const instance of OSDAnnotations.FabricWrapper.instances()) {
            instance.canvas?.requestRenderAll?.();
        }
        this.raiseEvent('measurement-labels-visibility', { visible });
    }

    /**
     * What the label area shows for an annotation, and which rule answered.
     *
     * The label is a value slot: an integration may attach `object.displayValue`,
     * or a preset may name a meta key via `labelSource`, and either wins over the
     * geometry measurement — see
     * {@link OSDAnnotations.AnnotationObjectFactory#getLabelValue}. `source` is
     * `'value' | 'area' | 'length' | ''`, so a caller can choose an icon without
     * re-deriving where the text came from.
     *
     * @param {fabric.Object} object
     * @returns {{text: string, source: ('value'|'area'|'length'|'')}}
     */
    getAnnotationLabel(object) {
        const factory = this.getAnnotationObjectFactory(object?.factoryID);
        const resolved = factory?.getLabelValue?.(object);
        return resolved?.text ? resolved : { text: '', source: '' };
    }

    /**
     * Label text alone. Thin wrapper over {@link getAnnotationLabel}, kept as the
     * name the render paths use.
     * @param {fabric.Object} object
     * @returns {string}
     */
    getMeasurementLabel(object) {
        return this.getAnnotationLabel(object).text;
    }

    /**
     * Drop the cached label of an object so the next frame recomputes it.
     *
     * The overlay caches label text per object against a cheap token — geometry,
     * `displayValue` and `presetID` — because it runs on every frame for every
     * labelled object. Setting `displayValue` therefore needs nothing extra.
     *
     * Call this after changing an annotation's **meta** in a way the label reads,
     * i.e. when the preset's `labelSource` names the key you just wrote: meta is
     * an object, and hashing it per frame would cost more than the area math the
     * cache exists to avoid.
     *
     * @param {fabric.Object} object annotation whose label may have changed
     */
    invalidateAnnotationLabel(object) {
        // `__mLabel` is the overlay's cache slot; cleared rather than recomputed
        // so the work happens on the render thread that actually needs it.
        if (object) delete object.__mLabel;
    }

    /**
     * Pastel wash of an object's preset colour for its label chrome, delegated to
     * the object's factory. Consumed by the measurement label overlay so its
     * labels tint identically to the selected object's toolbar pill.
     * @param {fabric.Object} object
     * @param {number} [fillMix]
     * @param {number} [strokeMix]
     * @returns {{fill: string, stroke: string}}
     */
    getLabelTint(object, fillMix=undefined, strokeMix=undefined) {
        const factory = this.getAnnotationObjectFactory(object?.factoryID);
        return factory?.getLabelTint?.(object, fillMix, strokeMix)
            || { fill: 'white', stroke: 'black' };
    }

    /********************* ANNOTATION FILTERING **********************/

    /**
     * Returns the currently active annotation filters.
     * Each filter is normalized into a serializable plain object.
     * @returns {Array<object>}
     */
    getAnnotationFilters() {
        return OpenSeadragon.extend(true, [], this._annotationFilters || []);
    }

    /**
     * Replaces the active annotation filters and reapplies visibility on all viewers.
     * Supported filter types are:
     *  - `instanceId`: matches visible annotation increment id in `#number` form
     *  - `author`: matches annotation `author`
     *  - `presetName`: matches annotation `presetID`
     *  - `factoryType`: matches annotation `factoryID`
     *  - `boundingRect`: matches annotations fully contained in the given rectangle
     * @param {Array<object>} filters
     * @param {boolean} [_raise=true]
     * @returns {Array<object>}
     */
    setAnnotationFilters(filters = [], _raise = true) {
        const normalized = Array.isArray(filters)
            ? filters.map(filter => this._normalizeAnnotationFilter(filter)).filter(Boolean)
            : [];
        this._annotationFilters = normalized;
        this._applyAnnotationFiltersToAllViewers();

        if (_raise) {
            this.raiseEvent('annotation-filter-change', {
                filters: this.getAnnotationFilters()
            });
        }
        return this.getAnnotationFilters();
    }

    /**
     * Appends one annotation filter to the active filter set.
     * @param {object} filter
     * @param {boolean} [_raise=true]
     * @returns {Array<object>}
     */
    addAnnotationFilter(filter, _raise = true) {
        const next = this.getAnnotationFilters();
        const normalized = this._normalizeAnnotationFilter(filter);
        if (!normalized) return next;
        next.push(normalized);
        return this.setAnnotationFilters(next, _raise);
    }

    /**
     * Removes one active annotation filter by its normalized id.
     * @param {string} filterId
     * @param {boolean} [_raise=true]
     * @returns {Array<object>}
     */
    removeAnnotationFilter(filterId, _raise = true) {
        const next = this.getAnnotationFilters().filter(filter => filter?.id !== filterId);
        return this.setAnnotationFilters(next, _raise);
    }

    /**
     * Clears all active annotation filters.
     * @param {boolean} [_raise=true]
     * @returns {Array<object>}
     */
    clearAnnotationFilters(_raise = true) {
        return this.setAnnotationFilters([], _raise);
    }

    /**
     * Returns true when the given full annotation passes all active filters.
     * Helper annotations are always considered visible.
     * @param {fabric.Object} annotation
     * @returns {boolean}
     */
    annotationMatchesFilters(annotation) {
        if (!this.isAnnotation(annotation)) return true;

        const filters = this._annotationFilters || [];
        if (!filters.length) return true;

        return filters.every(filter => this._annotationMatchesFilter(annotation, filter));
    }

    /**
     * Returns true when the given full annotation is hidden by the active filter set.
     * @param {fabric.Object} annotation
     * @returns {boolean}
     */
    isAnnotationFilteredOut(annotation) {
        return this.isAnnotation(annotation) && !this.annotationMatchesFilters(annotation);
    }

    /********************* VISIBILITY GATES **********************/

    /**
     * Register an owner-scoped visibility gate.
     *
     * A gate answers "may this annotation be on screen right now?" for reasons
     * the annotations module cannot know — the owning feature's own state. It
     * is consulted on every visibility evaluation, next to the user's filters
     * and the layer switch, and any gate answering `false` hides the object.
     *
     * Why this rather than the caller setting `object.visible`: visibility is
     * *derived* here (`_applyAnnotationVisibilityState`), so a directly written
     * flag is silently overwritten by the next filter pass, layer toggle or
     * edit. A gate is the only way to state a persistent reason.
     *
     * Why not an annotation filter: filters are the **user's** declarative,
     * serializable selection and are shown as such in the UI. A feature hiding
     * its own records is not a user filter and must not appear in, or be
     * cleared by, that set.
     *
     * The gate must be cheap and side-effect free — it runs per object per
     * evaluation. Throwing is treated as "no opinion" so a broken gate cannot
     * blank the canvas.
     *
     * @param {string} ownerId registering element's id; re-registering replaces
     * @param {function(fabric.Object): boolean} predicate false ⇒ hide
     * @returns {function} dispose — unregisters and reapplies visibility
     */
    registerVisibilityGate(ownerId, predicate) {
        if (typeof predicate !== "function") return () => {};
        const id = String(ownerId ?? "");
        this._visibilityGates = this._visibilityGates || new Map();
        this._visibilityGates.set(id, predicate);
        this.reapplyVisibility();
        return () => {
            if (this._visibilityGates?.get(id) === predicate) {
                this._visibilityGates.delete(id);
                this.reapplyVisibility();
            }
        };
    }

    /**
     * Returns true when every registered gate allows this annotation on screen.
     * @param {fabric.Object} annotation
     * @returns {boolean}
     */
    annotationPassesVisibilityGates(annotation) {
        const gates = this._visibilityGates;
        if (!gates?.size || !this.isAnnotation(annotation)) return true;
        for (const [ownerId, gate] of gates) {
            try {
                if (gate(annotation) === false) return false;
            } catch (e) {
                console.warn(`[annotations] visibility gate of '${ownerId}' threw:`, e);
            }
        }
        return true;
    }

    /**
     * Re-evaluate annotation visibility on every viewer.
     *
     * The public entry point for a gate owner whose state changed. Shares the
     * filter pass, so the spatial index's filter version is bumped and
     * off-screen objects refresh lazily exactly as they do for a user filter.
     */
    reapplyVisibility() {
        this._applyAnnotationFiltersToAllViewers();
    }

    /********************* LOCK POLICY **********************/

    /**
     * Resolve what "locked" currently means for one annotation.
     *
     * Two flags feed it. `object.locked` is the **user's** lock, behind the padlock in
     * the annotation's toolbar: by default the annotation leaves the press path — it is
     * not hit-tested, so the user can draw straight over it, though a plain click still
     * selects it — every mutation is refused, and the user may release it again.
     * `object.readOnly` is a lock the user did not place and cannot lift (an analysis
     * job's output, a record another scope owns): it stays selectable, readable and
     * commentable but refuses every mutation.
     *
     * Integrations redefine the *meaning* rather than the flag — see
     * {@link registerLockPolicy}. Everything downstream reads this one descriptor
     * (hit-testing, selectability, editability, the IO guard, the padlock icon, the board
     * badge), so a policy moves all of them at once.
     *
     * Allocation-free while no policy is registered; a registered policy costs one object
     * spread per annotation per evaluation.
     *
     * @param {fabric.Object} object
     * @return {AnnotationLockState} `locked` — draw the padlock closed; `interactive` —
     *   may be hit-tested and selected on the canvas; `mutable` — `pre-update` /
     *   `pre-delete` may pass; `releasable` — this user may turn the lock off;
     *   `reason` / `code` — user-facing refusal message and IO refusal code
     */
    getAnnotationLockState(object) {
        const imposed = !!object?.readOnly, own = !!object?.locked;
        let state = imposed ? (own ? LOCK_BOTH : LOCK_READONLY) : (own ? LOCK_USER : LOCK_NONE);
        const policies = this._lockPolicies;
        if (!policies?.size) return state;
        for (const [ownerId, policy] of policies) {
            try {
                const patch = policy(object, state);
                if (patch && typeof patch === "object") state = Object.freeze({ ...state, ...patch });
            } catch (e) {
                console.warn(`[annotations] lock policy of '${ownerId}' threw:`, e);
            }
        }
        return state;
    }

    /**
     * Redefine what locking means, owner-scoped.
     *
     * The core answer is deliberately thin — the user's lock takes an annotation out of
     * the canvas's way, `readOnly` makes one immutable — because the real rule belongs to
     * whoever owns the data: who may lock, who may release, and whether a locked record
     * still answers the mouse are questions only an integration can settle.
     *
     * Why this rather than writing `evented` / `selectable` / `visible` directly: those
     * are *derived* in {@link OSDAnnotations.FabricWrapper#_applyAnnotationVisibilityState},
     * so a directly written flag is silently overwritten by the next filter pass, layer
     * toggle, zoom or edit. A policy is the only way to state a persistent rule — the same
     * reason {@link registerVisibilityGate} exists.
     *
     * `policy(object, stateSoFar)` returns a **partial** override, or nothing for "no
     * opinion"; policies compose in registration order, so a later one sees the earlier
     * one's answer. Throwing is treated as no opinion, so a broken policy cannot lock the
     * whole canvas. Must be cheap and side-effect free — it runs per annotation per
     * visibility evaluation.
     *
     * @example <caption>Job output stays clickable, but only its owner releases it</caption>
     * annotations.registerLockPolicy(this.id, (o, state) =>
     *     o.empaiaJobId ? { interactive: true, releasable: false } : undefined);
     *
     * @param {string} ownerId registering element's id; re-registering replaces
     * @param {function(fabric.Object, AnnotationLockState): (Object|undefined)} policy
     * @return {function(): void} dispose — unregisters and re-derives interactivity
     */
    registerLockPolicy(ownerId, policy) {
        if (typeof policy !== "function") return () => {};
        const id = String(ownerId ?? "");
        this._lockPolicies = this._lockPolicies || new Map();
        this._lockPolicies.set(id, policy);
        this.reapplyVisibility();
        return () => {
            if (this._lockPolicies?.get(id) === policy) {
                this._lockPolicies.delete(id);
                this.reapplyVisibility();
            }
        };
    }

    /********************* VISUAL POLICY **********************/

    /**
     * The common visuals one annotation renders with, after owner policies.
     *
     * Allocates the copy `updateRendering` is allowed to modify; a registered policy
     * adds one call per annotation per visual refresh.
     *
     * @param {fabric.Object} object
     * @return {OSDAnnotations.CommonAnnotationVisuals} own copy, safe to modify
     */
    resolveAnnotationVisuals(object) {
        const visuals = {...this.presets.commonAnnotationVisuals};
        const policies = this._visualPolicies;
        if (!policies?.size) return visuals;
        for (const [ownerId, policy] of policies) {
            try {
                Object.assign(visuals, policy(object, visuals));
            } catch (e) {
                console.warn(`[annotations] visual policy of '${ownerId}' threw:`, e);
            }
        }
        return visuals;
    }

    /**
     * Style annotations by a state only their owner knows, owner-scoped.
     *
     * Why this rather than writing `fill` / `stroke` on the object: those are *derived*
     * from the preset in {@link OSDAnnotations.FabricWrapper#updateSingleAnnotationVisuals},
     * so a directly written value is silently overwritten by the next selection change,
     * preset change, import or change of the common visuals. A policy is the only way to
     * state a persistent rule — the same reason {@link registerLockPolicy} exists.
     *
     * `policy(object, visualsSoFar)` returns a **partial** override of the common visuals
     * (`modeOutline`, `stroke`, `opacity`, `originalStrokeWidth`), or nothing for "no
     * opinion". `dashPattern` is an extra key: dash lengths in multiples of the stroke
     * width, so a pattern keeps its look at every zoom. Policies compose in registration
     * order; throwing is treated as no opinion. Must be cheap and side-effect free.
     * The result is not exported: the owner derives it again after an import.
     *
     * @example <caption>A region being processed is a dashed outline</caption>
     * annotations.registerVisualPolicy(this.id, o =>
     *     o.processing ? { modeOutline: true, opacity: 1, dashPattern: [4, 3] } : undefined);
     *
     * @param {string} ownerId registering element's id; re-registering replaces
     * @param {function(fabric.Object, OSDAnnotations.CommonAnnotationVisuals): (Object|undefined)} policy
     * @return {function(): void} dispose — unregisters and refreshes the visuals
     */
    registerVisualPolicy(ownerId, policy) {
        if (typeof policy !== "function") return () => {};
        const id = String(ownerId ?? "");
        this._visualPolicies = this._visualPolicies || new Map();
        this._visualPolicies.set(id, policy);
        this.reapplyVisuals();
        return () => {
            if (this._visualPolicies?.get(id) === policy) {
                this._visualPolicies.delete(id);
                this.reapplyVisuals();
            }
        };
    }

    /**
     * Refresh annotation visuals on every viewer. For a policy owner whose state changed
     * on many objects; for one object, call
     * {@link OSDAnnotations.FabricWrapper#updateSingleAnnotationVisuals}.
     */
    reapplyVisuals() {
        for (const instance of OSDAnnotations.FabricWrapper.instances()) instance.updateAnnotationVisuals();
    }

    /********************* PRIVACY **********************/

    /**
     * Declare that something in this deployment implements annotation privacy.
     *
     * `annotation.private` is a flag xOpat carries but cannot act on: hiding a record
     * from *other users* is a storage decision, and standalone xOpat has no other users
     * to hide it from. So the flag is inert — and therefore invisible — until an owner
     * registers here; without this, "mark as private" would be a toggle whose only
     * observable effect was that the annotation quietly vanished from exports, which is
     * worse than not offering it.
     *
     * Registering makes the private toggle appear in the annotation's context menu.
     * Enforcement stays with the registering integration. Export exclusion does NOT
     * depend on registration — see {@link getPrivacyExcludesExport}.
     *
     * @param {string} ownerId registering element's id; re-registering replaces
     * @return {function(): void} dispose
     */
    registerPrivacyProvider(ownerId) {
        const id = String(ownerId ?? "");
        this._privacyProviders = this._privacyProviders || new Map();
        const record = {};
        this._privacyProviders.set(id, record);
        return () => {
            if (this._privacyProviders?.get(id) === record) this._privacyProviders.delete(id);
        };
    }

    /**
     * Whether `annotation.private` means anything here, i.e. whether to offer the toggle.
     * @return {boolean}
     */
    isPrivacySupported() {
        return !!this._privacyProviders?.size;
    }

    /**
     * Whether private annotations must be left out of exports.
     *
     * Decided by the deployment alone, through the `exportPrivate` static meta
     * (default `true`: private annotations ARE exported). With `exportPrivate: false`
     * every annotation flagged `private` is withheld, whether or not a provider is
     * registered — provider presence never decides what leaves the viewer.
     * @return {boolean}
     */
    getPrivacyExcludesExport() {
        return !this._exportPrivateAnnotations;
    }

    /** Current point-snap settings (live; reflects cache-restored state). */
    getSnap() {
        return { enabled: !!this.snapEnabled, radiusPx: this.snapRadiusPx };
    }

    /**
     * Update point-snap settings; persists to cache so the choice survives
     * a reload. Partial updates allowed: `{ enabled }` or `{ radiusPx }` or both.
     */
    setSnap(opts = {}) {
        if (typeof opts.enabled === 'boolean') {
            this.snapEnabled = opts.enabled;
            this.cache?.set?.('snap.enabled', opts.enabled);
        }
        if (Number.isFinite(opts.radiusPx) && opts.radiusPx > 0) {
            this.snapRadiusPx = Math.min(64, Math.max(2, opts.radiusPx));
            this.cache?.set?.('snap.radiusPx', this.snapRadiusPx);
        }
    }

    /**
     * Returns currently available filter values discovered from existing full annotations.
     * The return object contains arrays for `instanceId`, `author`, `presetName`, and `factoryType`.
     * Each item contains `{ value, label }`.
     * @param {ViewerLikeItem} [viewerOrId]
     * @returns {{instanceId: Array<{value:string,label:string}>, author: Array<{value:string,label:string}>, presetName: Array<{value:string,label:string}>, factoryType: Array<{value:string,label:string}>}}
     */
    getAvailableAnnotationFilterValues(viewerOrId = undefined) {
        const instances = this._resolveFilterTargetInstances(viewerOrId);
        const values = {
            instanceId: [],
            author: [],
            presetName: [],
            factoryType: [],
        };
        const buckets = {
            instanceId: new Map(),
            author: new Map(),
            presetName: new Map(),
            factoryType: new Map(),
        };

        const add = (type, value, label) => {
            const normalizedValue = value === undefined || value === null ? '' : String(value);
            if (!normalizedValue) return;
            if (!buckets[type].has(normalizedValue)) {
                buckets[type].set(normalizedValue, {
                    value: normalizedValue,
                    label: label ?? normalizedValue
                });
            }
        };

        for (const instance of instances) {
            for (const object of instance.canvas?.getObjects?.() || []) {
                if (!instance.isAnnotation(object)) continue;

                const instanceValue = object.incrementId !== undefined ? `#${object.incrementId}` : '';
                add(
                    'instanceId',
                    instanceValue,
                    `${this.getAnnotationFilterDisplayName(object)} · ${instanceValue}`.trim()
                );
                add('author', object.author, object.author || 'Unknown');

                const preset = object.presetID ? this.presets.get(object.presetID) : null;
                add(
                    'presetName',
                    object.presetID,
                    preset?.meta?.category?.value || preset?.presetID || object.presetID
                );

                const factory = this.getAnnotationObjectFactory(object.factoryID);
                add(
                    'factoryType',
                    object.factoryID,
                    factory?.title?.() || object.factoryID
                );
            }
        }

        for (const key of Object.keys(values)) {
            values[key] = [...buckets[key].values()].sort((a, b) => String(a.label).localeCompare(String(b.label)));
        }
        return values;
    }

    /**
     * Returns a user-facing label for one active annotation filter.
     * @param {object} filter
     * @returns {{id:string,text:string}|null}
     */
    describeAnnotationFilter(filter) {
        const normalized = this._normalizeAnnotationFilter(filter);
        if (!normalized) return null;

        const available = this.getAvailableAnnotationFilterValues();
        const labels = normalized.values?.map(value => {
            const candidate = available[normalized.type]?.find(item => item.value === value);
            return candidate?.label || value;
        }) || [];

        switch (normalized.type) {
            case 'instanceId':
                return { id: normalized.id, text: `ID: ${labels.join(', ')}` };
            case 'author':
                return { id: normalized.id, text: `Author: ${labels.join(', ')}` };
            case 'presetName':
                return { id: normalized.id, text: `Preset: ${labels.join(', ')}` };
            case 'factoryType':
                return { id: normalized.id, text: `Type: ${labels.join(', ')}` };
            case 'boundingRect':
                return {
                    id: normalized.id,
                    text: `Rect: ${normalized.rect.x}, ${normalized.rect.y}, ${normalized.rect.width}, ${normalized.rect.height}`
                };
            default:
                return { id: normalized.id, text: normalized.id };
        }
    }

	/********************* AUTHOR CONFIGURATION **********************/

    /**
     * Resolves filter target viewer wrappers.
     * @param {ViewerLikeItem} [viewerOrId]
     * @returns {OSDAnnotations.FabricWrapper[]}
     * @private
     */
    _resolveFilterTargetInstances(viewerOrId = undefined) {
        if (!viewerOrId) {
            return OSDAnnotations.FabricWrapper.instances?.() || [];
        }

        const instance = OSDAnnotations.FabricWrapper.instance(viewerOrId);
        return instance ? [instance] : [];
    }

    /**
     * Normalizes a raw annotation filter description.
     * @param {object} filter
     * @returns {object|null}
     * @private
     */
    _normalizeAnnotationFilter(filter) {
        if (!filter || typeof filter !== 'object') return null;

        const type = String(filter.type || '').trim();
        if (!['instanceId', 'author', 'presetName', 'factoryType', 'boundingRect'].includes(type)) {
            return null;
        }

        if (type === 'boundingRect') {
            const rect = filter.rect || filter.value || {};
            const x = Number(rect.x);
            const y = Number(rect.y);
            const width = Number(rect.width);
            const height = Number(rect.height);
            if (![x, y, width, height].every(Number.isFinite) || width < 0 || height < 0) {
                return null;
            }
            return {
                id: String(filter.id || `${type}:${x}:${y}:${width}:${height}`),
                type,
                rect: { x, y, width, height }
            };
        }

        const values = Array.isArray(filter.values) ? filter.values : [filter.value];
        const normalizedValues = values
            .map(value => value === undefined || value === null ? '' : String(value).trim())
            .filter(Boolean);

        if (!normalizedValues.length) return null;

        return {
            id: String(filter.id || `${type}:${normalizedValues.join('|')}`),
            type,
            values: [...new Set(normalizedValues)]
        };
    }

    /**
     * Tests one annotation against one normalized filter.
     * @param {fabric.Object} annotation
     * @param {object} filter
     * @returns {boolean}
     * @private
     */
    _annotationMatchesFilter(annotation, filter) {
        if (!filter) return true;

        switch (filter.type) {
            case 'instanceId':
                return filter.values.includes(annotation.incrementId !== undefined ? `#${annotation.incrementId}` : '');
            case 'author':
                return filter.values.includes(String(annotation.author || ''));
            case 'presetName':
                return filter.values.includes(String(annotation.presetID || ''));
            case 'factoryType':
                return filter.values.includes(String(annotation.factoryID || ''));
            case 'boundingRect': {
                const bbox = this._getAnnotationFilterRect(annotation);
                if (!bbox) return false;
                return bbox.x >= filter.rect.x &&
                    bbox.y >= filter.rect.y &&
                    bbox.x + bbox.width <= filter.rect.x + filter.rect.width &&
                    bbox.y + bbox.height <= filter.rect.y + filter.rect.height;
            }
            default:
                return true;
        }
    }

    /**
     * Resolves a bounding rectangle for filtering purposes.
     * @param {fabric.Object} annotation
     * @returns {{x:number,y:number,width:number,height:number}|null}
     * @private
     */
    _getAnnotationFilterRect(annotation) {
        if (!annotation) return null;
        try {
            const factory = this.getAnnotationObjectFactory(annotation.factoryID);
            if (factory?.getObjectFocusZone) {
                const zone = factory.getObjectFocusZone(annotation);
                if (zone) {
                    return {
                        x: Number(zone.left ?? zone.x ?? 0),
                        y: Number(zone.top ?? zone.y ?? 0),
                        width: Number(zone.width ?? 0),
                        height: Number(zone.height ?? 0)
                    };
                }
            }

            const rect = annotation.getBoundingRect?.(true, true);
            if (!rect) return null;
            return {
                x: Number(rect.left ?? rect.x ?? 0),
                y: Number(rect.top ?? rect.y ?? 0),
                width: Number(rect.width ?? 0),
                height: Number(rect.height ?? 0)
            };
        } catch (error) {
            console.warn('Failed to resolve annotation bounding rect for filtering.', error);
            return null;
        }
    }

    /**
     * Reapplies the active filter set to every viewer-local annotation canvas.
     * @private
     */
    _applyAnnotationFiltersToAllViewers() {
        for (const instance of this._resolveFilterTargetInstances()) {
            instance.reapplyAnnotationFilters?.(false);
        }
    }

    /**
     * Returns the annotation display name as seen in annotation lists.
     * @param {fabric.Object} annotation
     * @returns {string}
     */
    getAnnotationFilterDisplayName(annotation) {
        if (!annotation) return 'Annotation';

        const preset = annotation.presetID ? this.presets.get(annotation.presetID) : null;
        const category = preset?.meta?.category?.value;
        const factory = this.getAnnotationObjectFactory(annotation.factoryID);
        const fallback = factory?.getDescription?.(annotation)
            || factory?.title?.()
            || 'Annotation';
        const label = annotation.label !== undefined && annotation.label !== null
            ? String(annotation.label)
            : '';
        return `${category || fallback} ${label}`.trim();
    }

	/**
	 * Set a callback to get author ID in form matching XOpatUser.id
	 * @param {(fabricjs.Object) => string | null} callback Function used to return expected author ID, or null to skip computation for this user.
	 */
	setAuthorGetter(callback) {
		this.mapAuthorCallback = callback;
	}

    /**
     * Change the interactivity - enable or disable navigation in OpenSeadragon
     * does not fire events, does not update anything, meant to be called from AnnotationState
     * or internally.
     * @package-private
     * @param {boolean} tracking
     */
    setOSDTracking(tracking) {
        for (let instance of OSDAnnotations.FabricWrapper.instances()) {
            instance.setOSDTracking(tracking);
        }
    }

	/**
	 * Get all authors configuration from cache
	 * @return {Record<string, AuthorConfig>} authors configuration object
	 */
	getAuthorsConfig() {
		try {
			const stored = this.cache.get('authors-config');
			return stored ? JSON.parse(stored) : {};
		} catch (e) {
			console.warn('Failed to parse authors config:', e);
			return {};
		}
	}

	/**
	 * Set all authors configuration to cache
	 * @param {Record<string, AuthorConfig>} authorsConfig authors configuration object
	 */
	setAuthorsConfig(authorsConfig) {
		this.cache.set('authors-config', JSON.stringify(authorsConfig));
	}

	/**
	 * Generate a truly random hex color
	 * @return {string} random hex color
	 */
	generateRandomColor() {
		return '#' + Math.floor(Math.random() * 16777215).toString(16).padStart(6, '0');
	}

	/**
	 * Get author configuration with defaults
	 * @param {string} authorId author identifier
	 * @return {AuthorConfig} author configuration
	 */
	getAuthorConfig(authorId) {
		const authorsConfig = this.getAuthorsConfig();
		let config = authorsConfig[authorId];

		if (!config) {
			config = {
				shown: true,
				borderColor: this.generateRandomColor(),
				borderDashing: 10,
				ignoreCustomStyling: false
			};
			// Save the new config immediately to prevent regeneration
			this.setAuthorConfig(authorId, config);
		}

		return {
			shown: true,
			borderColor: this.generateRandomColor(),
			borderDashing: 10,
			ignoreCustomStyling: false,
			...config
		};
	}

	/**
	 * Set author configuration
	 * @param {string} authorId author identifier
	 * @param {Partial<AuthorConfig>} config configuration to merge
	 */
	setAuthorConfig(authorId, config) {
		const authorsConfig = this.getAuthorsConfig();
		const currentConfig = authorsConfig[authorId] || {};
		authorsConfig[authorId] = {...currentConfig, ...config};
		this.setAuthorsConfig(authorsConfig);
	}

	/**
	 * Toggle author shown/hidden state
	 * @param {string} authorId author identifier
	 */
	toggleAuthorShown(authorId) {
		const config = this.getAuthorConfig(authorId);
		config.shown = !config.shown;
		this.setAuthorConfig(authorId, config);
	}

	/**
	 * Update author border color
	 * @param {string} authorId author identifier
	 * @param {string} color hex color string
	 */
	updateAuthorBorderColor(authorId, color) {
		this.setAuthorConfig(authorId, { borderColor: color });
	}

	/**
	 * Update author border dashing
	 * @param {string} authorId author identifier
	 * @param {number|string} dashing dashing value (1-50)
	 */
	updateAuthorBorderDashing(authorId, dashing) {
		this.setAuthorConfig(authorId, { borderDashing: Math.max(1, Math.min(50, parseInt(dashing) || 10)) });
	}

	/**
	 * Update author ignore custom styling setting
	 * @param {string} authorId author identifier
	 * @param {boolean} ignoreCustomStyling whether to ignore custom styling
	 */
	updateAuthorIgnoreCustomStyling(authorId, ignoreCustomStyling) {
		this.setAuthorConfig(authorId, { ignoreCustomStyling: !!ignoreCustomStyling });
	}

	_init() {
		//Consider http://fabricjs.com/custom-control-render
		// can maybe attach 'edit' button controls to object...
		// note the board would have to reflect the UI state when opening

		const _this = this;
        this._ioArgs = this.getStaticMeta("convertors") || {};
        // Normalize imageCoordinatesOffset to the documented {x, y} shape.
        // include.json ships it as a [x, y] array which the convertors read as
        // `offset.x` / `offset.y` — undefined on an array, producing NaN
        // coordinates in every exported feature. Normalize here so every
        // downstream consumer sees the contract shape.
        const rawOffset = this._ioArgs.imageCoordinatesOffset;
        if (Array.isArray(rawOffset)) {
            this._ioArgs.imageCoordinatesOffset = {
                x: Number.isFinite(rawOffset[0]) ? rawOffset[0] : 0,
                y: Number.isFinite(rawOffset[1]) ? rawOffset[1] : 0,
            };
        } else if (rawOffset && (!Number.isFinite(rawOffset.x) || !Number.isFinite(rawOffset.y))) {
            // Object shape but with non-numeric components — drop it rather
            // than letting NaN propagate.
            delete this._ioArgs.imageCoordinatesOffset;
        }
        // NOTE: the default format is NOT validated here. Convertors register
        // during script evaluation of convert/*.js, and some are contributed by
        // plugins (plugins/dicom) after this constructor runs. Validation is
        // deferred to the `defaultFormat` getter; keep the raw configured value
        // so the getter can tell "nobody overrode this yet" apart from a real
        // runtime choice made through setIOOption().
        this._rawConfiguredFormat = this._ioArgs.format;

		/**
		 * Attach factory getter to each object
		 */
		fabric.Object.prototype._factory = function () {
			const factory = _this.getAnnotationObjectFactory(this.factoryID);
			if (factory) this._factory = () => factory;
			else if (!this.factoryID && !this.isHelperAnnotation && !this.isHighlight) {
				console.warn("Object", this.type, "has no associated factory for: ",  this.factoryID);
				//maybe provide general implementation that can do nearly nothing
			}
			return factory;
		};
		fabric.Object.prototype.zooming = function(zoom, _realZoom) {
			if (this.isHighlight) {
                // Fine dashed selection cue: thin stroke with a gap wider than
                // the dash so the marks read as discrete dashes, not fat pills.
                const w = (this.originalStrokeWidth / zoom) * 2.5;
                this.set({
                    strokeWidth: w,
                    strokeDashArray: [w * 2, w * 3]
                });
				return;
            }
			if (this.isHelperAnnotation) return;
			this._factory()?.onZoom(this, zoom, _realZoom);
			if (this.dashPattern) this.applyDashPattern(this.dashPattern);
		}
		/**
		 * Dash the stroke in multiples of its width, see `registerVisualPolicy`.
		 * @param {number[]} [pattern] nothing removes the dash
		 */
		fabric.Object.prototype.applyDashPattern = function(pattern) {
			this.dashPattern = pattern;
			this.set("strokeDashArray", pattern ? pattern.map(length => length * this.strokeWidth) : null);
		}

		// fabric's stock calcOCoords composes a [1/vpt[0],0,0,1/vpt[3],0,0]
		// "inverse scale" matrix that only inverts vpt's scale correctly when
		// vpt has no rotation. OSD's viewport rotation gives vpt non-zero
		// off-diagonal terms, so the inverse is wrong and control positions
		// either orbit (small angle) or blow up (near 90°). calcLineCoords
		// sidesteps this: it transforms aCoords by the full vpt and gives us
		// the OBB in screen coords, rotation-correct by construction.
		const lineCoordsFallback = function (ctrl, dim, finalMatrix) {
			return fabric.util.transformPoint({
				x: ctrl.x * dim.x + ctrl.offsetX,
				y: ctrl.y * dim.y + ctrl.offsetY,
			}, finalMatrix);
		};
		const obbPositionHandler = (cornerKey) => function (dim, finalMatrix, fabricObject) {
			if (!fabricObject?.canvas?.__spatialIndex) {
				return lineCoordsFallback(this, dim, finalMatrix);
			}
			const c = fabricObject.calcLineCoords();
			switch (cornerKey) {
				case 'tl': return new fabric.Point(c.tl.x, c.tl.y);
				case 'tr': return new fabric.Point(c.tr.x, c.tr.y);
				case 'br': return new fabric.Point(c.br.x, c.br.y);
				case 'bl': return new fabric.Point(c.bl.x, c.bl.y);
				case 'mt': return new fabric.Point((c.tl.x + c.tr.x) / 2, (c.tl.y + c.tr.y) / 2);
				case 'mr': return new fabric.Point((c.tr.x + c.br.x) / 2, (c.tr.y + c.br.y) / 2);
				case 'mb': return new fabric.Point((c.br.x + c.bl.x) / 2, (c.br.y + c.bl.y) / 2);
				case 'ml': return new fabric.Point((c.bl.x + c.tl.x) / 2, (c.bl.y + c.tl.y) / 2);
				default:   return lineCoordsFallback(this, dim, finalMatrix);
			}
		};
		const protoControls = fabric.Object.prototype.controls;
		if (protoControls) {
			for (const key of ['tl','tr','br','bl','mt','mr','mb','ml']) {
				if (protoControls[key]) protoControls[key].positionHandler = obbPositionHandler(key);
			}
			if (protoControls.mtr) {
				protoControls.mtr.positionHandler = function (dim, finalMatrix, fabricObject) {
					if (!fabricObject?.canvas?.__spatialIndex) {
						return lineCoordsFallback(this, dim, finalMatrix);
					}
					const c = fabricObject.calcLineCoords();
					const midTopX = (c.tl.x + c.tr.x) / 2;
					const midTopY = (c.tl.y + c.tr.y) / 2;
					const cx = (c.tl.x + c.br.x) / 2;
					const cy = (c.tl.y + c.br.y) / 2;
					const dx = midTopX - cx;
					const dy = midTopY - cy;
					const len = Math.hypot(dx, dy) || 1;
					return new fabric.Point(midTopX + (dx / len) * 40, midTopY + (dy / len) * 40);
				};
			}
		}

		const __renderStroke = fabric.Object.prototype._renderStroke;
		fabric.Object.prototype._renderStroke = function(ctx) {
			if (!_this.strokeStyling) {
				return __renderStroke.call(this, ctx);
			}
			const oDash = this.strokeDashArray;
			const oColor = this.stroke;
			const oWidth = this.strokeWidth;

            if (this.id && _this.user && _this.user.id !== this.author) {
                const author = _this.mapAuthorCallback?.(this);
                if (author && author !== _this.user.id) {
                    const authorConfig = _this.getAuthorConfig(author);
                    if (!authorConfig.ignoreCustomStyling) {
                        this.strokeDashArray = [
                            authorConfig.borderDashing * 10,
                            Math.min(authorConfig.borderDashing * 5, 200)
                        ];
                        this.stroke = authorConfig.borderColor;
                        this.strokeWidth = Math.max(this.strokeWidth, 3);
                    }
                }
            }

			try {
				return __renderStroke.call(this, ctx);
			} finally {
				this.strokeDashArray = oDash;
				this.stroke = oColor;
				this.strokeWidth = oWidth;
			}
		};

		this.Modes = {
			AUTO: new OSDAnnotations.AnnotationState(this, "", "", ""),
		};
		this.mode = this.Modes.AUTO;
		this.loadLocale().catch(() =>
			// Language file missing (only `en` is shipped) — register the
			// English bundle so i18next's fallbackLng resolves our keys.
			this.loadLocale('en').catch(e => console.warn("[annotations] locale load failed:", e)));
		this.disabledInteraction = false;
		this.objectFactories = {};
		// Fabric structural keys needed by toObject() (group children live under
		// "objects"). NOT the same thing as properties an external system forces
		// — those go to _forcedProps, which additionally survives the import trim.
		this._extraProps = ["objects"];
		this._forcedProps = [];
		this._wasModeFiredByKey = false;
		this._idCounter = 0;
        this._annotationAutoIncrement = 0;
        this._annotationLabelIncrement = 0;
        this._annotationFilters = [];
		this._exportPrivateAnnotations = this.getStaticMeta("exportPrivate", true) !== false;
		this._provideDefaultPresets = this.getStaticMeta("provideDefaultPresets", true);
		/**
		 * Whether annotation layers exist in this deployment (static meta `layers`).
		 * Off: no layer is created, no record carries `layer`, no `layer-change`
		 * patch is sent — for a destination with nowhere to keep layers.
		 * @member {boolean}
		 * @readonly
		 */
		this.layersEnabled = this.getStaticMeta("layers", true) !== false;
        this.cursor = {
			mouseTime: Infinity, //OSD handler click timer
			isDown: false,  //FABRIC handler click down recognition
			rightClickHandled: false, //last right-release consumed by a mode → suppress context menu
		};
		this.strokeStyling = false;

		/**
		 * Preset Manager reference
		 * @member {OSDAnnotations.PresetManager}
		 */
		this.presets = new OSDAnnotations.PresetManager("presets", this);
		// Annotations read color/label from their preset at render time; a preset
		// edit must bump the visuals version, or objects keep the old look until
		// something (e.g. selection) re-renders them one by one.
		const refreshPresetVisuals = () => this.reapplyVisuals();
		this.addHandler('preset-update', refreshPresetVisuals);
		this.addHandler('preset-meta-add', refreshPresetVisuals);
		this.addHandler('preset-meta-remove', refreshPresetVisuals);

		/**
		 * FreeFormTool reference
		 * @member {OSDAnnotations.FreeFormTool}
		 */
		this.freeFormTool = new OSDAnnotations.FreeFormTool("freeFormTool", this);

		//after properties initialize
		OSDAnnotations.registerAnnotationFactory(OSDAnnotations.Group, false);
		OSDAnnotations.registerAnnotationFactory(OSDAnnotations.Polyline, false);
		OSDAnnotations.registerAnnotationFactory(OSDAnnotations.Line, false);
		OSDAnnotations.registerAnnotationFactory(OSDAnnotations.Point, false);
		OSDAnnotations.registerAnnotationFactory(OSDAnnotations.Text, false);
		// OSDAnnotations.registerAnnotationFactory(OSDAnnotations.Image, false);

		OSDAnnotations.registerAnnotationFactory(OSDAnnotations.Rect, false);
		OSDAnnotations.registerAnnotationFactory(OSDAnnotations.Ellipse, false);
		OSDAnnotations.registerAnnotationFactory(OSDAnnotations.Angle, false);
		OSDAnnotations.registerAnnotationFactory(OSDAnnotations.Arrow, false);
		OSDAnnotations.registerAnnotationFactory(OSDAnnotations.Polygon, false);
		OSDAnnotations.registerAnnotationFactory(OSDAnnotations.Multipolygon, false);

		/**
		 * Polygon factory, the factory required within the module
		 * @type {OSDAnnotations.AnnotationObjectFactory}
		 */
		this.polygonFactory = this._requireAnnotationObjectPresence("polygon");
		/**
		 * Multipolygon factory, the factory required within the module
		 * @type {OSDAnnotations.AnnotationObjectFactory}
		 */
		this.multiPolygonFactory = this._requireAnnotationObjectPresence("multipolygon");
		this.setMouseOSDInteractive(true, false);

        //Window switch alt+tab makes the mode stuck
        window.addEventListener("focus", e => {
            if (this._wasModeFiredByKey) {
                this.setMode(this.Modes.AUTO);
            }
        }, false);
        VIEWER_MANAGER.addHandler('key-down', e => this._keyDownHandler(e));
        VIEWER_MANAGER.addHandler('key-up', e => this._keyUpHandler(e));
        // window.addEventListener("blur", e => _this.setMode(_this.Modes.AUTO), false);

        // Note: the canvas right-click menu is built by the plugin's
        // per-viewer provider in plugins/annotations/methods/viewerMenu.mjs.
        // The "Send to back" entry there calls fabric.Canvas#sendToBack
        // directly — purely visual, no module-level z-order API.

        // Note: the corner controls (tl/tr/bl/br/mt/mb/ml/mr) and rotation
        // handle (mtr) on `fabric.Object.prototype.controls` keep fabric's
        // default OBB-based positionHandlers. The handles follow the
        // ROTATED bounding box of the annotation (the object's own bbox,
        // not the screen-axis-aligned one) — which is what the user wants:
        // handles attached to the corners of the visibly tilted shape.
        // A previous round tried AABB anchoring, but that made the corner
        // hit-boxes overlap the OBB body and stole click events from the
        // drag/move gesture.
    }

    /**
     * Register a mode's key binding in the central keymap
     * (APPLICATION_CONTEXT.shortcuts) so it is conflict-checked and
     * user-remappable in the Keymap panel. Binding-only registration:
     * dispatch stays in this module's key handlers, which consult
     * mode.accepts()/rejects() — their base implementations delegate back to
     * the manager, so user remaps apply automatically.
     * @param {OSDAnnotations.AnnotationState} mode
     * @private
     */
    _registerModeShortcut(mode) {
        const combo = mode?.defaultKeyCombo;
        const shortcuts = window.APPLICATION_CONTEXT?.shortcuts;
        if (!combo || !shortcuts) return;
        shortcuts.register({
            id: mode.keymapShortcutId,
            titleKey: `annotations:keymap.mode.${mode.getId()}`,
            categoryPath: ["keymap.cat.annotations", "keymap.cat.annotationModes"],
            defaultCombos: [combo],
            owner: this.id,
            // AUTO is press-to-activate; every other mode is hold-to-activate
            // (key release returns to AUTO via the mode's rejects()).
            type: mode.getId() === "auto" ? "press" : "hold",
            scope: { requiresCanvasFocus: true },
        });
    }

    _keyDownHandler(e) {
        if (this._isEditableKeyTarget(e)) return;
        // switching mode only when no mode AUTO and mouse is up
        if (this.cursor.isDown || this.disabledInteraction || !e.focusCanvas) return;

        let modeFromCode = this._getModeByKeyEvent(e);
        if (modeFromCode) {
            this._wasModeFiredByKey = true;
            this.setMode(modeFromCode);
            e.preventDefault();
        }
    }

    _getModeByKeyEvent(e) {
        const modes = this.Modes;
        for (let key in modes) {
            if (modes.hasOwnProperty(key)) {
                let mode = modes[key];
                if (mode.accepts(e)) return mode;
            }
        }
        return undefined;
    }

    /**
     * Whether a key event lands on something the user is typing into, in which
     * case no annotation key may fire. `src/classes/app/shortcut-manager.ts`
     * (`isEditableTarget`) is the source of truth for this rule; it cannot be
     * imported across the module boundary (AGENTS §1), so it is mirrored here.
     *
     * This guard carries real weight: Delete/Backspace no longer require canvas
     * focus, and `e.focusCanvas` used to double as a typing check of its own
     * (it goes null whenever an editable element is focused, see loader.ts
     * getIsViewerFocused). Without widening the test, Backspace in a chat box
     * would delete the selected annotation.
     * @param {KeyboardEvent} e
     * @return {boolean}
     */
    _isEditableKeyTarget(e) {
        const el = e?.target instanceof HTMLElement ? e.target : document.activeElement;
        if (!el) return false;
        return el instanceof HTMLInputElement
            || el instanceof HTMLTextAreaElement
            || el instanceof HTMLSelectElement
            || el.isContentEditable === true;
    }

    _keyUpHandler(e) {
        if (this.disabledInteraction || this._isEditableKeyTarget(e)) return;

        if (!e.ctrlKey && !e.altKey) {
            // Delete acts on the annotation SELECTION, which is app state, not a
            // region of the screen — the annotation board drives the very same
            // selection. Requiring canvas hover (e.focusCanvas) meant the key
            // silently died the moment the pointer moved onto any panel. The
            // editable-target guard above is now the only gate.
            if (e.key === "Delete" || e.key === "Backspace") {
                // Warn only when the pointer is on a canvas. Off-canvas the key
                // is speculative — the user may be aiming it elsewhere — so a
                // "nothing selected" toast on every stray Delete would be noise.
                this.mode.discard(!!e.focusCanvas);
                return;
            }
            // Escape stays canvas-scoped on purpose: it also resets the drawing
            // mode, so firing it app-wide would drop the user out of their tool
            // every time they dismissed an unrelated modal.
            if (e.focusCanvas && e.key === "Escape") {
                for (let instance of OSDAnnotations.FabricWrapper.instances()) {
                    instance.clearAnnotationSelection(true);
                }
                this.mode.discard(false);
                this.setMode(this.Modes.AUTO);
                return;
            }
        }

        if (this.mode.rejects(e)) {
            this.setMode(this.Modes.AUTO);
            e.preventDefault();
        }
    }

    _requireAnnotationObjectPresence(type) {
        //When object type presence is a must
        if (this.objectFactories.hasOwnProperty(type)) {
            //create tool-shaped object
            return this.objectFactories[type];
        }
        console.warn("See list of factories available: missing", type, this.objectFactories);
        throw `No ${type} object factory registered. Annotations must contain at least a polygon implementation 
in order to work. Did you maybe named the ${type} factory implementation differently other than '${type}'?`;
	}

    /**
     * Enable or disable per author styling
     * @param {boolean} enable
     */
    toggleStrokeStyling(enable) {
        this.strokeStyling = enable;
        this.raiseEvent('author-annotation-styling-toggle', {enable});
    }

	static _registerAnnotationFactory(FactoryClass, atRuntime) {
		let _this = this.instance();
		let factory = new FactoryClass(_this, _this.presets);
		const existing = _this.objectFactories[factory.factoryID];
		if (existing) {
			// Idempotent: the same factory implementation re-registering (e.g. a second `_init`
			// on a re-instantiated per-viewer singleton) is a no-op, not a fatal conflict. Only a
			// DIFFERENT class claiming an already-taken id is a real collision worth throwing on.
			if (existing.constructor === FactoryClass) return;
			throw `The factory ${FactoryClass} conflicts with another factory: ${factory.factoryID}`;
		}
		_this.objectFactories[factory.factoryID] = factory;
		if (atRuntime) _this.raiseEvent('factory-registered', {factory: factory});
	}

	_setModeFromAuto(mode) {
		UTILITIES.setIsCanvasFocused(true);
		if (mode.setFromAuto()) {
			this.mode = mode;
			this.raiseEvent('mode-changed', {mode: this.mode});
			return true;
		}

		// The mode refused to activate (nothing to detect from, no preset,
		// a non-editable or read-only annotation selected, ...).
		// On a mode -> mode switch the previous mode was already torn down by
		// _setModeToAuto(true), which deliberately skips the AUTO restore because
		// the incoming mode was expected to take over. Finish that restore here,
		// otherwise we sit in a half-dismantled state with OSD navigation off.
		if (this.mode !== this.Modes.AUTO) {
			this.mode = this.Modes.AUTO;
			this.setOSDTracking(true);
			this.setCursors("grab", "pointer");
		}

		// Announce the mode that is in effect even when it did not change. A UI
		// that paints its selection on click - ToolbarGroup does, optimistically -
		// has no other way to learn the switch was refused, and used to keep the
		// highlight forever while this.mode stayed AUTO.
		this.raiseEvent('mode-changed', {mode: this.mode});
		return false;
	}

	_setModeToAuto(switching) {
		this._wasModeFiredByKey = false;
		this.getActiveFactory().finishIndirect();

		if (this.mode.setToAuto(switching)) {
			// Assign first: a handler reading `context.mode` must not see the mode
			// that is going away.
			this.mode = this.Modes.AUTO;
			this.setCursors("grab", "pointer");
			this.raiseEvent('mode-changed', {mode: this.Modes.AUTO});
		}
	}

    _ensureEditSelectionMode() {
        if (!this.Modes.EDIT_SELECTION) {
            this.setCustomModeUsed('EDIT_SELECTION', OSDAnnotations.StateEditSelection);
        }
        return this.Modes.EDIT_SELECTION;
    }

    isEditSelectionModeActive() {
        return this.mode === this.Modes.EDIT_SELECTION;
    }

    getEditedFabricInstances() {
        return Array.from(OSDAnnotations.FabricWrapper.instances()).filter((instance) =>
            instance?.isEditing?.() || instance?.isOngoingEdit?.()
        );
    }

    hasOngoingEdit() {
        return this.getEditedFabricInstances().length > 0;
    }

    finishSelectionEdit(viewer = undefined, cancelOnly = false) {
        const fabrics = viewer !== undefined
            ? [this.getFabric(viewer)]
            : this.getEditedFabricInstances();

        let handled = false;
        for (const fabric of fabrics.filter(Boolean)) {
            if (fabric.isEditing?.() || fabric.isOngoingEdit?.()) {
                handled = !!fabric.endSelectionEdit?.(cancelOnly) || handled;
            }
        }
        return handled;
    }

    getEditedObject(viewer = undefined) {
        const fabrics = viewer !== undefined
            ? [this.getFabric(viewer)]
            : this.getEditedFabricInstances();

        for (const fabric of fabrics) {
            const object = fabric?.getEditedObject?.() || fabric?.getOngoingEditObject?.();
            if (object) return object;
        }
        return undefined;
    }

    /**
     * @param {ViewerLikeItem} viewer the viewer whose selection is asked about (required)
     */
    getSelectedEditableObject(viewer) {
        const fabric = this.getFabric(viewer ?? this.resolveImplicitViewer('getSelectedEditableObject'));
        const selected = fabric?.getSelectedAnnotations?.() || [];
        if (selected.length !== 1) return undefined;

        const object = selected[0];
        const factory = this.getAnnotationObjectFactory(object.factoryID);
        if (!factory?.isEditable?.()) return undefined;

        return object;
    }

    /**
     * @param {fabric.Object} object
     * @param {ViewerLikeItem} viewer the viewer the object lives in (required)
     */
    startEditModeForObject(object, viewer) {
        if (!object) return false;

        this._ensureEditSelectionMode();

        const targetViewer = viewer ?? this.resolveImplicitViewer('startEditModeForObject');
        const fabric = this.getFabric(targetViewer);
        if (!fabric) return false;

        if (!fabric.isAnnotationSelected?.(object)) {
            fabric.selectAnnotation?.(object, true, true);
        }

        if (this.mode !== this.Modes.EDIT_SELECTION) {
            this._preferredEditTarget = { viewer: targetViewer, object };
            this.setMode(this.Modes.EDIT_SELECTION);
            return !!(fabric.isEditingObject?.(object) || fabric.isOngoingEditOf?.(object));
        }

        return !!this._enterEditSelectionMode(targetViewer, object);
    }

    _runWithoutEditSelectionSync(callback) {
        this._editSelectionSyncDepth = (this._editSelectionSyncDepth || 0) + 1;
        try {
            return callback?.();
        } finally {
            this._editSelectionSyncDepth = Math.max((this._editSelectionSyncDepth || 1) - 1, 0);
        }
    }

    _isEditSelectionSyncSuspended() {
        return (this._editSelectionSyncDepth || 0) > 0;
    }

    _enterEditSelectionMode(viewer = undefined, preferredObject = undefined) {
        this._ensureEditSelectionMode();

        const preferred = this._preferredEditTarget;
        // Entered from the mode switch (toolbar, shortcut) there is no object and
        // no viewer to point at: editing is then a gesture, and starts on its owner.
        const targetViewer = viewer || preferred?.viewer || this.viewer;
        const fabric = this.getFabric(targetViewer);
        this._preferredEditTarget = undefined;

        if (!fabric) return true;

        const object = preferredObject || preferred?.object || this.getSelectedEditableObject(targetViewer);
        if (!object) {
            // explicit edit mode stays armed; user can select an annotation next
            return true;
        }

        for (const instance of this.getEditedFabricInstances()) {
            if (instance !== fabric) {
                instance.requestEndSelectionEdit?.(true);
                if (instance.isEditing?.() || instance.isOngoingEdit?.()) {
                    instance.endSelectionEdit?.(true);
                }
            }
        }

        return !!fabric.beginSelectionEdit(object);
    }

    _exitEditSelectionMode(cancelOnly = true, temporary = false) {
        this.finishSelectionEdit(undefined, cancelOnly);
        return true;
    }

    _syncEditModeToSelection(viewer, selected = [], deselected = []) {
        if (this.mode !== this.Modes.EDIT_SELECTION) return;
        if (this._isEditSelectionSyncSuspended?.()) return;

        // Always the viewer the selection changed in (the event's source).
        const fabric = viewer && this.getFabric(viewer);
        if (!fabric) return;

        const edited =
            fabric.getEditedObject?.() ||
            fabric.getOngoingEditObject?.();

        const selectedList = Array.isArray(selected) && selected.length
            ? selected
            : (fabric.getSelectedAnnotations?.() || []);

        let selectedEditable = undefined;
        if (selectedList.length === 1) {
            const candidate = selectedList[0];
            const factory = this.getAnnotationObjectFactory(candidate.factoryID);
            if (factory?.isEditable?.()) {
                selectedEditable = candidate;
            }
        }

        if (!selectedEditable) {
            if (edited) {
                this.finishSelectionEdit(viewer, true);
            }
            return;
        }

        if (edited?.incrementId === selectedEditable.incrementId) {
            return;
        }

        fabric.beginSelectionEdit?.(selectedEditable);
    }
};

OSDAnnotations.HistoryProvider = class extends XOpatHistory.XOpatHistoryProvider {
    constructor(module) {
        super();
        this.module = module;
    }

    get importance() {
        // Higher than normal providers so in-progress annotation interactions win first
        return 100;
    }

    _delegate() {
        return this.module.getDynamicHistoryDelegate?.() || null;
    }

    canUndo() {
        const delegate = this._delegate();
        return !!delegate?.canUndo?.();
    }

    canRedo() {
        const delegate = this._delegate();
        return !!delegate?.canRedo?.();
    }

    async undo() {
        const delegate = this._delegate();
        if (!delegate?.canUndo?.()) return false;

        const result = await delegate.undo?.();
        return result !== false;
    }

    async redo() {
        const delegate = this._delegate();
        if (!delegate?.canRedo?.()) return false;

        const result = await delegate.redo?.();
        return result !== false;
    }
};

/**
 * @classdesc Default annotation state parent class, also a valid mode (does nothing).
 * 	The annotation mode defines how it is turned on (key shortcuts) and how it
 *  drives the user control over this module
 * @class {OSDAnnotations.AnnotationState}
 */
OSDAnnotations.AnnotationState = class {

	/**
	 * `handleClickUp` return value: the mode consumed the release, the canvas
	 * must not run its default handling.
	 * @memberOf OSDAnnotations.AnnotationState
	 * @type {boolean}
	 */
	static CLICK_CONSUMED = true;

	/**
	 * `handleClickUp` return value: the mode did NOT consume the release. The canvas
	 * falls back to its default handling - select the annotation under the cursor
	 * (or clear the selection) and raise `canvas-release`.
	 * @memberOf OSDAnnotations.AnnotationState
	 * @type {boolean}
	 */
	static CLICK_NOT_CONSUMED = false;

	/**
	 * Constructor for an abstract class of the Annotation Mode. Extending modes
	 * should have only one parameter in constructor which is 'context'
	 * @param {OSDAnnotations} context passed to constructor of children as the only argument
	 * @param {string} id unique id
	 * @param {string} icon icon to use with this mode
	 * @param {string} description description of this mode
	 */
	constructor(context, id, icon, description) {
		/**
		 * @memberOf OSDAnnotations.AnnotationState
		 * @type {string}
		 */
		this._id = id;
		/**
		 * @memberOf OSDAnnotations.AnnotationState
		 * @type {string}
		 */
		this.icon = icon;
		/**
		 * @memberOf OSDAnnotations.AnnotationState
		 * @type {OSDAnnotations}
		 */
		this.context = context;
		/**
		 * @memberOf OSDAnnotations.AnnotationState
		 * @type {string}
		 */
		this.description = description;
		/**
		 * @memberOf OSDAnnotations.AnnotationState
		 * @type {boolean}
		 */
		this.isZooming = false;
	}

	/**
	 * Perform action on mouse up event.
	 *
	 * The return value is a contract with the canvas:
	 *  - {@link OSDAnnotations.AnnotationState.CLICK_CONSUMED} (true): the mode acted on the
	 *    release. The canvas does nothing else.
	 *  - {@link OSDAnnotations.AnnotationState.CLICK_NOT_CONSUMED} (false): the canvas performs
	 *    its default handling - select the annotation under the cursor (or clear the selection)
	 *    and raise `canvas-release`.
	 *
	 * A creation mode that *started* a gesture and then threw it away (click too short,
	 * no drag) MUST report NOT_CONSUMED: from the user's point of view nothing happened,
	 * so the release is a plain click and must select. Use {@link clickUpResult} for that.
	 *
	 * @param {TouchEvent | MouseEvent} o original js event
	 * @param {Point} point mouse position in image coordinates (pixels)
	 * @param {boolean} isLeftClick true if left mouse button
	 * @param {OSDAnnotations.AnnotationObjectFactory} objectFactory the active drawing tool
	 *   (getActiveFactory()), undefined when no preset is bound to the button
	 * @return {boolean} true if the event was handled, i.e. do not bubble up
	 */
	handleClickUp(o, point, isLeftClick, objectFactory) {
		return OSDAnnotations.AnnotationState.CLICK_NOT_CONSUMED;
	}

	/**
	 * Translate a creation outcome into the `handleClickUp` contract. Creation-style modes
	 * should end `handleClickUp` with this rather than a bare boolean, so the
	 * "a discarded gesture falls through to selection" rule lives in one place.
	 * @param {boolean} produced true when the gesture created an annotation or is still
	 *   building one (multi-point shapes); false when it left no trace
	 * @return {boolean} value to return from `handleClickUp`
	 */
	clickUpResult(produced) {
		const Cls = OSDAnnotations.AnnotationState;
		return produced ? Cls.CLICK_CONSUMED : Cls.CLICK_NOT_CONSUMED;
	}

	/**
	 * Perform action on mouse down event
	 * @param {TouchEvent | MouseEvent} o original js event
	 * @param {Point} point mouse position in image coordinates (pixels)
	 * @param {boolean} isLeftClick true if left mouse button
	 * @param {OSDAnnotations.AnnotationObjectFactory} objectFactory the active drawing tool
	 *   (getActiveFactory()), undefined when no preset is bound to the button
	 */
	handleClickDown(o, point, isLeftClick, objectFactory) {
		//do nothing
	}

	/**
	 * Handle mouse moving event while the OSD navigation is disabled
	 * NOTE: mouse move in navigation mode is used to navigate, not available
	 * @param {MouseEvent} o original event
	 * @param {Point} point mouse position in image coordinates (pixels)
	 */
	handleMouseMove(o, point) {
		//do nothing
	}

	/**
	 * Handle mouse hovering event while the OSD navigation is disabled
	 * @param {MouseEvent} event
	 * @param {Point} point mouse position in image coordinates (pixels)
	 */
	handleMouseHover(event, point) {
		//do nothing
	}

	/**
	 * Handle scroll event while the OSD navigation is disabled including zoom
	 * @param {Event} event original MouseWheel event
	 * @param {number} delta event.deltaY property, copied out since this is the value we are interested in
	 */
	scroll(event, delta) {
		//do nothing
	}

	/**
	 * Handle scroll event while the OSD navigation is enabled only for zooming
	 * @param {Event} event original MouseWheel event
	 * @param {number} delta event.deltaY property, copied out since this is the value we are interested in
	 */
	scrollZooming(event, delta) {
		//do nothing
	}

	/**
	 * Handle object being deselected.
	 * Warning: thoroughly test that returning false does not break things!
	 * Preventing object from being deselected means no object can be selected
	 * instead, and also the object cannot be deleted.
	 * @param event
	 * @param object
	 * @return {boolean} true to allow deselection
	 */
	objectDeselected(event, object) {
		return true;
	}

	/**
	 * Handle object being selected
	 * Warning: thoroughly test that returning false does not break things!
	 * @param event
	 * @param object
	 * @return {boolean} true to allow selection
	 */
	objectSelected(event, object) {
		return true;
	}

	/**
	 * Controls shown in the host's mode-options panel while this mode is active.
	 * Build them as DOM (van.js / UI components) with real listeners that close
	 * over this mode — never as an HTML string with inline `on*` handlers.
	 * Called each time the mode becomes active, so return fresh nodes reflecting
	 * the current state.
	 * @return {Node|UI.BaseComponent|null} controls, or null for none
	 */
	customControls() {
		return null;
	}

	/**
	 * @deprecated Override {@link customControls} instead. A string returned here
	 *   is sanitized by the host before display, which strips inline handlers.
	 * @return {string} HTML for custom controls
	 */
	customHtml() {
		return "";
	}

	/**
	 * Get the mode description
	 * @return {string} mode description
	 */
	getDescription() {
		return this.description;
	}

	/**
	 * Get the mode Google Icons tag
	 * @return {string} icon tag
	 */
	getIcon() {
		return this.icon;
	}

	/**
	 * Get the mode ID
	 * @return {string} mode unique ID
	 */
	getId() {
		return this._id;
	}

	/**
	 * For internal use, abort handleClickDown
	 * so that handleClickUp is not called
	 * @param isLeftClick true if primary button pressed
	 * @param noPresetError raise error event 'W_NO_PRESET'
	 */
	abortClick(isLeftClick, noPresetError=false) {
		this.context.cursor.abortedTime = this.context.cursor.mouseTime;
		this.context.cursor.mouseTime = Infinity;
		this.context.cursor.isDown = false;

		// warn only for left click: right click without a preset falls through to the
		// canvas context menu, where a warning dialog would just fight the menu
		if (noPresetError && isLeftClick) {
			// todo outdated usage
			this.context.viewer.raiseEvent('warn-user', {
				originType: "module",
				originId: "annotations",
				code: "W_NO_PRESET",
				message: "Annotation creation requires active preset selection!",
				isLeftClick: isLeftClick
			});
		}
	}

    getHistoryDelegate() {
        return null;
    }

	/**
	 * Read the pixels of selected shader layers as the current viewport of this mode's
	 * viewer shows them. Goes through the core `visualization` scripting namespace - the one
	 * render path, with its per-viewer queue, scheduler gate and capture announcement - so
	 * modes never keep a private offscreen drawer.
	 *
	 * The pixels stay inside the tool and the user's own gesture is the request, hence no
	 * pixel-read prompt (see src/classes/scripting/README.md).
	 * @param {object} options VisualizationLayersRenderOptions: `layers`, `transparent`,
	 *   `width`, `height`, `maxPixels`...; `pixelFormat` is forced to "typed"
	 * @return {Promise<{width: number, height: number, data: Uint8ClampedArray, isComplete: boolean}>}
	 *   RGBA rows from the top-left; `isComplete` false if tiles were still loading
	 */
	async readViewportLayers(options) {
		const viewer = this.context.viewer;
		const base = APPLICATION_CONTEXT.Scripting?.getApi?.("visualization");
		if (!viewer || !base?.bindInvocationContext) {
			throw new Error("The visualization API is not available.");
		}
		const uid = viewer.uniqueId;
		const api = base.bindInvocationContext({
			scriptingContext: {
				id: `__annotations_${this._id}_${uid}__`,
				// Pin the instance: `uniqueId` repeats when this slide is open twice.
				getActiveViewer: () => viewer,
				getActiveViewerContextId: () => uid,
				activeViewerContextId: uid,
				isConsentDialogBypassed: () => false,
				pixelReadPreapproved: true,
			},
		});
		return api.renderCurrentLayersPixels({ ...options, pixelFormat: "typed" });
	}

	/**
	 * Discard action: default deletes active object
	 * @param {boolean} [withWarning=true] whether user should get warning in case action did not do anything
	 */
	discard(withWarning=true) {
		this.context.fabric.deleteSelection(withWarning);
	}

	/**
	 * Check whether the mode is default mode.
	 * @return {boolean} true if the mode is used as a default mode.
	 */
	default() {
		return this._id === "auto"; //hardcoded
	}

	/**
	 * What happens when the mode is being entered in
	 * e.g. disable OSD mouse navigation (this.context.setOSDTracking(..)), prepare variables...
	 *  (previous mode can be obtained from the this.context.mode variable, still not changed)
	 * @return {boolean} true if the procedure should proceed, e.g. mode <this> is accepted
	 */
	setFromAuto() {
		return true;
	}

	/**
	 * What happens when the mode is being exited
	 * e.g. enable OSD mouse navigation (this.context.setOSDTracking(..)), clear variables...
	 * @param {boolean} temporary true if the change is temporary
	 * 	optimization parameter, safe way of changing mode is to go MODE1 --> AUTO --> MODE2
	 * 	however, you can avoid this by returning false if temporary == true, e.g. allow MODE2 to be
	 * 	turned on immediately. This feature is used everywhere in provided modes since all are
	 * 	compatible without problems.
	 * @return {boolean} true if the procedure should proceed, e.g. mode AUTO is accepted
	 */
	setToAuto(temporary) {
		return true;
	}

	/**
	 * Default key combo that activates this mode, in the shortcut-manager
	 * canonical format (e.g. "KeyQ", "Alt+KeyX" — see src/SHORTCUTS.md).
	 * Return null (default) for a mode without keyboard activation.
	 *
	 * Modes that declare a combo are registered in the central keymap
	 * (APPLICATION_CONTEXT.shortcuts) — visible, conflict-checked and
	 * user-remappable in the Keymap panel. The default accepts()/rejects()
	 * predicates then match against the EFFECTIVE (possibly remapped) binding,
	 * so overriding this getter is all a mode needs for key support.
	 * @return {string|null}
	 */
	get defaultKeyCombo() {
		return null;
	}

	/**
	 * Id under which this mode's key binding is registered in the keymap.
	 * @return {string}
	 */
	get keymapShortcutId() {
		return `annotations.mode.${this._id}`;
	}

	/**
	 * Predicate that returns true if the mode is enabled by the key event,
	 * 	by default it is not tested whether the mode from which we go was
	 * 	AUTO mode (safe approach), so you can test this by this.context.isModeAuto()
	 *
	 * The default implementation consults the central shortcut manager for
	 * this mode's effective binding (see {@link defaultKeyCombo}) — prefer
	 * declaring a combo over overriding this. When overriding with custom
	 * logic, compose with super.accepts(e) so user remapping keeps working;
	 * raw key checks (test e.code, not e.key, to ignore CapsLock) remain
	 * supported but are invisible to the Keymap panel.
	 * @param {KeyboardEvent} e key down event
	 * @return {boolean} true if the key down event should enable this mode
	 */
	accepts(e) {
		return !!window.APPLICATION_CONTEXT?.shortcuts?.eventMatches(this.keymapShortcutId, e);
	}

	/**
	 * Predicate that returns true if the mode is disabled by the key event.
	 * The default matches the release of the effective binding's main key
	 * (modifier-insensitive), i.e. hold-to-activate semantics.
	 * @param {KeyboardEvent} e key up event
	 * @return {boolean} true if the key up event should disable this mode
	 */
	rejects(e) {
		return !!window.APPLICATION_CONTEXT?.shortcuts?.eventMatchesToken(this.keymapShortcutId, e);
	}

    /**
     * Predicate that returns true if the viewer is locked and must not be changed (even though the
     * user might hover over different viewer). Because, for example, polygon creation can be in progress.
     * By default, locking is always on when cursor is down.
     *
     * This can be used also to listen for viewer changes, not necessarily to return a different
     * value than the default one. E.g:
     *   const willKeepViewer = super.locksViewer(...);
     *   if (!willKeepViewer) {
     *       ... do cleanup
     *   }
     *   return willKeepViewer;
     *
     * @param {OpenSeadragon.Viewer} oldViewerRef
     * @param {OpenSeadragon.Viewer} newViewerRef
     * @return {boolean|*}
     */
    locksViewer(oldViewerRef, newViewerRef) {
        return this.context.cursor.isDown;
    }

	/**
	 * Determines whether zoom animation is supported
	 * @returns {boolean} true if zoom animation is supported
	 */
	supportsZoomAnimation() {
		return true;
	}

	/**
	 * Handles the start of a zoom event
	 * and sets the `isZooming` flag to true
	 */
	onZoomStart() {
		this.isZooming = true;
	}

	/**
	 * Handles the end of a zoom event
	 * and resets the `isZooming` flag to false
	 */
	onZoomEnd() {
		this.isZooming = false;
	}
};

OSDAnnotations.StateAuto = class extends OSDAnnotations.AnnotationState {
	constructor(context) {
		super(context, "auto", "ph-arrows-out-cardinal", "🆀  navigate / select annotations");
	}

	// handleClickUp(o, point, isLeftClick, objectFactory) {
	// 	if (!isLeftClick) return false;
	//
	// 	let clickTime = Date.now();
	//
	// 	let clickDelta = clickTime - this.context.cursor.mouseTime,
	// 		canvas = this.context.canvas;
	//
	// 	// just navigate if click longer than 100ms or other conds not met, fire if double click
	// 	if (clickDelta > 100) return false;
	//
	//
	// 	return true; //considered as handled
	// }

	get defaultKeyCombo() {
		return "KeyQ";
	}

	// AUTO is a plain press-to-activate target, never released back "to itself".
	rejects(e) {
		return false;
	}
};

OSDAnnotations.StateFreeFormTool = class extends OSDAnnotations.AnnotationState {
	constructor(context, id, icon, description) {
		super(context, id, icon, description);
	}

    getHistoryDelegate() {
        const factory = this._lastUsed;
        if (!factory) return null;

        if (
            typeof factory.canUndoCreate !== "function" &&
            typeof factory.canRedoCreate !== "function"
        ) {
            return null;
        }

        return {
            isActive: () => this.context.freeFormTool.isRunning(),
            canUndo: () => !!factory.canUndoCreate?.(),
            canRedo: () => !!factory.canRedoCreate?.(),
            undo: () => factory.undoCreate?.(),
            redo: () => factory.redoCreate?.(),
        };
    }

	fftStartWith(point, ffTool, reference, wasCreated) {
		if (reference.asPolygon) {
			ffTool.init(reference.object, wasCreated.asPolygon);
		} else {
			ffTool.init(reference, wasCreated);
		}
		ffTool.update(point);
	}

	//find either array of points (intersection) or nested array of points /targets/
	// radius: half-size of the searched area in image pixels, the brush radius by default
	fftFindTarget(point, ffTool, brushPolygon, offset=0, radius=ffTool.radius) {
		function getObjectAsCandidateForIntersectionTest(o) {
			if (!o.sessionID) return false;
			let	factory = o._factory();
			if (!factory.isEditable()) return false;
			const result = factory.isImplicit()
				? factory.toPointArray(o, OSDAnnotations.AnnotationObjectFactory.withObjectPoint)
				: o.points;
			if (!result) return false;
			return {object: o, asPolygon: result};
		}
		// This optimization breaks the logics, since click itself has changed the active annotation if nested
		// const currentObject = this.context.fabric.canvas.getActiveObject();
		// let current = currentObject && getObjectAsCandidateForIntersectionTest(currentObject);
		// if (current && OSDAnnotations.PolygonUtilities.polygonsIntersect(brushPolygon, current.asPolygon)) {
		// 	return current;
		// }

		// Instead, loop only through near polygons in the nice order -> this will process
		// first top annotations -> potentially selected
		const candidates = this.context.fabric.findIntersectingObjectsByBBox({
			x: point.x - radius - offset,
			y: point.y - radius - offset,
			width: radius * 2 + offset,
			height: radius * 2 + offset
		}, getObjectAsCandidateForIntersectionTest);

		const polygonUtils = OSDAnnotations.PolygonUtilities;
		const active = this.context.fabric.getSelectedAnnotations().length > 0;
		let max = 0, result = candidates; // by default return the whole list if intersections are <= 0

		for (let candidate of candidates) {
			let outerPolygon;
			let holes = null;
			let notFullyInHoles = false;
			let isMultipolygon = candidate.object.factoryID === "multipolygon";

			if (isMultipolygon) {
				outerPolygon = candidate.asPolygon[0];
				holes = candidate.asPolygon.slice(1);
			} else {
				outerPolygon = candidate.asPolygon;
			}

			const intersection = OSDAnnotations.checkPolygonIntersect(brushPolygon, outerPolygon);
			if (!intersection.length) continue;

			if (holes) {
				notFullyInHoles = holes.every(hole => {

					const bboxBrush = polygonUtils.getBoundingBox(brushPolygon);
					const bboxHole = polygonUtils.getBoundingBox(hole);

					if (polygonUtils.intersectAABB(bboxBrush, bboxHole)) {
						const preciseIntersection = OSDAnnotations.checkPolygonIntersect(brushPolygon, hole);
						return !(JSON.stringify(preciseIntersection) === JSON.stringify(brushPolygon));
					}
					return true;
				});
			}

			if (!isMultipolygon || notFullyInHoles) {
				if (active) {  // prefer first encountered object if it is also the selection
					return candidate.object;
				}
				if (intersection.length > max) {
					max = intersection.length;
					result = candidate.object;
				}
			}
		}
		return result;
	}

	fftFoundIntersection(result) {
		return !Array.isArray(result);
	}

	scroll(event, delta) {
		//subtract delta - scroll up means increase
		this.context.freeFormTool.setSafeRadius(this.context.freeFormTool.screenRadius - delta / 100);
	}

	setFromAuto() {
		this.context.setOSDTracking(false);
		this.context.setCursors("crosshair");
		this.context.freeFormTool.recomputeRadius();
		this.context.freeFormTool.showCursor();
		return true;
	}

	setToAuto(temporary) {
		this.context.freeFormTool.hideCursor();
		if (temporary) return false;

		this.context.setOSDTracking(true);
		this.context.fabric.rerender();
		return true;
	}

	supportsZoomAnimation() {
		return false;
	}
};

OSDAnnotations.StateFreeFormToolAdd = class extends OSDAnnotations.StateFreeFormTool {

	constructor(context) {
		super(context, "fft-add", "ph-paint-brush", "🅴  brush to create/edit");
	}

	handleClickUp(o, point, isLeftClick, objectFactory) {
		let result = this.context.freeFormTool.finish();
		if (result) {
			this.context.fabric.rerender();
		}
		return true;
	}

	handleMouseMove(e, point) {
		this.context.freeFormTool.recomputeRadius();
		this.context.freeFormTool.update(point);
	}

	handleClickDown(o, point, isLeftClick, objectFactory) {
		if (!objectFactory) {
			this.abortClick(isLeftClick, true);
			return;
		}
		this.context.fabric.clearAnnotationSelection(true);

		let created = false;
		const ffTool = this.context.freeFormTool;
		ffTool.zoom = this.context.fabric.canvas.getZoom();
		ffTool.recomputeRadius();
		const newPolygonPoints = ffTool.getCircleShape(point);
		let targetIntersection = this.fftFindTarget(point, ffTool, newPolygonPoints, 0);
		if (!this.fftFoundIntersection(targetIntersection)) {
			targetIntersection = this.context.polygonFactory.create(newPolygonPoints,
				this.context.presets.getAnnotationOptions(isLeftClick));
			created = true;
		}
		this.fftStartWith(point, ffTool, targetIntersection, created);
	}

	setFromAuto() {
		this.context.freeFormTool.setModeAdd(true);
		return super.setFromAuto();
	}

	get defaultKeyCombo() {
		return "KeyE";
	}
};

OSDAnnotations.StateFreeFormToolRemove = class extends OSDAnnotations.StateFreeFormTool {

	constructor(context) {
		super(context, "fft-remove", "ph-eraser", "🆁  brush to remove");
		this.candidates = null;
	}

	handleClickUp(o, point, isLeftClick, objectFactory) {
		this.candidates = null;
		let result = this.context.freeFormTool.finish();
		if (result) {
			this.context.fabric.rerender();
		}
		return true;
	}

	handleMouseMove(e, point) {
		const ffTool = this.context.freeFormTool;
		if (this.candidates) {
			const target = ffTool.getCircleShape(point);
			for (let i = 0; i < this.candidates.length; i++) {
				let candidate = this.candidates[i];
				if (OSDAnnotations.PolygonUtilities.polygonsIntersect(target, candidate.asPolygon)) {
					this.candidates = null;
					this.fftStartWith(point, ffTool, candidate, false);
					return;
				}
			}
		} else {
			ffTool.recomputeRadius();
			ffTool.update(point);
		}
	}

	handleClickDown(o, point, isLeftClick, objectFactory) {
		if (!objectFactory) {
			this.abortClick(isLeftClick, true);
			return;
		}
		this.context.fabric.clearAnnotationSelection(true);

		const ffTool = this.context.freeFormTool;
		ffTool.zoom = this.context.fabric.canvas.getZoom();
		ffTool.recomputeRadius();
		const newPolygonPoints = ffTool.getCircleShape(point);
		let candidates = this.fftFindTarget(point, ffTool, newPolygonPoints, 50);

		if (this.fftFoundIntersection(candidates)) {
			this.fftStartWith(point, ffTool, candidates, false);
		} else {
			// still allow selection just search for cached targets
			this.candidates = candidates;
		}
	}

	setFromAuto() {
		this.context.freeFormTool.setModeAdd(false);
		return super.setFromAuto();
	}

	get defaultKeyCombo() {
		return "KeyR";
	}
};

OSDAnnotations.StateCustomCreate = class extends OSDAnnotations.AnnotationState {
	constructor(context) {
		super(context, "custom", "ph-bounding-box", "🆆  create annotations manually");
		this._lastUsed = null;
	}

	discard(withWarning) {
		if (this._lastUsed && this._lastUsed.getCurrentObject()) {
			this._lastUsed.discardCreate();
		} else {
			super.discard(withWarning);
		}
	}

    locksViewer() {
        if (this._lastUsed?.canUndoCreate()) {
            // if the last mode supports undo, then we should lock the viewer
            return true;
        }
        return super.locksViewer();
    }

    getHistoryDelegate() {
        const factory = this._lastUsed;
        if (!factory) return null;

        if (
            typeof factory.canUndoCreate !== "function" &&
            typeof factory.canRedoCreate !== "function"
        ) {
            return null;
        }

        return {
            isActive: () => !!factory && !!factory.getCurrentObject?.(),
            canUndo: () => !!factory.canUndoCreate?.(),
            canRedo: () => !!factory.canRedoCreate?.(),
            undo: () => factory.undoCreate?.(),
            redo: () => factory.redoCreate?.(),
        };
    }

	handleClickUp(o, point, isLeftClick, objectFactory) {
		if (!objectFactory) return OSDAnnotations.AnnotationState.CLICK_NOT_CONSUMED;
		return this.clickUpResult(this._finish(this._lastUsed));
	}

	handleClickDown(o, point, isLeftClick, objectFactory) {
		if (!objectFactory) {
            this.abortClick(isLeftClick, true);
            return;
		}
		this._init(point, isLeftClick, objectFactory);
	}

	handleMouseMove(e, point) {
		//todo experiment with this condition, also is it necessary for fft?
		if (this.context.isMouseOSDInteractive()) {
			// the in-flight shape keeps its own factory even if the tool changed meanwhile
			(this._lastUsed || this.context.getActiveFactory()).updateCreate(point.x, point.y);
			this.context.fabric.rerender();
		}
	}

	_init(point, isLeftClick, updater) {
		if (!updater) return;
		let px = point.x, py = point.y;
		// Snap the click position to a nearby visible annotation vertex when
		// enabled. Drag motion (updateCreate) is NOT snapped; only clicks.
		if (this.context.snapEnabled) {
			const snapped = this.context.fabric?.findSnapTarget?.(px, py, this.context.snapRadiusPx);
			if (snapped) { px = snapped.x; py = snapped.y; }
		}
		updater.initCreate(px, py, isLeftClick);
		this._lastUsed = updater;
	}

	/**
	 * @param {OSDAnnotations.AnnotationObjectFactory} updater
	 * @return {boolean} true if the gesture produced an annotation or is still building
	 *   one (multi-point shapes), false if it was discarded without leaving a trace
	 */
	_finish(updater) {
		// nothing was in flight -> the release is a plain click and should select
		if (!updater) return false;
		let delta = Date.now() - this.context.cursor.mouseTime;

		// if click too short, user probably did not want to create such an object, discard.
		// The gesture leaves no trace, so it is reported as not produced: the canvas then
		// treats the release as a plain click and selects the annotation under the cursor.
		if (delta < updater.getCreationRequiredMouseDragDurationMS()) {
			const helper = updater.getCurrentObject();
			if (Array.isArray(helper)) {
				for (let item of helper) {
					this.context.fabric.deleteHelperAnnotation(item);
				}
			} else {
				this.context.fabric.deleteHelperAnnotation(helper);
			}
			this._lastUsed = null;
			return false;
		}
		if (updater.finishDirect()) {
			this._lastUsed = null;
		}
		return true;
	}

	// Commit an in-progress multi-point creation (polygon/polyline) without
	// needing to return to the start point. Used by double-click and mode exit.
	// Returns true if something was pending and got committed.
	finishCurrentCreation() {
		const updater = this._lastUsed;
		if (!updater || !updater.getCurrentObject?.()) return false;
		updater.finishIndirect?.();
		this._lastUsed = null;
		this.context.fabric.rerender();
		return true;
	}

	setFromAuto() {
		this.context.setOSDTracking(false);
		//deselect active if present
		this.context.setCursors("crosshair");
		return true;
	}

	setToAuto(temporary) {
		if (temporary) return false;
		// Leaving the mode "exits the event": commit any pending polyline/polygon.
		this.finishCurrentCreation();
		this.context.setOSDTracking(true);
		return true;
	}

	get defaultKeyCombo() {
		return "KeyW";
	}
};

OSDAnnotations.StateCorrectionTool = class extends OSDAnnotations.StateFreeFormTool {

	constructor(context) {
		super(context, "fft-correct", "ph-paint-brush-broad", "🆉  correction tool");
		this.candidates = null;
	}

	handleClickUp(o, point, isLeftClick, objectFactory) {
		this.candidates = null;
		let result = this.context.freeFormTool.finish();
		if (result) {
			this.context.fabric.rerender();
		}
		return true;
	}

	handleMouseMove(e, point) {
		const ffTool = this.context.freeFormTool;
		if (this.candidates) {
			const target = ffTool.getCircleShape(point);
			for (let i = 0; i < this.candidates.length; i++) {
				let candidate = this.candidates[i];
				if (OSDAnnotations.PolygonUtilities.polygonsIntersect(target, candidate.asPolygon)) {
					this.candidates = null;
					this.fftStartWith(point, ffTool, candidate, false);
					return;
				}
			}
		} else {
			ffTool.recomputeRadius();
			ffTool.update(point);
		}
	}

	handleClickDown(o, point, isLeftClick, objectFactory) {
		objectFactory = this.context.presets.left;
		if (!objectFactory) {
            this.abortClick(isLeftClick, true);
			return;
		}
		this.context.fabric.clearAnnotationSelection(true);
		this.context.freeFormTool.setModeAdd(isLeftClick);

		const ffTool = this.context.freeFormTool,
			newPolygonPoints = ffTool.getCircleShape(point);
		ffTool.zoom = this.context.fabric.canvas.getZoom();
		let candidates = this.fftFindTarget(point, ffTool, newPolygonPoints, 50);

		if (this.fftFoundIntersection(candidates)) {
			this.fftStartWith(point, ffTool, candidates, false);
		} else {
			// still allow selection to just search for cached targets
			this.candidates = candidates;
		}
	}

	setFromAuto() {
		return super.setFromAuto();
	}

	get defaultKeyCombo() {
		return "KeyZ";
	}
};


OSDAnnotations.StateEditSelection = class extends OSDAnnotations.AnnotationState {
    constructor(context) {
        super(context, "edit-selection", "ph-note-pencil", "Edit selected annotation");
    }

    setFromAuto() {
        return this.context._enterEditSelectionMode();
    }

    setToAuto(temporary) {
        return this.context._exitEditSelectionMode(false, temporary);
    }

    discard(withWarning = false) {
        this.context._exitEditSelectionMode(true, false);
    }

    accepts(e) {
        return false;
    }

    rejects(e) {
        return false;
    }

    locksViewer(oldViewer, newViewer) {
        return this.context.hasOngoingEdit() ? oldViewer === newViewer : false;
    }
};

addModule('annotations', OSDAnnotations);
