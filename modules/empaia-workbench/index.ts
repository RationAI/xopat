/// <reference path="../../src/types/globals.d.ts" />

/**
 * EMPAIA Workbench v3 client — module entry point.
 *
 * Turns xOpat into the vendor AppUI of an EMPAIA examination: it accepts the
 * scope / token / backend URL the Workbench Client pushes over `postMessage`,
 * opens the examination's slides, routes annotations to the workbench data API,
 * and drives app jobs.
 *
 * Everything user-facing lives in `plugins/empaia-app-ui`; this module is the
 * plumbing it talks to via `singletonModule('empaia-workbench')`.
 *
 * Communication with the Workbench Client goes through the official
 * `@empaia/vendor-app-communication-interface` (VACI) package.
 *
 * Boot order (each step needs the previous one):
 *   1. VACI listeners registered (constructor, so the readiness handshake goes
 *      out as early as possible);
 *   2. auth broker registered and the `empaia` context claimed;
 *   3. scope + wbsUrl arrive → HTTP client, scope record, EAD;
 *   4. slide protocol, annotation convertor and IO sinks registered;
 *   5. slide list fetched, first slide opened;
 *   6. `empaia-ready` raised — the plugin renders from there.
 */

// First on purpose: installs the sender check before the library below adds
// its own `message` listener at import.
import "./vaci-sender-guard";
import {
    addScopeListener, addTokenListener, addWbsUrlListener,
    type Scope, type Token, type WbsUrl,
} from "@empaia/vendor-app-communication-interface";

import { registerWorkbenchAuthBroker, setWorkbenchIdentity } from "./auth-broker";
import {
    EMPAIA_CONVERTOR_FORMAT, isExportable, registerEmpaiaConvertor, REQUIRED_EXPORT_PROPS,
    setAnnotationMappingContextProvider, type AnnotationMappingContext,
} from "./convertor";
import {
    annotationColorMap, classLabel, factoryForRoiType, getAppName, isAuthoredMode, isContainerized, isV3Ead,
    pixelmapColorMap, unknownModes,
    type EadAnnotationType, type EadDocument, type EadMode,
} from "./ead";
import {
    authoredFormOutputs, classOptions, formInputs, fromJobInputs, missingSourceKind, reportSelectableKeys, modeBlockers, orderedModes,
    resolveModeInputs, roiInputs, roiMode, type ModeInput, reportSlots, type ReportSlot,
    roiTypeForDrawing, sourceModeFor, wsiInputKey,
} from "./inputs";
import {
    classChoices, emptyValues, InputValueError, needsForm, problems, validateValues, withOnlyCandidates,
    type InputChoices, type InputValues, type ReadContext,
} from "./input-values";
import { isJobOfMode } from "./types";
import { describeRemoteError, RemoteRefusal } from "./errors";
import {
    JobRunner, batchMembers, batchSize, emptyJobResults,
    type BatchDraft, type JobResults,
} from "./job-runner";
import {
    describeOutputs, labelForOutputValue, outputKind, perItemOutputs, pixelmapDisplayName,
    soleAnnotationOutput, summarizeAnnotationValues, zipRegionResults,
    type OutputItem, type RegionResultRow,
} from "./outputs";
import {
    areasOverlap, isEmptyResultConclusive, regionStaysVisible, resolveVisibleJobs,
    DEFAULT_EMPTY_OUTPUT_RETRIES, DEFAULT_EMPTY_OUTPUT_WINDOW_MS,
    type Bounds, type JobArea, type OutputWait, type OutputWaitBudget,
} from "./visibility";
import { EMPAIA_PROTOCOL_ID, getPixelmapSource, registerEmpaiaProtocol, type EmpaiaProtocolContext } from "./protocol";
import { ANNOTATIONS_SINK_ID, makeAnnotationsSink, makeAppStorageSink } from "./sink";
import { regionRuns } from "./region-status";
import {
    annotationsEngine, annotationsOwnerId, idsWithAnyProp, nativeOf, unionBounds, viewOf, type AnnotationView,
} from "./annotation-engine";
import { displayStatus, isJobCreated, isJobTerminal, isJobValidationPending, jobSucceeded } from "./types";
import type { ExtendedScope, Job, JobStatus, Pixelmap, Slide, SlideInfo } from "./types";
import { flattenClassNamespaces, Wbs3Client, type PermittedClass } from "./wbs3-client";

/** The analysis whose values an annotation carries (transient property; see `_attachPerAnnotationValues`). */
const VALUE_JOB_PROP = "empaiaValueJobId";

/** Preset id prefix for classes discovered on the EMPAIA side. */
const PRESET_PREFIX = "empaia:";
/** Preset id used for regions of interest the user draws for a job. */
const ROI_PRESET_ID = "empaia:roi";
/**
 * Preset id prefix for a job's *unclassified* output.
 *
 * Deliberately NOT under {@link PRESET_PREFIX}: `_classValueForPreset` derives a
 * class value from the id suffix of anything starting with `empaia:`, so
 * `empaia:output:my_cells` would be read as the class `"output:my_cells"` and
 * offered to `POST /classes`, which answers 400 for a value outside the app's
 * namespace. A preset representing "shapes with no class" must carry no class
 * anywhere — not in its meta, and not in its id.
 */
const OUTPUT_PRESET_PREFIX = "empaia-out:";
/**
 * Colours an unclassified output preset may take, picked by a hash of its id.
 *
 * None of them is near the ROI preset's `#ffcc00`: the user's own regions and an
 * analysis' output are the two things on the slide that must never be confused.
 */
const OUTPUT_PRESET_COLORS = [
    "#4f9dde", "#e0679a", "#5fbf8f", "#a97fe0", "#e08a4f", "#4fd0d0", "#c94f6d", "#7fa5e0",
] as const;
/**
 * The one class value every scope may always use. The service attaches it itself
 * when an annotation is posted with `is_roi=true`, so we never post it — but we
 * do recognise it, to bind it to the ROI preset instead of minting a twin.
 */
const ROI_CLASS_VALUE = "org.empaia.global.v1.classes.roi";
/**
 * Sink refusals that no amount of retrying can turn into a success: the backend
 * locked the record (423 — and there is no unlock route), it belongs to another
 * scope (412), or the shape has no EMPAIA form at all. Anything else is treated
 * as transient and retried.
 */
const PERMANENT_REFUSAL_CODES = new Set([
    "W_EMPAIA_PERMANENT",
    "W_EMPAIA_UNREPRESENTABLE",
    "W_EMPAIA_BAD_BUNDLE",
]);
/**
 * Stable preset-meta key carrying the EMPAIA class value. Chosen by us rather
 * than generated, so the field is still addressable after an export/import
 * round-trip or a session restore.
 */
const CLASS_META_KEY = "empaiaClass";
/** Marker stamped on generated visualizations so a re-open reuses the entry. */
const OVERLAY_MARKER = "__empaiaPixelmapsFor";
/** `tileSourceId` prefix our tile sources stamp (`tile-source.ts`, `pixelmap-tile-source.ts`). */
const SOURCE_ID_PREFIX = "empaia:";
/**
 * How long pixel-map registrations are collected before the slide is re-opened.
 *
 * Long enough to absorb one burst of job results (they arrive together, one
 * `loadJobOutputs` per visible analysis), short enough to stay invisible against
 * a 2 s job poll. The window is trailing: every registration inside it extends
 * nothing and joins the same re-open.
 */
const OVERLAY_REFRESH_DEBOUNCE_MS = 250;

class EmpaiaWorkbench extends XOpatModuleSingleton {

    /** Handshake state, exactly as VACI delivers it. */
    private _scopeId?: string;
    private _wbsUrl?: string;
    private _sessionWaiters: Array<() => void> = [];
    private _tokenWaiters: Array<() => void> = [];
    private _haveToken = false;

    private _client?: Wbs3Client;
    private _scope?: ExtendedScope;
    private _ead?: EadDocument;
    private _slides: Slide[] = [];
    private _activeSlideId?: string;
    private _activeMode: EadMode = "standalone";

    private readonly _slideInfo = new Map<string, SlideInfo>();
    private readonly _pixelmaps = new Map<string, Pixelmap>();
    /** slide id → pixelmap ids discovered for it (drives the overlay build). */
    private readonly _pixelmapsBySlide = new Map<string, Set<string>>();
    /** pixelmap id → the analysis that produced it (`Pixelmap.creator_id`). */
    private readonly _pixelmapJob = new Map<string, string>();
    /**
     * Slides whose overlay visualization no longer matches what is mounted.
     *
     * A re-open is the expensive operation in this module: it tears the world
     * down, and the workbench serves tiles with no `Cache-Control`, so every
     * visible tile is downloaded again — behind a CORS preflight each, because
     * the sandboxed frame has an opaque origin. One captured session paid for
     * 315 tile GETs where 207 were distinct. Job results arrive in bursts, so
     * the registrations are coalesced into one re-open instead of one each.
     */
    private readonly _overlayDirty = new Set<string>();
    /** The in-flight coalesced re-open, awaited by every caller that queued into it. */
    private _overlayRefresh?: { promise: Promise<boolean>; resolve: (applied: boolean) => void };
    private _overlayRefreshTimer: any;
    /** True while `openSlide` is opening: a re-open now would race that open. */
    private _openInFlight = false;

    /**
     * Which analyses' output is currently on each slide.
     *
     * The single source of truth for output presence — annotations, pixel maps
     * and primitives all follow this one set, keyed by slide so returning to a
     * slide shows what it showed before. Never persisted: job output is a
     * projection of server records, so it is re-derived, not remembered.
     */
    private readonly _visibleJobs = new Map<string, Set<string>>();
    /**
     * Slides where the user has made a visibility choice.
     *
     * Without this, the default ("the newest finished analysis") would be
     * re-derived on every poll and would silently undo a comparison the user
     * had just set up.
     */
    private readonly _visibilityUserOwned = new Set<string>();
    /**
     * Slides whose job list has been polled at least once this session.
     *
     * The baseline for {@link _firstSightings}: on the first poll every job is new
     * to us, and treating those as arrivals would paint a slide's whole history
     * onto the canvas the moment it opens.
     */
    private readonly _slidesPolled = new Set<string>();
    /** job id → its outputs, so the panel can attribute a value to a run. */
    private readonly _jobOutputs = new Map<string, JobResults>();
    /**
     * Every analysis id this examination has shown us.
     *
     * The attribution authority handed to the convertor: an annotation whose
     * `creator_id` is in here was produced by that analysis, whatever casing
     * `creator_type` arrives in.
     */
    private readonly _knownJobIds = new Set<string>();
    /** job id → last polled status, for decisions that must not query. */
    private readonly _jobStatus = new Map<string, JobStatus>();
    /**
     * EMPAIA annotation id → the analysis that has locked it by consuming it.
     *
     * The backend refuses a locked record with 423 and exposes no unlock route,
     * so this is the client's copy of a permanent fact. Two writers, both
     * authoritative: a job's `inputs` map (what the backend itself checks) and
     * the non-produced half of a job's result query (which also covers
     * collection inputs, whose member ids never appear in `inputs`).
     *
     * NOT the annotation record's `is_locked` field — that stays false on a
     * locked ROI in a live deployment; the real lock lives in a job-reference
     * table no route exposes.
     *
     * A set per annotation, because a region can feed several runs — and it
     * only leaves the screen with the last of them (see the visibility gate).
     * The empty-string job id means "locked, holder unknown" (learned from a
     * backend refusal); such a region is never hidden, since no visibility
     * decision can honour it.
     */
    private readonly _lockedAnnotations = new Map<string, Set<string>>();
    /** Slides whose visible set is being reconciled — reconciles never overlap. */
    private readonly _reconciling = new Map<string, Promise<void>>();

    /**
     * Local annotation identity → server id.
     *
     * A per-session cache only: `incrementId` is re-assigned on every import, so
     * the authority is the `empaiaId` stamped on the annotation itself.
     * See {@link _resolveEmpaiaId}.
     */
    private readonly _empaiaIdByIncrement = new Map<string, string>();
    /**
     * Analyses whose annotations have been fetched into a canvas, per canvas.
     *
     * Needed because "did we fetch this job?" is NOT answerable from the canvas: a
     * job that produced no annotations looks identical to one never queried, and
     * would be re-queried on every reconcile. Cleared whenever the canvas it
     * describes goes away (slide change). Not a preference — nothing persists it.
     *
     * Keyed by canvas rather than global: two viewports can show the same slide,
     * and a single set would let the first one's import convince the reconcile
     * that the second one already has the shapes it has never seen.
     */
    private readonly _importedJobs = new Map<string, Set<string>>();
    /**
     * Analyses known to have produced no annotations at all.
     *
     * Needed alongside {@link _importedJobs} because residency on the canvas is
     * the authority on "is it imported?", and a job with no output is
     * indistinguishable from one never imported — without this it would be
     * re-queried on every reconcile, forever.
     */
    private readonly _emptyJobs = new Set<string>();
    /**
     * Analyses that finished before their output was queryable.
     *
     * The workbench flips `status` to COMPLETED before the app's records can be
     * read back — TA06 writes ~25 000 points and the window is wide — and the
     * read that fires on that same tick answers `[]`. Recording that as "produced
     * nothing" is permanent for the session ({@link _emptyJobs}) and it is cached
     * ({@link _jobOutputs}), so the analysis reads as empty forever. This map is
     * the bounded doubt that stands between an empty READ and an empty RESULT.
     *
     * Unlike `_emptyJobs` it is NOT a fact about the analysis but an in-flight
     * expectation, so {@link _resetJobAnnotationState} clears it.
     */
    private readonly _outputWaits = new Map<string, { wait: OutputWait; slideId: string }>();
    /**
     * Was this job's output readable last time we looked?
     *
     * Separate from `_jobStatus` (which `_annotationVisibilityGate` and
     * `_learnFromJobs` depend on) because the transition that matters here is not
     * a status change: a job goes COMPLETED once and then finishes validating.
     */
    private readonly _jobReadable = new Map<string, boolean>();
    /** Analyses already reported as unattributable, so the warning fires once. */
    private readonly _warnedUnattributable = new Set<string>();
    /** Disposers for the IO binding claims and the persisted-property registration. */
    private _bindingClaims: Array<() => void> = [];
    private _disposeValueProps?: () => void;
    private _disposeProps?: () => void;
    /** Guards against several resume attempts stacking on one auth wait. */
    private _resuming = false;
    /** A resume was requested while one was already waiting — do another pass. */
    private _resumeAgain = false;
    /** Unsubscribe from the auth-settled watch armed while polling is parked. */
    private _disposeAuthWatch?: () => void;
    private _disposeShapeGuard?: () => void;
    private _disposeVocabulary?: () => void;
    /** Shape types already reported as unrepresentable, when not refusing them. */
    private readonly _warnedShapes = new Set<string>();
    private readonly _warnedClasses = new Set<string>();

    /**
     * Class values this scope is permitted to post, from `GET /class-namespaces`.
     * Empty until the boot fetch resolves; `undefined` means the fetch failed and
     * we fall back to trusting the EAD-derived preset ids.
     */
    private _permittedClasses?: Set<string>;
    /** class value → server-side name (`GET /class-namespaces`), for labels. */
    private _classNames = new Map<string, string>();

    private _jobRunner!: JobRunner;
    private _ready = false;
    private _readyPromise!: Promise<void>;
    private _failure?: string;

    constructor() {
        super();

        this.loadLocale();

        this._listenToWorkbench();

        this._jobRunner = new JobRunner({
            getClient: () => this._client,
            getEad: () => this._ead,
            getSlideId: () => this._activeSlideId,
            getMode: () => this._activeMode,
            getSourceJob: (mode: EadMode) => this.sourceJobFor(mode),
            pollMs: () => Number(this.getStaticMeta("jobPollMs", 2000)) || 2000,
            pollMaxMs: () => Number(this.getStaticMeta("jobPollMaxMs", 30000)) || 30000,
            onAuthStalled: () => { void this._resumePolling(); },
            onPollFailed: (error: unknown) => this.raiseEvent("poll-failed", {
                error, message: this.describeError(error, $.t("jobs.pollFailed", { ns: "empaia-workbench" })),
            }),
            onJobsChanged: (slideId: string, jobs: Job[]) => this._onJobsChanged(slideId, jobs),
            onPollTick: (slideId: string, jobs: Job[]) => this._onPollTick(slideId, jobs),
            isAwaitingOutputs: (job: Job) => this._outputWaits.has(String(job?.id ?? "")),
        });

        this._watchTabVisibility();
        // Answered per dispatch: the slide a conversion is about, not the focused one.
        setAnnotationMappingContextProvider((io) => this._mappingContextFor(io));

        // The page boots with an empty session and the first slide arrives only
        // after the handshake and the slide preparation — seconds later. Until
        // then the viewer must say "opening", not "No Slide Loaded". Taken here,
        // before the boot's empty open can complete; released once the boot has
        // opened its slide or given up. Not when standalone: that page is the
        // honest one there.
        const releaseBootHold = (!this.notEmbedded && this.getStaticMeta("autoOpenFirstSlide", true) !== false)
            ? this._holdEmptyPage(2 * (Number(this.getStaticMeta("handshakeTimeoutMs", 30000)) || 30000) + 30000)
            : undefined;

        this._readyPromise = this._boot().catch((e: any) => {
            this._failure = e?.message ?? String(e);
            console.error("[empaia-workbench] boot failed:", e);
            this.raiseEvent("failed", { reason: this._failure });
            // Do not rethrow: an unhandled rejection here would take the app
            // down for a deployment that merely is not embedded right now.
        }).finally(() => releaseBootHold?.());
    }

    /**
     * Keep empty viewers on "Opening slide…" instead of the landing page while
     * we prepare a slide (core `VIEWER_MANAGER.holdEmptyPage`). Returns the
     * release function; a no-op when the core predates the API.
     */
    private _holdEmptyPage(timeoutMs?: number): () => void {
        const manager = (window as any).VIEWER_MANAGER;
        return manager?.holdEmptyPage?.(this.id, timeoutMs ? { timeoutMs } : {}) ?? (() => {});
    }

    // ── workbench handshake (VACI) ──────────────────────────────────────────

    /**
     * Subscribe to the three values the Workbench Client pushes over
     * `postMessage`. The official library owns the protocol end to end: it
     * emits `scopeReady` / `tokenReady` / `wbsUrlReady` on the first listener
     * added, and its emitter replays the last value to a late subscriber — so
     * there is no handshake race to guard against here.
     *
     * Note the library does not validate the sender (see the README and
     * UPSTREAM.md). `vaci-sender-guard.ts` drops handshake messages that do
     * not come from `window.top` before the library sees them; the operator
     * allowlist (`wbsOrigins`) is the second wall for `wbsUrl`, because the
     * client built from it carries the workbench token.
     */
    private _listenToWorkbench(): void {
        addScopeListener((scope: Scope) => {
            if (!scope?.id) return;
            this._scopeId = scope.id;
            this._resolveIfSessionReady();
        });

        // Deployment-trusted (getStaticMeta, never getOption — §7). With a server
        // proxy alias the wbsUrl is never requested, so there is nothing to vet.
        const allowedOrigins = this.getStaticMeta("proxy", null)
            ? null
            : resolveAllowedWbsOrigins(this.getStaticMeta("wbsOrigins", null));

        addWbsUrlListener((wbsUrl: WbsUrl) => {
            const parsed = parseBackendUrl(wbsUrl?.url, allowedOrigins);
            if (!parsed) return;
            this._wbsUrl = parsed;
            this._resolveIfSessionReady();
        });

        // The token itself is consumed by the auth broker, which forwards it
        // into XOpatUser. Here we only need to know that one has arrived.
        addTokenListener((token: Token) => {
            if (!token?.value) return;
            this._haveToken = true;
            const waiters = this._tokenWaiters;
            this._tokenWaiters = [];
            for (const resolve of waiters) resolve();
        });
    }

    private _resolveIfSessionReady(): void {
        if (!this._scopeId || !this._wbsUrl) return;
        const waiters = this._sessionWaiters;
        this._sessionWaiters = [];
        for (const resolve of waiters) resolve();
    }

    /** Resolves once both the scope id and the backend URL have arrived. */
    private _whenSession(): Promise<void> {
        if (this._scopeId && this._wbsUrl) return Promise.resolve();
        return new Promise<void>(resolve => this._sessionWaiters.push(resolve));
    }

    /** Resolves once a token has arrived (immediately if one already has). */
    private _whenToken(): Promise<void> {
        if (this._haveToken) return Promise.resolve();
        return new Promise<void>(resolve => this._tokenWaiters.push(resolve));
    }

    // ── public API (consumed by plugins/empaia-app-ui) ──────────────────────

    /** Resolves once the workbench session is usable (or the failure is known). */
    whenReady(): Promise<void> { return this._readyPromise; }
    get isReady(): boolean { return this._ready; }
    /** Why the module is inert, if it is. */
    get failure(): string | undefined { return this._failure; }
    /** True when the page is not framed by a workbench client at all. */
    get notEmbedded(): boolean { return window.self === window.top; }

    getScope(): ExtendedScope | undefined { return this._scope; }
    getEad(): EadDocument | undefined { return this._ead; }

    /**
     * The sentence to show a user for a failed EMPAIA call — the backend's own
     * `detail` when it sent one (`"Job has wrong state: ERROR; …"`), the given
     * fallback otherwise. Plugins call this instead of rendering
     * `HTTP DELETE … failed: 400`, which explains nothing.
     */
    describeError(error: any, fallback: string): string {
        return describeRemoteError(error, fallback);
    }

    /**
     * The name to show for a class value — pixel-map channels and legends, class
     * pickers. The server's class namespace first, then the EAD, then the last
     * path segment made readable; never the raw dotted id.
     */
    getClassLabel(value: unknown): string {
        return classLabel(this._ead, value, this._classNames);
    }

    /** A pixel map's display name; same-named maps in `maps` are told apart by time. */
    getPixelmapName(map: Pixelmap | undefined, maps: Array<Pixelmap | undefined> = []): string {
        return pixelmapDisplayName(map, maps);
    }

    /** Status to show for a job: `status` corrected by input/output validation. */
    displayStatus(job: Job | undefined): JobStatus | undefined {
        return displayStatus(job);
    }

    /** Finished, and its outputs passed validation. */
    jobSucceeded(job: Job | undefined): boolean {
        return jobSucceeded(job);
    }

    /** True when the backend refused permanently (412 foreign scope / 423 locked). */
    isPermanentRefusal(error: any): boolean {
        return error instanceof RemoteRefusal && error.permanent;
    }

