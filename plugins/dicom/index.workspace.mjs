import { DICOMWebTileSource } from "./tile-source.mjs";
import { DICOMDerivedTileSource } from "./derived-tile-source.mjs";
import { RadiologySeriesTileSource } from "./radiology-tile-source.mjs";
import DicomTools from "./dicom-query.mjs";
import { registerDicomShaderLayers } from "./shaders/index.mjs";

/**
 * Query lane for the browsing UI — patient/study/series listings, thumbnails,
 * the shallow WSI sweep.
 *
 * These are what the user browses BETWEEN slides, and they used to run at full
 * priority against the same origin as the tiles. In a measured session the
 * explorer's queries were still going out 80 s into a slide open, each taking
 * 1-4 s, on the one connection the tiles needed.
 *
 * `APPLICATION_CONTEXT.requestScheduler` admits zero background requests while
 * any viewer has tiles in flight (with a 1.5 s starvation escape so a listing
 * never freezes), and 2 at a time when idle. This is a connection-pool hint
 * only — it changes when a request goes out, never whether it is allowed.
 *
 * Deliberately NOT applied to the pyramid scan or per-level metadata: those ARE
 * the slide open, and backgrounding them would deadlock the thing they feed.
 */
const BROWSER_LANE = { priority: "background" };

/*
  DICOM plugin — DICOMweb as a PROTOCOL, and nothing more.

  This plugin decides nothing about what the viewer shows. It registers the
  "dicom" slide protocol, the DICOM shader layers and the DICOM SR annotation
  sink, exposes a read-only DICOMweb query API, and then waits to be told what
  to do. Every expansion it can perform — opening a whole study, attaching
  derived SEG / Parametric Map overlays — happens ONLY because a session's
  `dataID` explicitly asked for it.

  The browsing UI (patient -> study -> series explorer, the slide-info
  integration, boot-time seeding from a configured study) lives in the separate
  `dicom-browser` plugin. A deployment that loads only this plugin gets a viewer
  that is a pure standalone rendering surface for externally-supplied
  configuration; one that also loads `dicom-browser` gets an application. The
  presence of that plugin is the switch — there is no autonomy flag.

  What a session declares, in a background's `dataReference`:

    { dataID: { studyUID, seriesUID },                     protocol: "dicom" }
    { dataID: { studyUID, seriesUID, role: "radiology" },  protocol: "dicom" }
    { dataID: { studyUID, expand: "case" },                protocol: "dicom" }
    { dataID: { studyUID, seriesUID, derived: "auto" },    protocol: "dicom" }
    { dataID: { studyUID, seriesUID, derived: ["<uid>"] }, protocol: "dicom" }

  Options (deployment-controlled, `getStaticMeta`):
  - serviceUrl (string, required)
  - httpClient (object, optional) — proxy alias + auth context
  Options (session preferences, `getOption`):
  - useRendered, preferBaselineJpeg, frameOrder* — how to fetch/decode tiles.

  Notes:
  - QIDO-RS endpoints are used: /studies, /studies/{StudyUID}/series, /studies/{StudyUID}/series/{SeriesUID}/instances.
  - We minimize returned attributes via `includefield`.
  - We are defensive around servers that might not implement /patients; we derive patients from /studies if needed.
*/