    /**
     * Whether an annotation was produced by a job — read-only for this scope.
     *
     * Reads the native property the convertor stamps, but through the same
     * normalization the wire check uses, so the two can never drift.
     */
    isJobOwned(given: any): boolean {
        const object = this._asView(given);
        if (typeof object?.empaiaJobId === "string" && object.empaiaJobId) return true;
        return isJobCreated({ creator_type: object?.empaiaCreatorType });
    }

    /**
     * The analysis that has locked this annotation, if any.
     *
     * "Locked" means the annotation was consumed as a job input: the backend
     * pins it for good (423 on delete or update, no unlock route), so the only
     * honest UI is to refuse locally and render it read-only. Takes an
     * annotation object or a bare EMPAIA id.
     */
    lockingJobFor(objectOrId: any): string | undefined {
        const id = typeof objectOrId === "string" ? objectOrId : this._asView(objectOrId)?.empaiaId;
        if (typeof id !== "string" || !id) return undefined;
        const jobs = this._lockedAnnotations.get(id);
        if (!jobs?.size) return undefined;
        // Any of them explains the lock; prefer a named one over "holder unknown".
        return [...jobs].find(Boolean) ?? "";
    }

    /**
     * Record locks and make them visible.
     *
     * Marking is done through the annotations module's own
     * `setAnnotationReadOnly`, which is the whole enforcement: its IO guard
     * refuses every mutation, the object renders a lock badge and a
     * `not-allowed` cursor. Idempotent, and safe to call for ids that are not
     * on any canvas — a lock learned before hydration is applied by
     * {@link applyKnownLocks} once the annotation arrives.
     */
    noteLockedAnnotations(ids: Iterable<string>, jobId: string): void {
        let learned = false;
        for (const raw of ids) {
            const id = String(raw ?? "");
            if (!id) continue;
            let jobs = this._lockedAnnotations.get(id);
            if (!jobs) {
                jobs = new Set<string>();
                this._lockedAnnotations.set(id, jobs);
                learned = true;
            }
            if (!jobs.has(String(jobId ?? ""))) {
                jobs.add(String(jobId ?? ""));
                learned = true;
            }
        }
        if (learned) {
            this.applyKnownLocks();
            // A newly recognised region may have to leave the screen at once:
            // it belongs to an analysis nobody is showing.
            this._reapplyRegionVisibility();
        }
    }

    /**
     * A region an analysis consumed is shown only while one of the analyses
     * using it is shown.
     *
     * Without this, hiding every analysis still left the slide covered in the
     * regions they were run on — a forest the user has to look past to read the
     * slide, and one they cannot clear, because those regions are locked.
     * Untouched regions (drawn but never analysed) are never hidden: they are
     * live work, and making the user's own drawing vanish would be a bug, not a
     * feature. Nor is a region whose holder we only learned from a refusal
     * ("holder unknown"): no visibility decision can honour it, so it stays.
     *
     * Implemented as this module's own visibility *owner* on the annotation layer
     * (`layer.hide(ids, owner)` / `layer.show(ids, owner)`): an annotation shows only while no
     * owner hides it, so this never un-hides what a filter or a hidden class hid.
     * It is deliberately NOT an annotation filter — those are the user's own
     * selection, displayed and cleared as such.
     *
     * The rule itself lives in `visibility.ts`, as a pure function of who locked
     * the region and what those analyses are doing.
     */
    private _annotationVisibilityGate(object: any): boolean {
        const id = object?.empaiaId;
        if (typeof id !== "string" || !id) return true;
        return regionStaysVisible(this._lockedAnnotations.get(id), {
            isShown: (jobId) => {
                for (const shown of this._visibleJobs.values()) {
                    if (shown.has(jobId)) return true;
                }
                return false;
            },
            isRunning: (jobId) => {
                const status = this._jobStatus.get(jobId);
                return !!status && !isJobTerminal({ status });
            },
        });
    }

    /**
     * Make known locks visible. Locking itself is a lock *policy* registered with
     * the annotation engine (`_configureAnnotationsModule`): it is asked whenever
     * an annotation is about to be edited or its padlock is drawn, so a lock
     * learned before hydration applies the moment the annotation arrives, and
     * nothing is written onto the annotation (a write would be dispatched to the
     * workbench as an edit — of a record the backend refuses to edit).
     */
    applyKnownLocks(viewer?: any): void {
        if (!this._lockedAnnotations.size) return;
        const layers = viewer ? [this._empaiaLayer(viewer)] : this._empaiaLayers();
        for (const layer of layers) layer?.requestRender?.();
    }

    /** Does the lock policy hold this annotation (record of the engine). */
    private _lockedRecord(rec: any): boolean {
        const id = typeof rec?.props?.empaiaId === "string" && rec.props.empaiaId
            ? rec.props.empaiaId : this._empaiaIdByIncrement.get(String(rec?.id));
        return !!id && this._lockedAnnotations.has(id);
    }

    /**
     * Apply the region visibility rule (`_annotationVisibilityGate`) to every
     * resident annotation an analysis has locked. Cost follows the locked
     * regions, not the slide.
     */
    private _reapplyRegionVisibility(): void {
        const gl = annotationsEngine();
        if (!gl) return;
        for (const layer of this._empaiaLayers()) {
            const hide: number[] = [], show: number[] = [];
            for (const id of idsWithAnyProp(layer, ["empaiaId"])) {
                const view = this._view(layer, id);
                if (!view?.empaiaId || !this._lockedAnnotations.has(view.empaiaId)) continue;
                (this._annotationVisibilityGate(view) ? show : hide).push(id);
            }
            if (hide.length) layer.hide(hide, this.uid);
            if (show.length) layer.show(show, this.uid);
        }
    }

    /** One annotation as the workbench reads it. */
    private _view(layer: any, id: number): AnnotationView | undefined {
        return viewOf(annotationsEngine(), layer, id, (local) => this._empaiaIdByIncrement.get(String(local)));
    }

    /** Views of a layer's annotations carrying any of the EMPAIA linkage `props`. */
    private _viewsWith(layer: any, props: string[]): AnnotationView[] {
        if (!layer) return [];
        const out: AnnotationView[] = [];
        for (const id of idsWithAnyProp(layer, props)) {
            const view = this._view(layer, id);
            if (view) out.push(view);
        }
        return out;
    }

    /** Every annotation layer that could hold this examination's annotations. */
    private _empaiaLayers(): any[] {
        const found: any[] = [];
        for (const slideId of new Set([...this._visibleJobs.keys(), this._activeSlideId ?? ""])) {
            if (!slideId) continue;
            for (const viewer of this.getViewersForSlide(slideId)) {
                const layer = this._empaiaLayer(viewer);
                if (layer && !found.includes(layer)) found.push(layer);
            }
        }
        if (!found.length) {
            const fallback = this._empaiaLayer();
            if (fallback) found.push(fallback);
        }
        return found;
    }

    /** Job reached a state it will not leave. Single source of truth for the UI. */
    isJobTerminal(job: { status?: JobStatus } | undefined): boolean {
        return !!job?.status && isJobTerminal(job as { status: JobStatus });
    }

    /**
     * A job can only be removed while it is still being assembled — the backend
     * deletes with `WHERE status='ASSEMBLY'` and has no abort route, so a job
     * that has run is pinned to the examination for good.
     */
    canDeleteJob(job: { status?: JobStatus } | undefined): boolean {
        return job?.status === "ASSEMBLY";
    }

    /**
     * Stopping is a container operation: the backend refuses (400) for a
     * non-containerized app, and there is nothing to stop unless it is running.
     */
    canStopJob(job: { status?: JobStatus } | undefined): boolean {
        if (job?.status !== "RUNNING" && job?.status !== "SCHEDULED") return false;
        return !this._ead || isContainerized(this._ead, this._activeMode);
    }
    /** The app's display name, or undefined when the EAD declares none. */
    getAppName(): string | undefined { return getAppName(this._ead); }
    getClient(): Wbs3Client | undefined { return this._client; }
    getJobRunner(): JobRunner { return this._jobRunner; }
    getSlides(): Slide[] { return this._slides.slice(); }
    getActiveSlideId(): string | undefined { return this._activeSlideId; }
    getSlideInfo(slideId: string): SlideInfo | undefined { return this._slideInfo.get(slideId); }

    /**
     * Whether a viewer is showing a slide of this examination.
     *
     * Keyed on `tileSourceId` (`empaia:<slideId>`, stamped by our tile source),
     * not on the viewer index or a URL — xOpat runs multi-viewport grids and a
     * feature that assumes "the" viewer attaches itself to the wrong one
     * (AGENTS.md §6).
     */
    isEmpaiaViewer(viewer: any): boolean {
        return this.slideIdOfViewer(viewer) !== undefined;
    }

    /**
     * Which slide of this examination a viewer is showing, if any.
     *
     * The slide-aware form of {@link isEmpaiaViewer}: a caller reacting to a
     * per-viewer event in a grid usually needs to know *which* slide it was about,
     * not merely that it was one of ours.
     */
    slideIdOfViewer(viewer: any): string | undefined {
        const world = viewer?.world;
        if (!world?.getItemCount) return undefined;
        for (let i = 0; i < world.getItemCount(); i++) {
            const id = world.getItemAt(i)?.source?.tileSourceId;
            if (typeof id === "string" && id.startsWith(SOURCE_ID_PREFIX)) {
                return id.slice(SOURCE_ID_PREFIX.length) || undefined;
            }
        }
        return undefined;
    }

    /**
     * Modes this app declares, in the order to offer them.
     *
     * All of them, including `postprocessing` — it is the second half of the
     * preprocessing flow, not an exotic case, and dropping it is what left an app
     * like TA12 (preprocessing + postprocessing, no standalone) with nothing
     * runnable and no explanation. Whether a mode can actually be *started* is a
     * separate question with its own answer: {@link runBlockers}.
     */
    getAvailableModes(): EadMode[] {
        return orderedModes(this._ead);
    }

    getActiveMode(): EadMode { return this._activeMode; }

    setActiveMode(mode: EadMode): void {
        if (this._activeMode === mode) return;
        this._activeMode = mode;
        // The declared ROI shape is per-mode, so the preset's factory has to
        // follow — otherwise the user keeps drawing the previous mode's shape
        // until something happens to call `activateRoiTool`.
        this._ensureRoiPreset();
        // The polled list is NOT reset: it holds every mode's jobs for the slide,
        // so a switch changes what the user is about to run, not what they can
        // see. Clearing it here is what used to blank the analyses window for a
        // poll interval and strand the visibility set on ids from the old list.
        this.raiseEvent("mode-changed", { mode });
        this._jobRunner.startPolling();
    }

    /**
     * ROI shapes the user is expected to draw for `mode`.
     *
     * Read off the input model rather than "every annotation type this mode
     * mentions": a postprocessing mode consumes the polygons a preprocessing job
     * found (`from-job`), and asking the pathologist to hand-draw those instead of
     * the one rectangle the app actually wants is the wrong question.
     */
    getRoiTypes(mode: EadMode = this._activeMode): EadAnnotationType[] {
        const seen = new Set<EadAnnotationType>();
        for (const input of roiInputs(this._ead, mode)) seen.add(input.type as EadAnnotationType);
        // Further single regions drawn in the input form are regions too — a
        // circle drawn for a second input must not read as the wrong shape.
        for (const input of resolveModeInputs(this._ead, mode)) {
            if (input.source === "region") seen.add(input.type as EadAnnotationType);
        }
        return [...seen];
    }

    /**
     * The shape the region tool will actually draw.
     *
     * Always answers, unlike {@link getRoiTypes}, which is empty for an app that
     * declares no region input this viewer can fill. The two are different
     * questions — "what will I draw" and "what will this app accept" — and the
     * panel needs the first to label its button honestly.
     */
    roiTypeForDrawing(mode: EadMode = this._activeMode): EadAnnotationType {
        return roiTypeForDrawing(this._ead, mode);
    }

    /** xOpat factory ids the app's ROI inputs accept, for `mode`. */
    roiFactories(mode: EadMode = this._activeMode): string[] {
        return this.getRoiTypes(mode).map(factoryForRoiType);
    }

    /**
     * The EMPAIA ROI type this annotation would be submitted as, or undefined
     * when the app declares no input its shape could fill.
     */
    roiTypeOf(object: any, mode: EadMode = this._activeMode): EadAnnotationType | undefined {
        const factory = String((typeof object === "number" ? this._findAnnotation(String(object)) : this._asView(object))
            ?.factoryID ?? "");
        if (!factory) return undefined;
        return this.getRoiTypes(mode).find(type => factoryForRoiType(type) === factory);
    }

    /**
     * Give annotations the ROI preset so the IO sink posts them as job inputs.
     *
     * The one path from "I already drew this" to "this can be analysed". It is a
     * single `changeAnnotationPreset` per object, so the IO guards run, the sink
     * re-posts with `is_roi` (see `sink.ts`'s ROI-flip branch), and the change is
     * undoable — no bespoke write path, and no new preset: `_ensureRoiPreset` stays
     * the only writer of `empaia:roi`.
     *
     * Shapes the EAD does not declare are refused here rather than converted. A
     * polygon cannot become a `rectangle` input, and letting it through produces a
     * job the backend rejects at input validation with nothing on screen to say why.
     *
     * **Conversion is an update; analysis is not.** That distinction decides every
     * refusal below. A locked or job-owned annotation is refused *here*, because a
     * preset change is a delete + re-post and collects the 423/412 the lock exists
     * to raise. It is emphatically NOT a reason to keep such a region out of a
     * run: an annotation one analysis consumed can still be handed to another, and
     * treating the two questions as one made previously-analysed regions vanish
     * from every offer without a word.
     *
     * @return counts and the reason keys of what was refused, so the caller can
     *         report it without re-deriving the verdicts.
     */
    async markAsRoi(objects: any[], viewer?: any): Promise<{ changed: number; refused: string[] }> {
        const refused: string[] = [];
        let changed = 0;
        if (!this.selectRoiPreset()) return { changed, refused: ["roi.noRoiInput"] };

        for (const given of objects ?? []) {
            // An annotation view, or its id.
            const object = typeof given === "number" || typeof given === "string"
                ? this._findAnnotation(String(given), viewer) : given;
            if (!object) continue;
            if (object.presetID === ROI_PRESET_ID) continue;
            if (!this.roiTypeOf(object)) { refused.push("roi.wrongShape"); continue; }
            if (this.isJobOwned(object)) { refused.push("roi.jobOwned"); continue; }
            // Same key the client-side verdict produces, so the toast and the row
            // that predicted it cannot word the refusal differently.
            if (this.lockingJobFor(object) !== undefined) {
                refused.push("roi.lockedNotConvertible");
                continue;
            }

            // The layer actually holding it: in a grid the caller's viewer and the
            // annotation's viewport can differ. Ids are unique on the page.
            const layer = annotationsEngine()?.locate?.(Number(object.incrementId))?.layer;
            if (!layer) { refused.push("roi.notOnCanvas"); continue; }
            if (layer.update(Number(object.incrementId), { presetId: ROI_PRESET_ID })) changed++;
            else refused.push("roi.convertFailed");
        }
        return { changed, refused };
    }

    /** `"single"` = one ROI per job, `"multiple"` = ROIs go into a collection. */
    getRoiMode(mode: EadMode = this._activeMode): "single" | "multiple" {
        return roiMode(this._ead, mode);
    }

    /**
     * Completed jobs whose outputs could fill `mode`'s `from-job` inputs.
     *
     * An app declares which mode produces what, so the candidates are the
     * completed jobs of the mode that outputs every key this one consumes.
     */
    sourceJobCandidates(mode: EadMode = this._activeMode,
        slideId = this._activeSlideId): Job[] {
        const needed = fromJobInputs(this._ead, mode);
        if (!needed.length) return [];
        return this.getJobs(slideId).filter(job =>
            jobSucceeded(job)
            && needed.every(input => !!job.outputs?.[input.key]));
    }

    /** The mode whose outputs fill `mode`'s `from-job` inputs, if any. */
    sourceModeFor(mode: EadMode = this._activeMode): EadMode | undefined {
        return sourceModeFor(this._ead, mode);
    }

    /**
     * The most recent job of `mode` on this slide, in whatever state.
     *
     * Distinct from {@link sourceJobCandidates}, which answers "is there a result
     * to build on". This answers "is one on its way" — the difference between
     * "nothing has been started" and "wait for it", which is the whole content of
     * the refusal the user reads.
     */
    latestJobOfMode(mode: EadMode, slideId = this._activeSlideId): Job | undefined {
        const at = (j: Job | undefined) => j?.ended_at ?? j?.started_at ?? j?.created_at ?? 0;
        return this.getJobs(slideId)
            .filter(job => isJobOfMode(job, mode))
            .reduce<Job | undefined>((best, j) => (!best || at(j) >= at(best) ? j : best), undefined);
    }

    /**
     * The earlier result this mode's next run will be built on.
     *
     * **The job whose output is currently shown wins.** That is the flow diagram's
     * "display preprocessing results → user interacts → run postprocessing": the
     * pathologist chooses by looking, and the eye in the analyses window is that
     * choice. Falling back to the newest completed candidate keeps a first run
     * from demanding a click nobody knew was required.
     */
    sourceJobFor(mode: EadMode = this._activeMode, slideId = this._activeSlideId): Job | undefined {
        const candidates = this.sourceJobCandidates(mode, slideId);
        if (!candidates.length) return undefined;
        const shown = new Set(this.getVisibleJobIds(slideId));
        return candidates.find(job => shown.has(String(job.id)))
            ?? this.latestCompletedJob(candidates);
    }

    /**
     * Every reason a job cannot be STARTED in `mode`, translated.
     *
     * The single source of that answer. It used to be split: an advisory banner
     * fed by `checkCompatibility`, and run paths that consulted nothing at all —
     * so the panel could say "this app is not supported here" while every button
     * happily created a job the backend could only reject.
     *
     * Empty means runnable. Callers show the reasons; they do not re-derive them.
     */
    runBlockers(mode: EadMode = this._activeMode): string[] {
        const reasons = modeBlockers(this._ead, mode)
            .map(blocker => $.t(blocker.key, { ns: "empaia-workbench", ...(blocker.args ?? {}) }));

        // The one blocker that is about the session rather than the app: a
        // postprocessing step is built on a preprocessing result, and until one
        // has finished there is nothing to build on. It clears itself as soon as
        // a candidate lands, which is why it cannot live in the pure EAD check.
        if (!reasons.length && fromJobInputs(this._ead, mode).length
            && !this.sourceJobCandidates(mode).length) {
            reasons.push(this._missingSourceReason(mode));
        }
        return reasons;
    }

    /**
     * Why the results this step needs are not there — and whether waiting helps.
     *
     * Three different situations used to share one sentence ("built on an earlier
     * analysis, and none has finished"), which told a user of a preprocessing +
     * postprocessing app nothing they could act on: not which step is missing, not
     * that the *platform* is the one that runs it, and not whether it is already
     * on its way. A refusal the reader cannot turn into a next move is the same as
     * no explanation.
     */
    private _missingSourceReason(mode: EadMode): string {
        const ns = "empaia-workbench";
        const source = this.sourceModeFor(mode);
        const verdict = missingSourceKind(this._ead, mode,
            source ? this.latestJobOfMode(source) : undefined);

        if (verdict.kind === "unknown") return $.t("ead.blocked.noSourceJob", { ns });
        const step = $.t(`ead.mode.${verdict.mode}`, { ns });
        switch (verdict.kind) {
            case "pending":
                return $.t("ead.blocked.sourceJobPending", {
                    ns, mode: step, status: $.t(`ead.status.${verdict.status}`, { ns }),
                });
            case "failed":
                return $.t("ead.blocked.sourceJobFailed", {
                    ns, mode: step, status: $.t(`ead.status.${verdict.status}`, { ns }),
                });
            case "platform":
                return $.t("ead.blocked.noSourceJobPlatform", { ns, mode: step });
            default:
                return $.t("ead.blocked.noSourceJobRun", { ns, mode: step });
        }
    }

    /** Can a job be started in `mode` at all? */
    canRunMode(mode: EadMode = this._activeMode): boolean {
        return modeBlockers(this._ead, mode).length === 0;
    }

    /**
     * Whether this UI can drive job submission for a mode, and if not, why.
     * Kept as the panel's shape; the answer now comes from {@link runBlockers}.
     */
    checkModeCompatibility(mode: EadMode = this._activeMode):
        { incompatible: boolean; reasons: string[] } {
        const reasons = this.runBlockers(mode);
        return { incompatible: reasons.length > 0, reasons };
    }

    // ── slides ──────────────────────────────────────────────────────────────

    /**
     * Open a slide from this scope in the viewer.
     *
     * Uses the standard session shape — a `data` entry plus a `background` entry
     * that names our protocol — so the open goes through the ordinary pipeline
     * (scalebar, IO restore, visualization assembly) with nothing special-cased.
     */
    async openSlide(slideId: string): Promise<boolean> {
        const client = this._client;
        if (!client) throw new Error("EMPAIA workbench session is not ready.");
        if (!this._slides.some(s => s.id === slideId)) {
            throw new Error(`Slide ${slideId} does not belong to this examination.`);
        }

        const slide = this._slides.find(s => s.id === slideId)!;
        const previous = this._activeSlideId;
        // Held across the preparation below too: a pixel-map registration landing
        // in this window must not re-open the content we are about to replace.
        this._openInFlight = true;
        // A click from an empty or failed viewer: the preparation below takes
        // seconds, and the landing page would claim nothing is being opened.
        const releaseEmptyPage = this._holdEmptyPage();

        try {
            // The pixelmap tile source needs the parent pyramid synchronously at
            // construction, so make sure the geometry is cached before the open.
            await this._ensureSlideInfo(slideId);
            // Which analyses this slide shows, before anything asks. The prefetch
            // below is keyed by the visible set, and at boot nothing has filled it.
            await this._ensureJobsKnown(slideId);
            // Learn this slide's pixel maps BEFORE opening, so the very first open
            // already carries their layers. Discovering them afterwards used to cost
            // a second full open — a world teardown plus a re-download of every
            // visible tile, seconds after the slide appeared.
            await this._prefetchPixelmaps(slideId);

            this._activeSlideId = slideId;
            const ok = await (window as any).APPLICATION_CONTEXT.openViewerWith(
                [{ slideId }],
                [{
                    dataReference: 0,
                    protocol: EMPAIA_PROTOCOL_ID,
                    name: slideDisplayName(slide),
                    id: `empaia:${slideId}`,
                }],
                undefined,
                0,
                undefined,
                { historyMode: "content-switch" }
            );
            if (!ok) this._activeSlideId = previous;
            else {
                // The canvas those analyses were fetched into is gone; anything the
                // new slide should show gets re-fetched by the next reconcile.
                this._resetJobAnnotationState();
                this.raiseEvent("slide-changed", { slideId });
                this._jobRunner.startPolling();
                // Restore what this slide was showing. The poll may not change
                // anything (the list is already known), so the reconcile cannot be
                // left to `_onJobsChanged`.
                this._queueReconcile(slideId).catch((e: any) =>
                    console.warn("[empaia-workbench] analysis output restore failed:", e?.message ?? e));
            }
            return ok;
        } catch (e) {
            this._activeSlideId = previous;
            throw e;
        } finally {
            this._openInFlight = false;
            releaseEmptyPage();
        }
    }

    /**
     * Make sure we know this slide's analyses before deciding what to open with.
     *
     * `_prefetchPixelmaps` is keyed by `_visibleJobs`, and `_visibleJobs` is only
     * ever filled by a poll — but the boot auto-open runs *before* the first one:
     * `startPolling()` is reached only after `openViewerWith` returns, and boot
     * assigns `_activeMode` directly rather than through `setActiveMode`, which is
     * the other thing that would have started it. So the prefetch returned at its
     * first line every time and **the first open of a slide could never carry a
     * pixel-map layer**, however long ago the analysis finished. What the user saw
     * was the recovery path instead: a debounced full re-open, a world teardown and
     * a re-download of every visible tile, a moment after the slide appeared.
     *
     * One poll, and only when this slide's list is still unknown — a switch inside
     * a session that has already polled costs nothing. `refresh()` rather than a
     * second list-and-bucket: it already buckets by each job's own mode's wsi input
     * key and drives `_applyDefaultVisibility`, and a private copy of that would be
     * a second implementation free to disagree with the poll.
     *
     * Never fatal. A workbench that cannot list jobs must still show the slide; the
     * re-open path remains the fallback it was always meant to be.
     */
    private async _ensureJobsKnown(slideId: string): Promise<void> {
        if (this._jobRunner.jobsFor(slideId).length) return;
        try {
            await this._jobRunner.refresh();
        } catch (e: any) {
            console.warn("[empaia-workbench] could not learn this slide's analyses before opening:",
                e?.message ?? e);
        }
    }

    /**
     * Register the pixel maps of the analyses this slide is showing, before it is
     * opened. Best effort: a map that cannot be loaded here is picked up by the
     * reconcile that follows the open, at the old cost of one extra re-open.
     */
    private async _prefetchPixelmaps(slideId: string): Promise<void> {
        const jobIds = [...(this._visibleJobs.get(slideId) ?? [])];
        if (!jobIds.length) return;

        const maps: Pixelmap[] = [];
        for (const id of jobIds) {
            try {
                maps.push(...(await this.loadJobOutputs(id, slideId)).pixelmaps);
            } catch (e: any) {
                console.warn("[empaia-workbench] analysis outputs failed to preload:", e?.message ?? e);
            }
        }
        if (!maps.length) return;
        try {
            await this.registerPixelmaps(slideId, maps);
        } catch (e: any) {
            console.warn("[empaia-workbench] pixel-map preload failed:", e?.message ?? e);
        }
    }

    // ── annotations ─────────────────────────────────────────────────────────

    /**
     * Stop polling while nobody is looking, and pick it up again on return.
     *
     * `GET /jobs` returns the whole scope every tick. Doing that for the life of
     * a background tab is a request every two seconds nobody will ever read, and
     * a returning user wants the *current* state anyway — which the immediate
     * tick on resume gives them.
     */
    private _watchTabVisibility(): void {
        const doc = (window as any).document;
        if (!doc?.addEventListener) return;
        doc.addEventListener("visibilitychange", () => {
            if (doc.hidden) { this._jobRunner.stopPolling(); return; }
            // Never network work inside the handler — resuming synchronously here
            // measured 1131 ms in a real session. And never resume straight onto
            // a token that may have gone stale while the tab was away: that is
            // what filled a log with `"Access Token expired."`.
            setTimeout(() => this._resumePolling(), 0);
        });
    }

    /**
     * Start polling again once there is a credential to poll with.
     *
     * Shared by the tab-resume path and by the runner's 401 stall. `HttpClient`
     * refreshes through the auth broker, so a 401 means the new token is on its
     * way — waiting for the context to settle is the correct response, and
     * retrying on the poll timer is not.
     *
     * The verdict is the whole point and it used to be discarded: `startPolling()`
     * ran whatever the wait answered, and `startPolling` ticks immediately. A context
     * that cannot produce a usable token therefore span — 401, stall, settle,
     * poll, 401 — at network-round-trip rate, with every brake bypassed (the failure
     * budget is not charged for a 401 by design, and both it and the idle backoff are
     * reset by `startPolling` itself). Resume only when there is something to poll
     * with; otherwise park and let a credential landing restart us.
     */
    private async _resumePolling(): Promise<void> {
        if (!this._client) return;
        // A request that arrives mid-wait is REMEMBERED, not dropped. Returning
        // early here lost it: two 401s land together (one poll, one result read),
        // the second found `_resuming` true and did nothing, and the stall it was
        // reporting was never resumed.
        if (this._resuming) { this._resumeAgain = true; return; }
        this._resuming = true;
        try {
            do {
                this._resumeAgain = false;
                const contextId = this.getStaticMeta("authContext", "empaia") || "empaia";
                let authenticated = false;
                try {
                    // `awaitInteractive` so a sign-in the user has actually started is waited
                    // out instead of being answered "needs-interaction" the moment it begins.
                    authenticated = await (window as any).APPLICATION_CONTEXT?.auth
                        ?.whenContextSettled?.(contextId, { awaitInteractive: true }) ?? true;
                } catch (e: any) {
                    console.debug("[empaia-workbench] auth wait failed:", e?.message ?? e);
                    // A broken wait is not evidence the credential is bad; behave as before.
                    authenticated = true;
                }
                // The user may have left again, or the session may have been torn
                // down, while we were waiting.
                if (!this._client || (window as any).document?.hidden) return;
                if (!authenticated) {
                    this._watchForCredential(contextId);
                    return;
                }
                this._jobRunner.startPolling();
            } while (this._resumeAgain);
        } finally {
            this._resuming = false;
        }
    }

    /**
     * Park polling until a credential lands, by any route.
     *
     * Nothing here used to subscribe to auth at all, so a token arriving after the context
     * had settled unauthenticated — a proactive renew, a fresh workbench push, a user click
     * on the recovery badge — restarted nothing, and the session stayed silent until the
     * user happened to change slide. `onSettled` fires for every one of those routes.
     *
     * At most one watch at a time; it disarms itself once it fires.
     */
    private _watchForCredential(contextId: string): void {
        if (this._disposeAuthWatch) return;
        const auth = (window as any).APPLICATION_CONTEXT?.auth;
        if (typeof auth?.onSettled !== "function") return;
        console.debug("[empaia-workbench] job polling parked until a workbench token lands.");
        this._disposeAuthWatch = auth.onSettled((e: any) => {
            if (e?.contextId !== contextId || !e?.authenticated) return;
            this._stopWatchingForCredential();
            if (!this._client || (window as any).document?.hidden) return;
            void this._resumePolling();
        });
    }

    private _stopWatchingForCredential(): void {
        try { this._disposeAuthWatch?.(); } catch (e) { /* already gone */ }
        this._disposeAuthWatch = undefined;
    }

    /**
     * The annotation engine (the WebGL `annotations` module), or undefined when
     * it is not this deployment's engine. The deprecated fabric engine is not
     * served: the workbench stands down without an engine (see `_boot`).
     */
    getAnnotations(): any {
        return annotationsEngine();
    }

    /**
     * Make the drawing tool produce ROIs of the type the app wants: the tool of
     * the app's ROI shape, with the ROI class. Everything here is existing
     * annotation-engine API — no bespoke drawing code exists in this integration.
     *
     * `once` lends the toolbar for ONE region (`armTool`): the declared shape is
     * used whatever tool was active, and the user's previous tool and class come
     * back afterwards — the region input must not leave the user drawing ROIs
     * with a tool they never picked. Resolves with the drawn annotation id, or
     * null when the user switched tools or `signal` aborted. Without `once` the
     * tool stays (multi-region batches draw several in a row).
     */
    activateRoiTool(
        roiType?: EadAnnotationType,
        options: { once?: boolean; viewer?: any; signal?: AbortSignal } = {},
    ): Promise<number | null> | undefined {
        const annotations = this.getAnnotations();
        if (!annotations) {
            console.warn("[empaia-workbench] annotations module unavailable — cannot start ROI drawing.");
            return undefined;
        }
        const type = roiType ?? roiTypeForDrawing(this._ead, this._activeMode as EadMode);
        const tool = factoryForRoiType(type);
        if (options.once && typeof annotations.armTool === "function") {
            // armTool binds the ROI class itself and restores the user's class
            // afterwards; binding it here first would make ROI the class it restores.
            if (!this._ensureRoiPreset(roiType)) {
                console.warn("[empaia-workbench] annotations module unavailable — cannot arm the region tool.");
                return undefined;
            }
            return annotations.armTool(tool, {
                presetId: ROI_PRESET_ID, viewer: options.viewer, signal: options.signal,
            });
        }
        if (!this.selectRoiPreset(roiType)) return undefined;
        annotations.setTool(tool, { presetId: ROI_PRESET_ID });
        return undefined;
    }

    /**
     * Arm the ROI class without changing the tool.
     *
     * Split out of {@link activateRoiTool} for callers that are *already* in a
     * drawing tool of their own (the quick-region tool).
     *
     * @return true when a ROI preset exists and is now selected.
     */
    selectRoiPreset(roiType?: EadAnnotationType): boolean {
        const annotations = this.getAnnotations();
        const preset = this._ensureRoiPreset(roiType);
        if (!preset || !annotations) {
            console.warn("[empaia-workbench] annotations module unavailable — cannot arm the region tool.");
            return false;
        }
        annotations.setActivePreset(preset.presetID, "primary");
        return true;
    }

    /** Preset id ROIs are drawn with — the plugin filters `annotation-create` on it. */
    get roiPresetId(): string { return ROI_PRESET_ID; }

    /** An annotation as the workbench reads it ({@link AnnotationView}), by its id (unique on the page). */
    annotationView(id: number | string, viewer?: any): AnnotationView | undefined {
        return this._findAnnotation(String(id), viewer);
    }

    /**
     * A region's size in slide pixels, from its bounding box. `megapixels` is
     * what the large-region warning compares against `areaWarningMp`.
     */
    regionSize(id: number | string, viewer?: any): { width: number; height: number; megapixels: number } | undefined {
        const view = this.annotationView(id, viewer);
        const box = view?.layer?.bbox?.(view.id);
        if (!box) return undefined;
        const width = Math.max(0, Math.round(box.maxX - box.minX));
        const height = Math.max(0, Math.round(box.maxY - box.minY));
        return { width, height, megapixels: (width * height) / 1e6 };
    }

    /**
     * Regions bigger than this (megapixels) are not auto-run: the app may take
     * very long on them, so the user confirms from the panel. Deployment knob
     * (`getStaticMeta`), `0` disables the check.
     */
    areaWarningMp(): number {
        const value = Number(this.getStaticMeta("areaWarningMp", 25));
        return Number.isFinite(value) && value >= 0 ? value : 25;
    }

    /** The annotations of the layer showing this examination drawn with `presetId`, as views. */
    annotationViewsOfPreset(presetId: string, viewer?: any): AnnotationView[] {
        const layer = this._empaiaLayer(viewer);
        if (!layer?.idsOf) return [];
        const out: AnnotationView[] = [];
        for (const id of layer.idsOf({ presetId }) as Uint32Array) {
            const view = this._view(layer, id);
            if (view) out.push(view);
        }
        return out;
    }

    /** The annotation layer of a viewer showing this examination (see `_empaiaLayer`). */
    annotationLayer(viewer?: any): any {
        return this._empaiaLayer(viewer);
    }

    /**
     * What callers hand in — a view, the engine's own record (an IO guard receives
     * that), or a fabric-era object — as something with the EMPAIA fields on top.
     */
    private _asView(object: any): any {
        if (!object || typeof object !== "object" || typeof object.type !== "number" || !Array.isArray(object.rings)) {
            return object;
        }
        const props = object.props || {};
        const id = Number(object.id);
        return {
            ...props,
            incrementId: id,
            presetID: object.presetId,
            factoryID: this.getAnnotations()?.kind?.(object.type)?.id,
            empaiaId: typeof props.empaiaId === "string" && props.empaiaId
                ? props.empaiaId : this._empaiaIdByIncrement.get(String(id)),
        };
    }

    /** Server id of a local annotation, once it has been stored. */
    empaiaIdOf(incrementId: string | number | undefined): string | undefined {
        return incrementId === undefined ? undefined : this._resolveEmpaiaId(String(incrementId));
    }

    /**
     * Local id → server id, map first, live object second.
     *
     * The map is only ever a per-session cache: `incrementId` is a session-local
     * counter that is re-assigned on every import, so it cannot be the source of
     * truth across a reload. The authority is the `empaiaId` carried on the
     * annotation itself — which is why that property is registered as persisted
     * (`_configureAnnotationsModule`), and why looking it up on the canvas is a
     * repair, not a fallback: it is how a hydrated annotation is addressable at all.
     */
    private _resolveEmpaiaId(localId: string): string | undefined {
        const known = this._empaiaIdByIncrement.get(localId);
        if (known) return known;
        const fromCanvas = this._findAnnotation(localId)?.empaiaId;
        if (typeof fromCanvas === "string" && fromCanvas) {
            this._empaiaIdByIncrement.set(localId, fromCanvas);
            return fromCanvas;
        }
        return undefined;
    }

    /** The live annotation with this id (unique on the page), as a view. */
    private _findAnnotation(localId: string, viewer?: any): AnnotationView | undefined {
        const id = Number(localId);
        if (!Number.isFinite(id)) return undefined;
        const gl = annotationsEngine();
        const layer = (viewer && gl?.layerFor?.(viewer)?.get?.(id) ? gl.layerFor(viewer) : undefined)
            ?? gl?.locate?.(id)?.layer;
        return layer ? this._view(layer, id) : undefined;
    }

    /**
     * Index every annotation of a layer that already knows its server id.
     * Runs after an import (ids are final then). Idempotent.
     */
    private _indexHydratedAnnotations(layer: any): void {
        for (const view of this._viewsWith(layer, ["empaiaId"])) {
            if (view.empaiaId && !this._empaiaIdByIncrement.has(String(view.id))) {
                this._linkAnnotation(String(view.id), view.empaiaId);
            }
        }
    }


    // Hydration is NOT implemented here. The `empaia-annotations` sink claims
    // `bundle-import` (see `_registerSinks`), so the annotations the workbench
    // holds for a slide are restored by the IO pipeline through the annotations
    // module's own `importBundle` — on boot and again on every slide-enter, keyed
    // by (viewer, background). A second read path here is what made the two
    // disagree: it ran on the focused viewer, ignored the pipeline's
    // double-hydration guard, and reported failures nowhere.

    /**
     * Make the canvas hold exactly the annotations produced by `jobIds`.
     *
     * Job output is a projection of server records, not local work: evicting it
     * costs nothing and re-fetching it is one query. So presence is *derived* from
     * what the panel currently wants shown rather than remembered as a preference —
     * no hidden-set to persist, nothing to keep in sync, and no way for the canvas
     * to disagree with the panel.
     *
     * Annotations that are not job output — the user's own work, ROIs, records
     * another scope owns — are never touched.
     *
     * @param jobIds analyses whose output should be on the slide
     * @param viewer the viewer showing this examination's slide
     * @param onSlide the slide those analyses belong to (defaults to the active one)
     */
    async syncJobAnnotations(jobIds: string[], viewer?: any, onSlide?: string): Promise<void> {
        const layer = this._empaiaLayer(viewer);
        if (!layer) return;

        const wanted = new Set((jobIds ?? []).filter(Boolean).map(String));
        // Job output is recognised by the linkage it carries; only those are read.
        const resident = this._viewsWith(layer, ["empaiaJobId", "empaiaCreatorType"]);

        // Evict first: the canvas must never briefly show both sets, and dropping
        // before fetching keeps the resident-id check below honest.
        //
        // The test is "job output that is not wanted", and an *unattributable*
        // annotation counts as not wanted: no visibility decision can honour it,
        // so it does not belong on the slide. That is what makes a canvas
        // polluted by an earlier build heal itself on the next reconcile instead
        // of keeping ghosts nothing can ever remove.
        const stale = resident.filter(o =>
            this.isJobOwned(o) && !wanted.has(String(o?.empaiaJobId ?? "")));
        // Loaded data, not an edit: no undo step, no unsaved mark, never sent upstream.
        if (stale.length) layer.evict(stale.map(o => o.id));

        // Values an unwanted analysis put in other shapes' label slots go with it.
        // Eviction alone cannot do this: the shape carrying a per-annotation value
        // is usually the user's own ROI, which is never job output and is never
        // dropped — so its label would keep showing a prediction from an analysis
        // the user has just hidden. Runs before the early return below, because
        // hiding an analysis is exactly the case where nothing needs fetching.
        this._clearHiddenLabelValues(layer, wanted);

        // What the *canvas* actually holds outranks our bookkeeping. A job marked
        // imported whose output is not resident (evicted above, a canvas replaced
        // under us, a build that could not tag it) must be re-fetched — otherwise
        // the mark alone suppresses the import for good and showing the analysis
        // silently does nothing.
        const present = new Set(resident
            .map(o => (typeof o?.empaiaJobId === "string" ? o.empaiaJobId : undefined))
            .filter(Boolean) as string[]);
        const imported = this._importedJobsOf(layer);
        for (const id of [...imported]) {
            if (!wanted.has(id) || (!present.has(id) && !this._emptyJobs.has(id))) imported.delete(id);
        }

        // Nothing left to fetch. The caller polls, so this is the common case and
        // must not touch the wire.
        const missing = [...wanted].filter(id => !imported.has(id));
        if (!missing.length) return;
        const slideId = onSlide ?? this._activeSlideId;
        if (!slideId) return;

        // One query per analysis rather than one for all of them: the results are
        // cached per job (`getJobOutputs`), and a merged response cannot be split
        // back apart — `creator_id` is the only attribution and a primitive may
        // legitimately omit it.
        for (const id of missing) {
            const results = await this.loadJobOutputs(id, slideId);
            // Only what the analysis PRODUCED. The rest of the response is the
            // regions it consumed — the user's own annotations, already on the
            // canvas and owned by hydration. Importing them here made the eye a
            // no-op (eviction skips them) and made the panel count them as output.
            const items = results.annotations ?? [];

            // Mark before importing, not after: a job that legitimately produced
            // no annotations must not be re-queried on every reconcile — and it is
            // recorded as empty, because the residency check above cannot tell
            // "produced nothing" from "was never imported".
            //
            // But an empty list is only *evidence* of emptiness when the job has
            // finished and the query succeeded. Recording it otherwise is
            // permanent for the session: `_emptyJobs` suppresses the re-import
            // repair above, so a result read one tick too early — or a query that
            // 4xx'd, since every failure here degrades to `[]` — never appeared
            // again without a page reload. That was the bug.
            // The verdict was already reached when the result was read
            // (`_judgeEmptyOutput`), so this does not re-derive it — one decision,
            // not two that can disagree. A *conclusive* empty carries no wait and
            // was cached, so `_emptyJobs` still stops the re-query it exists for.
            if (items.length) {
                imported.add(id);
                this._emptyJobs.delete(id);
            } else if (!this.isAwaitingOutputs(id)) {
                imported.add(id);
                this._emptyJobs.add(id);
            } else {
                // Leave no mark at all — the next tick retries.
                this._emptyJobs.delete(id);
                continue;
            }
            this._assertAttributable(id, items);
            await this._importAnnotations(layer, items, id);
            this._attachPerAnnotationValues(layer, results, id);
        }
        // A region this pass learned to be locked may already be on the canvas.
        this.applyKnownLocks(viewer);
    }

    /**
     * The invariant every visibility decision rests on: a job's output can be
     * traced back to the job.
     *
     * It broke silently once already — the wire's `creator_type` casing did not
     * match the exact comparison in the convertor, so nothing carried
     * `empaiaJobId`, and showing or hiding an analysis became a no-op with no
     * error anywhere. Assert it rather than assume it, once per job.
     *
     * `items` is already the produced half of the response (the consumed
     * regions are separated upstream), so anything here that matches by neither
     * route — `creator_id` naming the job, or a job-ish `creator_type` — is a
     * genuine attribution failure and not merely an input.
     */
    private _assertAttributable(jobId: string, items: any[]): void {
        if (!items.length || this._warnedUnattributable.has(jobId)) return;
        if (items.some(item => item?.creator_id === jobId || isJobCreated(item))) return;
        this._warnedUnattributable.add(jobId);
        console.warn(
            `[empaia-workbench] analysis ${jobId} returned ${items.length} annotation(s) that name ` +
            `neither it as creator_id nor creator_type "job" (saw ` +
            `${JSON.stringify(items[0]?.creator_type)}/${JSON.stringify(items[0]?.creator_id)}). ` +
            `Its output cannot be attributed, so it cannot be shown or hidden.`);
    }

    /** How many of an analysis' annotations are on the slide right now. */
    countJobOutput(jobId: string, slideId = this._activeSlideId): number {
        return this._residentJobOutput(jobId, slideId).length;
    }

    /**
     * Bring an analysis' output into view.
     *
     * One annotation is focused and highlighted; several are framed by their
     * union bounding box, which is the only reading of "take me to the result"
     * that does not arbitrarily pick one of them. Costs a single pass over the
     * canvas, and only on demand — nothing is indexed ahead of time.
     *
     * @return how many annotations were framed (0 = the output is not on the slide)
     */
    focusJobOutput(jobId: string, slideId = this._activeSlideId): number {
        return this._frame(this._residentJobOutput(jobId, slideId), slideId);
    }