addPlugin('dicom', class extends XOpatPlugin {
    constructor(id) {
        super(id);

        // Kick the locale fetch off immediately — constructors cannot await,
        // and the slide-browser integration reads from this namespace.
        this._localeReady = this.loadLocale().catch(() =>
            this.loadLocale('en').catch(e => console.warn("dicom: failed to load locale", e)));

        this.serviceUrl     = this.getStaticMeta('serviceUrl');
        this.useRendered    = this.getOption('useRendered', false);
        // Ask the server for baseline JPEG ahead of J2K. Baseline is the only
        // codec the browser decodes natively (off-thread, no pixel readback), so
        // this trades a server-side transcode for a much cheaper client. Off by
        // default: J2K 4.90 is lossless and transcoding is not.
        this.preferBaselineJpeg = this.getOption('preferBaselineJpeg', false);
        // Escape hatch for a store whose converter writes ImageOrientationSlide as
        // boilerplate. `getStaticMeta`, not `getOption`: this decides how every
        // slide is placed and how its annotations map to the frame of reference,
        // so it is an operator's call about a store, not a session preference.
        // Every IDC file measured declares `[0,-1,0,-1,0,0]`, whose row × col
        // normal points AWAY from the viewer — physically a reflection — and all
        // of them came from one converter, which is why this switch exists at all.
        this.ignoreSlideOrientation = !!this.getStaticMeta('ignoreSlideOrientation', false);
        this.frameOrder = {
            frameOrderByInstance: this.getOption("frameOrderByInstance", null),
            frameOrderBySeries: this.getOption("frameOrderBySeries", null),
            frameOrder: this.getOption("frameOrder", null),
        };

        // Query-result cache, NOT UI state. Selection (which patient/study the
        // user is looking at) belongs to whatever is driving the plugin — the
        // `dicom-browser` plugin keeps its own. What lives here is metadata the
        // protocol itself needs: the patient record is handed to every TileSource
        // it constructs, because that is what backs `getSensitiveMetadata()` and
        // the slide-info "Clinical information" card.
        //
        // Every slot is keyed by studyUID, and that is load-bearing rather than
        // tidy. `before-open` fires once per viewer (`viewer-open-pipeline.ts`,
        // `applyBeforeOpenMutations`) and this plugin answers it without
        // awaiting, so a multi-viewport open of two studies puts two QIDO
        // round-trips in flight against this cache at once. A single slot would
        // be won by whichever resolved last, and since the TileSource accessors
        // read lazily at call time, the OTHER viewer's source would then report
        // that patient — into `getSensitiveMetadata()`, into the slide-info card,
        // and into the `PatientID`/`PatientName` of any SR it STOWs back to the
        // archive. studyUID is the natural key here because the data comes from a
        // study-level QIDO: two viewers on one study share an entry, which is
        // correct, and two viewers on two studies cannot collide.
        this.state = {
            // studyUID -> [{ seriesUID, modality, bodyPart, number, desc, instanceCount }],
            // or the in-flight promise for it — read it through
            // `seriesConfigForStudy()`, never directly.
            seriesByStudy: new Map(),
            patientByStudy: new Map(),      // studyUID -> normalized patient metadata
            studyDetailsByUID: new Map()    // studyUID -> normalized study metadata
        };

        // Register the DICOM SR annotations sink up-front, before
        // `integrateWithSingletonModule('annotations', …)` causes the
        // annotations module's constructor to run. The annotations module
        // resolves IO bindings synchronously at the head of its own
        // `_initIOPipeline`; if the sink registers later (e.g. inside the
        // integration callback) the binding warns "unknown sink … dropping"
        // and import/export stay inert. The sink methods resolve the
        // annotations module lazily, so they work even though the module
        // does not exist yet at registration time.
        this._registerDicomSrSink();

        // Register the "dicom" slide protocol so DICOMweb-backed slides can
        // be opened by the viewer without a brittle pre-built TileSource on
        // the BackgroundItem. _makeDataOverride emits a serializable
        // `{ dataID: { studyUID, seriesUID }, protocol: "dicom" }` spec
        // which survives URL/POST roundtripping.
        this._registerSlideProtocol();

        // Register the SEG / Parametric Map shader layers up-front, not lazily
        // from the overlay-discovery path: a restored session may already carry
        // `dicom-seg` shader configs, and assemble-render-output drops shaders
        // whose type the registry does not know. Registration is idempotent and
        // degrades with a warning when the WebGL renderer is unavailable.
        // `this.t` carries the plugin's locale namespace — the shader modules
        // have no plugin instance and must not guess at it.
        registerDicomShaderLayers((key, options) => this.t(key, options));

        // Act on what a session's `dataID` asked for — case expansion, derived
        // overlays, radiology shader params. Never on its own initiative.
        this._registerSessionDrivenExpansion();

        this.STUDY_PROJECTION =
            '0020000D,' + // StudyInstanceUID
            '00080020,' + // StudyDate
            '00080030,' + // StudyTime
            '00081030,' + // StudyDescription
            '00100020,' + // PatientID
            // The remaining three patient attributes are what `parsePatient`
            // reads. They are QIDO study-level return attributes, so most
            // stores send them unasked — but `_listPatientsDerived` builds its
            // whole patient list out of study rows, and on a store that omits
            // them every derived patient rendered as a bare ID. Asking costs
            // nothing and removes the per-patient `/studies?PatientID=` probe
            // `materializePatientsFromStudies` used to need.
            '00100010,' + // PatientName
            '00100030,' + // PatientBirthDate
            '00100040,' + // PatientSex
            '00200010,' + // StudyID
            '00080050,' + // AccessionNumber
            '00080061,' + // ModalitiesInStudy
            '00201206,' + // NumberOfStudyRelatedSeries
            '00201208,' + // NumberOfStudyRelatedInstances
            '00080080,' + // InstitutionName
            '00081010,' + // StationName
            '00080090,' + // ReferringPhysicianName
            '00081050,' + // PerformingPhysicianName
            '00180015,' + // BodyPartExamined
            '00321060,' + // RequestedProcedureDescription
            '00401012,' + // ReasonForPerformedProcedure
            '00324000';   // StudyComments


        // The "dicom" annotation format lives in the core format registry, so it
        // registers as soon as its module loads — independent of when (or
        // whether) the annotations module does. It only needs to know how to
        // find a viewer's slide, which is this plugin's knowledge.
        this._srFormat = import('./annotation-convertor.mjs').then((sr) => {
            sr.setSlideMetaResolver((viewer) => this._resolveDicomSlide(viewer)?.meta);
            return sr;
        });

        // Before the engine rename the WebGL engine is `annotations-gl` with a
        // domain of its own: it gets the codec bridged. After the rename it owns the
        // `annotations` domain, where the registry adapts the codec on its own.
        this.integrateWithSingletonModule('annotations-gl', async (module) => {
            const sr = await this._srFormat;
            module.registerNativeFormat?.(sr.dicomSrFormat);
        });

        // Baseline the SR content hash right after slide hydration: the sink
        // stows only when the content it is handed differs from what it last
        // saw. Summarizing the just-hydrated state the same way an export would
        // makes "opened, looked, left" hash-equal — zero redundant SR instances
        // for read-only visits. Only a restore of the slide counts (not a file
        // the user imports).
        const baseline = async (sr, viewer, model, context) => {
            const slide = this._resolveDicomSlide(viewer);
            if (!slide?.meta?.seriesUID || !slide.meta.micronsX) return;
            try {
                this._srStateFor(slide.meta.seriesUID).hash = sr.summarizeSrModel(model, slide.meta, { context }).hash;
            } catch (err) {
                // Baseline is an optimization only — worst case is one
                // redundant (content-identical) stow on first leave.
                console.debug("[dicom] SR baseline hash skipped:", err);
            }
        };
        const onImport = (module) => async (e) => {
            const sr = await this._srFormat;
            if (e?.layer) {
                // WebGL engine: `source: "restore"` is the IO pipeline hydrating the slide.
                if (e.format !== 'dicom' || e.source !== 'restore' || !module.toNativeModel) return;
                const shim = module.constructor?.fabric?.factoryShim?.(() => module.activePresetId?.() ?? '');
                await baseline(sr, e.viewer, module.toNativeModel(e.layer), { module: shim });
                return;
            }
            // Deprecated fabric engine: hydration is format 'dicom' + history disabled.
            const opts = e?.options || {};
            if (opts.format !== 'dicom' || opts.history !== false) return;
            const fabric = e.owner;
            await baseline(sr, fabric?.viewer, fabric.toModel({ format: 'dicom' }), fabric);
        };
        for (const id of ['annotations', 'annotations-gl']) {
            this.integrateWithSingletonModule(id, (module) => module.addHandler('import', onImport(module)));
        }
        this.integrateWithSingletonModule('annotations-fabric', (module) => module.addHandler('import', onImport(module)));
    }

    /**
     * Build a DataOverride for a DICOM series. References the "dicom"
     * protocol registered via SLIDE_PROTOCOLS — the registry's resolver
     * receives `dataID = { studyUID, seriesUID }` and constructs the
     * DICOMWebTileSource on demand. Result is JSON-serializable, unlike
     * the pre-built TileSource bypass it replaces.
     */
    _makeDataOverride(studyUID, seriesUID, role = "wsi", extra = null) {
        return {
            dataID: { studyUID, seriesUID, role, ...(extra || null) },
            protocol: "dicom",
        };
    }

    /* ---------------------------------------------------------------- */
    /* Public read API                                                   */
    /*                                                                   */
    /* Everything below is reachable as `plugin('dicom').<method>` and is */
    /* how the `dicom-browser` plugin — or anything else — drives this    */
    /* one. All of it is READ-ONLY: nothing here opens a slide, mutates   */
    /* `APPLICATION_CONTEXT.config`, or touches the viewer. There are no  */
    /* cross-plugin ES imports (AGENTS.md §0.5), so this API is the only  */
    /* seam, which is exactly why it is worth keeping narrow.             */
    /* ---------------------------------------------------------------- */

    /** @see _makeDataOverride — the public name. */
    makeDataReference(studyUID, seriesUID, role = "wsi", extra = null) {
        return this._makeDataOverride(studyUID, seriesUID, role, extra);
    }

    /** @see _dicomIdentityOf — the public name. */
    identityOf(background) { return this._dicomIdentityOf(background); }

    /** @see _searchToStudyFilters — the public name. */
    searchToStudyFilters(query) { return this._searchToStudyFilters(query); }

    /** Whether this store implements QIDO `/patients`. Memoized. */
    supportsPatients() { return this._supportsPatients(); }

    /** @see _shallowWsiItemsForStudy — the public name. */
    shallowWsiItemsForStudy(studyUID, search = "") {
        return this._shallowWsiItemsForStudy(studyUID, search);
    }

    /**
     * One patient by ID, for restoring a browser's location after a reload
     * without paging the whole listing. Degrades to a bare `{patientID}` rather
     * than failing: everything downstream needs only the ID.
     */
    async lookupPatientById(patientID) {
        if (!patientID) return null;
        try {
            const params = new URLSearchParams({ limit: "1", offset: "0", PatientID: patientID });
            const { rows } = await DicomTools.qidoSafeWithMeta(this._client, `/studies?${params}`, this.STUDY_PROJECTION, BROWSER_LANE);
            if (rows?.[0]) return this.parsePatient(rows[0]);
        } catch (e) {
            console.debug("[dicom] patient lookup failed", e);
        }
        return { patientID };
    }

    /**
     * A series rendered as an image Blob, for listing thumbnails.
     *
     * `previewInstanceUID` (a WSI OVERVIEW/LABEL instance) is the cheap path when
     * the caller has one. It very often does not: only `groupSeriesInstances`
     * populates it, so a radiology series never has one and a background restored
     * from a session loses it (`dicom-browser`'s `backgroundToCustomItem` can only
     * recover study/series from the data reference). Falling back to *any*
     * instance of the series is what stops those cards rendering as empty boxes.
     *
     * Null only when there is genuinely nothing to render — the caller then keeps
     * its placeholder or falls through to a live render.
     */
    async fetchSeriesPreview({ studyUID, seriesUID, previewInstanceUID } = {}) {
        if (!studyUID || !seriesUID) return null;
        try {
            const instanceUID = previewInstanceUID
                || await DicomTools.pickPreviewInstance(this._client, studyUID, seriesUID);
            if (!instanceUID) return null;
            return await DicomTools.fetchRenderedInstance(this._client, studyUID, seriesUID, instanceUID);
        } catch (e) {
            console.debug("[dicom] item preview unavailable:", e?.message ?? e);
            return null;
        }
    }

    /**
     * SEG / Parametric Map series attributable to a slide. Costs one study-wide
     * discovery probe, memoized per study.
     */
    async describeDerived(studyUID, seriesUID) {
        const index = await this._derivedIndexFor(studyUID);
        return DicomTools.derivedSeriesForSlide(index, seriesUID);
    }

    /** Ordered plane model + display chain of a CT/MR/PT/CR/DX/NM series. */
    describeRadiologySeries(studyUID, seriesUID, options = {}) {
        return DicomTools.describeRadiologySeries(this._client, studyUID, seriesUID, options);
    }

    /**
     * Ensure patient/study details for `studyUID` are cached, so the TileSources
     * constructed for it can carry them into `getSensitiveMetadata()`.
     * Idempotent and best-effort — a missing detail costs a card, not a slide.
     */
    async ensureStudyContext(studyUID) {
        if (!studyUID || this.state.studyDetailsByUID.has(studyUID)) return;
        try {
            await this.populateStudyDetails(studyUID);
        } catch (e) {
            console.debug("[dicom] study context unavailable:", e?.message ?? e);
        }
    }

    /**
     * Normalized patient metadata for `studyUID`.
     *
     * Takes the study rather than reading an "active" one: the caller is a
     * TileSource that belongs to exactly one study, and in a multi-viewport grid
     * there is no single active study to read. See the note on `this.state`.
     */
    getPatientDetails(studyUID) { return this.state.patientByStudy.get(studyUID) ?? null; }

    /** Normalized study metadata for `studyUID`. */
    getStudyDetails(studyUID) { return this.state.studyDetailsByUID.get(studyUID) ?? null; }

    /**
     * A live accessor a TileSource can carry for its OWN patient record.
     *
     * Live rather than a snapshot because `ensureStudyContext` is not awaited in
     * `before-open`, so the details are often still in flight when the source is
     * constructed and `getSensitiveMetadata()` reads at call time. Bound to one
     * studyUID so "still in flight" resolves to `null` rather than to whichever
     * study happened to answer first.
     */
    patientAccessorFor(studyUID) {
        if (!studyUID) {
            // Reaching here means a source was built without a study, so it can
            // never resolve a patient. Loud, because the failure it replaces was
            // silent: the accessor used to fall back to plugin-wide state and
            // hand back some other viewer's patient.
            APPLICATION_CONTEXT.log("plugin.dicom")
                .error("tile source constructed without a studyUID; patient metadata unavailable");
            return () => null;
        }
        return () => this.state.patientByStudy.get(studyUID) ?? null;
    }

    /**
     * Resolve a background's DICOM identity (`{studyUID, seriesUID, role}`),
     * whatever shape the entry is in.
     *
     * `dataReference` is index-or-value: a raw `BackgroundItem` straight out of
     * `before-app-init` still carries the inline DataOverride, while anything
     * that has been through the open pipeline is a `BackgroundConfig` exposing
     * the numeric index into `config.data`. `BackgroundConfig.data()` normalizes
     * both (index lookup + `dataID` unwrap); the inline fallback keeps this
     * working if the global is not yet installed.
     *
     * @returns {?{studyUID:string, seriesUID:string, role?:string}}
     */
    _dicomIdentityOf(background) {
        if (!background) return null;

        const resolved = globalThis.BackgroundConfig?.data?.(background);
        if (resolved && typeof resolved === "object") return resolved;

        const ref = background.dataReference;
        const spec = typeof ref === "number" ? APPLICATION_CONTEXT.config?.data?.[ref] : ref;
        if (!spec || typeof spec !== "object") return null;
        return spec.dataID ?? spec;
    }

    /**
     * Study-scoped index of SEG / Parametric Map series, memoized.
     *
     * Building it costs one series listing plus two requests per derived
     * candidate — ~25 requests in a study with a dozen segmentations. Every
     * slide in that study shares the result, so this must never be rebuilt per
     * opened slide. Failures are memoized too: a store that cannot answer the
     * probe should not be asked again on every slide switch.
     */
    async _derivedIndexFor(studyUID) {
        this._derivedIndexCache = this._derivedIndexCache || new Map();
        if (this._derivedIndexCache.has(studyUID)) return this._derivedIndexCache.get(studyUID);

        const pending = DicomTools.getStudyDerivedIndex(this._client, studyUID)
            .catch(e => {
                console.warn(`[dicom] derived-object discovery failed for study ${studyUID}:`, e?.message ?? e);
                return { derived: [], smSeriesCount: 0 };
            });
        this._derivedIndexCache.set(studyUID, pending);
        return pending;
    }

    /**
     * Record what a series resolved `ImageOrientationSlide` to, and say so when a
     * derived object disagrees with the slide it annotates.
     *
     * A slide and its SEG / Parametric Map are separate tile sources, built
     * independently and in no fixed order, so neither can check the other. This
     * is the only place that sees both. The comparison runs on every note, from
     * whichever side arrives second, so the order does not matter.
     *
     * Keyed by study AND series — two studies may legitimately hold series with
     * the same local identity, and keying this way also means the map never needs
     * clearing on a study switch (same reasoning as `_derivedIndexCache`).
     */
    noteSlideOrientation({ studyUID, seriesUID, sourceSeriesUID, degrees }) {
        if (!studyUID || !seriesUID) return;
        this._orientations = this._orientations || new Map();
        const key = uid => `${studyUID}/${uid}`;
        this._orientations.set(key(seriesUID), degrees);

        // Compare in whichever direction is possible: a derived object knows its
        // parent, a slide does not know its overlays — so when the SLIDE lands
        // second, look for derived entries pointing back at it.
        const pairs = sourceSeriesUID
            ? [[seriesUID, sourceSeriesUID, degrees, this._orientations.get(key(sourceSeriesUID))]]
            : [...(this._derivedParents || new Map())]
                .filter(([, parent]) => parent === seriesUID)
                .map(([derivedUID]) => [derivedUID, seriesUID, this._orientations.get(key(derivedUID)), degrees]);

        if (sourceSeriesUID) {
            this._derivedParents = this._derivedParents || new Map();
            this._derivedParents.set(seriesUID, sourceSeriesUID);
        }

        for (const [derivedUID, parentUID, derivedDeg, parentDeg] of pairs) {
            if (derivedDeg === undefined || parentDeg === undefined) continue;
            if (derivedDeg === parentDeg) continue;
            console.warn(
                `[dicom] orientation mismatch in study ${studyUID}: overlay ${derivedUID} ` +
                `resolves to ${derivedDeg}° but the slide it annotates (${parentUID}) ` +
                `resolves to ${parentDeg}°. They will not align. Check ` +
                `ImageOrientationSlide (0048,0102) on both series.`);
        }
    }

    /**
     * Marker stamped on generated visualizations so a re-open reuses the entry
     * instead of appending a duplicate. It also survives a session export, which
     * means a re-imported session will not grow a second copy.
     *
     * NOT underscore-prefixed: the session serializers (`safeStringify` in
     * `src/app.ts`, the renderer's own export) drop every key starting with `_`.
     * As `__dicomOverlaysFor` the marker was gone after each page reload, so every
     * reload appended another copy of the visualization and of its data entries.
     */
    static OVERLAY_MARKER = "dicomOverlaysFor";

    /**
     * Marks a shader layer whose `params` this plugin filled in from the server
     * rather than the session author. Everything under it is re-derivable, so a
     * session export can drop it and keep the bundle small — and a re-open picks
     * up whatever the store says today.
     */
    static AUTO_PARAMS_MARKER = "__dicomAuto";

    /**
     * Build the visualization that renders a slide's derived objects, appending
     * their data entries to the live config.
     *
     * Each derived series becomes one entry in `config.data` plus one shader in
     * a visualization dedicated to this background. The open pipeline
     * (assemble-render-output.ts) resolves `dataReferences` to OSD world indices
     * and opens the extra tiled images, so nothing else has to change.
     *
     * Only the first overlay is visible. A slide commonly carries several
     * renderings of the same thing (a BINARY and a FRACTIONAL map of one
     * segmentation), and painting them simultaneously just double-covers the
     * tissue; the rest are listed in the shader panel one click away.
     *
     * @param {?string[]} [only] explicit series UIDs from the session. When
     *   given, discovery is skipped entirely — naming the objects costs nothing,
     *   whereas `"auto"` pays for a study-wide probe.
     * @returns {Promise<?object>} the visualization, or null when there is nothing to show
     */
    async _buildOverlayVisualization(studyUID, seriesUID, slideName = "", only = null) {
        const index = await this._derivedIndexFor(studyUID);
        let derived = DicomTools.derivedSeriesForSlide(index, seriesUID);

        if (Array.isArray(only)) {
            const wanted = new Set(only);
            const found = derived.filter(d => wanted.has(d.seriesUID));
            for (const uid of wanted) {
                if (!found.some(d => d.seriesUID === uid)) {
                    // Say which one, rather than silently rendering fewer
                    // overlays than the session declared.
                    console.warn(`[dicom] requested derived series ${uid} is not attributable to ${seriesUID}`);
                }
            }
            derived = found;
        }

        if (!derived.length) return null;

        const config = APPLICATION_CONTEXT.config;
        if (!Array.isArray(config.data)) config.data = [];

        // Reuse an entry that already names this derived object. The visualization
        // marker is the first line of defence against re-appending; this is the
        // second, so a visualization that had to be rebuilt (marker lost, entry
        // removed by the user) does not also grow `config.data`.
        const dataIndexFor = (d) => {
            const existing = config.data.findIndex(entry => {
                const id = entry?.protocol === "dicom" ? entry.dataID : null;
                return id && id.studyUID === studyUID && id.seriesUID === d.seriesUID
                    && id.role === d.kind && id.sourceSeriesUID === seriesUID;
            });
            if (existing >= 0) return existing;
            return config.data.push(
                this._makeDataOverride(studyUID, d.seriesUID, d.kind, { sourceSeriesUID: seriesUID })
            ) - 1;
        };

        const shaders = {};
        derived.forEach((d, order) => {
            const dataIndex = dataIndexFor(d);

            // An object carrying its own Palette Color LUT arrives display-ready
            // (the tile source bakes the whole DICOM chain), so it needs a
            // passthrough shader — the parametric one would try to colour-map an
            // already-coloured tile.
            const type = d.kind === "seg" ? "dicom-seg"
                : (d.hasPalette ? "identity" : "dicom-parametric");

            shaders[`dicom-${d.kind}-${d.seriesUID}`] = {
                type,
                name: d.label || this.t(d.kind === "seg" ? 'overlay.segmentation' : 'overlay.parametricMap'),
                dataReferences: [dataIndex],
                visible: order === 0 ? 1 : 0,
                // A parametric map is quantitative: windowing it means nothing once the
                // first pass has quantized the samples to 8 bits and clamped them to [0,1].
                // The renderer's data-driven negotiation would reach the same conclusion
                // from the half-float packs, but stating it here also covers the case where
                // the tiles have not arrived yet. Honoured while the renderer option
                // `precision` is "auto"; see APPLICATION_CONTEXT option `webGlPrecision`.
                ...(type === "dicom-parametric" ? { precision: "float16" } : {}),
                // Only what the chosen layer actually declares. A param no layer
                // reads is not merely noise: `_sanitizeShaderParams` drops
                // undeclared keys on a shader-type change, and the renderer warns
                // that it ignored them — which is true, and was true of the VOI
                // keys on a SEG and of all of them on `identity`, whose palette
                // comes from the object itself.
                params: type === "dicom-seg"
                    // Segment colours/labels come from the DICOM object, so the
                    // overlay looks the way its author intended before the user
                    // touches a single control.
                    ? { segments: d.segments || [] }
                    : type === "dicom-parametric"
                        // Parametric maps ship normalized samples plus the range
                        // needed to read them back in real-world units, and the
                        // object's own window as the initial view.
                        ? {
                            units: d.units || null,
                            valueRange: d.valueRange || null,
                            voiPresets: d.voiPresets || [],
                        }
                        : {},
            };
        });

        return {
            name: this.t('overlay.visualizationName', { slide: slideName }).trim(),
            [this.constructor.OVERLAY_MARKER]: seriesUID,
            shaders,
        };
    }

    /**
     * Do what the session asked for, and nothing else.
     *
     * One `before-open` handler covers the three things a `dataID` can request:
     *
     * - `expand: "case"` — materialize every renderable series of the study as
     *   sibling backgrounds (see {@link expandCase}).
     * - `derived: "auto" | ["<seriesUID>", …]` — attach SEG / Parametric Map
     *   overlays to this slide.
     * - `role: "radiology"` — fill in the `dicom-window` shader's params from
     *   the series' own display chain, so a session can declare the layer
     *   without hand-authoring Hounsfield ranges.
     *
     * A monochrome slide gets the same `dicom-window` layer, for the same reason
     * and under the same "only when the background declares nothing" rule — see
     * {@link _fillSlideWindowShaderParams}. It is not asked for by the `dataID`
     * because it is not a choice: whether a slide carries intensity or colour is
     * a property of the data.
     *
     * A background that asks for none of them gets none of them. This is the
     * whole difference between this plugin and its predecessor, which probed
     * every study for derived objects on every open.
     *
     * `before-open` is the right hook because it is common to boot and to every
     * runtime slide switch, and because the pipeline reads back
     * `event.visualizationIndex` / `event.visualization` / `event.background`
     * and the live `config.visualizations` / `config.data` arrays afterwards —
     * so appending here is picked up for this very open.
     *
     * Completing an under-specified `dataID` is a different job and needs an
     * earlier hook — see {@link _completeSessionDataIds}.
     */
    _registerSessionDrivenExpansion() {
        // Completion runs on `before-refresh`, NOT on `before-open`.
        //
        // `before-open` fires only for the background a viewer is opening, but
        // it is not the only thing that resolves a protocol: the slide
        // switcher's thumbnails go through `navigatorThumbnail` ->
        // `SLIDE_PROTOCOLS.resolveBackground` for EVERY background in the
        // catalog (`src/classes/osd/tools.ts`), with no open and no event. An
        // incomplete `dataID` left in `config.data` therefore reaches
        // `createTileSource` on paths that never had a chance to fill it in.
        //
        // `before-refresh` is awaited once per open cycle with the live
        // `config.data` / `config.background`, before any `bgUrlFromEntry` call
        // and before `applyBeforeOpenMutations` (viewer-open-pipeline.ts), so
        // fixing the config up here is seen by every consumer afterwards.
        VIEWER_MANAGER.addHandler('before-refresh', async (event) => {
            try {
                await this._completeSessionDataIds(event);
            } catch (e) {
                // A dataID that could not be completed fails loudly at
                // `createTileSource`; it must not take the whole refresh with it.
                console.warn("[dicom] dataID completion failed:", e?.message ?? e);
            }
        });

        // A slide-switcher card renders its thumbnail through the very same
        // shader resolution the viewport uses, but for a background that is not
        // open — so `before-open` never ran and nothing filled the window
        // parameters in. This is the hook that exists for exactly that
        // (`_resolvePreviewShaderMap` step 3, src/classes/osd/tools.ts): answer
        // for our own slides instead of mutating `config.background` off the
        // open path. Without it a CT previews as a blank card, because the
        // renderer windows Hounsfield-normalized samples against `{0, 1}`.
        VIEWER_MANAGER.addHandler('get-preview-shader', async (event) => {
            try {
                if (Array.isArray(event?.shaders) && event.shaders.length) return;
                const id = event?.dataId?.dataID ?? event?.dataId;
                if (id?.role !== "radiology" || !id.studyUID || !id.seriesUID) return;
                const shaders = await this._radiologyShaderLayers(id, event.background?.shaders);
                if (shaders) event.shaders = shaders;
            } catch (e) {
                // A thumbnail is decoration; never let it break the card.
                console.debug("[dicom] preview shader resolution failed:", e?.message ?? e);
            }
        });

        VIEWER_MANAGER.addHandler('before-open', async (event) => {
            try {
                const declared = this._dicomIdentityOf(event?.background);
                if (!declared?.studyUID) return;

                // Patient/study details back `getSensitiveMetadata()` and the
                // slide-info "Clinical information" card. Deliberately NOT
                // awaited: `before-open` is awaited by the open pipeline
                // (viewer-open-pipeline.ts), so anything awaited here delays
                // the tile source's very construction — and this is a UI card,
                // not a precondition for rendering. The tile sources read the
                // details through a live accessor (see `createTileSource`), so
                // a late arrival still lands.
                this.ensureStudyContext(declared.studyUID);

                // Normally a no-op: `before-refresh` completed every dataID in
                // the config before anything resolved. Kept as the backstop for
                // an open that did not come through a refresh cycle, and it is
                // free when there is nothing to do.
                const id = declared;
                if (this._needsCompletion(id) && !await this._completeDataIdInPlace(id)) return;

                if (id.expand === "case") await this._expandCaseForEvent(event, id);
                if (id.role === "radiology") await this._fillRadiologyShaderParams(event, id);
                else if (!id.role || id.role === "wsi") await this._fillSlideWindowShaderParams(event, id);
                await this._attachRequestedOverlays(event, id);
            } catch (e) {
                // These are features; a slide that fails to open is a broken
                // viewer. Never let this throw take the slide with it.
                console.warn("[dicom] session-driven expansion failed:", e?.message ?? e);
            }
        });
    }

    /**
     * Does this `dataID` name less than a tile source needs?
     *
     * Two gaps, both fillable from the study's own series listing:
     *
     * - **no `seriesUID`, with `expand: "case"`** — the session asked for the
     *   whole study, which is all an external system usually knows. A primary
     *   series is picked (see {@link _pickPrimarySeries}).
     * - **no `role`** — without it a CT handed over as a bare
     *   `{studyUID, seriesUID}` falls to the `"wsi"` default and builds a
     *   pyramid source against a stack of slices, which fails in a way that
     *   reads like a broken store.
     */
    _needsCompletion(id) {
        if (!id || typeof id !== "object" || !id.studyUID) return false;
        if (!id.seriesUID) return id.expand === "case";
        return !id.role;
    }

    /**
     * Complete every under-specified DICOM `dataID` in the session, before
     * anything resolves one.
     *
     * Runs on `before-refresh` rather than `before-open` because a background
     * is resolved by more than the open pipeline — the slide switcher builds a
     * thumbnail for every entry in the catalog, and that path constructs a tile
     * source with no event to complete anything first.
     *
     * Only the `name` of a placeholder background is corrected, never its `id`:
     * `BackgroundConfig` registers itself in a module-level registry keyed on
     * `id` (`src/classes/background-config.ts`), so renaming one after the fact
     * desyncs the registry and every id resolver that reads from it.
     */
    async _completeSessionDataIds(event) {
        const specs = Array.isArray(event?.data) ? event.data : [];
        const placeholders = new Map();     // dataID object -> chosen series
        const jobs = [];

        for (const spec of specs) {
            const id = spec && typeof spec === "object" && spec.dataID ? spec.dataID : spec;
            if (!this._needsCompletion(id)) continue;
            // Only a study-only dataID stands in for a series it cannot name;
            // filling in a `role` leaves the background's own name alone.
            const isPlaceholder = !id.seriesUID;
            jobs.push(this._completeDataIdInPlace(id).then(chosen => {
                if (chosen && isPlaceholder) placeholders.set(id, chosen);
            }));
        }
        if (!jobs.length) return;

        // Concurrent, but the listing is memoized per study, so several
        // incomplete dataIDs on one study still cost a single request.
        await Promise.all(jobs);
        if (!placeholders.size) return;

        // `friendlySeriesName` translates, and the name it returns is frozen into
        // `background.name` — from there it is copied into the shader-layer name
        // and the navigator title and never recomputed. Losing the race with the
        // locale fetch therefore shows a raw `series.*` key for the whole session.
        await this._localeReady;

        for (const background of (Array.isArray(event?.background) ? event.background : [])) {
            const chosen = placeholders.get(this._dicomIdentityOf(background));
            if (chosen) {
                background.name = this.friendlySeriesName(chosen.seriesUID, chosen);
            }
        }
    }

    /**
     * Fill a single `dataID`'s gaps, **mutating it in place**.
     *
     * In place, not replaced: `BackgroundConfig` holds the data spec by object
     * identity (`_rawValue`) and derives `dataReference` from
     * `indexOf(_rawValue)` (`src/classes/background-config.ts`), so swapping the
     * spec for a new object orphans the background's reference. Mutating also
     * keeps whatever else the author wrote — `expand`, `derived`, `subVolume` —
     * without having to enumerate it.
     *
     * @returns the series it resolved to, or `null` when it could not
     */
    async _completeDataIdInPlace(id) {
        const needsSeries = !id.seriesUID;

        let series;
        try {
            series = await this.seriesConfigForStudy(id.studyUID);
        } catch (e) {
            console.warn(`[dicom] series listing for study ${id.studyUID} failed:`, e?.message ?? e);
            return null;
        }

        let chosen;
        if (needsSeries) {
            chosen = this._pickPrimarySeries(series);
            if (!chosen) {
                console.warn(
                    `[dicom] study ${id.studyUID} holds no renderable series; ` +
                    `nothing to open for expand: "case"`);
                return null;
            }
            id.seriesUID = chosen.seriesUID;
            console.info(
                `[dicom] study ${id.studyUID}: series ${chosen.seriesUID} ` +
                `(${chosen.modality || "?"}) is the case's primary`);
        } else {
            chosen = series.find(s => s.seriesUID === id.seriesUID);
            // Not in the listing (a SEG/SR the filter drops, or a store that
            // does not list it): leave the role to the protocol's own default.
            if (!chosen) return null;
        }

        // Author-supplied always wins.
        if (!id.role) {
            id.role = DicomTools.RADIOLOGY_MODALITIES.has(chosen.modality) ? "radiology" : "wsi";
        }
        return chosen;
    }

    /**
     * Which series of a study to open when the session named only the study.
     *
     * A slide wins over radiology: this is a pathology viewer, and a study
     * holding both is a slide with imaging context attached rather than the
     * other way round. Slide means `SM` specifically, not "not radiology" — the
     * listing keeps modalities this viewer has no reader for (OT, DOC, …), and
     * one of those outranking a CT would open a background that renders nothing.
     *
     * Within the winning class the lowest SeriesNumber is the conventional first
     * series of an acquisition; series without one sort last rather than to the
     * front, and a listing with no numbers at all keeps its server order.
     */
    _pickPrimarySeries(series) {
        const candidates = (series || []).filter(s => s?.seriesUID);
        if (!candidates.length) return null;
        const slides = candidates.filter(s => s.modality === "SM");
        const radiology = candidates.filter(s => DicomTools.RADIOLOGY_MODALITIES.has(s.modality));
        const pool = slides.length ? slides : (radiology.length ? radiology : candidates);
        const rank = (s) => {
            const n = Number(s.seriesNumber);
            return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
        };
        return pool.reduce((best, s) => rank(s) < rank(best) ? s : best, pool[0]);
    }

    /**
     * `dataID.expand === "case"`: open every renderable series of the study.
     *
     * Applied through the additive open idiom (`dataMode`/`backgroundMode`
     * `"merge"`), so `config.background` — the catalog of available slides —
     * grows while `params.activeBackgroundIndex` decides what is on screen.
     * Deferred out of the handler with `queueMicrotask` + a re-entrancy guard:
     * `openViewerWith` runs the very pipeline whose `before-open` we are inside.
     */
    async _expandCaseForEvent(event, id) {
        if (this._expandingCase) return;
        const key = `${id.studyUID}::${id.seriesUID ?? ""}`;
        this._expandedCases = this._expandedCases || new Set();
        if (this._expandedCases.has(key)) return;
        this._expandedCases.add(key);

        const built = await this.buildCaseSession(id.studyUID, { exclude: id.seriesUID });
        if (!built.background.length) {
            console.info(`[dicom] study ${id.studyUID} holds no additional renderable series`);
            return;
        }

        console.info(`[dicom] expanding study ${id.studyUID} into ${built.background.length} additional background(s)`);
        queueMicrotask(async () => {
            this._expandingCase = true;
            try {
                await APPLICATION_CONTEXT.openViewerWith(
                    built.data, built.background, undefined, undefined, undefined,
                    { dataMode: "merge", backgroundMode: "merge" });
            } catch (e) {
                console.warn("[dicom] case expansion could not be applied:", e?.message ?? e);
            } finally {
                this._expandingCase = false;
            }
        });
    }

    /**
     * Give a radiology background its `dicom-window` layer, and fill that
     * layer's params from the series itself.
     *
     * The alternative is making every session author a Hounsfield range and a
     * preset list by hand, which is both tedious and a place to be silently
     * wrong. Author-supplied params always win, and the array is REPLACED rather
     * than mutated so the objects the author wrote are never aliased.
     *
     * The layer itself is supplied only when the background declares **no**
     * shaders at all: a quantitative series rendered through the implicit
     * `identity` layer is unreadable, and there is exactly one right answer. A
     * background that lists shaders without a `dicom-window` among them has made
     * a choice, and is left as written.
     *
     * Auto-filled entries are stamped so a session export can drop them: they
     * are derivable from the server and would only bloat the bundle.
     */
    async _fillRadiologyShaderParams(event, id) {
        const background = event?.background;
        if (!background || !id.seriesUID) return;

        const filled = await this._radiologyShaderLayers(id, background.shaders);
        if (filled) background.shaders = filled;
    }

    /**
     * The `dicom-window` layer(s) for a radiology series, with params resolved
     * from the series itself.
     *
     * Shared by the open path ({@link _fillRadiologyShaderParams}) and the
     * preview path (`get-preview-shader`) because both need exactly the same
     * answer — a thumbnail rendered with different window parameters than the
     * viewport is a picture of a slide the user is not about to see.
     *
     * @param {object} id the completed DICOM dataID
     * @param {object[]} [authored] shaders the background declares, if any
     * @returns {Promise<object[]|null>} the layer array, or null to change nothing
     */
    async _radiologyShaderLayers(id, authored) {
        let shaders = authored;
        if (!Array.isArray(shaders) || !shaders.length) {
            shaders = [{ type: "dicom-window" }];
        }
        if (!shaders.some(s => s?.type === "dicom-window")) return null;

        const d = await DicomTools.describeRadiologySeries(this._client, id.studyUID, id.seriesUID,
            { subVolume: id.subVolume });
        if (!d || d.error) {
            console.warn(`[dicom] cannot describe radiology series ${id.seriesUID}: ${d?.error ?? "not radiology"}`);
            return null;
        }

        const auto = {
            valueRange: d.valueRange,
            voiPresets: d.voiPresets,
            units: d.units,
            modality: d.modality,
            invert: d.invert,
        };

        return shaders.map(s => s?.type === "dicom-window"
            ? {
                ...s,
                // Windowing a sample the first pass already quantized to 8 bits
                // is meaningless; the half-float packs say so too, but this holds
                // before the first tile arrives.
                precision: s.precision ?? "float16",
                [this.constructor.AUTO_PARAMS_MARKER]: true,
                params: { ...auto, ...(s.params || null) },
            }
            : s);
    }

    /**
     * Give a **monochrome slide** the `dicom-window` layer, so window/level is
     * something the user can reach.
     *
     * A fluorescence or multiplex-IHC optical path stores intensity, and its
     * values commonly occupy a narrow part of the 8-bit range — the picture is
     * then correct and nearly unreadable, with no control anywhere in the UI to
     * say so. The layer that fixes that already exists; it was simply only ever
     * mounted for radiology.
     *
     * **This does not change the default picture.** The layer opens on the full
     * stored range, which is the identity mapping, and the tile source stops
     * baking exactly the identity table it was baking before
     * (`canDeferVoiToShader`). What arrives is a shader panel with a window
     * centre and width the user can move — nothing more, until they move it.
     *
     * Colour slides, monochrome slides that declare their own window, and
     * anything wider than 8 bits are left exactly as they were: the descriptor
     * comes back `null` and no layer is added.
     */
    async _fillSlideWindowShaderParams(event, id) {
        const background = event?.background;
        if (!background || !id.seriesUID) return;

        const filled = await this._monochromeSlideShaderLayers(id, background.shaders);
        if (filled) background.shaders = filled;
    }

    /**
     * The `dicom-window` layer for a monochrome slide, or `null` to change
     * nothing.
     *
     * Same rule as {@link _radiologyShaderLayers}: a background that lists
     * shaders has made a choice and is left as written. Unlike that method there
     * is no `precision` hint — slide tiles are 8-bit RGBA and the sample IS the
     * stored value, so there is no float target to ask for and nothing that a
     * higher-precision first pass would recover.
     *
     * @param {object} id the completed DICOM dataID
     * @param {object[]} [authored] shaders the background declares, if any
     * @returns {Promise<object[]|null>}
     */
    async _monochromeSlideShaderLayers(id, authored) {
        if (Array.isArray(authored) && authored.length) return null;

        const d = await DicomTools.describeMonochromeSlide(this._client, id.studyUID, id.seriesUID);
        if (!d) return null;

        return [{
            type: "dicom-window",
            [this.constructor.AUTO_PARAMS_MARKER]: true,
            params: {
                valueRange: d.valueRange,
                voiPresets: d.voiPresets,
                units: d.units,
                modality: d.modality,
                invert: d.invert,
            },
        }];
    }

    /**
     * `dataID.derived`: attach SEG / Parametric Map overlays this session asked
     * for. `"auto"` discovers everything attributable to the slide; an array
     * names the series explicitly and costs no discovery probe at all.
     */
    async _attachRequestedOverlays(event, id) {
        if (id.derived === undefined || id.derived === null) return;
        return this.attachDerivedOverlays(event, id, id.derived);
    }

    /**
     * Attach derived-object overlays to an opening background.
     *
     * Public because the decision to do this *without being asked* belongs to
     * whoever has an opinion about what the viewer should show — the
     * `dicom-browser` plugin — while the mechanics (discovery, data-entry
     * appending, the reuse marker) belong here. Session-declared `dataID.derived`
     * routes through the same method.
     *
     * @param {object} event the `before-open` event
     * @param {{studyUID: string, seriesUID: string, role?: string}} id
     * @param {"auto"|string[]} requested `"auto"` discovers; an array names the
     *   series explicitly and costs no discovery probe.
     */
    async attachDerivedOverlays(event, id, requested) {
        if (!requested || !id?.seriesUID || !id?.studyUID) return;

        const config = APPLICATION_CONTEXT.config;
        const visualizations = Array.isArray(config.visualizations) ? config.visualizations : [];
        const marker = this.constructor.OVERLAY_MARKER;

        // The opening background arrives carrying whatever `visualizationIndex`
        // its entry last held, which after a slide change is the PREVIOUS
        // slide's. If that is one of our generated overlay visualizations and it
        // belongs to a different series, it is not ours to keep: its shaders
        // reference the other slide's `config.data` entries, so the old overlays
        // would survive the change while the new background loses its own layer
        // — a blank slide under someone else's masks.
        //
        // Clearing needs an explicit `null`: the pipeline reads `undefined` as
        // "no opinion" and keeps the seeded value, and only `null` as "no
        // visualization for this slide" (`viewer-open-pipeline.ts`, the
        // `event.visualizationIndex === null` branch). An author-written
        // visualization carries no marker and is left alone.
        const dropInheritedOverlay = () => {
            const seeded = event.visualizationIndex;
            if (!Number.isInteger(seeded)) return;
            const seededViz = visualizations[seeded];
            if (seededViz && seededViz[marker] !== undefined && seededViz[marker] !== id.seriesUID) {
                event.visualizationIndex = null;
            }
        };

        if (id.role && id.role !== "wsi" && id.role !== "radiology") {
            dropInheritedOverlay();
            return;
        }

        // Already attached for this slide (re-open, or a restored session that
        // carries the generated entry) — reuse it rather than append a copy.
        const existing = visualizations.findIndex(v => v && v[marker] === id.seriesUID);
        if (existing >= 0) {
            event.visualizationIndex = existing;
            // Reused, but not frozen: the marker survives a session export, so
            // without this a saved session would never show an object stored
            // after it was saved, nor one added to `derived` by hand.
            // Nothing can be added without the renderer's shader layers.
            const merged = registerDicomShaderLayers() ? await this._topUpOverlayVisualization(
                visualizations[existing], id, event.background?.name || "", requested) : null;
            if (merged) event.visualization = merged;
            return;
        }

        // No renderer, no overlays — but the slide must still open.
        if (!registerDicomShaderLayers()) {
            dropInheritedOverlay();
            return;
        }

        const built = await this._buildOverlayVisualization(
            id.studyUID, id.seriesUID, event.background?.name || "",
            Array.isArray(requested) ? requested : null);
        if (!built) {
            dropInheritedOverlay();
            console.info(`[dicom] no derived objects attributable to series ${id.seriesUID}`);
            return;
        }

        // Index assignment through the event: the pipeline writes
        // `config.visualizations[visualizationIndex] = event.visualization`
        // and stamps the index onto the background entry.
        event.visualizationIndex = visualizations.length;
        event.visualization = built;
        console.info(
            `[dicom] attached ${Object.keys(built.shaders).length} overlay(s) to ${id.seriesUID} ` +
            `as visualization #${event.visualizationIndex}`);
    }

    /**
     * Add the derived objects a reused overlay visualization does not show yet.
     *
     * Only ever ADDS, and adds hidden: layers already there keep whatever the
     * user did to them. An explicit list is checked against the entry first, so
     * the common case — nothing new — costs no request; `"auto"` asks the store,
     * as the first open did.
     *
     * @returns {Promise<?object>} a new visualization object, or null when the
     *   existing one is complete (or nothing can be built right now)
     */
    async _topUpOverlayVisualization(existing, id, slideName, requested) {
        const shaders = existing?.shaders && typeof existing.shaders === "object" ? existing.shaders : {};
        const has = (uid) => Object.keys(shaders).some(key => key.startsWith("dicom-") && key.endsWith(`-${uid}`));

        let only = null;
        if (Array.isArray(requested)) {
            only = requested.filter(uid => typeof uid === "string" && !has(uid));
            if (!only.length) return null;
        }

        let built;
        try {
            built = await this._buildOverlayVisualization(id.studyUID, id.seriesUID, slideName, only);
        } catch (e) {
            // The slide and the overlays it already has must still open.
            console.warn(`[dicom] could not refresh the overlays of series ${id.seriesUID}`, e);
            return null;
        }
        const added = Object.entries(built?.shaders ?? {}).filter(([key]) => !(key in shaders));
        if (!added.length) return null;

        console.info(`[dicom] added ${added.length} new overlay(s) to ${id.seriesUID}`);
        return {
            ...existing,
            shaders: { ...shaders, ...Object.fromEntries(added.map(([key, shader]) => [key, { ...shader, visible: 0 }])) },
        };
    }

    /**
     * The "view whole case" primitive: config fragments for every renderable
     * series of a study.
     *
     * **Returns configuration; applies nothing.** Whoever asked — the session
     * via `expand: "case"`, or the `dicom-browser` plugin — decides what to do
     * with it. That is what keeps this plugin from having an opinion about what
     * the viewer shows.
     *
     * @param {string} studyUID
     * @param {object} [opts]
     * @param {string} [opts.exclude] a series already open, left out of the result
     * @returns {Promise<{data: object[], background: object[]}>}
     */
    async buildCaseSession(studyUID, opts = {}) {
        // See `_completeSessionDataIds`: the name built below is frozen into the
        // session, so it must not lose the race with the locale fetch.
        const [series] = await Promise.all([
            this.seriesConfigForStudy(studyUID),
            this._localeReady,
        ]);
        const background = [];
        const data = [];

        for (const s of series) {
            if (!s.seriesUID || s.seriesUID === opts.exclude) continue;
            const reference = this.makeDataReference(studyUID, s.seriesUID,
                DicomTools.RADIOLOGY_MODALITIES.has(s.modality) ? "radiology" : "wsi");
            data.push(reference);
            // Deliberately NO `shaders` entry, not even for a radiology series.
            // `_fillRadiologyShaderParams` supplies the `dicom-window` layer AND
            // its `precision: "float16"` on open, from the series itself. Authoring
            // a param-less stub here looked equivalent but was strictly worse: an
            // authored shader array wins over the owner's answer in
            // `_resolvePreviewShaderMap` (src/classes/osd/tools.ts), so every
            // closed-slide thumbnail rendered a Hounsfield-normalized texture
            // through a window built from the `{min: 0, max: 1}` fallback in
            // `voi-controls.mjs` — a blank card.
            background.push({
                id: s.seriesUID,
                name: this.friendlySeriesName(s.seriesUID, s),
                dataReference: reference,
            });
        }

        return { data, background };
    }

    /**
     * Build a human-readable display name for a series. Used at boot time
     * (before the per-instance WSI label is available) so the open-slide
     * chips and slide-info show something nicer than a 64-char UID. When a
     * series metadata blob is available (description / number / body part),
     * uses it; otherwise falls back to a short UID tail.
     *
     * Translated — `await this.whenLocaleReady()` before calling, or the name it
     * returns can be a raw `series.*` key, and that key is frozen into
     * `background[].name` for the rest of the session.
     */
    /**
     * Await before formatting anything with {@link friendlySeriesName}.
     *
     * Public because the label is DICOM's, not the caller's: `dicom-browser`
     * awaiting its OWN `_localeReady` does not help — the keys live in this
     * plugin's namespace. And the result is frozen into `background[].name`,
     * from which it is copied into the shader-layer name and the navigator title
     * and never recomputed, so losing the race shows a raw `series.*` key for
     * the rest of the session rather than only until the bundle lands.
     */
    whenLocaleReady() {
        return this._localeReady;
    }

    friendlySeriesName(seriesUID, meta = null) {
        const tail = seriesUID ? String(seriesUID).slice(-6) : "";
        const fallback = tail
            ? this.t('series.fallbackTail', { tail })
            : this.t('series.fallbackGeneric');
        if (!meta) return fallback;
        // Cleaned here as well as at the parse sites: a caller may hand us a
        // series object assembled somewhere else entirely, and "," is not a name.
        const desc = DicomTools.cleanText(meta.description);
        if (desc) {
            const bodyPart = DicomTools.cleanText(meta.bodyPart);
            const suffix = bodyPart ? ` (${bodyPart})` : "";
            return `${desc}${suffix}`;
        }
        if (meta.seriesNumber != null) return this.t('series.fallbackNumbered', { number: meta.seriesNumber, tail });
        return fallback;
    }

    /**
     * Register a factory-style slide protocol that constructs a
     * DICOMWebTileSource from the DataID's { studyUID, seriesUID }. Plugin
     * config (serviceUrl, useRendered, patientDetails, frameOrder) is captured
     * via closure so each resolve uses the live plugin state.
     */
    _registerSlideProtocol() {
        const plugin = this;
        // Per-protocol HttpClient configuration. Deployments can opt into a
        // server-side proxy alias + custom auth context by setting `httpClient`
        // on the plugin's include.json (see commented example). Default routes
        // direct to the DICOMweb service URL with JWT injected by the main
        // user-auth context — the same shape that worked under the legacy
        // bare-fetch + manual `Authorization: Bearer …` plumbing.
        const httpClientOpts = this.getStaticMeta("httpClient", null) || {
            baseURL: this.serviceUrl,
            // No `types`: resolved per request from the auth module owning the context.
            auth: { required: false }
        };

        // The base every tile source builds its URLs on.
        //
        // MUST be empty when the deployment proxies. `getTileUrl` composes
        // `${baseUrl}/studies/…`, and `XOpatRemoteEndpoint.resolveUrl` returns an
        // absolute URL unchanged — so leaving `serviceUrl` here would send every
        // tile straight to the upstream origin, bypassing the proxy, and
        // `isCrossOriginUrl` would strip the auth headers on the way out. QIDO
        // and metadata (relative paths) would still go through the proxy, so the
        // deployment would half-work, which is the worst way for it to fail.
        // Empty base ⇒ relative paths ⇒ joined onto the proxy's baseURL.
        const tileBaseUrl = httpClientOpts.proxy ? "" : this.serviceUrl;
        window.SLIDE_PROTOCOLS.register({
            id: "dicom",
            label: "DICOMweb",
            httpClient: httpClientOpts,
            createTileSource: (ctx) => {
                const id = ctx.dataID;
                if (!id || typeof id !== "object" || !id.studyUID || !id.seriesUID) {
                    // Strict on purpose. A study-only `{ studyUID, expand: "case" }`
                    // is legal in a session but is resolved to a series by
                    // `_completeSessionDataIds` on `before-refresh`, before
                    // anything gets here. Letting it through would mean picking a
                    // series synchronously, which cannot be done — the reader
                    // class (slide pyramid vs radiology stack) is fixed at
                    // construction and depends on the modality. So reaching this
                    // point means the completion pass did not run for the path
                    // that resolved this background, and that is the bug to fix.
                    throw new Error(
                        `[dicom] protocol "dicom" requires dataID = { studyUID, seriesUID }; ` +
                        `a study-only { studyUID, expand: "case" } must be completed before ` +
                        `resolution and was not. Got ${JSON.stringify(id)}`
                    );
                }
                // `role` selects the reader. Absent (legacy sessions exported
                // before overlays existed) means the slide itself.
                const role = id.role || "wsi";
                if (role === "seg" || role === "pmap") {
                    return new DICOMDerivedTileSource({
                        client: ctx.httpClient,
                        baseUrl: tileBaseUrl,
                        studyUID: id.studyUID,
                        seriesUID: id.seriesUID,
                        kind: role,
                        sourceSeriesUID: id.sourceSeriesUID || null,
                        // An overlay is placed by the same tag as the slide, so it
                        // must honour the same operator override — suppressing the
                        // rotation on one and not the other would misalign them
                        // just as surely as reading it on neither.
                        ignoreSlideOrientation: plugin.ignoreSlideOrientation,
                        reportOrientation: r => plugin.noteSlideOrientation(r),
                    });
                }
                // One role for every radiology modality: which one it is, is a
                // property of the data, not something a session author should be
                // able to get wrong.
                if (role === "radiology") {
                    return new RadiologySeriesTileSource({
                        client: ctx.httpClient,
                        baseUrl: tileBaseUrl,
                        studyUID: id.studyUID,
                        seriesUID: id.seriesUID,
                        subVolume: id.subVolume || null,
                        patientDetails: plugin.patientAccessorFor(id.studyUID),
                    });
                }
                return new DICOMWebTileSource({
                    client: ctx.httpClient,
                    baseUrl: tileBaseUrl,
                    studyUID: id.studyUID,
                    seriesUID: id.seriesUID,
                    useRendered: plugin.useRendered,
                    preferBaselineJpeg: plugin.preferBaselineJpeg,
                    ignoreSlideOrientation: plugin.ignoreSlideOrientation,
                    reportOrientation: r => plugin.noteSlideOrientation(r),
                    // Bound to this source's own study — see `patientAccessorFor`.
                    patientDetails: plugin.patientAccessorFor(id.studyUID),
                    // Namespaced translator for the grouped WSI label; without it
                    // the static query path falls back to the global `$.t` and can
                    // freeze a raw `series.*` key when the bundle has not landed.
                    t: (key, options) => plugin.t(key, options),
                    ...plugin.frameOrder,
                });
            },
            supports: (ctx) => {
                const id = ctx.dataID;
                return !!(id && typeof id === "object" && id.studyUID && id.seriesUID);
            },
        });
    }

    /**
     * Cached HttpClient for DICOMweb requests issued by the plugin itself
     * (slide-info browser, metadata pre-fetching, IO sink). Same instance the
     * TileSources receive via the slide-protocol resolve — registry caches it
     * after first lookup.
     */
    get _client() {
        if (!this.__cachedClient) {
            this.__cachedClient = window.SLIDE_PROTOCOLS.getClientForProtocol("dicom");
        }
        return this.__cachedClient;
    }

    /**
     * Register the DICOM SR annotations IO sink. Called eagerly from the
     * constructor (before `integrateWithSingletonModule('annotations', …)`)
     * so the annotations module's `_initIOPipeline` finds the binding.
     */
    /**
     * Resolve the DICOM slide context for a viewer. DICOM SR is only
     * meaningful when the viewer's tile source carries DICOM metadata;
     * non-DICOM slides return null so callers can decline gracefully.
     * Falls back to the first world item when the scalebar is not wired
     * (mirrors UTILITIES.currentBackgroundIdFor) — without the fallback both
     * SR read and write silently no-op on such viewers.
     */
    _resolveDicomSlide(viewer) {
        if (!viewer) return null;
        let tiledImage = viewer.scalebar?.getReferencedTiledImage?.();
        if (!tiledImage) {
            tiledImage = viewer.world?.getItemAt?.(0);
            if (tiledImage) console.debug("[dicom] resolveSlide: scalebar missing, using first world item");
        }
        const meta = tiledImage?.source?.getMetadata?.()?.imageInfo;
        if (!meta?.frameOfReferenceUID) return null;
        // This viewer's OWN study, not whichever was cached last. The patient
        // here is not merely displayed: it becomes the `PatientID`/`PatientName`
        // of any SR stowed back to the archive (see `annotation-convertor.mjs`),
        // so a cross-viewer mix-up writes one patient's identifiers against
        // another patient's study.
        return { viewer, meta: { ...meta, patient: this.getPatientDetails(meta.studyUID) } };
    }

    /**
     * Per-series SR sync state: last known content hash (what the latest SR
     * on the server holds, as far as this session knows) + whether a remote
     * SR exists at all. Drives the writeBundle dirty check — the IO pipeline
     * flushes on every slide-leave and without the hash every leave would
     * stow a duplicate SR instance.
     */
    _srStateFor(seriesUID) {
        this._srState = this._srState || new Map();
        let st = this._srState.get(seriesUID);
        if (!st) {
            st = { hash: undefined, hasRemoteSR: false };
            this._srState.set(seriesUID, st);
        }
        return st;
    }

    _registerDicomSrSink() {
        const plugin = this;

        const resolveSlide = (ctx) => {
            return plugin._resolveDicomSlide(IO_PIPELINE.viewerFor(ctx));
        };

        IO_PIPELINE.registerSink({
            id: 'dicom-sr-annotations',
            label: 'DICOM SR (annotations)',
            // Declarative, not `accepts: ctx => ctx.ownerId === 'annotations'`:
            // this sink encodes DICOM SR and can only ever serve the
            // annotations module. Saying so here means the pipeline validates
            // bindings at boot (`io:invalid-binding`) instead of discovering
            // the mismatch mid-save — and a dispatch every sink declines is
            // now a refusal, not a silent success.
            supports: { kinds: ['bundle'], owners: ['annotations'] },
            // This sink stores DICOM SR and nothing else. The pipeline asks the
            // annotations module for exactly that, so what arrives here is the
            // finished file — the sink no longer re-encodes from the live canvas
            // behind the pipeline's back.
            formats: { annotations: ['dicom'] },

            // Export: store the SR the pipeline hands us — unless it says
            // nothing new.
            writeBundle: async (ctx, payload) => {
                const slide = resolveSlide(ctx);
                // No DICOM slide for this viewer: answer ok WITHOUT storing. Deliberately
                // not an `accepts` decline — the vacated-slide flush runs without
                // `skipFileFallback`, so a decline here would download a local copy
                // every time a non-DICOM slide with annotations is left.
                if (!slide) return { ok: true };
                try {
                    const state = plugin._srStateFor(slide.meta.seriesUID);
                    // Present for files this session encoded; absent for bytes
                    // of any other origin, which are stored as given.
                    const summary = (await plugin._srFormat).srSummaryOf(payload);
                    if (summary) {
                        // Unchanged since hydration / last stow → nothing to say.
                        // (The baseline hash is captured on slide hydration by the
                        // annotations 'import' listener, see the annotations
                        // integration block.)
                        if (state.hash === summary.hash) return { ok: true };

                        // Never-annotated slide with an empty palette: don't
                        // create noise SRs. Everything else stows — including an
                        // "empty" snapshot (annotations all deleted, palette-only
                        // changes): the new SR supersedes the previous latest, so
                        // stale annotations stop resurrecting and presets persist
                        // without requiring a drawn annotation.
                        if (!summary.hasAnnotations && !summary.hasPresets && !state.hasRemoteSR) return { ok: true };
                    }

                    await DicomTools.stow(plugin._client, slide.meta.studyUID, payload);
                    if (summary) state.hash = summary.hash;
                    state.hasRemoteSR = true;
                    return { ok: true };
                } catch (e) {
                    return { ok: false, refused: true,
                        reason: e?.message ?? String(e),
                        userMessage: plugin.t('sr.stowFailed'),
                        code: 'W_DICOM_STOW' };
                }
            },

            // Import: find the latest SR for the viewer's series and return the
            // raw DICOM buffer, tagged with its format and the slide metadata
            // the decoder needs.
            readBundle: async (ctx) => {
                const slide = resolveSlide(ctx);
                if (!slide) return { ok: true, payload: undefined };
                const client = plugin._client;
                // Scope the SR lookup to this viewer's series via
                // ReferencedSeriesSequence — otherwise both viewers in a
                // multi-viewport open of the same study would hydrate the
                // same (latest-in-study) SR.
                const latest = await DicomTools.findLatestAnnotation(
                    client, slide.meta.studyUID, slide.meta.seriesUID);
                plugin._srStateFor(slide.meta.seriesUID).hasRemoteSR = !!latest;
                if (!latest) return { ok: true, payload: undefined };

                try {
                    const res = await client.fetchRaw(
                        `/studies/${slide.meta.studyUID}/series/${latest.seriesUID}/instances/${latest.sopUID}`,
                        { headers: { Accept: 'application/dicom' } }
                    );
                    const buffer = await res.arrayBuffer();
                    return { ok: true, payload: buffer, format: 'dicom', meta: slide.meta };
                } catch (e) {
                    return { ok: false, refused: true,
                        reason: `WADO-RS ${e?.statusCode ?? ''} ${e?.message ?? ''}`.trim(),
                        userMessage: plugin.t('sr.loadFailed'),
                        code: 'W_DICOM_WADO' };
                }
            },
        });
    }

    /**
     * Whether the server implements the (non-standard) `/patients` QIDO
     * resource. Deployment opt-out: declare `supportsPatients: false` (or
     * true) in include.json to skip the runtime probe — the probe hits
     * /patients on servers that don't implement it (e.g. GCS Healthcare) and
     * produces a loud CORS error in the console even though the JS catch
     * swallows it. The probe result is memoized **per client** in `DicomTools`
     * rather than on `this` — the previous per-instance memo still let the
     * probe go out four times in one measured session.
     */
    async _supportsPatients() {
        const explicit = this.getStaticMeta("supportsPatients", null);
        if (explicit !== null && explicit !== undefined) return !!explicit;
        return DicomTools.supportsPatients(this._client);
    }

    /**
     * Paged patient listing (public listing API). Uses `/patients` when the
     * server supports it, otherwise derives distinct patients from `/studies`
     * with a cross-page dedupe cursor (see _listPatientsDerived).
     * @param {{limit?: number, offset?: number, search?: string}} opts
     *   `search` filters by PatientName (QIDO wildcard match).
     * @return {Promise<{items: object[], total: (number|undefined), level: string}>}
     *   `total` is undefined when the server does not report one.
     */
    async listPatientsPaged({ limit = 50, offset = 0, search = "" } = {}) {
        if (await this._supportsPatients()) {
            const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
            if (search) params.set('PatientName', `*${this._sanitizeQueryValue(search)}*`);
            const { rows, total } = await DicomTools.qidoSafeWithMeta(this._client, `/patients?${params}`, this.STUDY_PROJECTION, BROWSER_LANE);
            const items = (rows || []).map(ds => this.parsePatient(ds));
            return { items, total: total ?? undefined, level: 'patients' };
        }
        return this._listPatientsDerived({ limit, offset, search });
    }

    /**
     * Derived-patients pagination: page through `/studies` accumulating
     * DISTINCT patients until the requested window is filled. The cursor is
     * session-cached per search string — the previous implementation deduped
     * per page only, so the same patient reappeared on every page and the
     * reported total was the *studies* total.
     */
    async _listPatientsDerived({ limit = 50, offset = 0, search = "" } = {}) {
        const key = search || "";
        if (this._derivedPatientsCursor?.key !== key) {
            this._derivedPatientsCursor = { key, patients: [], seen: new Set(), studyOffset: 0, exhausted: false };
        }
        const c = this._derivedPatientsCursor;
        const serverPage = 100;
        while (!c.exhausted && c.patients.length < offset + limit) {
            const params = new URLSearchParams({ limit: String(serverPage), offset: String(c.studyOffset) });
            if (search) params.set('PatientName', `*${this._sanitizeQueryValue(search)}*`);
            const { rows } = await DicomTools.qidoSafeWithMeta(this._client, `/studies?${params}`, this.STUDY_PROJECTION, BROWSER_LANE);
            c.studyOffset += serverPage;
            for (const r of (rows || [])) {
                const p = this.parsePatient(r);
                if (p.patientID && !c.seen.has(p.patientID)) {
                    c.seen.add(p.patientID);
                    c.patients.push(p);
                }
            }
            if (!rows || rows.length < serverPage) c.exhausted = true;
        }
        return {
            items: c.patients.slice(offset, offset + limit),
            // Exact count only once the study list is exhausted; undefined
            // renders as "Page N / ?" instead of a lie.
            total: c.exhausted ? c.patients.length : undefined,
            level: 'patients-derived',
        };
    }

    /**
     * Paged study listing (public listing API) — optionally scoped to a
     * patient and filtered by QIDO study-level attributes.
     * @param {{patientID?: string, filters?: {StudyDate?: string, PatientName?: string,
     *   AccessionNumber?: string, Modality?: string}, limit?: number, offset?: number}} opts
     * @return {Promise<{items: object[], total: (number|undefined), level: string}>}
     */
    async listStudies({ patientID = null, filters = {}, limit = 50, offset = 0 } = {}) {
        const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
        if (patientID) params.set('PatientID', patientID);
        if (filters.StudyDate) params.set('StudyDate', filters.StudyDate);     // e.g. 20240101-20241231
        if (filters.PatientName) params.set('PatientName', filters.PatientName);
        if (filters.AccessionNumber) params.set('AccessionNumber', filters.AccessionNumber);
        if (filters.StudyInstanceUID) params.set('StudyInstanceUID', filters.StudyInstanceUID);
        if (filters.Modality) params.set('Modality', filters.Modality);

        const { rows, total } = await DicomTools.qidoSafeWithMeta(this._client, `/studies?${params}`, this.STUDY_PROJECTION, BROWSER_LANE);
        const items = (rows || []).map(ds => this.parseStudy(ds));
        return { items, total: total ?? undefined, level: 'studies' };
    }

    /**
     * Map the browser search box input onto QIDO study filters:
     * `YYYYMMDD` / `YYYYMMDD-YYYYMMDD` → StudyDate, `acc:<value>` →
     * AccessionNumber, a dotted-numeric OID → StudyInstanceUID, anything else →
     * PatientName wildcard.
     *
     * The UID branch matters: a StudyInstanceUID is the most natural thing to
     * paste into the box (it is what the study listing shows and what
     * `test/dicom/find-idc-overlays.mjs` prints), and routing it to a
     * PatientName wildcard guarantees zero matches.
     */
    _searchToStudyFilters(q) {
        q = (q || "").trim();
        if (!q) return {};
        if (/^\d{8}(-\d{8})?$/.test(q)) return { StudyDate: q };
        const acc = q.match(/^acc:(.+)$/i);
        if (acc) return { AccessionNumber: acc[1].trim() };
        // A dotted-numeric OID is never a patient name.
        if (/^\d+(\.\d+)+$/.test(q)) return { StudyInstanceUID: q };
        return { PatientName: `*${this._sanitizeQueryValue(q)}*` };
    }

    /**
     * Make a free-text fragment safe to embed in a QIDO wildcard match.
     *
     * `\` is the DICOM multi-value delimiter — leaving it in splits the query
     * into several values and matches nothing. User-supplied `*`/`?` are
     * dropped rather than honoured: the term is already wrapped in `*…*`, and
     * an interior wildcard mostly produces confusing empty results.
     */
    _sanitizeQueryValue(value) {
        return String(value).replace(/[\\*?]/g, "").trim();
    }

    /**
     * Paged series listing for a study (public listing API).
     * @return {Promise<{items: object[], total: (number|undefined), level: string}>}
     */
    async listSeriesForStudy(studyUID, { limit = 50, offset = 0 } = {}) {
        const path = `/studies/${encodeURIComponent(studyUID)}/series?limit=${limit}&offset=${offset}`;
        const { rows, total } = await DicomTools.qidoSafeWithMeta(this._client, path, '0020000E,00080060,0008103E,00201209', BROWSER_LANE);
        const items = (rows || []).map(ds => this.parseSeries(ds));
        return { items, total: total ?? undefined, level: 'series' };
    }

    /** Map items through an async fn with a fixed concurrency cap. */
    async _mapConcurrent(items, cap, fn) {
        // One implementation, shared with the metadata walks in DicomTools.
        return DicomTools.mapConcurrent(items, cap, fn);
    }

    /**
     * All shallow WSI items of a study, resolved once per (study, search) and
     * cached. One QIDO series sweep + one QIDO instances call per series
     * (concurrency-capped) — NO per-instance WADO metadata, which is what
     * made the browser's Images level crawl (deep findWSIItems stays on the
     * tile-source init path). Series are client-side filtered by the search
     * string against description/modality/bodyPart.
     */
    async _shallowWsiItemsForStudy(studyUID, search = "") {
        const key = `${studyUID}::${search || ""}`;
        this._imagesCache = this._imagesCache || new Map();
        let cached = this._imagesCache.get(key);
        if (cached) return cached;
        const promise = (async () => {
            // The grouped labels below are translated. Without this the listing
            // races the locale fetch and freezes raw `series.*` keys into
            // `wsi.label`, which is then copied into `background[].name`.
            await this._localeReady;
            const all = [];
            const serverPage = 100;
            for (let off = 0; off < 5000; off += serverPage) {
                const { items } = await this.listSeriesForStudy(studyUID, { limit: serverPage, offset: off });
                all.push(...(items || []));
                if (!items || items.length < serverPage) break;
            }
            const q = (search || "").trim().toLowerCase();
            const filtered = q
                ? all.filter(s => [s.description, s.modality, s.bodyPart]
                    .filter(Boolean).some(v => String(v).toLowerCase().includes(q)))
                : all;
            const grouped = await this._mapConcurrent(filtered, 4, s =>
                DicomTools.findWSIItemsShallow(this._client, studyUID, s.seriesUID, {
                    seriesMeta: {
                        description: s.description,
                        modality: s.modality,
                        bodyPart: s.bodyPart,
                        seriesNumber: s.number,
                    },
                    // Namespaced translator instead of the static path's global
                    // `$.t(..., {ns:'dicom'})` — and gated on `_localeReady` above.
                    t: (key, options) => this.t(key, options),
                }).catch(err => {
                    console.warn("[dicom] shallow WSI listing failed for series", s.seriesUID, err);
                    return [];
                }));
            return grouped.flat();
        })();
        this._imagesCache.set(key, promise);
        promise.catch(() => this._imagesCache.delete(key));
        return promise;
    }

    parsePatient(ds) {
        const id  = DicomTools.v(ds, '00100020'); // PatientID
        const name= DicomTools.v(ds, '00100010'); // PatientName (PN)
        const sex = DicomTools.v(ds, '00100040'); // PatientSex
        const dob = DicomTools.v(ds, '00100030'); // PatientBirthDate
        return { patientID: id, name, sex, birthDate: dob };
    }

    parseStudy(ds) {
        const studyUID   = DicomTools.v(ds, '0020000D');   // StudyInstanceUID
        const studyDate  = DicomTools.v(ds, '00080020');   // StudyDate (YYYYMMDD)
        const studyTime  = DicomTools.v(ds, '00080030');   // StudyTime (HHMMSS.frac)
        const desc       = DicomTools.text(ds, '00081030');   // StudyDescription
        const patientID  = DicomTools.v(ds, '00100020');   // PatientID
        const studyID    = DicomTools.v(ds, '00200010');   // StudyID
        const accession  = DicomTools.v(ds, '00080050');   // AccessionNumber
        const mods     = ds?.['00080061']?.Value || []; // ModalitiesInStudy (array)
        const nSeries    = Number(DicomTools.v(ds, '00201206') ?? 0);    // NumberOfStudyRelatedSeries
        const nInst      = Number(DicomTools.v(ds, '00201208') ?? 0);    // NumberOfStudyRelatedInstances
        const institution= DicomTools.v(ds, '00080080');   // InstitutionName
        const station    = DicomTools.v(ds, '00081010');   // StationName
        const referring  = DicomTools.v(ds, '00080090');   // ReferringPhysicianName
        const performing = DicomTools.v(ds, '00081050');   // PerformingPhysicianName
        const bodyPart   = DicomTools.text(ds, '00180015');   // BodyPartExamined
        const reqProc    = DicomTools.text(ds, '00321060');   // RequestedProcedureDescription
        const reasonPerf = DicomTools.v(ds, '00401012');   // ReasonForPerformedProcedure
        const comments   = DicomTools.v(ds, '00324000');   // StudyComments

        // Friendly label + when
        const whenISO = (studyDate || studyTime)
            ? DicomTools.toISODateTime(studyDate, studyTime) : null;

        const label = desc || (whenISO ? `Study ${whenISO.slice(0,10)}` : `Study ${studyUID}`);

        // Chips you may show in UI (optional)
        const chips = {
            accession,
            studyID,
            modalities: mods,
            counts: { series: nSeries, instances: nInst },
            institution,
        };

        return {
            level: 'study',
            studyUID,
            studyID,
            patientID,
            accession,
            description: desc,
            date: studyDate,
            time: studyTime,
            whenISO,
            modalities: mods,
            seriesCount: nSeries,
            instanceCount: nInst,
            institution,
            station,
            referringPhysician: referring,
            performingPhysician: performing,
            bodyPartExamined: bodyPart,
            requestedProcedureDescription: reqProc,
            reasonForPerformedProcedure: reasonPerf,
            comments,
            uidTail: (studyUID && studyUID.length > 8) ? studyUID.slice(-8) : (studyUID || ''),
            label,         // used by your list render
            chips,         // handy bundle for compact line
        };
    }

    parseSeries(ds) {
        const studyUID   = DicomTools.v(ds, '0020000D');
        const seriesUID  = DicomTools.v(ds, '0020000E');
        const number     = DicomTools.v(ds, '00200011'); // SeriesNumber
        const desc       = DicomTools.text(ds, '0008103E'); // SeriesDescription
        const modality   = DicomTools.v(ds, '00080060'); // Modality
        const bodyPart   = DicomTools.text(ds, '00180015'); // BodyPartExamined
        const instanceCt = DicomTools.v(ds, '00201209'); // NumberOfSeriesRelatedInstances (may be absent)
        return { studyUID, seriesUID, number, description: desc, modality, bodyPart, instanceCount: instanceCt };
    }

    /** If you only know Series UID, discover its Study UID (QIDO /series?SeriesInstanceUID=). Public listing API. */
    async lookupStudyForSeries(seriesUID) {
        // Avoid includefield to support servers that don't allow it here (e.g., GCP)
        const path = `/series?SeriesInstanceUID=${encodeURIComponent(seriesUID)}`;
        const arr = await DicomTools.qido(this._client, path);
        const row = arr?.[0];
        if (!row) return null;
        return { studyUID: DicomTools.v(row, '0020000D'), seriesUID: DicomTools.v(row, '0020000E') };
    }

    /**
     * Series listing for a study, memoized.
     *
     * Read-through, and the cache holds the **in-flight promise** rather than
     * the settled value: one open can ask three times in quick succession
     * (primary-series pick, role inference, `buildCaseSession`) and all three
     * must share a single QIDO listing rather than racing three identical ones
     * past the cache write. A failed listing is not cached — `qidoSafe` answers
     * `[]` on a store hiccup, and remembering that would make the study look
     * permanently empty.
     */
    async seriesConfigForStudy(studyUID) {
        const cached = this.state.seriesByStudy.get(studyUID);
        if (cached) return cached;
        const pending = this._fetchSeriesConfigForStudy(studyUID);
        this.state.seriesByStudy.set(studyUID, pending);
        try {
            return await pending;
        } catch (e) {
            this.state.seriesByStudy.delete(studyUID);
            throw e;
        }
    }

    async _fetchSeriesConfigForStudy(studyUID) {
        const path = `/studies/${encodeURIComponent(studyUID)}/series`;
        // Pull SeriesDescription / SeriesNumber / BodyPart so the boot path
        // can build a friendly `name` instead of the raw series UID.
        const json = await DicomTools.qidoSafe(this._client, path, '0020000D,0020000E,00080060,0008103E,00200011,00180015');

        const cfg = (json || [])
            .filter(ds => {
                const mod = DicomTools.v(ds, '00080060');
                // filter out non-image types like Key Objects (KO) or Presentation States (PR)
                return mod !== 'SR' && mod !== 'KO' && mod !== 'PR' && mod !== 'SEG' && mod !== 'RTSTRUCT';
            })
            .map(ds => ({
                studyUID: DicomTools.v(ds, '0020000D') || studyUID,
                seriesUID: DicomTools.v(ds, '0020000E'),
                // `text`, not `v`: an anonymiser that blanks components of a
                // multi-part SeriesDescription leaves ",,Axial,5.0,,," behind,
                // and that string is what becomes the slide's display name.
                description: DicomTools.text(ds, '0008103E'),
                modality: DicomTools.v(ds, '00080060'),
                bodyPart: DicomTools.text(ds, '00180015'),
                seriesNumber: DicomTools.v(ds, '00200011'),
            }))
            .filter(x => x.seriesUID);
        // Replace the pending promise with the settled value, so later readers
        // (the UI layers, the browser plugin's study level) hit a plain array.
        this.state.seriesByStudy.set(studyUID, cfg);
        return cfg;
    }

    // Return studies + series for a patient
    async seriesForPatient(patientID, { limit = 50, offset = 0 } = {}) {
        const path = `/studies?PatientID=${encodeURIComponent(patientID)}&limit=${limit}&offset=${offset}`;
        const rows = await DicomTools.qidoSafe(this._client, path, '0020000D,00080020,00081030,00100020', BROWSER_LANE);
        const studies = (rows || []).map(ds => this.parseStudy(ds));
        return { studies };
    }

    async populateStudyDetails(studyUID) {
        // Idempotent — the boot path and UI hooks may both request the same
        // study; skip the round-trip when THAT study's details are already
        // loaded. Keyed, not "is this the last study we saw": two viewers
        // opening two studies both used to pass a single-slot test and then
        // overwrite each other.
        if (this.state.studyDetailsByUID.has(studyUID)) return;

        // QIDO, not WADO-RS `/studies/{uid}/metadata`. That endpoint is
        // *Retrieve Study Metadata*: the full dataset of every instance in the
        // study. Measured at 438 KB / 1.57 s for a single WSI study — and it
        // was the FIRST request of the whole slide open, purely to fill a
        // patient/study card. A study-level QIDO answers the same question in
        // about a kilobyte.
        //
        // `qidoSafeWithMeta` already retries without `includefield` for stores
        // that reject it (GCP), which is what the WADO detour was working
        // around; the attributes below are QIDO study-level return attributes,
        // so the fallback still carries them.
        const { rows } = await DicomTools.qidoSafeWithMeta(
            this._client,
            `/studies?StudyInstanceUID=${encodeURIComponent(studyUID)}&limit=1`,
            this.STUDY_PROJECTION,
            // No longer awaited by `before-open`, so nothing is blocked on it.
            BROWSER_LANE,
        );
        const row = rows?.[0];
        if (row) {
            this.state.studyDetailsByUID.set(studyUID, this.parseStudy(row));
            const p = this.parsePatient(row);
            if (p.patientID) this.state.patientByStudy.set(studyUID, p);
        }
    }

    /**
     * Patient details for a PATIENT id, for the browser's patient list.
     *
     * Returns rather than caches: this is keyed by patient, so it has no study
     * to file itself under, and writing it into the study-keyed cache is exactly
     * the cross-study clobber that cache exists to prevent.
     */
    async populatePatientDetails(patientID) {
        // GCP Healthcare API does not expose /patients; derive from first study
        const path = `/studies?PatientID=${encodeURIComponent(patientID)}`;
        const rows = await DicomTools.qidoSafe(this._client, path, '00100020,00100010,00100030,00100040', BROWSER_LANE);
        const row = rows?.[0];
        return row ? this.parsePatient(row) : null;
    }

    /** Patient details for a study, if we do not already have them for THAT study. */
    async ensurePatientForStudy(studyUID) {
        if (!studyUID) return;
        if (this.state.patientByStudy.get(studyUID)?.patientID) return;
        await this.populateStudyDetails(studyUID);
    }

    async materializePatientsFromStudies(studies) {
        // Try to build unique patient list from study metadata
        const byID = new Map();
        for (const st of studies) {
            if (st.patientID && !byID.has(st.patientID)) {
                // Try enrich from patient endpoint
                let details = null;
                try {
                    details = await this.populatePatientDetails(st.patientID);
                } catch {}
                byID.set(st.patientID, details || { patientID: st.patientID });
            }
        }
        return Array.from(byID.values());
    }

    // Called by host when plugin is ready; keep for future UI hooks
    pluginReady() {
        // no-op for now
    }
});