    /**
     * Bring named annotations into view — the regions an analysis consumed, as
     * offered by the panel next to its results.
     *
     * Same framing rule as {@link focusJobOutput}; only the selection differs.
     *
     * @return how many were framed (0 = none of them is on the slide)
     */
    focusAnnotations(empaiaIds: Iterable<string>, slideId = this._activeSlideId): number {
        const wanted = new Set([...empaiaIds].map(String).filter(Boolean));
        if (!wanted.size) return 0;
        const layer = this._layerForSlide(slideId);
        const objects = this._viewsWith(layer, ["empaiaId"])
            // Resident but hidden is not "on the slide": framing it would move
            // the view to a blank spot.
            .filter(o => !!o.empaiaId && wanted.has(o.empaiaId) && !o.hidden);
        return this._frame(objects, slideId);
    }

    /**
     * Frame the regions a job consumed. Its direct inputs (`job.inputs`) plus
     * the members of its input collections learned from the result read
     * (`_lockedAnnotations`). Returns how many were framed.
     */
    focusJobInputs(jobId: string, slideId = this._activeSlideId): number {
        const id = String(jobId ?? "");
        if (!id) return 0;
        const ids = new Set<string>();
        const job = this.getJobs(slideId).find(j => String(j?.id ?? "") === id);
        for (const value of Object.values(job?.inputs ?? {})) if (value) ids.add(String(value));
        for (const [annotationId, jobs] of this._lockedAnnotations) if (jobs.has(id)) ids.add(annotationId);
        return this.focusAnnotations(ids, slideId);
    }

    /** Focus one annotation, or frame the union of several. */
    private _frame(objects: AnnotationView[], slideId = this._activeSlideId): number {
        if (!objects.length) return 0;
        const layer = this._layerForSlide(slideId);
        if (!layer) return 0;

        if (objects.length === 1) {
            const only = objects[0];
            layer.focus(only.id);
            // Focus alone pans; the highlight is what says "this one".
            layer.highlight?.(only.id);
            return 1;
        }
        const box = unionBounds(objects.map(o => layer.bbox(o.id)));
        if (!box) return 0;
        layer.focusBounds(box);
        return objects.length;
    }

    /** This analysis' annotations, on the layer showing `slideId`. */
    private _residentJobOutput(jobId: string, slideId = this._activeSlideId): AnnotationView[] {
        const wanted = String(jobId);
        return this._viewsWith(this._layerForSlide(slideId), ["empaiaJobId"])
            .filter(o => String(o.empaiaJobId ?? "") === wanted);
    }

    // ── regions with an analysis running on them ────────────────────────────

    /** slideId → annotation ids currently styled, so a finished run is un-styled. */
    private readonly _runStyled = new Map<string, Set<number>>();
    /** jobId → when its label was last rewritten (progress is throttled). */
    private readonly _runLabelAt = new Map<string, number>();
    private _disposeRunDisplay?: () => void;

    /**
     * Styles and the label slot for regions an analysis is running on.
     * Transient by construction: styles are never exported, and the label prop
     * is registered `transient`, so nothing here reaches the backend — a region
     * locked by its job is never written to.
     */
    private _configureRegionRunDisplay(annotations: any): void {
        this._disposeRunDisplay?.();
        const disposers: Array<() => void> = [];
        if (typeof annotations.defineStyle === "function") {
            disposers.push(annotations.defineStyle(RUN_STYLE_RUNNING,
                { strokeScale: 1.5, dash: [6, 4], dashSpeed: 10 }));
            disposers.push(annotations.defineStyle(RUN_STYLE_FAILED,
                { strokeScale: 1.5, dash: [2, 4] }));
        }
        if (typeof annotations.registerProps === "function") {
            disposers.push(annotations.registerProps(`${this.uid}:run`, { [RUN_LABEL_PROP]: "string" }, { transient: true }));
        }
        if (typeof annotations.registerLabelProvider === "function") {
            disposers.push(annotations.registerLabelProvider(`${this.uid}:run`, (record: any) => {
                const text = record?.props?.[RUN_LABEL_PROP];
                return typeof text === "string" && text ? text : undefined;
            }, 10));
        }
        this._disposeRunDisplay = () => disposers.forEach(d => { try { d?.(); } catch { /* gone */ } });
    }

    /**
     * Mark the regions of running and failed analyses on the slide. Called every
     * poll; restyles only what changed, and rewrites a progress label at most
     * every {@link RUN_LABEL_THROTTLE_MS}.
     */
    private _syncRegionRuns(slideId: string, jobs: Job[]): void {
        const layer = this._layerForSlide(slideId);
        if (!layer?.setStyle) return;
        const runs = regionRuns(jobs, (jobId) => {
            const members: string[] = [];
            for (const [annotationId, holders] of this._lockedAnnotations) if (holders.has(jobId)) members.push(annotationId);
            return members;
        });

        const previously = this._runStyled.get(slideId) ?? new Set<number>();
        const byStyle = new Map<string, number[]>([[RUN_STYLE_RUNNING, []], [RUN_STYLE_FAILED, []]]);
        const now = new Set<number>();
        const app = this.getAppName() ?? "";
        const stamp = Date.now();
        for (const view of this._viewsWith(layer, ["empaiaId"])) {
            const run = view.empaiaId ? runs.get(view.empaiaId) : undefined;
            if (!run) continue;
            now.add(view.id);
            byStyle.get(run.state === "running" ? RUN_STYLE_RUNNING : RUN_STYLE_FAILED)!.push(view.id);
            const label = run.state === "failed"
                ? $.t("roi.stateFailed", { ns: "empaia-workbench", app, id: run.jobId.slice(0, 8) })
                : run.progress !== undefined
                    ? $.t("roi.stateProgress", { ns: "empaia-workbench", app, percent: Math.round(run.progress * 100) })
                    : $.t("roi.stateProcessing", { ns: "empaia-workbench", app });
            const current = layer.get?.(view.id)?.props?.[RUN_LABEL_PROP];
            const last = this._runLabelAt.get(run.jobId) ?? 0;
            // A new state always shows at once; only progress ticks are throttled.
            const progressOnly = typeof current === "string" && current && run.state === "running" && run.progress !== undefined;
            if (current !== label && (!progressOnly || stamp - last >= RUN_LABEL_THROTTLE_MS)) {
                layer.setProps?.(view.id, { [RUN_LABEL_PROP]: label });
                this._runLabelAt.set(run.jobId, stamp);
            }
        }
        for (const [style, ids] of byStyle) if (ids.length) layer.setStyle(ids, style);
        const cleared = [...previously].filter(id => !now.has(id));
        if (cleared.length) {
            layer.setStyle(cleared, null);
            for (const id of cleared) if (layer.get?.(id)) layer.setProps?.(id, { [RUN_LABEL_PROP]: null });
        }
        this._runStyled.set(slideId, now);
    }

    /** The annotation layer of the (first) viewport showing this slide. */
    private _layerForSlide(slideId = this._activeSlideId): any {
        const viewer = slideId ? this.getViewersForSlide(slideId)[0] : undefined;
        return this._empaiaLayer(viewer);
    }

    /**
     * The imported-analyses set belonging to one canvas.
     *
     * Keyed by the layer's viewer.
     */
    private _importedJobsOf(layer: any): Set<string> {
        const key = String(layer?.viewer?.uniqueId ?? layer?.viewer?.id ?? "default");
        let known = this._importedJobs.get(key);
        if (!known) {
            known = new Set<string>();
            this._importedJobs.set(key, known);
        }
        return known;
    }

    /** How many job-produced annotations are on the canvas right now. */
    countJobAnnotations(viewer?: any): number {
        const layer = this._empaiaLayer(viewer);
        return layer?.idsWithProp ? layer.idsWithProp("empaiaJobId").length : 0;
    }

    /**
     * What one analysis produced, from the cache filled while its output was
     * fetched. Empty until the analysis has been shown at least once — the panel
     * renders the detail pane for an expanded row, so it asks for exactly the one
     * the user opened rather than pre-fetching every run's results.
     */
    getJobOutputs(jobId: string): JobResults {
        return this._jobOutputs.get(String(jobId)) ?? emptyJobResults();
    }

    /**
     * Fetch and cache one analysis' outputs without putting them on the canvas.
     *
     * Two independent overrides, split because they were one flag and the two
     * meanings pull opposite ways:
     *
     * - `force` — re-read, ignoring the cache. The cached value is exactly what
     *   a retry disputes.
     * - `unbounded` — read past the annotation budget, because the user asked
     *   for the large result anyway.
     *
     * The internal retry uses `force` **without** `unbounded`: re-downloading a
     * 24 000-annotation response five times is not a retry, it is a stampede.
     */
    async loadJobOutputs(jobId: string, slideId = this._activeSlideId,
        options: { force?: boolean; unbounded?: boolean; job?: Job } = {}): Promise<JobResults> {
        const id = String(jobId);
        const known = this._jobOutputs.get(id);
        // Gating this on `annotationsWithheld` meant a cached EMPTY read — the
        // one thing the retry exists for — could never be re-read, so the button
        // was a no-op against the only state anybody presses it in.
        if (known && !options.force) {
            this._touchJobOutputs(id);
            return known;
        }
        if (!slideId) return emptyJobResults();

        // With the job record in hand the EAD can describe what it *declared*,
        // which is the only way a per-item collection output resolves. Without it
        // (a job the poll has not listed yet) fall back to the flat queries
        // rather than refusing to show anything.
        //
        // A caller that already holds the record passes it: `getJobs` returns the
        // *active mode's* bucket for one slide, so re-finding a job by id here can
        // miss one the caller is looking straight at — and the fallback it drops
        // to resolves no declared outputs at all, which the panel then reports as
        // "declared N results, none could be read back".
        const job = options.job
            ?? this.getJobs(slideId).find(j => String(j?.id ?? "") === id);
        const budget = this.annotationBudget();
        const mode = (job ? String(job.mode ?? "").toLowerCase() : this._activeMode) as EadMode;
        const results = job
            ? await this._jobRunner.loadResolvedResults(job, slideId, mode,
                { budget, force: options.unbounded })
            : await this._jobRunner.loadResults([id], slideId, { budget, force: options.unbounded });

        const wasWaiting = this._outputWaits.has(id);
        const verdict = this._judgeEmptyOutput(id, job, slideId, results);
        // A wait that ended changed what the panel should say about a row nobody
        // touched. Without this the detail pane keeps rendering the outputs it
        // was handed when it opened, and a successful background re-read is
        // invisible until the row is collapsed and expanded again.
        if (wasWaiting && verdict !== "waiting") {
            this.raiseEvent("job-outputs-changed", { slideId, jobId: id, verdict });
        }

        // Never cache a result that is still moving, one whose queries failed, or
        // an empty one we have not yet earned the right to call empty. A job read
        // while RUNNING has produced nothing yet; a failed read has produced
        // nothing we know of; a job that has just this instant settled may simply
        // not be readable yet. Caching any of them is why a run could finish and
        // still show no output for the rest of the session.
        const cacheable = !results.failed?.length
            && (!job || this.isJobTerminal(job))
            && verdict !== "waiting";
        if (cacheable) this._rememberJobOutputs(id, results);

        // The half of the response the job did not produce: regions it consumed,
        // and therefore locked. This is the only route that sees the members of
        // a *collection* input — `job.inputs` names the collection, not them.
        if (results.lockedInputs.length) {
            this.noteLockedAnnotations(results.lockedInputs.map(i => i.id), id);
        }
        // A collection input's members are locked the moment the job runs, and
        // reading them back here is the earliest a *reloaded* session can learn
        // it — the staged draft that knew them did not survive the reload.
        if (job && job.status !== "ASSEMBLY" && job.status !== "NONE") {
            const members = Object.values(results.inputCollections ?? {}).flat();
            if (members.length) this.noteLockedAnnotations(members, id);
        }
        return results;
    }

    /**
     * One row per input region, one column per per-item output.
     *
     * The whole point of an app that declares
     * `items: { type: "integer", reference: "io.my_rectangles.items" }`: the flat
     * value table can only say "44", this says which rectangle had 44 in it.
     *
     * Empty columns mean the analysis declared no per-item output, which is the
     * normal case — the caller renders nothing rather than an empty table.
     */
    /**
     * Per-annotation values of one analysis, grouped and reduced.
     *
     * Thin: the whole computation is the pure `summarizeAnnotationValues`, kept
     * with the other output readers so it is unit-testable without a canvas.
     * Exposed here because the panel must not import across the module boundary
     * (AGENTS.md §1).
     */
    summarizeAnnotationValues(primitives: any[] | undefined, limit?: number) {
        return summarizeAnnotationValues(primitives, limit);
    }

    regionResults(results: JobResults | undefined):
        { columns: Array<{ key: string; label: string; description?: string }>; rows: RegionResultRow[] } {
        const empty = { columns: [], rows: [] };
        if (!results?.inputCollections || !results.outputs?.length || !this._ead) return empty;

        const specs = results.outputs.map(output => output.spec);
        for (const [inputKey, members] of Object.entries(results.inputCollections)) {
            const perItem = perItemOutputs(specs, inputKey);
            if (!perItem.length || !members.length) continue;

            const values: Record<string, OutputItem[]> = {};
            for (const spec of perItem) {
                const resolved = results.outputs.find(output => output.spec.key === spec.key);
                if (resolved?.items?.length) values[spec.key] = resolved.items;
            }
            if (!Object.keys(values).length) continue;

            return {
                columns: perItem
                    .filter(spec => spec.key in values)
                    .map(spec => ({ key: spec.key, label: spec.name ?? spec.key, description: spec.description })),
                rows: zipRegionResults(members, values),
            };
        }
        return empty;
    }

    /**
     * How many annotations an analysis may deliver before the user is asked.
     *
     * `0` disables the gate. The default is generous enough that ordinary apps
     * never see it and small enough that a "large collections" app — thousands of
     * points per run, each with its classes inlined — is caught before it puts
     * megabytes on the wire and freezes the canvas importing them.
     */
    annotationBudget(): number {
        const declared = Number(this.getStaticMeta("annotationBudget", 5000));
        return Number.isFinite(declared) && declared >= 0 ? Math.floor(declared) : 5000;
    }

    /** Re-reads allowed after a job settles empty, and the window they live in. */
    private _outputWaitBudget(): OutputWaitBudget {
        const attempts = Number(this.getStaticMeta("emptyOutputRetries", DEFAULT_EMPTY_OUTPUT_RETRIES));
        const windowMs = Number(this.getStaticMeta("emptyOutputWindowMs", DEFAULT_EMPTY_OUTPUT_WINDOW_MS));
        return {
            maxAttempts: Number.isFinite(attempts) && attempts >= 0
                ? Math.floor(attempts) : DEFAULT_EMPTY_OUTPUT_RETRIES,
            windowMs: Number.isFinite(windowMs) && windowMs >= 0
                ? Math.floor(windowMs) : DEFAULT_EMPTY_OUTPUT_WINDOW_MS,
        };
    }

    /**
     * Does this job PROMISE annotations?
     *
     * The EAD declares an output that puts shapes on the slide, and the workbench
     * named a container for it. Against that promise, zero shapes is a symptom
     * worth re-reading. Without it — TA01 produces one integer — an empty
     * annotation list is simply the answer, and nothing is retried.
     */
    private _promisesAnnotations(job?: Job, results?: JobResults): boolean {
        const specs = results?.outputs?.length
            ? results.outputs.map(output => output.spec)
            : describeOutputs(this._ead,
                (job ? String(job.mode ?? "") : this._activeMode).toLowerCase() as EadMode);
        return specs.some(spec => outputKind(spec) === "annotation" && !!job?.outputs?.[spec.key]);
    }

    /**
     * Is this empty read a result, or just a read that came too early?
     *
     * The single caller of `isEmptyResultConclusive`, and the owner of the wait
     * bookkeeping — so "should it be cached", "should it be remembered as empty"
     * and "should the panel say waiting" are one decision instead of three that
     * can disagree.
     */
    private _judgeEmptyOutput(id: string, job: Job | undefined, slideId: string | undefined,
        results: JobResults): "produced" | "empty" | "waiting" {
        if (results.annotationsWithheld || (results.annotations?.length ?? 0) > 0) {
            this._outputWaits.delete(id);
            return "produced";
        }

        const entry = this._outputWaits.get(id);
        const wait = entry?.wait ?? { attempts: 0, since: Date.now() };
        wait.attempts++;   // counts READS, which is what the budget bounds

        const conclusive = isEmptyResultConclusive({
            failed: !!results.failed?.length,
            // No job record means the poll has not listed it; treat the read as
            // authoritative rather than retrying forever.
            terminal: !job || this.isJobTerminal(job),
            outputValidation: job?.output_validation_status,
            expectsAnnotations: this._promisesAnnotations(job, results),
            wait,
            budget: this._outputWaitBudget(),
        });
        if (conclusive) {
            this._outputWaits.delete(id);
            return "empty";
        }

        this._outputWaits.set(id, { wait, slideId: slideId ?? "" });
        // The loop may have stopped (everything terminal, validation done) or
        // never started — a wait opened by a user expanding a row has no
        // heartbeat otherwise. Idempotent, and this is what the loop is for.
        this._jobRunner.startPolling();
        return "waiting";
    }

    /** This analysis finished, but its output has not come back yet. */
    isAwaitingOutputs(jobId: string): boolean {
        return this._outputWaits.has(String(jobId));
    }

    /** Progress of that wait, for a panel that wants to show it. */
    outputWaitState(jobId: string): { attempts: number; maxAttempts: number } | undefined {
        const entry = this._outputWaits.get(String(jobId));
        if (!entry) return undefined;
        return {
            attempts: entry.wait.attempts,
            maxAttempts: this._outputWaitBudget().maxAttempts ?? DEFAULT_EMPTY_OUTPUT_RETRIES,
        };
    }

    /**
     * Read it again now, discarding both latches and the wait's spent budget.
     *
     * The user pressing "retry" outranks every conclusion this module drew on its
     * own — including a conclusive one, which is the state they are disputing.
     */
    async retryJobOutputs(jobId: string, slideId = this._activeSlideId,
        options: { job?: Job } = {}): Promise<JobResults> {
        const id = String(jobId);
        this._outputWaits.delete(id);
        this._emptyJobs.delete(id);
        const results = await this.loadJobOutputs(id, slideId, { force: true, job: options.job });
        if (slideId) await this._queueReconcile(slideId);
        return results;
    }

    /**
     * Fetch an analysis' output the user has explicitly asked for past the budget.
     *
     * Then **import it**. Fetching alone filled the cache and nothing else: the
     * import lives in `syncJobAnnotations`, reachable only through a reconcile,
     * so "load anyway" said "loading annotations" and then showed nothing until
     * the user happened to toggle the eye — which is what finally reconciled.
     */
    async loadJobOutputsForced(jobId: string, slideId = this._activeSlideId): Promise<JobResults> {
        const id = String(jobId);
        this._outputWaits.delete(id);
        this._emptyJobs.delete(id);
        const results = await this.loadJobOutputs(id, slideId, { force: true, unbounded: true });
        if (slideId) await this._queueReconcile(slideId);
        return results;
    }

    /**
     * Remember a result, evicting the least recently used.
     *
     * The cache was unbounded and never invalidated, so expanding three runs of a
     * large-collection app retained their full point sets for the rest of the
     * session, across slide switches and mode changes.
     */
    private _rememberJobOutputs(id: string, results: JobResults): void {
        this._jobOutputs.delete(id);
        this._jobOutputs.set(id, results);
        const limit = Math.max(1, Number(this.getStaticMeta("jobOutputCache", 12)) || 12);
        while (this._jobOutputs.size > limit) {
            // Map iteration is insertion-ordered, and every read re-inserts, so
            // the first key is the least recently used.
            const oldest = this._jobOutputs.keys().next().value;
            if (oldest === undefined) break;
            this._jobOutputs.delete(oldest);
        }
    }

    /** Mark a cached result as recently used, so it survives the next eviction. */
    private _touchJobOutputs(id: string): void {
        const known = this._jobOutputs.get(id);
        if (!known) return;
        this._jobOutputs.delete(id);
        this._jobOutputs.set(id, known);
    }

    /** Forget which analyses were fetched — the canvas they described is gone. */
    private _resetJobAnnotationState(): void {
        this._importedJobs.clear();
        this._outputWaits.clear();
        // `_emptyJobs` is a fact about the analysis, not about a canvas, so it
        // survives — re-querying a job that produced nothing would learn nothing.
        // `_outputWaits` is the opposite: an in-flight expectation about a canvas
        // that no longer exists, and carrying it over would spend the retry
        // budget on a slide nobody is looking at.
    }

    // ── which analyses are shown ────────────────────────────────────────────

    /** Last polled analyses for a slide, in the active mode. */
    getJobs(slideId = this._activeSlideId): Job[] {
        return this._jobRunner.jobsFor(slideId);
    }

    /**
     * One poll landed for one slide.
     *
     * The runner only emits when the list actually changed, so this is where the
     * default visibility is re-derived — not on a timer.
     */
    private _onJobsChanged(slideId: string, jobs: Job[]): void {
        // Read the transitions BEFORE `_learnFromJobs` overwrites what they compare
        // against — `_jobReadable` here, `_knownJobIds` in `_firstSightings`.
        const settled = this._justSettled(jobs);
        const visible = this._visibleJobs.get(slideId);
        // Already on the slide: its *contents* changed, not the visible set.
        const shown = settled.filter(job => visible?.has(String(job.id)));

        const arrivals = new Map<string, Job>();
        for (const job of [...settled, ...this._firstSightings(slideId, jobs)]) {
            const id = String(job.id);
            if (job.status !== "COMPLETED" || visible?.has(id)) continue;
            arrivals.set(id, job);
        }
        const arrived = [...arrivals.values()];

        this._learnFromJobs(jobs);
        this.raiseEvent("jobs-changed", { slideId, jobs });
        // A run that ended while this tab watched it — successfully or not. Only
        // transitions, never history: `_justSettled` ignores first sightings.
        for (const job of settled) {
            if (job.status === "ASSEMBLY" || job.status === "NONE") continue;
            this.raiseEvent("job-finished", { slideId, job, status: displayStatus(job) });
        }
        this._adoptOrphanBatch(slideId, jobs).catch((e: any) =>
            console.warn("[empaia-workbench] batch adoption failed:", e?.message ?? e));
        this._applyDefaultVisibility(slideId, jobs, arrived).catch((e: any) =>
            console.warn("[empaia-workbench] default analysis visibility failed:", e?.message ?? e));

        // A shown analysis that has just finished changed its *contents*, not the
        // visible *set* — and `_setVisibleJobs` short-circuits on set equality, so
        // nothing above would fetch what it produced. Reconcile it explicitly.
        if (shown.length) {
            this._queueReconcile(slideId).catch((e: any) =>
                console.warn("[empaia-workbench] post-completion reconcile failed:", e?.message ?? e));
        }
    }

    /**
     * Analyses that became readable on this poll, shown or not.
     *
     * Compares against `_jobReadable`, so it must run before `_learnFromJobs`
     * refreshes the status map. Readiness rather than `status`: a job stays
     * COMPLETED while its output validation goes RUNNING → COMPLETED, and that
     * second transition is exactly when its records become readable. Comparing
     * `status` alone could not see it, so the read that mattered never fired.
     *
     * Deliberately NOT filtered to the visible set — the caller splits it. A job
     * finishing off-screen is the *arrival* case, and dropping it here is what
     * made a run the user had just started produce no visible response at all.
     */
    private _justSettled(jobs: Job[]): Job[] {
        const settled: Job[] = [];
        for (const job of jobs ?? []) {
            const id = String(job?.id ?? "");
            if (!id) continue;
            const ready = this.isJobTerminal(job) && !isJobValidationPending(job.output_validation_status);
            const before = this._jobReadable.get(id);
            this._jobReadable.set(id, ready);
            // Unknown-before is not a transition: it is the first sighting, and
            // the ordinary visibility path already handles that. This is also
            // what keeps a page load from "arriving" every historical analysis.
            if (before === undefined || before === ready) continue;
            if (ready) settled.push(job);
        }
        return settled;
    }

    /**
     * Analyses seen for the first time on a slide we have already polled.
     *
     * {@link _justSettled} can only report a job it watched *change*, and a fast
     * run never gives it one: TA12's postprocessing finishes in about three
     * seconds, well inside a poll interval, so its first sighting is already
     * COMPLETED. Without this, precisely the runs that feel instant are the ones
     * that would produce no visible response.
     *
     * The first poll of a slide is a baseline, never a set of arrivals —
     * otherwise opening a slide would "arrive" its entire history onto the canvas.
     * Must run before `_learnFromJobs` fills `_knownJobIds`.
     */
    private _firstSightings(slideId: string, jobs: Job[]): Job[] {
        if (!this._slidesPolled.has(slideId)) {
            this._slidesPolled.add(slideId);
            return [];
        }
        return (jobs ?? []).filter(job => {
            const id = String(job?.id ?? "");
            return !!id && !this._knownJobIds.has(id);
        });
    }

    /**
     * Every poll, moved or not — the heartbeat that drives an output re-read.
     *
     * `_onJobsChanged` cannot serve this: it fires only when a bucket's signature
     * moved, and a job waiting for its output changes no field the signature
     * reads, so the de-duplicated emit never fires for it again.
     *
     * A plain reconcile IS the retry. The inconclusive result was never cached
     * and the job was never marked imported, so the ordinary path re-reads it —
     * no second fetch path that could disagree with the first.
     */
    private _onPollTick(slideId: string, jobs: Job[]): void {
        this._syncRegionRuns(slideId, jobs);
        if (!this._outputWaits.size) return;
        const due = (jobs ?? []).some(job =>
            this._outputWaits.get(String(job?.id ?? ""))?.slideId === slideId);
        if (!due) return;
        void this._queueReconcile(slideId).catch((e: any) =>
            console.warn("[empaia-workbench] output re-read failed:", e?.message ?? e));
    }

    // ── staged batches ──────────────────────────────────────────────────────

    /**
     * The draft being assembled per (slide, mode).
     *
     * Never persisted client-side: this module runs on an opaque origin where
     * every storage API is unavailable, and a cached draft outliving the server
     * job it names is worse than no cache at all. It is re-derived from the
     * polled `ASSEMBLY` jobs instead — see {@link _adoptOrphanBatch}.
     */
    private readonly _batches = new Map<string, BatchDraft>();
    /**
     * In-flight `createBatch` per key.
     *
     * Regions are staged as their server ids land, and several can land in the
     * same tick — each of which would find no draft and create its own job. The
     * memo is what makes "draw three rectangles" one staged run instead of three.
     */
    private readonly _batchCreation = new Map<string, Promise<BatchDraft>>();
    /**
     * Serializes staging per key. `POST /collections/{id}/items` has no
     * compare-and-set, and `addToBatch` returns a *new* draft — two concurrent
     * appends both read the pre-append member list, and the second one's result
     * overwrites the first, losing a region the server has already accepted.
     */
    private readonly _batchQueue = new Map<string, Promise<unknown>>();

    private _batchKey(slideId: string | undefined, mode: EadMode): string {
        return `${slideId ?? ""}|${mode}`;
    }

    getBatch(slideId = this._activeSlideId, mode: EadMode = this._activeMode): BatchDraft | undefined {
        return this._batches.get(this._batchKey(slideId, mode));
    }

    /** Regions staged for (slide, mode). */
    getBatchSize(slideId = this._activeSlideId, mode: EadMode = this._activeMode): number {
        return batchSize(this.getBatch(slideId, mode));
    }

    /** Create the draft for the active (slide, mode) if there is not one yet. */
    async ensureBatch(): Promise<BatchDraft> {
        const existing = this.getBatch();
        if (existing) return existing;

        const key = this._batchKey(this._activeSlideId, this._activeMode);
        const pending = this._batchCreation.get(key);
        if (pending) return pending;

        const creation = this._jobRunner.createBatch({ mode: this._activeMode })
            .then(draft => { this._setBatch(draft); return draft; })
            .finally(() => { this._batchCreation.delete(key); });
        this._batchCreation.set(key, creation);
        return creation;
    }

    /**
     * Stage regions into the active draft, creating it on first use.
     *
     * Serialized per (slide, mode): concurrent callers would each read the draft
     * as it was before the other's append and the later write would drop a region
     * the server already holds.
     */
    async addRegionsToBatch(empaiaIds: string[], roiType: EadAnnotationType): Promise<BatchDraft> {
        const key = this._batchKey(this._activeSlideId, this._activeMode);
        const previous = this._batchQueue.get(key) ?? Promise.resolve();
        const next = previous
            .catch(() => undefined)      // one failed append must not stall the queue
            .then(async () => {
                const draft = await this.ensureBatch();
                const updated = await this._jobRunner.addToBatch(draft, empaiaIds, roiType);
                this._setBatch(updated);
                return updated;
            });
        this._batchQueue.set(key, next.catch(() => undefined));
        return next;
    }

    /**
     * Run the staged draft.
     *
     * Its members are recorded as locked *here*, before any poll: `job.inputs`
     * names the collection, never the annotations inside it, so nothing else on
     * the client can predict the 423 the backend will now raise for every one of
     * them. Without this the user meets the lock as a raw refusal from the wire.
     */
    async runBatch(slideId = this._activeSlideId, mode: EadMode = this._activeMode,
        values: InputValues = {}): Promise<Job> {
        const draft = this.getBatch(slideId, mode);
        if (!draft) throw new Error($.t("error.batchNotReady", { ns: "empaia-workbench" }));
        const valid = await this._validatedValues(mode, values, slideId);
        const job = await this._jobRunner.runBatch(draft, valid);
        this.noteLockedAnnotations(batchMembers(draft), draft.jobId);
        this._clearBatch(slideId, mode);
        return job;
    }

    // ── input form ──────────────────────────────────────────────────────────

    /**
     * What the input form asks for in `mode`.
     *
     * `inputs` are the values the user fills (parameters, classes, pixel maps,
     * lists, further regions) in WRITE order; `regionInputs` are the primary
     * region inputs, listed because a class constraint on them is also a form
     * question. `needsForm` is false for an app that takes only a slide and a
     * region — its run stays one click.
     */
    getInputPlan(mode: EadMode = this._activeMode): {
        inputs: ModeInput[]; regionInputs: ModeInput[]; needsForm: boolean; hasRegionInput: boolean;
        authored: boolean;
    } {
        // An authored mode (report, non-containerized postprocessing) asks for
        // its OUTPUTS in the same form, after the inputs — each carries
        // `output: true`. One io-key namespace, so one set of form values.
        const inputs = [...formInputs(this._ead, mode), ...authoredFormOutputs(this._ead, mode)];
        const regionInputs = roiInputs(this._ead, mode);
        return {
            inputs, regionInputs,
            needsForm: needsForm(inputs, this._ead, regionInputs),
            hasRegionInput: regionInputs.length > 0,
            authored: isAuthoredMode(this._ead, mode),
        };
    }

    /**
     * The report being written in this scope, if one exists: the newest REPORT
     * job still in ASSEMBLY. A report is one job per scope that the user keeps
     * rewriting until the examination closes, so a save updates it rather than
     * starting another.
     */
    getReportJob(): Job | undefined {
        // Scope-wide, not per slide: a report without a `wsi` input is filed
        // under whichever slide was open when the poll saw it.
        const runner = this._jobRunner;
        const all = runner.slidesWithJobs().flatMap(slide => runner.jobsFor(slide));
        return all
            .filter(job => isJobOfMode(job, "report") && job.status === "ASSEMBLY")
            .sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0))[0];
    }

    /** Does the app declare a report the user can fill? */
    hasReport(): boolean {
        return this.getReportSlots().length > 0;
    }

    /** Is this the report job itself (not an analysis)? */
    isReportJob(job: Job | undefined): boolean {
        return !!job && isJobOfMode(job, "report");
    }

    /**
     * The report's slots and what currently fills each — the report card's
     * model. A filled `select` slot names the job it came from, so the UI can
     * point at that run instead of an opaque output id.
     */
    getReportSlots(): ReportSlot[] {
        const runner = this._jobRunner;
        const jobs = runner
            ? runner.slidesWithJobs().flatMap(slide => runner.jobsFor(slide)).filter(job => !isJobOfMode(job, "report"))
            : [];
        return reportSlots(this._ead, this._currentReport()?.outputs as any, jobs as any);
    }

    /**
     * The values currently saved in the report's TYPED slots, by io key — what
     * the report editor pre-fills. Only primitives (the typed kinds) are read;
     * a slot whose record cannot be found is left out, not reported as empty.
     */
    async readReportEntries(): Promise<Record<string, unknown>> {
        const typed = this.getReportSlots().filter(slot => slot.kind === "typed" && slot.valueId);
        const client = this._client;
        if (!typed.length || !client) return {};
        const wanted = new Set(typed.map(slot => String(slot.valueId)));
        // Typed values are stored by this scope, so a creator query finds them.
        const records = await client.queryPrimitives({ creators: [client.scopeId] });
        const byId = new Map(records.filter(r => r?.id && wanted.has(String(r.id))).map(r => [String(r.id), r]));
        const out: Record<string, unknown> = {};
        for (const slot of typed) {
            const record = byId.get(String(slot.valueId));
            if (record) out[slot.key] = (record as any).value;
        }
        return out;
    }

    /** Save the report's typed entries. Queued with the result selections. */
    saveReportEntries(values: Record<string, unknown>): Promise<Job> {
        return this.submitAnalysis({ mode: "report", values: values as InputValues });
    }

    /**
     * Report outputs this finished job can fill — the keys the report selects
     * (not types) that the job produced. Empty for an app without a report, a
     * job that has not completed, and the report job itself.
     */
    reportKeysOf(job: Job | undefined): string[] {
        if (!job || job.status !== "COMPLETED" || isJobOfMode(job, "report")) return [];
        const outputs = job.outputs ?? {};
        return reportSelectableKeys(this._ead).filter(key => !!(outputs as any)[key]);
    }

    /** Is this job's result what the report currently holds, for any of its keys? */
    isJobInReport(job: Job | undefined): boolean {
        const report = this._currentReport();
        if (!report || !job) return false;
        return this.reportKeysOf(job).some(key => (report.outputs as any)?.[key] === (job.outputs as any)?.[key]);
    }

    private _reportQueue: Promise<unknown> = Promise.resolve();

    /**
     * Put a finished job's results into the report, or take them out.
     *
     * One value per report key, so including a job REPLACES whatever another
     * job had put under the same key. Writes are queued: two quick toggles
     * must not both see "no report yet" and create two report jobs.
     */
    setJobInReport(job: Job, include: boolean): Promise<Job | undefined> {
        return this._writeReport(report => {
            const keys = this.reportKeysOf(job);
            if (!keys.length) throw new Error($.t("report.nothingToInclude", { ns: "empaia-workbench" }));
            const changes: Record<string, string | null> = {};
            for (const key of keys) {
                const id = String((job.outputs as any)[key]);
                if (include) changes[key] = id;
                else if ((report?.outputs as any)?.[key] === id) changes[key] = null;
            }
            return changes;
        });
    }

    /** Empty one report slot, whichever job filled it. */
    removeFromReport(key: string): Promise<Job | undefined> {
        return this._writeReport(report => {
            if (!report || !(report.outputs as any)?.[key]) return {};
            return { [key]: null };
        });
    }

    /**
     * Queued report write: two quick changes must not both see "no report yet"
     * and create two report jobs. `changesFor` runs inside the queue, against
     * the report as it is after every earlier write.
     */
    private _writeReport(changesFor: (report: Job | undefined) => Record<string, string | null>): Promise<Job | undefined> {
        return this._enqueueReport(async () => {
            const report = this._currentReport();
            const changes = changesFor(report);
            // Nothing to change: never create a report job just to leave it empty.
            if (!Object.keys(changes).length) return report;
            return this._reportWritten(await this._jobRunner.setReportOutputs(changes, report));
        });
    }

    /** Serialize report writes (see {@link _writeReport}). */
    private _enqueueReport<T>(run: () => Promise<T>): Promise<T> {
        const next = this._reportQueue.then(run, run);
        this._reportQueue = next.catch(() => undefined);
        return next;
    }

    /** Remember our own write — the poll lags it — and tell the UI. */
    private _reportWritten(updated: Job): Job {
        this._pendingReport = { job: updated, at: Date.now() };
        this.raiseEvent("report-changed", { job: updated });
        return updated;
    }

    private _pendingReport?: { job: Job; at: number };

    /**
     * The report as last written by us when that is fresher than the poll: the
     * same job (the poll may still show its old outputs), or a job just created
     * that the poll has not listed yet. A report gone from the poll for longer
     * than that was deleted or finalized — then there is none.
     */
    private _currentReport(): Job | undefined {
        const polled = this.getReportJob();
        const pending = this._pendingReport;
        // Polls tick every few seconds; past this window the poll has seen the write.
        if (!pending || Date.now() - pending.at > 15000) {
            this._pendingReport = undefined;
            return polled;
        }
        return !polled || polled.id === pending.job.id ? pending.job : polled;
    }

    /** Classes a region input accepts (its EAD constraint), with display names. */
    getRegionClassOptions(input: ModeInput): Array<{ value: string; name: string }> {
        return classOptions(this._ead, input.classes)
            .map(option => ({ value: option.value, name: this.getClassLabel(option.value) }));
    }

    /** Classes a `class` input may take, with display names. */
    getClassChoices(): Array<{ value: string; name: string }> {
        return classChoices(this._ead).map(option => ({ value: option.value, name: this.getClassLabel(option.value) }));
    }

    /**
     * What the form can pick from: the examination's slides and the pixel maps
     * in this scope (the scope's own plus those of analyses on the slide).
     * Read on demand — a pixel-map input is rare and the query is not free.
     */
    async getInputChoices(slideId = this._activeSlideId): Promise<InputChoices> {
        const slides = (this._slides ?? []).map(s => ({ id: String(s.id) }));
        const client = this._client;
        if (!client) return { slides, pixelmaps: [] };
        const jobIds = (this.getJobs(slideId) ?? []).map(j => String(j.id)).filter(Boolean);
        const [own, produced] = await Promise.all([
            client.queryPixelmaps({ creators: [client.scopeId] }).catch(() => [] as Pixelmap[]),
            jobIds.length ? client.queryPixelmaps({ jobs: jobIds }).catch(() => [] as Pixelmap[]) : [],
        ]);
        const byId = new Map<string, Pixelmap>();
        for (const map of [...own, ...produced]) if (map?.id) byId.set(String(map.id), map);
        return {
            slides,
            pixelmaps: [...byId.values()].map(map => ({ ...map, id: String(map.id) })) as InputChoices["pixelmaps"],
        };
    }

    /** The read context a form value is judged in: `wsi` keys resolve to the open slide. */
    inputContext(choices: InputChoices, values: InputValues = {}, mode: EadMode = this._activeMode,
        slideId = this._activeSlideId): ReadContext {
        const slideKeys = new Set(resolveModeInputs(this._ead, mode)
            .filter(i => i.source === "wsi").map(i => i.key));
        return {
            ead: this._ead, choices,
            resolve: (key: string) => (slideKeys.has(key) ? slideId : values[key]),
        };
    }

    /** Fresh form values for `mode`, single pixel-map candidates filled in. */
    emptyInputValues(choices: InputChoices, mode: EadMode = this._activeMode): InputValues {
        const plan = this.getInputPlan(mode);
        return emptyValues(plan.inputs, this.inputContext(choices, {}, mode), plan.regionInputs);
    }

    /** Fill a single pixel-map candidate, clear one no longer offered (slide changed). */
    refreshInputValues(values: InputValues, choices: InputChoices, mode: EadMode = this._activeMode): InputValues {
        return withOnlyCandidates(this.getInputPlan(mode).inputs, values, this.inputContext(choices, values, mode));
    }

    /** Every form value not ready yet: slot → error (`input.validation.<code>`). */
    inputProblems(values: InputValues, choices: InputChoices, mode: EadMode = this._activeMode): Map<string, InputValueError> {
        const plan = this.getInputPlan(mode);
        return problems(plan.inputs, values, this.inputContext(choices, values, mode), plan.regionInputs);
    }

    /** One problem as a sentence, in this module's namespace. */
    describeInputProblem(error: InputValueError | undefined): string {
        if (!error) return "";
        return $.t(`input.validation.${error.code}`, { ns: "empaia-workbench", ...error.args });
    }

    private async _validatedValues(mode: EadMode, values: InputValues, slideId = this._activeSlideId): Promise<InputValues> {
        const plan = this.getInputPlan(mode);
        if (!plan.inputs.length && !plan.regionInputs.some(i => i.classes?.length)) return {};
        const choices = await this.getInputChoices(slideId);
        try {
            return validateValues(plan.inputs, values, this.inputContext(choices, values, mode, slideId), plan.regionInputs);
        } catch (e) {
            if (e instanceof InputValueError) throw new Error(this.describeInputProblem(e));
            throw e;
        }
    }

    /**
     * Start an analysis: the selected region(s) plus what the input form holds.
     *
     * Validates the form BEFORE anything is created upstream; the runner then
     * writes in dependency order and removes the job again if any write fails.
     */
    async submitAnalysis(request: {
        roiIds?: string[]; roiType?: EadAnnotationType; mode?: EadMode; values?: InputValues;
    }, options: { autoRun?: boolean } = {}): Promise<Job> {
        const mode = request.mode ?? this._activeMode;
        const values = await this._validatedValues(mode, request.values ?? {});
        if (isAuthoredMode(this._ead, mode)) {
            const write = (existing?: Job) => this._jobRunner.submitAuthored({
                mode, values,
                roiIds: request.roiIds ?? [],
                roiType: request.roiType ?? roiTypeForDrawing(this._ead, mode),
                existing,
            });
            // Nothing to run: this viewer writes the outputs itself. The report
            // goes through the same queue and cache as the selections — a typed
            // save racing a tick must not create a second report, and the card
            // must show the save before the poll does.
            if (mode === "report") {
                return this._enqueueReport(async () => this._reportWritten(await write(this._currentReport())));
            }
            return write();
        }
        return this._jobRunner.runStandalone({
            roiIds: request.roiIds ?? [],
            roiType: request.roiType ?? roiTypeForDrawing(this._ead, mode),
            mode, values,
        }, options);
    }

    /** Delete the staged job. Legal only in ASSEMBLY, which is where it is. */
    async discardBatch(slideId = this._activeSlideId, mode: EadMode = this._activeMode): Promise<void> {
        const draft = this.getBatch(slideId, mode);
        if (!draft) return;
        // Forget it first: a job the backend has already dropped must not stay
        // renderable because the DELETE answered 404 on a retry.
        this._clearBatch(slideId, mode);
        await this._jobRunner.remove(draft.jobId);
    }

    /** Staged jobs on this slide that are NOT the draft the UI is showing. */
    orphanBatches(slideId = this._activeSlideId, mode: EadMode = this._activeMode): Job[] {
        const current = this.getBatch(slideId, mode)?.jobId;
        return this.getJobs(slideId).filter(job =>
            job?.status === "ASSEMBLY" && isJobOfMode(job, mode) && job.id !== current);
    }

    async adoptBatch(jobId: string, slideId = this._activeSlideId,
        mode: EadMode = this._activeMode): Promise<BatchDraft | undefined> {
        const job = this.getJobs(slideId).find(j => j.id === jobId);
        if (!job) return undefined;
        const draft = await this._jobRunner.resolveBatch(job, mode);
        if (draft) this._setBatch(draft);
        return draft;
    }

    private _setBatch(draft: BatchDraft): void {
        this._batches.set(this._batchKey(draft.slideId, draft.mode), draft);
        this.raiseEvent("batch-changed", { slideId: draft.slideId, mode: draft.mode, batch: draft });
    }

    private _clearBatch(slideId: string | undefined, mode: EadMode): void {
        this._batches.delete(this._batchKey(slideId, mode));
        this.raiseEvent("batch-changed", { slideId, mode, batch: undefined });
    }

    /**
     * Re-attach to a staged job left behind by a reload or another tab.
     *
     * Exactly one candidate is adopted silently — that is unambiguously "the
     * batch I was building". Several is ambiguous, so none is adopted and the UI
     * reports them instead; they are ordinary rows in the analyses list under the
     * `pending` filter, where deleting them is already offered. Guessing would
     * silently append the next region to a run the user had forgotten.
     */
    private async _adoptOrphanBatch(slideId: string, jobs: Job[]): Promise<void> {
        const mode = this._activeMode;
        if (this.getBatch(slideId, mode)) return;
        if (this.getRoiMode(mode) !== "multiple") return;

        const staged = (jobs ?? []).filter(job =>
            job?.status === "ASSEMBLY" && isJobOfMode(job, mode));
        if (staged.length !== 1) return;
        const draft = await this._jobRunner.resolveBatch(staged[0], mode);
        if (draft) this._setBatch(draft);
    }

    /**
     * What a polled job list tells us regardless of visibility: which ids are
     * analyses (attribution, see {@link _knownJobIds}) and which annotations
     * they have locked.
     *
     * A job locks its inputs the moment it *runs*, and never releases them — so
     * the test is "has it left ASSEMBLY", not "is it still running". Slide ids
     * are skipped: the WSI is an input too, and it is not an annotation.
     * Collection ids are not filtered out — they simply never match a resident
     * annotation, and filtering them would need a request per collection.
     */
    private _learnFromJobs(jobs: Job[]): void {
        const slideIds = new Set(this._slides.map(s => String(s.id)));
        for (const job of jobs ?? []) {
            const id = String(job?.id ?? "");
            if (id) this._knownJobIds.add(id);
            if (id && job?.status) this._jobStatus.set(id, job.status);
            if (!id || job?.status === "ASSEMBLY" || job?.status === "NONE") continue;
            const inputs = Object.values(job?.inputs ?? {})
                .filter((v): v is string => typeof v === "string" && !!v && !slideIds.has(v));
            if (inputs.length) this.noteLockedAnnotations(inputs, id);
        }
    }

    /** Analyses whose output is currently on `slideId`. */
    getVisibleJobIds(slideId = this._activeSlideId): string[] {
        return slideId ? [...(this._visibleJobs.get(slideId) ?? [])] : [];
    }

    isJobVisible(jobId: string, slideId = this._activeSlideId): boolean {
        return !!slideId && !!this._visibleJobs.get(slideId)?.has(String(jobId));
    }

    /** Show or hide one analysis' output. A user choice — it disables the default. */
    async setJobVisible(jobId: string, visible: boolean, slideId = this._activeSlideId): Promise<void> {
        if (!slideId) return;
        const next = new Set(this._visibleJobs.get(slideId) ?? []);
        if (visible) next.add(String(jobId));
        else next.delete(String(jobId));
        this._visibilityUserOwned.add(slideId);
        await this._setVisibleJobs(slideId, next);
    }

    /** Show this analysis and nothing else. */
    async showOnlyJob(jobId: string, slideId = this._activeSlideId): Promise<void> {
        if (!slideId) return;
        this._visibilityUserOwned.add(slideId);
        await this._setVisibleJobs(slideId, new Set([String(jobId)]));
    }

    /** Take every analysis' output off the slide. The user's own work stays. */
    async hideAllJobs(slideId = this._activeSlideId): Promise<void> {
        if (!slideId) return;
        this._visibilityUserOwned.add(slideId);
        await this._setVisibleJobs(slideId, new Set());
    }

    /** Paint exactly this set of analyses, replacing whatever was shown. */
    async showJobs(jobIds: Iterable<string>, slideId = this._activeSlideId): Promise<void> {
        if (!slideId) return;
        this._visibilityUserOwned.add(slideId);
        await this._setVisibleJobs(slideId, new Set([...jobIds].map(String)));
    }

    /**
     * How many analyses may be painted at once by a bulk action.
     *
     * Every one imports its output onto the canvas; an app that emits thousands
     * of points per run makes an unbounded "show all" a frozen tab rather than a
     * comparison. Deployment-tunable because the right number depends on the app.
     */
    visibleJobLimit(): number {
        const declared = Number(this.getStaticMeta("maxVisibleJobs", 8));
        return Number.isFinite(declared) && declared > 0 ? Math.floor(declared) : 8;
    }

    /**
     * The analysis shown by default: the most recently *completed* one.
     *
     * Deliberately not "most recently created": a run that failed, or one still
     * going, has no output to show, and blanking the slide because someone started
     * a new analysis would take away the result they are reading. The last good
     * result stays until there is a newer good result to replace it.
     */
    latestCompletedJob(jobs: Job[]): Job | undefined {
        const at = (j: Job | undefined) => j?.ended_at ?? j?.started_at ?? j?.created_at ?? 0;
        return (jobs ?? [])
            .filter(j => jobSucceeded(j))
            .reduce<Job | undefined>((best, j) => (!best || at(j) >= at(best) ? j : best), undefined);
    }

    /**
     * Bring the visible set in line with a freshly polled job list.
     *
     * Three things happen here and nothing else: analyses that no longer exist
     * stop being shown; — only while the user has not made a choice on this slide —
     * the newest finished analysis becomes the visible one; and an analysis that
     * *finished during this session* is added whether they have made a choice or
     * not.
     *
     * That last rule is not a default, it is feedback. Picking an older analysis
     * from the history marks the slide user-owned, which used to switch the
     * default off for good — so a run started afterwards completed silently, with
     * nothing on the canvas acknowledging the action. An arrival is added to the
     * chosen set rather than replacing it, so a comparison the user built up
     * survives the new result joining it.
     */
    private async _applyDefaultVisibility(
        slideId: string, jobs: Job[], arrived: Job[] = [],
    ): Promise<void> {
        const byId = new Map(jobs.map(job => [String(job.id), job]));
        const at = (id: string) => {
            const job = byId.get(id);
            return job?.ended_at ?? job?.started_at ?? job?.created_at ?? 0;
        };
        const latest = this.latestCompletedJob(jobs);
        const next = resolveVisibleJobs({
            current: this._visibleJobs.get(slideId) ?? [],
            live: byId.keys(),
            userOwned: this._visibilityUserOwned.has(slideId),
            latestCompletedId: latest ? String(latest.id) : undefined,
            arrivedIds: arrived.map(job => String(job.id)),
            limit: this.visibleJobLimit(),
            orderOf: at,
            overlaps: arrived.length ? this._overlapTest(slideId, byId) : undefined,
        });
        await this._setVisibleJobs(slideId, next);
    }

    /**
     * Overlap of two analyses by the regions they ran on, for arrivals replacing
     * shown results. Areas are read once per call from the canvas.
     */
    private _overlapTest(slideId: string, byId: Map<string, Job>): (a: string, b: string) => boolean {
        const areas = new Map<string, JobArea>();
        const area = (jobId: string): JobArea => {
            if (areas.has(jobId)) return areas.get(jobId);
            const value = this._jobArea(slideId, byId.get(jobId));
            areas.set(jobId, value);
            return value;
        };
        return (a, b) => areasOverlap(area(a), area(b));
    }

    private _jobArea(slideId: string, job: Job | undefined): JobArea {
        if (!job) return undefined;
        const mode = String(job.mode ?? "").toLowerCase() as EadMode;
        const regionKeys = new Set(resolveModeInputs(this._ead, mode)
            .filter(i => i.source === "roi" || i.source === "roi-collection" || i.source === "region")
            .map(i => i.key));
        if (!regionKeys.size) return "slide";
        const ids = new Set<string>();
        for (const [key, value] of Object.entries(job.inputs ?? {})) if (regionKeys.has(key) && value) ids.add(String(value));
        for (const [annotationId, holders] of this._lockedAnnotations) if (holders.has(String(job.id))) ids.add(annotationId);
        const layer = this._layerForSlide(slideId);
        const boxes = this._viewsWith(layer, ["empaiaId"])
            .filter(v => v.empaiaId && ids.has(v.empaiaId))
            .map(v => layer.bbox?.(v.id))
            .filter((b: any): b is Bounds => !!b);
        return boxes.length ? boxes : undefined;
    }

    /**
     * The one place the visible set changes.
     *
     * The reconcile it triggers goes through {@link _queueReconcile} like every
     * other one — this used to own the queue, which is how three of the four
     * entry points ended up bypassing it.
     */
    private async _setVisibleJobs(slideId: string, next: Set<string>): Promise<void> {
        const current = this._visibleJobs.get(slideId) ?? new Set<string>();
        if (current.size === next.size && [...next].every(id => current.has(id))) return;
        this._visibleJobs.set(slideId, next);
        await this._queueReconcile(slideId);
    }

    /**
     * The one queue. Reconciles for a slide never overlap.
     *
     * A reconcile fetches and then imports, so two in flight race the canvas
     * into a set nobody asked for. Every entry point queues here: the
     * visible-set change, the post-completion reconcile, the slide-open restore,
     * and the output re-read — the last of which makes overlap far more likely
     * than it was when only the first existed.
     */
    private _queueReconcile(slideId: string): Promise<void> {
        const previous = this._reconciling.get(slideId) ?? Promise.resolve();
        const run = previous
            .catch(() => { /* a failed reconcile must not strand the next one */ })
            .then(() => this._reconcileVisibility(slideId));
        this._reconciling.set(slideId, run);
        return run.finally(() => {
            if (this._reconciling.get(slideId) === run) this._reconciling.delete(slideId);
        });
    }

    /**
     * Make every output kind agree with `_visibleJobs` for one slide.
     *
     * Never call this directly — go through {@link _queueReconcile}, which is
     * what keeps two of them off the canvas at once.
     */
    private async _reconcileVisibility(slideId: string): Promise<void> {
        const jobIds = [...(this._visibleJobs.get(slideId) ?? [])];

        // Pixel maps first: registering one rebuilds the slide's overlay
        // visualization, and doing that *after* the annotations are on the canvas
        // would re-open the viewer under them.
        const maps: Pixelmap[] = [];
        for (const id of jobIds) {
            try {
                maps.push(...(await this.loadJobOutputs(id, slideId)).pixelmaps);
            } catch (e: any) {
                console.warn("[empaia-workbench] analysis outputs failed to load:", e?.message ?? e);
            }
        }
        if (maps.length) {
            try {
                // A map we had not seen re-opens the slide to attach its layer.
                // That is a new canvas, so what we believe is imported is no
                // longer on it — forget it, or the annotations below are skipped
                // and the analysis shows its pixel map with no shapes.
                if (await this.registerPixelmaps(slideId, maps)) this._resetJobAnnotationState();
            } catch (e: any) {
                console.warn("[empaia-workbench] pixel-map registration failed:", e?.message ?? e);
            }
        }

        // Annotations: one canvas per viewport showing this slide. `window.VIEWER`
        // is whichever is focused, which in a grid is regularly the wrong one.
        const viewers = this.getViewersForSlide(slideId);
        for (const viewer of viewers) {
            try {
                await this.syncJobAnnotations(jobIds, viewer, slideId);
            } catch (e: any) {
                console.warn("[empaia-workbench] analysis annotations failed to sync:", e?.message ?? e);
            }
        }
        // No viewport is showing the slide yet (the reconcile can run before the
        // open completes). The engine's active layer is the historic behaviour and
        // is still right for the single-viewport case.
        if (!viewers.length) {
            try {
                await this.syncJobAnnotations(jobIds, undefined, slideId);
            } catch (e: any) {
                console.warn("[empaia-workbench] analysis annotations failed to sync:", e?.message ?? e);
            }
        }

        this._applyPixelmapVisibility(slideId, jobIds);
        // The regions those analyses were run on follow them on and off the
        // slide — see `_annotationVisibilityGate`.
        this._reapplyRegionVisibility();
        this.raiseEvent("job-visibility-changed", { slideId, jobIds });
    }

    /**
     * Every viewer whose world holds this slide's tiles.
     *
     * Keyed on `tileSourceId` (`empaia:<slideId>`, stamped by our tile source) so
     * it stays correct in a multi-viewport grid — see `isEmpaiaViewer`.
     */
    getViewersForSlide(slideId: string): any[] {
        const wanted = SOURCE_ID_PREFIX + slideId;
        const found: any[] = [];
        for (const viewer of ((window as any).VIEWER_MANAGER?.viewers ?? [])) {
            const world = viewer?.world;
            if (!world?.getItemCount) continue;
            for (let i = 0; i < world.getItemCount(); i++) {
                if (world.getItemAt(i)?.source?.tileSourceId === wanted) { found.push(viewer); break; }
            }
        }
        return found;
    }

    /**
     * The annotation layer of the viewer showing this examination's slide.
     *
     * The engine's active layer resolves through the *focused* viewer, which in a
     * grid is whichever the user last clicked — so importing or evicting through
     * it can act on somebody else's slide (AGENTS.md §6). Prefer an explicit
     * viewer, then the one actually displaying an EMPAIA source, and only fall
     * back to the active layer when neither is available.
     */
    private _empaiaLayer(viewer?: any): any {
        const annotations = this.getAnnotations();
        if (!annotations) return undefined;
        if (viewer) return annotations.layerFor(viewer);
        for (const layer of annotations.layers?.() ?? []) {
            if (layer?.viewer && this.isEmpaiaViewer(layer.viewer)) return layer;
        }
        return annotations.activeLayer?.();
    }

    /**
     * Load wire annotations, skipping any whose record is already on the layer.
     *
     * The layer is the only authority on what is resident: an id we fetched once is
     * not necessarily still shown (eviction), so a "seen ids" set would suppress a
     * legitimate re-import and the user would tick an analysis and get nothing.
     *
     * Loaded, not added: job output is a projection of server records — no undo
     * step, no unsaved mark, never dispatched back to the workbench. Grouped by
     * analysis so the engine can count and drop it as one.
     */
    private async _importAnnotations(layer: any, items: any[], jobId?: string): Promise<number> {
        if (!items?.length) return 0;
        const resident = new Set(this._viewsWith(layer, ["empaiaId"]).map(o => o.empaiaId).filter(Boolean));
        const fresh = items.filter(a => !(typeof a?.id === "string" && resident.has(a.id)));
        if (!fresh.length) return 0;

        const annotations = this.getAnnotations();
        const domain = annotations?.constructor?.DOMAIN ?? "annotations";
        // The registry hands back the engine's own model whatever model the codec speaks.
        const { model } = await (globalThis as any).IO_PIPELINE.formats.decode(domain, EMPAIA_CONVERTOR_FORMAT,
            JSON.stringify({ items: fresh }), {
                io: { direction: "import", ownerId: annotationsOwnerId(), viewerId: layer?.viewer?.uniqueId, meta: {} },
            });
        layer.load(model, jobId ? { group: `empaia-job:${jobId}` } : {});
        this._indexHydratedAnnotations(layer);
        return fresh.length;
    }

    /**
     * Put a job's per-annotation values in the label slot of the annotations
     * they describe.
     *
     * An app like TA04 or TA10 emits one number per detected object — a
     * confidence per nucleus, declared as a collection whose items reference
     * `io.<annotations>.items`. There is nowhere in a per-*region* table for that,
     * and the number belongs next to the shape it describes anyway.
     *
     * Costs no request: `queryPrimitives({jobs})` already returned every scalar
     * the job wrote, and a per-object one carries the annotation it describes in
     * `reference_id`.
     *
     * Every value goes onto the annotation as the transient property
     * `empaiaValues` (`{name: value}`), the analysis that produced them as
     * `empaiaValueJobId`, written with `setProps` — bookkeeping, not an edit, so
     * nothing is dispatched back to the workbench (which refuses changes of a
     * job's own output or a locked region), and transient, so files and bundles
     * never carry server-owned data that is fetched again on load. Scripting and
     * the measurements read them like any property. The label shows one of them
     * (`setDisplayValue`): `results.outputs` is ordered by the EAD's own `outputs`
     * declaration, so the first declared output about this shape wins.
     */
    private _attachPerAnnotationValues(layer: any, results: JobResults, jobId: string): void {
        const byId = this._labelValuesByAnnotation(results);
        if (!byId.size || !layer) return;
        for (const view of this._viewsWith(layer, ["empaiaId"])) {
            const entry = byId.get(String(view.empaiaId ?? ""));
            if (!entry) continue;
            layer.setDisplayValue(view.id, entry.text);
            // The owning analysis travels with the values, so hiding that analysis
            // takes them back off a shape the eviction pass never touches.
            layer.setProps?.(view.id, { empaiaValues: Object.fromEntries(entry.raw), empaiaValueJobId: jobId });
        }
    }

    /**
     * EMPAIA annotation id → what to show for it, and every value it carries.
     *
     * Ordering comes from `results.outputs`, which `describeOutputs` built in the
     * EAD's declaration order — so an app that emits several numbers per shape has
     * already said which one leads. The flat `results.primitives` scan is the
     * fallback for a result read before the resolved outputs were available; it
     * keeps arrival order, which is the best claim available at that point.
     */
    private _labelValuesByAnnotation(
        results: JobResults,
    ): Map<string, { text: string; raw: Array<[string, unknown]> }> {
        const out = new Map<string, { text: string; raw: Array<[string, unknown]> }>();

        /**
         * @param entry anything carrying a value and the annotation it describes
         * @param fallbackName used for a collection item, which has no name of
         *   its own — the output it came from is what names it.
         */
        const record = (entry: any, fallbackName?: string) => {
            if (!entry) return;
            const id = typeof entry.reference_id === "string" ? entry.reference_id : "";
            if (!id || entry.value === undefined) return;
            // Name AND value: `0` alone is a digit, not a reading — nothing on
            // screen would say whether it is a ratio, a count or a score.
            const text = labelForOutputValue(entry.name || fallbackName, entry.value);
            if (!text) return;

            // The meta key may fall back to an id; the visible label may not.
            const key = String(entry.name || fallbackName || entry.id || "value");
            const existing = out.get(id);
            // First writer wins the label; the rest are still recorded in meta.
            if (existing) existing.raw.push([key, entry.value]);
            else out.set(id, { text, raw: [[key, entry.value]] });
        };

        for (const output of results.outputs ?? []) {
            // A scalar referencing a *slide* or a collection is not about any one
            // shape; only an annotation reference belongs in a label.
            if (output.primitive?.reference_type === "annotation") record(output.primitive);
            // Collection items of a per-item output reference `io.<shapes>.items`,
            // i.e. annotations by construction — they carry no `reference_type`.
            const itemName = output.spec?.name || output.spec?.key;
            if (output.spec?.perItem) for (const item of output.items ?? []) record(item, itemName);
        }
        // Also sweep the flat list: a primitive the resolver could not attribute to
        // a declared output is still a value the user should see, and `record`
        // de-duplicates by annotation id so the EAD order above keeps the label.
        for (const primitive of results.primitives ?? []) {
            if (primitive?.reference_type === "annotation") record(primitive);
        }
        return out;
    }

    /**
     * Take back label values whose analysis is no longer shown.
     *
     * Keyed by `empaiaValueJobId` rather than by re-deriving from results,
     * because the results of a hidden job are exactly what is not fetched.
     */
    private _clearHiddenLabelValues(layer: any, wanted: Set<string>): void {
        if (!layer?.idsWithProp) return;
        const stale = layer.idsWithProp(VALUE_JOB_PROP)
            .filter((id: number) => !wanted.has(String(layer.get(id)?.props?.[VALUE_JOB_PROP] ?? "")));
        if (!stale.length) return;
        layer.setProps(stale, { empaiaValues: null, [VALUE_JOB_PROP]: null });
        layer.setDisplayValue(stale, null);
    }

    // ── pixelmap overlays ───────────────────────────────────────────────────

    /**
     * Register pixelmaps a job produced and paint them over the slide.
     *
     * The overlay is assembled the same way the DICOM plugin assembles its
     * SEG / parametric-map overlays: one `config.data` entry per pixelmap plus a
     * visualization of `identity` shader layers (our tiles arrive already
     * colour-mapped), attached through the `before-open` event so a re-open
     * reuses it instead of appending a duplicate.
     *
     * @return whether the slide was actually re-opened — i.e. whether the canvas
     *   the caller was holding is gone. Registering maps for a slide that is not
     *   open returns `false`: the maps are remembered and the next open builds
     *   them in, with no world teardown and no tile re-download.
     */
    async registerPixelmaps(slideId: string, pixelmaps: Pixelmap[]): Promise<boolean> {
        if (!pixelmaps.length) return false;
        await this._ensureSlideInfo(slideId);

        const known = this._pixelmapsBySlide.get(slideId) ?? new Set<string>();
        let added = false;
        for (const pixelmap of pixelmaps) {
            const id = pixelmap?.id ? String(pixelmap.id) : undefined;
            if (!id || known.has(id)) continue;
            this._pixelmaps.set(id, pixelmap);
            // `creator_id` is the analysis that produced the map — the same id
            // annotations carry as `empaiaJobId` — so one visibility decision can
            // govern every kind of output a run produced.
            if (isJobCreated(pixelmap) && pixelmap.creator_id) {
                this._pixelmapJob.set(id, String(pixelmap.creator_id));
            }
            known.add(id);
            added = true;
        }
        this._pixelmapsBySlide.set(slideId, known);
        if (!added) return false;

        // Drop the cached visualization so `before-open` rebuilds it with the new
        // layers, then apply it — coalesced, and only when this slide is on screen.
        const applied = await this._requestOverlayRefresh(slideId);
        this.raiseEvent("pixelmaps-changed", { slideId, pixelmaps: [...known] });
        return applied;
    }

    /**
     * Queue a coalesced re-open so the slide picks up its rebuilt overlay.
     *
     * Resolves only once the re-open has finished, because the caller's contract
     * depends on it: `_reconcileVisibility` registers maps *before* syncing
     * annotations precisely so the teardown cannot happen underneath the shapes
     * it just drew. Everything queued inside one window shares a single re-open
     * and a single promise.
     */
    private _requestOverlayRefresh(slideId: string): Promise<boolean> {
        // The overlay is assembled by `before-open`, so a slide that is not open
        // needs nothing now — dropping the marker is enough for the next open to
        // build it. This is also what keeps job results for a background slide
        // from re-opening the one the user is looking at.
        this._invalidateOverlayVisualization(slideId);
        if (slideId !== this._activeSlideId) return Promise.resolve(false);

        this._overlayDirty.add(slideId);
        if (!this._overlayRefresh) {
            let resolve!: (applied: boolean) => void;
            const promise = new Promise<boolean>(r => { resolve = r; });
            this._overlayRefresh = { promise, resolve };
        }
        const pending = this._overlayRefresh;

        clearTimeout(this._overlayRefreshTimer);
        this._overlayRefreshTimer = setTimeout(() => {
            void this._flushOverlayRefresh();
        }, OVERLAY_REFRESH_DEBOUNCE_MS);
        return pending.promise;
    }

    /** Run the queued re-open, if there is still a reason to. */
    private async _flushOverlayRefresh(): Promise<void> {
        const pending = this._overlayRefresh;
        if (!pending) return;

        // An open started while we waited: it reads the overlay in `before-open`,
        // so it already carries everything queued here.
        const stale = this._openInFlight
            || !this._activeSlideId
            || !this._overlayDirty.has(this._activeSlideId);

        this._overlayRefresh = undefined;
        this._overlayDirty.clear();
        if (stale) {
            pending.resolve(false);
            return;
        }

        try {
            await this._reopenActiveViewer();
            pending.resolve(true);
        } catch (e: any) {
            console.warn("[empaia-workbench] overlay re-open failed:", e?.message ?? e);
            pending.resolve(false);
        }
    }

    /** Live pixelmap tile source, for the colour/channel controls in the panel. */
    getPixelmapSource(pixelmapId: string, channel = 0): any | undefined {
        return getPixelmapSource(pixelmapId, channel);
    }

    getPixelmaps(slideId: string): Pixelmap[] {
        const ids = this._pixelmapsBySlide.get(slideId);
        if (!ids) return [];
        return [...ids].map(id => this._pixelmaps.get(id)).filter(Boolean) as Pixelmap[];
    }

    /** The analysis a registered pixel map came from, if it came from one. */
    jobOfPixelmap(pixelmapId: string): string | undefined {
        return this._pixelmapJob.get(String(pixelmapId));
    }

    /**
     * Paint exactly the pixel maps the visible analyses produced.
     *
     * Flips the shader layer's `visible` flag and rebuilds the drawer — the same
     * live path the shader side menu uses — instead of re-opening the slide. A
     * re-open would refetch every tile of the slide to change the visibility of
     * an overlay, which is what made hiding an analysis feel like a slide switch.
     */
    private _applyPixelmapVisibility(slideId: string, jobIds: string[]): void {
        const ids = this._pixelmapsBySlide.get(slideId);
        if (!ids?.size) return;
        const visibleJobs = new Set(jobIds.map(String));

        const wanted = new Map<string, boolean>();
        for (const pixelmapId of ids) {
            const job = this._pixelmapJob.get(pixelmapId);
            // A map with no known producer is not something the analyses panel
            // controls; leave whatever the layer panel says about it alone.
            if (!job) continue;
            wanted.set(`empaia-pixelmap-${pixelmapId}`, visibleJobs.has(job));
        }
        if (!wanted.size) return;

        for (const viewer of this.getViewersForSlide(slideId)) {
            const renderer = viewer?.drawer?.renderer;
            if (!renderer?.getShaderLayer) continue;

            let changed = false;
            for (const [shaderId, next] of wanted) {
                // The renderer holds its own clone of the visualization, so the
                // live flag is the one on `getConfig()` — writing to
                // `APPLICATION_CONTEXT.config` here would change nothing on screen.
                const config = renderer.getShaderLayer(shaderId)?.getConfig?.();
                if (!config) continue;
                const now = config.visible !== 0 && config.visible !== false;
                if (now === next) continue;
                config.visible = next ? 1 : 0;
                changed = true;
            }
            if (changed) viewer.drawer?.rebuild?.(0);
        }

        // Keep the authored visualization in step so a re-open (a slide switch, a
        // newly registered map) restores the same picture instead of the build-time
        // default.
        this._persistOverlayVisibility(slideId, wanted);
    }

    /** Mirror the live flags onto the stored visualization for this slide. */
    private _persistOverlayVisibility(slideId: string, wanted: Map<string, boolean>): void {
        const config = (window as any).APPLICATION_CONTEXT?.config;
        const visualizations = Array.isArray(config?.visualizations) ? config.visualizations : [];
        for (const visualization of visualizations) {
            if (visualization?.[OVERLAY_MARKER] !== slideId) continue;
            for (const [shaderId, next] of wanted) {
                const shader = visualization.shaders?.[shaderId];
                if (shader) shader.visible = next ? 1 : 0;
            }
        }
    }

    // ── boot ────────────────────────────────────────────────────────────────

    private async _boot(): Promise<void> {
        const contextId = this.getStaticMeta("authContext", "empaia") || "empaia";

        await registerWorkbenchAuthBroker({
            contextId,
            getScopeId: () => this._scopeId,
            serviceName: "EMPAIA Workbench",
        });

        if (this.notEmbedded) {
            throw new Error($.t("error.notEmbedded", { ns: "empaia-workbench" }));
        }

        // Bounded: an embedder that never answers must surface as a clear
        // "workbench did not respond", not a spinner that never resolves.
        const handshakeMs = Number(this.getStaticMeta("handshakeTimeoutMs", 30000)) || 30000;
        await withTimeout(
            this._whenSession(), handshakeMs,
            $.t("error.handshakeTimeout", { ns: "empaia-workbench" }));
        // A token may arrive after the scope; every request needs one.
        await withTimeout(
            this._whenToken(), handshakeMs,
            $.t("error.handshakeTimeout", { ns: "empaia-workbench" }));

        this._client = new Wbs3Client({
            wbsUrl: this._wbsUrl!,
            scopeId: this._scopeId!,
            proxy: this.getStaticMeta("proxy", null),
            contextId,
        });

        this._scope = await this._client.getScope();
        setWorkbenchIdentity(contextId, this._scope.user_id);

        const ead = this._scope.ead;
        if (!isV3Ead(ead)) {
            throw new Error($.t("error.notV3App", { ns: "empaia-workbench" }));
        }
        this._ead = ead as EadDocument;
        const unknown = unknownModes(this._ead);
        if (unknown.length) {
            APPLICATION_CONTEXT.log("module.empaia-workbench")
                .warn(`EAD declares modes this viewer does not know: ${unknown.join(", ")}`);
        }
        // Prefer a mode the user can actually start; `getAvailableModes` is
        // already ordered standalone → postprocessing → preprocessing, so the
        // first runnable one is the right landing place. An app that is all
        // platform-run (TA13) still opens somewhere sane instead of nowhere.
        //
        // Startable *now* comes first, structurally-fine second. The two differ
        // only for a mode whose sole blocker is a missing source job — a session
        // condition — and landing on that one while a sibling is ready to run is
        // how a user meets a refusal instead of a run button.
        const modes = this.getAvailableModes();
        this._activeMode = modes.find(mode => this.runBlockers(mode).length === 0)
            ?? modes.find(mode => this.canRunMode(mode))
            ?? modes[0] ?? "standalone";

        this._registerProtocol();
        registerEmpaiaConvertor();
        this._registerSinks();
        this._configureAnnotationsModule();
        this._registerOverlayAttachment();
        await this._seedPresets();
        this._ensureRoiPreset();

        this._slides = await this._client.listSlides();
        this.raiseEvent("slides-changed", { slides: this._slides });

        this._ready = true;
        this.raiseEvent("ready", { scope: this._scope, slides: this._slides });

        if (this.getStaticMeta("autoOpenFirstSlide", true) !== false) {
            const first = this._slides.find(s => !s.deleted);
            if (first) {
                await this.openSlide(first.id).catch(e =>
                    console.error("[empaia-workbench] failed to open the first slide:", e));
            }
        }
    }

    private _registerProtocol(): void {
        const client = this._client!;
        const ctx: EmpaiaProtocolContext = {
            scopeRoot: client.scopeRoot,
            client: client.httpClient,
            slideInfo: this._slideInfo,
            pixelmaps: this._pixelmaps,
            pixelmapClassColors: this._ead ? pixelmapColorMap(this._ead) : new Map(),
            tileFormat: this.getStaticMeta("tileFormat", "jpeg"),
            tileQuality: this.getStaticMeta("tileQuality", 90),
        };
        registerEmpaiaProtocol(ctx);
    }

    /**
     * Register the sinks AND claim the annotation capabilities for them.
     *
     * The claim is what makes this the only annotation write path. Without it the
     * sink is registered but nothing routes to it unless an operator hand-writes a
     * binding, which is how this integration ended up with a second, private
     * persistence path running in parallel — no retry, no outbox, no rollback, and
     * a double-post the day someone did add the binding. The workbench *is* the
     * backend for an embedded examination, so it says so; an explicit
     * `ENV.client.io.bindings` entry still overrides this, and
     * `disabledCapabilities` still silences it.
     *
     * `bundle-import` is claimed too, so hydration is the pipeline's job as well:
     * the sink resolves the slide from the dispatch context
     * (`getMappingContextFor`), which is what previously made it unsafe in a
     * multi-viewport grid and forced this module to carry a private
     * `hydrateAnnotations` read. With the claim, restore-on-slide-enter,
     * flush-on-slide-leave, the `hydratedKeys` double-hydration guard and the
     * refusal/toast path all come from core instead of being re-implemented here.
     *
     * Not claimed: `crud:preset` — EMPAIA has no preset model at all; presets are
     * derived from `/class-namespaces` and exist only client-side.
     */
    private _registerSinks(): void {
        const pipeline = (globalThis as any).IO_PIPELINE;
        if (!pipeline?.registerSink) {
            console.warn("[empaia-workbench] IO_PIPELINE unavailable — annotations will not sync.");
            return;
        }
        const deps = {
            getClient: () => this._client,
            getMappingContext: () => this._mappingContext(),
            getMappingContextFor: (ctx: unknown) => this._mappingContextFor(ctx),
            linkAnnotation: (incrementId: string | undefined, empaiaId: string | undefined, renameFrom?: string) =>
                this._linkAnnotation(incrementId, empaiaId, renameFrom),
            resolveEmpaiaId: (localId: string) => this._resolveEmpaiaId(localId),
            // A permanent refusal is the backend stating a fact we can act on:
            // record it so the annotation renders locked and the next attempt is
            // refused here rather than upstream.
            noteLocked: (empaiaId: string, detail?: string) => {
                if (detail) console.debug("[empaia-workbench] annotation locked upstream:", empaiaId, detail);
                this.noteLockedAnnotations([empaiaId], "");
            },
            storageKind: () => (this.getStaticMeta("appStorageKind", "scope") === "user" ? "user" : "scope") as "scope" | "user",
        };
        const annotationsSink = makeAnnotationsSink(deps);
        pipeline.registerSink(
            pipeline.withRetry
                // A transient failure (network blip, 5xx) must not lose the
                // annotation; a permanent refusal (412 foreign scope, 423 locked
                // by a job) must not be hammered — there is no unlock route, so a
                // retry can only ever produce the same answer.
                ? pipeline.withRetry(annotationsSink, {
                    retryOn: (r: any) => !PERMANENT_REFUSAL_CODES.has(String(r?.code ?? "")),
                })
                : annotationsSink,
        );
        pipeline.registerSink(makeAppStorageSink(deps));

        if (typeof pipeline.claimBinding !== "function") {
            console.warn(
                "[empaia-workbench] IO_PIPELINE.claimBinding unavailable — annotation CRUD will stay " +
                "inert unless an admin binds it in ENV.client.io.bindings.",
            );
            return;
        }
        // The engine's own owner id (`annotations-gl` before the rename).
        const owner = annotationsOwnerId();
        this._bindingClaims = [
            pipeline.claimBinding(owner, "crud:annotation", [ANNOTATIONS_SINK_ID], this.uid),
            pipeline.claimBinding(owner, "bundle-export", [ANNOTATIONS_SINK_ID], this.uid),
            pipeline.claimBinding(owner, "bundle-import", [ANNOTATIONS_SINK_ID], this.uid),
        ];
        this._registerShapeGuard(pipeline);
    }

    /**
     * Refuse a shape EMPAIA cannot represent BEFORE it is committed.
     *
     * `nativeToEmpaia` has no mapping for text, angle, group or multipolygon
     * shapes, nor for degenerate geometry. The honest moment to say so is at the
     * checkpoint, while the user is still drawing and nothing has been added: the
     * alternative is an annotation that appears, looks stored, and is simply
     * missing on the next reload — which is precisely the "sometimes it saves,
     * sometimes it doesn't" the integration was reported for.
     *
     * Operators who would rather keep such annotations as local-only scratch work
     * set `refuseUnrepresentableShapes: false` and get a warning instead. This is a
     * presentation policy, not an authorization decision, so it reads from static
     * (deployment) meta rather than session config.
     */
    private _registerShapeGuard(pipeline: any): void {
        if (typeof pipeline.registerGuard !== "function") return;
        const refuse = this.getStaticMeta("refuseUnrepresentableShapes", true) !== false;

        this._disposeShapeGuard = pipeline.registerGuard({
            ownerId: this.uid,
            resource: "annotation",
            direction: "pre-create",
            priority: 100,
            handler: (ctx: any, item: any) => {
                // The engine hands guards its own record; the mapping reads the native form.
                const object = nativeOf(this.getAnnotations(), ctx?.meta?.object ?? item);
                if (!object || isExportable(object)) return { ok: true };
                const type = String(object.factoryID ?? object.type ?? "?");
                if (!refuse) {
                    this._warnUnrepresentable(type);
                    return { ok: true };
                }
                return {
                    ok: false, refused: true,
                    reason: `shape "${type}" has no EMPAIA representation`,
                    userMessage: $.t("io.unrepresentable", { ns: "empaia-workbench", type }),
                    code: "W_EMPAIA_UNREPRESENTABLE",
                };
            },
        });
    }

    /** One warning per shape type — a per-annotation toast during drawing is noise. */
    private _warnUnrepresentable(type: string): void {
        if (this._warnedShapes.has(type)) return;
        this._warnedShapes.add(type);
        (globalThis as any).Dialogs?.show(
            $.t("io.unrepresentableLocal", { ns: "empaia-workbench", type }),
            8000, (globalThis as any).Dialogs?.MSG_WARN,
        );
    }

    /**
     * Point the annotations module at our format, keep the properties carrying the
     * EMPAIA linkage alive across serialization, and learn the server id back.
     *
     * The registration is not cosmetic: an unregistered property is dropped by the
     * module's import normalization, which is how a hydrated annotation used to
     * arrive without its `empaiaId` — unaddressable for update and delete — and
     * without `empaiaCreatorType`, so a job's own output looked like the user's
     * own work and no lock applied to it.
     */
    private _configureAnnotationsModule(): void {
        const annotations = this.getAnnotations();
        if (!annotations) {
            // The workbench requires the WebGL annotation engine (`requires:
            // ["annotations"]`); a deployment that enables the deprecated fabric
            // engine leaves it dormant. Say so to the user once, instead of
            // silently not linking anything.
            const text = $.t("error.engineMissing", { ns: "empaia-workbench" });
            APPLICATION_CONTEXT.log("module.empaia-workbench").error(text);
            (window as any).Dialogs?.show?.(text, 15000, (window as any).Dialogs?.MSG_ERR);
            return;
        }
        // No module-wide format switch: the annotations sink declares the format it
        // takes (`formats` in sink.ts) and the pipeline asks for it per destination.
        this._disposeProps?.();
        this._disposeProps = annotations.registerProps(this.uid,
            Object.fromEntries(REQUIRED_EXPORT_PROPS.map(name => [name, "json"])));
        // Analysis values on annotations: in the page only, re-fetched on load.
        this._disposeValueProps?.();
        this._disposeValueProps = annotations.registerProps(`${this.uid}:values`,
            { empaiaValues: "json", [VALUE_JOB_PROP]: "string" }, { transient: true });
        this._configureRegionRunDisplay(annotations);

        // The sink assigns the server id; the engine reports it here once the write
        // actually settled (it also becomes the annotation's `uid`). This is the only
        // moment at which a freshly drawn annotation becomes addressable upstream,
        // so it is also where the ROI panel learns a region is stored (via
        // `annotation-linked`).
        annotations.addHandler("annotation-persisted", (e: any) => {
            if (e?.id === undefined || typeof e?.uid !== "string") return;
            this._linkAnnotation(String(e.id), e.uid);
        });

        // Restored annotations never pass through `annotation-persisted` — nothing
        // wrote them this session — so the local-id map would stay empty for them
        // and `empaiaIdOf()` would report every hydrated ROI as unsaved.
        annotations.addHandler("import", (e: any) => {
            // One viewport's import says nothing about another's annotations.
            if (!e?.viewer || !this.slideIdOfViewer(e.viewer)) return;
            this._indexHydratedAnnotations(e.layer);
            // A region an analysis has consumed is locked for good, and the
            // annotation that just arrived carries no trace of it — the wire's
            // `is_locked` stays false. The lock policy answers for it at once.
            this.applyKnownLocks(e.viewer);
            this._reapplyRegionVisibility();
        });

        // Locked regions (consumed by an analysis): what every reader of the lock asks.
        annotations.registerLockPolicy(this.uid, (record: any) => this._lockedRecord(record)
            ? { locked: true, mutable: false, releasable: false,
                reason: $.t("roi.lockedByAnalysis", { ns: "empaia-workbench" }) }
            : undefined);
    }

    /**
     * Create one preset per class the user is allowed to draw.
     *
     * The server is the authority here, not the EAD: `GET /class-namespaces`
     * returns the global namespace merged with the app's own, and it is the very
     * dict `validate_class_namespace` checks posted classes against — so a class
     * missing from it can never be stored (400 "Invalid class name for EAD").
     * Seeding from `ead.rendering.annotations` instead, as this used to, yields
     * nothing at all for an app that ships no rendering block.
     *
     * Colours still come from the rendering hints when the app provides them;
     * the palette fills in the rest.
     */
    private async _seedPresets(): Promise<void> {
        const annotations = this.getAnnotations();
        if (!annotations) return;

        let permitted: PermittedClass[] | undefined;
        try {
            permitted = flattenClassNamespaces(await this._client!.getClassNamespaces());
        } catch (e: any) {
            console.warn("[empaia-workbench] class namespaces unavailable, "
                + "falling back to EAD rendering hints:", e?.message ?? e);
        }

        if (!permitted) {
            // Degrade CLOSED, not open. `_classValueForPreset` only filters when
            // `_permittedClasses` is set, so leaving it undefined here is what let
            // an unvalidated value reach `POST /classes` in exactly the situation
            // where we know least about what the service accepts. An empty set
            // means "post no class at all": the geometry still stores, and the
            // rendering-hint presets below stay usable as local colour groups.
            this._permittedClasses = new Set();
            this._declareClassVocabulary([]);
            this._seedPresetsFromEad();
            return;
        }

        this._permittedClasses = new Set(permitted.map(c => c.value));
        this._classNames = new Map(permitted.filter(c => c.name).map(c => [c.value, String(c.name)]));
        const colors = this._ead ? annotationColorMap(this._ead) : new Map<string, string>();
        this._declareClassVocabulary(permitted.map(cls => ({
            value: cls.value,
            label: cls.name || cls.value,
            description: cls.description,
            color: colors.get(cls.value),
            // The service attaches the global ROI class itself on `is_roi=true`;
            // a user-authored preset carrying it would produce "ROIs" no job sees.
            creatable: cls.value !== ROI_CLASS_VALUE,
        })));

        for (const cls of permitted) {
            // The ROI class belongs to the ROI preset — a second preset carrying
            // the same class would let the user draw "ROIs" the app never sees.
            if (cls.value === ROI_CLASS_VALUE) continue;
            this._presetForClassValue(cls.value, colors.get(cls.value), cls.name);
        }
    }

    /**
     * Close the annotation class vocabulary to what this examination accepts.
     *
     * Without it the preset editor offers a free-text class field, and anything
     * the user types is dropped on the way out (`_classValueForPreset`) because
     * `POST /classes` answers 400 for a value outside the app's namespace. The
     * annotation is stored, its classification is not, and nothing in the UI says
     * so — the session is lossy. The constraint is enforced by the annotations
     * module at the `crud:preset` checkpoint, so it covers the editor, scripting
     * and any future entry point at once.
     *
     * Unclassified stays allowed: an annotation with no class is a perfectly good
     * EMPAIA annotation, and it is the zero-friction default for drawing.
     */
    private _declareClassVocabulary(values: Array<{
        value: string; label?: string; description?: string; color?: string; creatable?: boolean;
    }>): void {
        const annotations = this.getAnnotations();
        if (typeof annotations?.setVocabulary !== "function") {
            console.warn("[empaia-workbench] annotations module has no class vocabulary API — "
                + "users can still author classes this examination cannot store.");
            return;
        }
        this._disposeVocabulary?.();
        // `creatable: false` (the ROI class, classes only an analysis writes) has no
        // counterpart in the engine's vocabulary: such a class is kept out of it,
        // so it cannot be chosen for drawing — its preset is still made on import.
        this._disposeVocabulary = annotations.setVocabulary({
            ownerId: this.uid,
            metaKey: CLASS_META_KEY,
            values: values.filter(v => v.creatable !== false)
                .map(v => ({ value: v.value, label: v.label, color: v.color })),
            allowFreeform: false,
            allowUnclassified: true,
        });
    }

    /** Presets for every class the EAD gives a rendering hint for. */
    private _seedPresetsFromEad(): void {
        const annotations = this.getAnnotations();
        if (!annotations || !this._ead) return;
        for (const [classValue, color] of annotationColorMap(this._ead)) {
            this._presetForClassValue(classValue, color);
        }
    }

    // ── overlays ────────────────────────────────────────────────────────────

    private _registerOverlayAttachment(): void {
        (window as any).VIEWER_MANAGER.addHandler("before-open", async (event: any) => {
            try {
                const slideId = this._slideIdOfBackground(event?.background);
                if (!slideId) return;

                const config = (window as any).APPLICATION_CONTEXT.config;
                const visualizations = Array.isArray(config.visualizations) ? config.visualizations : [];
                const existing = visualizations.findIndex((v: any) => v && v[OVERLAY_MARKER] === slideId);
                if (existing >= 0) {
                    event.visualizationIndex = existing;
                    return;
                }

                const built = this._buildOverlayVisualization(slideId);
                if (!built) return;

                event.visualizationIndex = visualizations.length;
                event.visualization = built;
            } catch (e: any) {
                // An overlay is a feature; a slide that fails to open is a broken
                // viewer. Never let this throw take the slide with it.
                console.warn("[empaia-workbench] pixelmap overlay attachment failed:", e?.message ?? e);
            }
        });
    }

    private _buildOverlayVisualization(slideId: string): any | undefined {
        const ids = this._pixelmapsBySlide.get(slideId);
        if (!ids || ids.size === 0) return undefined;

        const config = (window as any).APPLICATION_CONTEXT.config;
        if (!Array.isArray(config.data)) config.data = [];

        const shaders: Record<string, any> = {};
        const visibleJobs = new Set(this.getVisibleJobIds(slideId));
        let order = 0;
        for (const pixelmapId of ids) {
            const pixelmap = this._pixelmaps.get(pixelmapId);
            if (!pixelmap) continue;

            // Reuse the entry this map already has. The overlay is rebuilt on every
            // re-open, and appending unconditionally grew `config.data` by one entry
            // per map per open — orphaned duplicates that ride along in the exported
            // session and push the world's tiled-image count up on every rebuild.
            const dataIndex = this._pixelmapDataIndex(config.data, slideId, pixelmapId, 0);

            shaders[`empaia-pixelmap-${pixelmapId}`] = {
                // Tiles arrive already colour-mapped to RGBA, so a passthrough
                // shader is correct — a colour-mapping shader would map twice.
                type: "identity",
                name: pixelmapLayerName(pixelmap, [...ids].map(id => this._pixelmaps.get(id))),
                dataReferences: [dataIndex],
                // Follows the analyses panel: a map is painted when the analysis
                // that produced it is shown. A map with no known producer keeps
                // the old "first one only" rule — several maps commonly describe
                // the same thing, and painting them all just double-covers the
                // tissue.
                visible: this._pixelmapVisibleByDefault(pixelmapId, visibleJobs, order) ? 1 : 0,
                params: {},
            };
            order++;
        }
        if (!order) return undefined;

        return {
            name: $.t("overlay.visualizationName", { ns: "empaia-workbench" }),
            [OVERLAY_MARKER]: slideId,
            shaders,
        };
    }

    /**
     * Index of the `config.data` entry for one pixel-map channel, appending only
     * when the slide/map/channel triple is not described yet. `dataID` is the
     * identity our protocol resolves, so matching on it is exactly the question
     * "is this map already a data source in this session?".
     */
    private _pixelmapDataIndex(data: any[], slideId: string, pixelmapId: string, channel: number): number {
        const existing = data.findIndex((entry: any) => {
            const id = entry?.dataID;
            return id && id.role === "pixelmap" && id.slideId === slideId
                && id.pixelmapId === pixelmapId && (id.channel ?? 0) === channel;
        });
        if (existing >= 0) return existing;
        return data.push({
            dataID: { slideId, role: "pixelmap", pixelmapId, channel },
            protocol: EMPAIA_PROTOCOL_ID,
        }) - 1;
    }

    /**
     * Whether a freshly built overlay layer starts visible. Producer known → the
     * analyses panel decides; producer unknown → the historic first-one-only rule.
     */
    private _pixelmapVisibleByDefault(pixelmapId: string, visibleJobs: Set<string>, order: number): boolean {
        const job = this._pixelmapJob.get(pixelmapId);
        return job ? visibleJobs.has(job) : order === 0;
    }

    private _invalidateOverlayVisualization(slideId: string): void {
        const config = (window as any).APPLICATION_CONTEXT.config;
        const visualizations = Array.isArray(config.visualizations) ? config.visualizations : [];
        const index = visualizations.findIndex((v: any) => v && v[OVERLAY_MARKER] === slideId);
        if (index >= 0) delete visualizations[index][OVERLAY_MARKER];
    }

    private async _reopenActiveViewer(): Promise<void> {
        const APP = (window as any).APPLICATION_CONTEXT;
        const activeBg = APP.getOption("activeBackgroundIndex", undefined, true, true);
        // An explicit empty array means "nothing open" (see the core option
        // semantics), and re-opening nothing is a full teardown for no gain.
        if (Array.isArray(activeBg) && activeBg.length === 0) return;
        // A re-open costs a world teardown and a re-download of every visible tile,
        // so make the count observable rather than something to infer from a HAR.
        APP.log?.("module.empaia-workbench")?.debug?.("re-opening viewer to apply the overlay");
        await APP.openViewerWith(undefined, undefined, undefined, activeBg, undefined, {
            historyMode: "content-switch", force: true,
        });
    }

    /** The EMPAIA slide id behind a background entry, if it is one of ours. */
    private _slideIdOfBackground(background: any): string | undefined {
        if (!background) return undefined;
        if (background.protocol && background.protocol !== EMPAIA_PROTOCOL_ID) return undefined;

        const BackgroundConfig = (window as any).BackgroundConfig;
        let dataID: any;
        try {
            dataID = BackgroundConfig?.data ? BackgroundConfig.data(background) : undefined;
        } catch { dataID = undefined; }
        if (!dataID) {
            const ref = background.dataReference;
            dataID = typeof ref === "object" ? (ref?.dataID ?? ref) : undefined;
        }
        if (typeof dataID === "string") return dataID;
        if (dataID && typeof dataID === "object" && typeof dataID.slideId === "string") {
            // An overlay layer is not the slide itself.
            return dataID.role === "pixelmap" ? undefined : dataID.slideId;
        }
        return undefined;
    }

    // ── annotation mapping glue ─────────────────────────────────────────────

    /**
     * Resolve the EMPAIA slide an IO dispatch is about.
     *
     * The annotations owner is `bundleScope: "per-viewer-background"`, so a bundle
     * context names the viewer and the background it is keyed by. Reading the
     * active slide instead was the reason this module could not claim
     * `bundle-import`: with two viewports, the second one's restore would have been
     * answered with the first one's annotations. Per-element CRUD carries no viewer
     * (see `IOResourceImpl.buildCtx`), so it keeps the active-slide answer.
     */
    private _slideIdForIoContext(ctx: any): string | undefined {
        const viewerId = ctx?.viewerId ?? ctx?.meta?.viewerId;
        if (viewerId !== undefined && viewerId !== null) {
            // `viewerId` is derived from the slide and may match several
            // viewports; a bundle dispatch also names the one it is about.
            const viewer = (window as any).IO_PIPELINE?.viewerFor?.({ viewerId, viewportId: ctx?.viewportId });
            const item = viewer?.scalebar?.getReferencedTiledImage?.() || viewer?.world?.getItemAt?.(0);
            const slideId = this._slideIdOfBackground(item?.getConfig?.("background"));
            if (slideId) return slideId;
        }
        const backgroundId = ctx?.backgroundId;
        if (typeof backgroundId === "string" && backgroundId) {
            const backgrounds = (window as any).APPLICATION_CONTEXT?.config?.background;
            const entry = Array.isArray(backgrounds)
                ? backgrounds.find((b: any) => b && (b.virtualOf ?? b.id) === backgroundId)
                : undefined;
            const slideId = this._slideIdOfBackground(entry);
            if (slideId) return slideId;
        }
        return this._activeSlideId;
    }

    /** Mapping context for a specific IO dispatch. Undefined when it is not ours. */
    private _mappingContextFor(ctx: any): AnnotationMappingContext | undefined {
        return this._mappingContext(this._slideIdForIoContext(ctx));
    }

    private _mappingContext(forSlideId?: string): AnnotationMappingContext | undefined {
        const slideId = forSlideId ?? this._activeSlideId;
        if (!this._client || !slideId) return undefined;
        const info = this._slideInfo.get(slideId);
        return {
            slideId,
            scopeId: this._client.scopeId,
            // nm/px at level 0. `1000000` is the WSI-Service "unknown" sentinel.
            defaultNpp: info && info.pixel_size_nm.x !== 1000000 ? info.pixel_size_nm.x : 1,
            roiPresetId: ROI_PRESET_ID,
            classValueForPreset: (presetId) => this._classValueForPreset(presetId),
            presetForClassValue: (value) => this._presetForClassValue(value)?.presetID,
            presetForJobOutput: () => this._ensureOutputPreset()?.presetID,
            coordinateOffset: this._coordinateOffset(),
            isJobId: (id) => this._knownJobIds.has(String(id)),
        };
    }

    /**
     * The deployment's image-coordinate origin shift, in both shapes it occurs.
     *
     * `include.json` ships `imageCoordinatesOffset` as `[x, y]`, but the
     * annotations module normalizes it to `{x, y}` in its own constructor —
     * so an array-only test never matched and the offset was silently dropped
     * on every EMPAIA annotation, in both directions. Accept either.
     */
    private _coordinateOffset(): { x: number; y: number } | undefined {
        const annotations = this.getAnnotations();
        // The user's/format choice first, then the deployment's (fabric-era) setting.
        const offset: any = annotations?.formatOptions?.("*")?.imageCoordinatesOffset
            ?? annotations?.getStaticMeta?.("convertors", undefined)?.imageCoordinatesOffset;
        if (!offset) return undefined;
        const [rawX, rawY] = Array.isArray(offset) ? [offset[0], offset[1]] : [offset.x, offset.y];
        const x = Number(rawX), y = Number(rawY);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
        return { x, y };
    }

    /**
     * The class value to store for an annotation drawn with `presetId`, or
     * undefined when it maps to none.
     *
     * Undefined is a normal outcome, not a failure: the geometry is stored
     * either way. What must not happen is *sending* a value the service forbids
     * — the class POST would 400 and, worse, look like a transient error. So a
     * value outside the permitted set is dropped here, before the request.
     */
    private _classValueForPreset(presetId: unknown): string | undefined {
        if (presetId === undefined || presetId === null) return undefined;
        const annotations = this.getAnnotations();
        const preset = annotations?.presets?.byId?.(String(presetId));
        if (!preset) return undefined;

        let value: string | undefined;
        const meta = preset.meta?.[CLASS_META_KEY]?.value;
        if (typeof meta === "string" && meta) value = meta;
        else {
            // Presets we created carry the class in their id.
            const id = String(preset.presetID ?? "");
            if (id.startsWith(PRESET_PREFIX) && id !== ROI_PRESET_ID) value = id.slice(PRESET_PREFIX.length);
        }

        if (!value) return undefined;
        if (this._permittedClasses && !this._permittedClasses.has(value)) {
            // With the class vocabulary in place this should be unreachable — the
            // `crud:preset` guard refuses such a preset before it can be drawn
            // with. Reaching it means the vocabulary is absent or was overridden,
            // so say it once, loudly enough to be found, and store the geometry.
            this._warnUnstorableClass(value);
            return undefined;
        }
        return value;
    }

    /** One warning per class value — this is evaluated on every annotation write. */
    private _warnUnstorableClass(value: string): void {
        if (this._warnedClasses.has(value)) return;
        this._warnedClasses.add(value);
        console.warn(`[empaia-workbench] class "${value}" is not in this app's namespace; `
            + "annotations drawn with it are stored without a classification.");
    }

    /**
     * Find or create the preset representing an EMPAIA class value.
     *
     * Also the import path: a class arriving on the wire that the vocabulary has
     * never seen (an analysis emits its own output classes, which this scope may
     * not author) is admitted as non-creatable first. Otherwise the vocabulary
     * guard would refuse the preset and the imported annotation would land
     * unclassified — losing information that was already stored server-side.
     */
    private _presetForClassValue(classValue: string | undefined, color?: string, label?: string): any | undefined {
        if (!classValue) return undefined;
        const annotations = this.getAnnotations();
        if (!annotations?.presets) return undefined;

        // The global ROI class *is* the ROI preset. Minting `empaia:org.empaia…`
        // for it would give hydrated ROIs a preset the app-ui does not recognise
        // as ROI-producing, so they would never reach the region list.
        if (classValue === ROI_CLASS_VALUE) return this._ensureRoiPreset();

        const id = `${PRESET_PREFIX}${classValue}`;
        let preset = annotations.presets.byId(id);
        if (!preset) {
            const hinted = color ?? (this._ead ? annotationColorMap(this._ead).get(classValue) : undefined);
            // A class arriving on the wire that the vocabulary has never seen is
            // admitted, or the vocabulary guard would refuse its preset.
            annotations.extendVocabulary?.(this.uid, [{ value: classValue, label: label ?? classValue, color: hinted }]);
            const viaVocabulary = annotations.vocabulary?.active
                ? annotations.addVocabularyPreset(classValue, { presetId: id, kind: "polygon", color: hinted })
                : null;
            preset = viaVocabulary ? annotations.presets.byId(viaVocabulary) : undefined;
            if (!preset) {
                annotations.presets.upsert({
                    presetID: id, color: hinted ?? "#808080", factoryID: "polygon",
                    meta: {
                        category: { name: "Category", value: label ?? classValue },
                        [CLASS_META_KEY]: { name: $.t("presets.classMetaName", { ns: "empaia-workbench" }), value: classValue },
                    },
                });
                preset = annotations.presets.byId(id);
            }
        } else if (color && preset.color !== color) {
            annotations.presets.update(id, { color });
        }
        return preset;
    }

    /**
     * The preset ROIs are drawn with, bound to the factory the app expects.
     *
     * Created at boot rather than on first use: the preset *is* the affordance —
     * without it the annotation toolbar offers every class the app declares
     * except the one that produces job inputs, and the user has no way to start
     * drawing a ROI from the annotation UI at all.
     *
     * Skipped entirely for an app that declares no annotation input anywhere
     * (a preprocessing-only app takes no user regions); a preset that cannot
     * produce anything usable would be worse than none.
     */
    /**
     * The preset for shapes a job produced that carry no class.
     *
     * TA03/TA04/TA06 declare an annotation output and no class output, and an app
     * may only write what its EAD declares — so their shapes legitimately arrive
     * unclassified. `checkAnnotation` stamps a preset onto every imported object
     * regardless, so leaving them alone does not mean "no preset", it means
     * `unknownPreset`: 24 690 points filed under the literal word "Unknown".
     *
     * Named like the ROI preset (`"TA06v3 my_cells"` beside `"TA06v3 ROI"`), and
     * shared across runs of the same app so recolouring it once recolours every
     * run. It carries **no class** — see {@link OUTPUT_PRESET_PREFIX} — which the
     * vocabulary permits explicitly (`allowUnclassified: true`), so drawing with
     * it stores geometry and posts nothing the service can refuse.
     */
    private _ensureOutputPreset(): any {
        const annotations = this.getAnnotations();
        if (!annotations?.presets) return undefined;

        const output = soleAnnotationOutput(this._ead, this._activeMode as EadMode);
        const id = output ? `${OUTPUT_PRESET_PREFIX}${output.key}` : `${OUTPUT_PRESET_PREFIX}result`;
        const app = this.getAppName();
        const name = output
            ? (app
                ? $.t("presets.outputNameApp", { ns: "empaia-workbench", app, output: output.label })
                : $.t("presets.outputName", { ns: "empaia-workbench", output: output.label }))
            : (app
                ? $.t("presets.outputNameAppGeneric", { ns: "empaia-workbench", app })
                : $.t("presets.outputNameGeneric", { ns: "empaia-workbench" }));

        let preset = annotations.presets.byId(id);
        if (!preset) {
            annotations.presets.upsert({ presetID: id, color: this._outputPresetColor(id), factoryID: "polygon",
                meta: { category: { name: "Category", value: name } } });
            preset = annotations.presets.byId(id);
        } else if (preset.meta?.category?.value !== name) {
            // The EAD — and with it the app name — can arrive after a restored
            // preset, exactly as for the ROI preset.
            annotations.presets.update(id, { name });
        }
        return preset;
    }

    /**
     * A stable colour for an output preset.
     *
     * Derived from the id rather than random: presets do not survive a reload in
     * the Workbench (opaque origin, memory-only storage), and a result set that
     * comes back a different colour every time reads as a different result.
     * Kept off the ROI preset's yellow so the user's own regions stay distinct.
     *
     * A fixed hex palette rather than a computed `hsl()`: preset colours are hex
     * everywhere else in the annotations module (`randomColorHexString`), and code
     * that does arithmetic on the string would not survive a functional notation.
     */
    private _outputPresetColor(id: string): string {
        let hash = 0;
        for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
        return OUTPUT_PRESET_COLORS[hash % OUTPUT_PRESET_COLORS.length];
    }

    private _ensureRoiPreset(roiType?: EadAnnotationType): any {
        const annotations = this.getAnnotations();
        if (!annotations?.presets) return undefined;

        // Active mode first, then anything the app accepts in another mode, then
        // a rectangle — see `roiTypeForDrawing`. Never nothing: a region is
        // storable whatever the app declares, and returning `undefined` here left
        // an app with no usable region input (TA09) with no ROI preset, so every
        // drawing surface died on a `console.warn`.
        const type = roiType ?? roiTypeForDrawing(this._ead, this._activeMode as EadMode);

        const factoryID = factoryForRoiType(type);
        const app = this.getAppName();
        const name = app
            ? $.t("roi.presetNameApp", { ns: "empaia-workbench", app })
            : $.t("roi.presetName", { ns: "empaia-workbench" });

        let preset = annotations.presets.byId(ROI_PRESET_ID);
        if (!preset) {
            annotations.presets.upsert({ presetID: ROI_PRESET_ID, color: "#ffcc00", factoryID,
                meta: { category: { name: "Category", value: name } } });
        } else {
            const patch: Record<string, any> = {};
            // The app's ROI type can change with the mode.
            if (preset.factoryID !== factoryID) patch.factoryID = factoryID;
            // The EAD (and with it the name) arrives after a restored preset.
            if (preset.meta?.category?.value !== name) patch.name = name;
            if (Object.keys(patch).length) annotations.presets.update(ROI_PRESET_ID, patch);
        }
        return annotations.presets.byId(ROI_PRESET_ID);
    }

    /**
     * @param incrementId local id the link now belongs to
     * @param empaiaId server id, or undefined to drop the link
     * @param renameFrom local id the link used to be under. An update is a
     *   delete + re-post upstream and the module dispatches it keyed by the
     *   *previous* object, but the annotation left on the canvas afterwards is the
     *   replacement, with its own incrementId — without moving the entry, the next
     *   edit or delete of that annotation would find nothing to address.
     */
    private _linkAnnotation(incrementId: string | undefined, empaiaId: string | undefined, renameFrom?: string): void {
        if (renameFrom !== undefined && renameFrom !== incrementId) {
            this._empaiaIdByIncrement.delete(renameFrom);
        }
        if (incrementId !== undefined) {
            if (empaiaId) this._empaiaIdByIncrement.set(incrementId, empaiaId);
            else this._empaiaIdByIncrement.delete(incrementId);
        }
        if (empaiaId) {
            // Stamp the live object so a subsequent export carries the link.
            this._stampLiveAnnotation(incrementId, empaiaId);
        }
        this.raiseEvent("annotation-linked", { incrementId, empaiaId });
    }

    /**
     * The server id also goes onto the annotation as `empaiaId` (a registered,
     * exported property) — what files written later carry, as under the fabric
     * engine. A bookkeeping write (`setProps`): nothing is dispatched back.
     */
    private _stampLiveAnnotation(incrementId: string | undefined, empaiaId: string): void {
        const id = Number(incrementId);
        if (!Number.isFinite(id)) return;
        const found = annotationsEngine()?.locate?.(id);
        if (found && found.layer.get(id)?.props?.empaiaId !== empaiaId) found.layer.setProps?.(id, { empaiaId });
    }

    // ── slide info cache ────────────────────────────────────────────────────

    private async _ensureSlideInfo(slideId: string): Promise<SlideInfo | undefined> {
        const cached = this._slideInfo.get(slideId);
        if (cached) return cached;
        const client = this._client;
        if (!client) return undefined;
        try {
            const info = await client.getSlideInfo(slideId);
            this._slideInfo.set(slideId, info);
            return info;
        } catch (e: any) {
            console.warn(`[empaia-workbench] slide info for ${slideId} unavailable:`, e?.message ?? e);
            return undefined;
        }
    }
}

function slideDisplayName(slide: Slide): string {
    return slide.local_id || slide.id;
}

/**
 * Resolve the `wbsOrigins` static meta into a set of allowed origins, or null
 * for "any" (explicit `"*"` opt-out). Unset defaults to the origin this app UI
 * was served from — the Workbench serves app frontends from the Workbench
 * Service itself (`/v3/frontends/<JWT>/`). `location.origin` is read from the
 * URL, so it is the real host even on the sandbox's opaque document origin.
 */
function resolveAllowedWbsOrigins(configured: unknown): Set<string> | null {
    const list = Array.isArray(configured) ? configured
        : typeof configured === "string" ? [configured]
        : [window.location.origin];
    if (list.includes("*")) return null;
    const origins = new Set<string>();
    for (const entry of list) {
        try {
            origins.add(new URL(String(entry)).origin);
        } catch {
            console.warn(`[empaia-workbench] ignoring unparseable wbsOrigins entry ${entry}`);
        }
    }
    return origins;
}

/**
 * Normalize and vet the backend URL the workbench hands us.
 *
 * VACI does not validate the sender (see the README), so this is the one
 * security check on the value: its origin must be in `allowedOrigins` (null =
 * any), because the `HttpClient` built from it carries the workbench token.
 * It must also parse and be http(s) — it becomes a `baseURL`, and a malformed
 * value would resurface as a confusing failure deep inside the request path.
 * Returns undefined when unusable.
 */
function parseBackendUrl(raw: unknown, allowedOrigins: Set<string> | null): string | undefined {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) {
        console.warn("[empaia-workbench] ignoring empty wbsUrl from the workbench.");
        return undefined;
    }
    let parsed: URL;
    try {
        parsed = new URL(value, window.location.href);
    } catch {
        console.warn("[empaia-workbench] ignoring unparseable wbsUrl from the workbench.");
        return undefined;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        console.warn(`[empaia-workbench] ignoring wbsUrl with unsupported scheme ${parsed.protocol}`);
        return undefined;
    }
    if (allowedOrigins && !allowedOrigins.has(parsed.origin)) {
        // Ignored, not fatal: a forged value must not abort the handshake the
        // genuine workbench is still completing.
        console.warn(`[empaia-workbench] ignoring wbsUrl from disallowed origin ${parsed.origin} (see wbsOrigins).`);
        return undefined;
    }
    // Trailing slashes are stripped: every route is composed as `${base}/v3/...`
    // and the workbench service redirects doubled slashes.
    return parsed.href.replace(/\/+$/, "");
}

/** Reject after `ms` unless `promise` settles first. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), ms);
        promise.then(
            v => { clearTimeout(timer); resolve(v); },
            e => { clearTimeout(timer); reject(e); }
        );
    });
}

// Eager: the plugin resolves the module in its constructor, and `instance()`
// before `addModule` throws "no id given" (AGENTS.md §8).
addModule("empaia-workbench", EmpaiaWorkbench as any, true);

export { EmpaiaWorkbench };

/** Style ids for regions whose analysis is running / failed (annotations-gl `defineStyle`). */
const RUN_STYLE_RUNNING = "empaia.run.running";
const RUN_STYLE_FAILED = "empaia.run.failed";
/** Transient prop carrying the run label of a region. */
const RUN_LABEL_PROP = "empaiaRunLabel";
/** A progress label is rewritten at most this often. */
const RUN_LABEL_THROTTLE_MS = 5000;

/** Shader-layer name for a pixel map: its name, with the time when another shown map shares it. */
function pixelmapLayerName(pixelmap: Pixelmap, shown: Array<Pixelmap | undefined>): string {
    return pixelmapDisplayName(pixelmap, shown, $.t("overlay.pixelmap", { ns: "empaia-workbench" }));
}
