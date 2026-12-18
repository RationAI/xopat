import {
    DAY_GROUPS, dayGroupOf, FILTERS, jobCounts, jobTime, latestCompletedJob,
    MODE_FILTERS, modeOf, selectJobs, statusGroup,
} from "./sections/job-status.mjs";
import { jobActions, jobMessages, jobRow } from "./sections/jobs.mjs";
import {
    createAnnotationValuesSection, createRegionResultsSection, createResultsSection, outputChips,
} from "./sections/results.mjs";
import { createPixelmapsSection } from "./sections/pixelmaps.mjs";
import { errorBanner, statusBanner } from "./sections/banners.mjs";
import { createReportCard } from "./sections/report.mjs";
import { createRunSetup } from "./sections/run-setup.mjs";

const van = globalThis.van;
const { div, span, p, button, i, input, select, option } = van.tags;

/** Rendered-row cap. Past this the search box is the right tool, not scrolling. */
const MAX_ROWS = 200;

/**
 * The analyses workspace.
 *
 * A dockable window (floats over the slide, or docks as a MainLayout tab) that
 * owns everything about *analyses*: their history, what is running, and which
 * runs' output is currently painted on the slide. It is reached from
 * `AppBar → Tools`, because watching a run and comparing two results are things
 * done while looking at the slide — not things worth leaving it for, which is
 * what the fullscreen plugin menu made them.
 *
 * Visibility is not decided here. The window renders `workbench.getVisibleJobIds`
 * and calls the module to change it, so the canvas, the pixel-map layers and
 * this list cannot disagree.
 *
 * Plain van.js rather than a `BaseComponent` subclass, for the same reason the
 * plugin's panel is: every part is a reactive read of plugin state, with no
 * per-component state or styling API of its own to justify the extra layer.
 */
export class JobsWindow {
    constructor(plugin) {
        this.plugin = plugin;
        this.windowId = "empaia-analyses-workspace";
        this.window = null;

        const s = van.state;
        /** View-only state: what the *list* shows, never what the slide shows. */
        this.view = {
            search: s(""),
            filter: s("all"),
            mode: s("all"),
            expandedJobId: s(undefined),
            /**
             * The expanded analysis's job RECORD, kept next to its id.
             *
             * With the record in hand the workbench can ask the EAD what the job
             * declared; without it, it re-finds the job by id and that search
             * only covers the active mode's bucket — so a job from another mode
             * resolves no declared outputs and the pane reports "declared N
             * results, none could be read back". Refreshes happen on job events
             * that carry an id only, which is why the record is retained here
             * rather than re-derived.
             */
            expandedJob: s(undefined),
            /** Outputs of the expanded analysis, once fetched. */
            expandedOutputs: s(undefined),
        };
        this._searchDebounce = undefined;
        /**
         * Bumped by every output read the pane starts. A slow response for a job
         * the user has since re-expanded (or retried) must not overwrite the
         * newer one — matching the job id alone let it.
         */
        this._outputsRequest = 0;
    }

    t(key, args) { return this.plugin.t(key, args); }

    /**
     * Open the window, optionally on one tab (`run`, `analyses`, `report`).
     * Without one it stays on whatever the user last looked at.
     */
    open(tab = undefined) {
        if (!this.window) this._build();
        this.window.open();
        if (tab) this.showTab(tab);
    }

    /** Bring one tab forward. A tab the app does not have (report) is ignored. */
    showTab(id) {
        if (id === "report") this._ensureReportTab();
        if (this.tabs?.tabs?.[id]) this.tabs.focus(id);
    }

    /** Open the window with one analysis expanded (toast "Open", a fresh run). */
    showJob(jobId, job = undefined) {
        this.open("analyses");
        if (!jobId) return;
        // Clear any filter that would hide it — the user asked for this row.
        this.view.filter.val = "all";
        this.view.mode.val = "all";
        if (this.view.expandedJobId.val !== jobId) this._expand(jobId, job);
    }

    /** Is the window currently shown (floating or docked)? */
    isOpen() {
        return !!this.window?.isEffectivelyVisible?.();
    }

    /**
     * Start an output read for the expanded pane and deliver it only if it is
     * still the newest one for that job.
     */
    _loadOutputs(jobId, promise, onError) {
        const token = ++this._outputsRequest;
        const current = () => token === this._outputsRequest && this.view.expandedJobId.val === jobId;
        return promise.then(outputs => {
            if (current()) this.view.expandedOutputs.val = outputs;
        }).catch(e => {
            if (current()) onError?.(e);
            else console.warn("empaia-app-ui: superseded output read failed", e);
        });
    }

    destroy() {
        clearTimeout(this._searchDebounce);
        try {
            // `close()` hides it and unregisters the floating handle; `remove()`
            // is what actually takes the node out of the document.
            this.window?.close?.();
            this.window?.remove?.();
        } catch (e) { /* already gone */ }
        this.window = null;
    }

    /**
     * Three tabs, one per thing the user comes here to do:
     *
     * - **New analysis** — set a run up: step, inputs, regions, batch.
     * - **Analyses** — what has run, what is shown on the slide.
     * - **Report** — what goes into the examination report (only for an app
     *   that declares one).
     *
     * Banners and the slide line sit above the tabs: they describe the window,
     * not one tab. Tabs are hidden, never removed, so their reactive content
     * stays live while another tab is in front (van drops bindings of detached
     * nodes).
     */
    _build() {
        const UI = globalThis.UI;
        const t = (key, args) => this.t(key, args);

        this.tabs = new UI.TabsMenu({
            id: "empaia-analyses-tabs",
            focusCacheKey: "empaia-analyses-tab",
        },
            {
                id: "run", icon: "ph-play-circle", title: t("jobs.tabs.run"),
                body: [div({ class: "h-full overflow-y-auto" }, createRunSetup(this.plugin))],
            },
            {
                id: "analyses", icon: "ph-list-bullets", title: t("jobs.tabs.analyses"),
                body: [div({ class: "flex flex-col h-full min-h-0" },
                    this._analysesHeader(),
                    div({ class: "flex-1 overflow-y-auto px-2 pb-2", style: "min-height:0;" }, this._list()))],
            });
        this._reportTabAdded = false;
        // The EAD (and so whether there is a report) may arrive after the
        // window is built; add the tab when it does.
        van.derive(() => {
            if (this.plugin.reportSlots().length) queueMicrotask(() => this._ensureReportTab());
        });

        const body = div({ class: "flex flex-col h-full text-sm", style: "min-height:0;" },
            // Errors from window actions (run, stop, visibility) belong where the
            // user pressed the button.
            div({ class: "flex flex-col gap-1 px-2 pt-2 empty:hidden" },
                statusBanner(this.plugin),
                errorBanner(this.plugin)),
            this._contextLine(),
            div({ class: "flex-1 min-h-0 flex flex-col" }, this.tabs.create()),
        );

        this.window = new UI.DockableWindow({
            id: this.windowId,
            title: this.t("panel.title"),
            icon: "ph-flask",
            defaultMode: "floating",
            // Fitted to the viewport: a fixed 620 px ran off the bottom of a
            // laptop screen, hiding the newest rows behind the window edge.
            floating: { ...fittedSize(500, 680), resizable: true, closable: true },
        }, body);
        USER_INTERFACE.addHtml(this.window, this.plugin.id);
    }

    _ensureReportTab() {
        if (this._reportTabAdded || !this.tabs || !this.plugin.reportSlots().length) return;
        this._reportTabAdded = true;
        // `addTab` does not steal focus (only an empty strip, or the tab the
        // user last had open, takes it).
        this.tabs.addTab({
            id: "report", icon: "ph-file-text", title: this.t("jobs.tabs.report"),
            body: [div({ class: "h-full overflow-y-auto p-2" },
                createReportCard(this.plugin, { onLocate: (jobId) => this._locate(jobId) }))],
        });
    }

    // ── header ──────────────────────────────────────────────────────────────

    /**
     * Which slide (and app) the window belongs to. Without it the window is a
     * list of UUIDs with no anchor — and in a grid the user genuinely cannot
     * tell which viewport it describes.
     */
    _contextLine() {
        return () => div({ class: "flex items-center gap-2 text-xs opacity-60 px-2 py-1" },
            i({ class: "ph-light ph-image" }),
            span({ class: "truncate" }, this._slideLabel()),
            span({ class: "ml-auto truncate font-medium" },
                this.plugin.workbench.getAppName() ?? ""),
        );
    }

    /** The Analyses tab's toolbar, and a one-line report status linking to its tab. */
    _analysesHeader() {
        return div({ class: "flex flex-col gap-1 p-2 border-b border-base-300 bg-base-100" },
            this._toolbar(),
            () => {
                const slots = this.plugin.reportSlots();
                if (!slots.length) return div();
                const filled = slots.filter(slot => slot.valueId).length;
                return button({
                    type: "button",
                    class: "flex items-center gap-1 text-xs opacity-70 hover:opacity-100 self-start",
                    title: this.t("jobs.report.openTab"),
                    onclick: () => this.showTab("report"),
                }, i({ class: "ph-light ph-file-text" }),
                    this.t("jobs.report.summary", { filled, total: slots.length }),
                    i({ class: "ph-light ph-caret-right text-[10px]" }));
            },
        );
    }

    _toolbar() {
        return div({ class: "flex items-center gap-1" },
            input({
                type: "search",
                class: "input input-bordered input-xs flex-1 min-w-0",
                placeholder: this.t("jobs.searchPlaceholder"),
                "aria-label": this.t("jobs.searchPlaceholder"),
                // Keep what was typed across a header rebuild.
                value: this.view.search.val,
                oninput: (e) => this._searchInput(e.target.value),
            }),
            () => this._statusSelect(),
            () => this._modeSelect(),
            () => this._visibilityGroup(),
        );
    }

    /** Status filter, counts in the option text — five chips' worth in one control. */
    _statusSelect() {
        const counts = jobCounts(this.plugin.analysisJobs()).status;
        return select({
            class: "select select-bordered select-xs w-auto shrink-0",
            title: this.t("jobs.filterHint"),
            "aria-label": this.t("jobs.filterHint"),
            onchange: (e) => { this.view.filter.val = e.target.value; },
        }, ...FILTERS.map(id => option({
            value: id,
            selected: this.view.filter.val === id ? "selected" : undefined,
        }, `${this.t(`jobs.filter.${id}`)} (${counts[id]})`)));
    }

    /**
     * Which step, not just which state — only when the slide holds runs of more
     * than one. A postprocessing run is built on a preprocessing result, so both
     * are listed together and need telling apart.
     */
    _modeSelect() {
        const counts = jobCounts(this.plugin.analysisJobs()).mode;
        const present = MODE_FILTERS.filter(id => id !== "all" && counts[id] > 0);
        if (present.length <= 1) return span();
        return select({
            class: "select select-bordered select-xs w-auto shrink-0",
            title: this.t("jobs.modeHint"),
            "aria-label": this.t("jobs.modeHint"),
            onchange: (e) => { this.view.mode.val = e.target.value; },
        }, ...["all", ...present].map(id => option({
            value: id,
            selected: this.view.mode.val === id ? "selected" : undefined,
        }, `${this.t(`jobs.mode.${id}`)} (${counts[id]})`)));
    }

    /** What is painted on the slide: a count and three icon actions. */
    _visibilityGroup() {
        const total = this.plugin.analysisJobs().length;
        const shown = this.plugin.visibleJobIds().length;
        const iconButton = (icon, hint, onclick, disabled = false) => button({
            type: "button",
            class: "btn btn-ghost btn-xs px-1",
            title: this.t(hint),
            "aria-label": this.t(hint),
            disabled: disabled ? "disabled" : undefined,
            onclick,
        }, i({ class: `ph-light ${icon}` }));

        return div({ class: "flex items-center shrink-0" },
            span({
                class: "badge badge-ghost badge-xs tabular-nums mr-0.5",
                title: this.t("jobs.shownCount", { shown, total }),
            }, i({ class: "ph-light ph-eye mr-0.5" }), `${shown}/${total}`),
            iconButton("ph-clock-clockwise", "jobs.soloLatestHint", () => this.plugin.showLatestOnly()),
            iconButton("ph-eye", "jobs.showAllHint", () => this.plugin.showAllOutputs(this._matchedJobs())),
            iconButton("ph-eye-slash", "jobs.hideAllHint", () => this.plugin.hideAllOutputs(), !shown),
        );
    }

    /**
     * The rows the current search and filters select.
     *
     * "Show all" means what is on screen, not every analysis on the slide —
     * filtering to today's failures and then showing 200 unrelated runs is not
     * what the button reads as.
     */
    _matchedJobs() {
        return selectJobs(this.plugin.analysisJobs(), {
            filter: this.view.filter.val,
            mode: this.view.mode.val,
            search: this.view.search.val,
            appName: this.plugin.workbench.getAppName(),
            statusLabel: (status) => this.t(`jobs.status.${status}`),
        });
    }

    /** Bring one run into view from the report card: expanded, filters cleared. */
    _locate(jobId) {
        const job = this.plugin.state.jobs.val.find(entry => String(entry.id) === String(jobId));
        if (!job) {
            Dialogs.show(this.t("jobs.report.locateElsewhere"), 5000, Dialogs.MSG_INFO);
            return;
        }
        this.showTab("analyses");
        this.view.search.val = "";
        this.view.filter.val = "all";
        this.view.mode.val = "all";
        if (this.view.expandedJobId.val !== job.id) this._expand(job.id, job);
        // After the list re-renders with the row expanded.
        setTimeout(() => document.getElementById(this._rowDomId(job.id))
            ?.scrollIntoView?.({ block: "nearest", behavior: "smooth" }), 0);
    }

    _rowDomId(jobId) {
        return `empaia-job-row-${String(jobId).replace(/[^A-Za-z0-9_-]/g, "")}`;
    }

    /**
     * Debounced so typing does not re-render the whole list per keystroke; the
     * list is rebuilt wholesale, which is cheap for hundreds of rows but not for
     * one render per character.
     */
    _searchInput(value) {
        clearTimeout(this._searchDebounce);
        this._searchDebounce = setTimeout(() => { this.view.search.val = value; }, 200);
    }

    _slideLabel() {
        const slideId = this.plugin.state.activeSlideId.val;
        if (!slideId) return this.t("jobs.noSlide");
        const slides = this.plugin.state.slides.val.filter(entry => !entry.deleted);
        const index = slides.findIndex(entry => entry.id === slideId);
        const slide = slides[index];
        // Same naming as the slide list: local id, else its position.
        return slide?.local_id || (index >= 0 ? this.t("slides.nth", { n: index + 1 }) : slideId);
    }

    // ── list ────────────────────────────────────────────────────────────────

    _list() {
        const s = this.plugin.state;

        return () => {
            if (s.status.val !== "ready") {
                return p({ class: "text-xs opacity-60 p-2" }, this.t("status.connecting"));
            }
            // The rows carry the report checkbox, so they follow the report too.
            void s.reportRevision.val;

            const all = this.plugin.analysisJobs();
            if (!all.length) return p({ class: "text-xs opacity-60 p-2" }, this.t("jobs.empty"));

            const matched = this._matchedJobs();
            if (!matched.length) return p({ class: "text-xs opacity-60 p-2" }, this.t("jobs.noMatches"));

            const shown = matched.slice(0, MAX_ROWS);
            // Read-only follows the ROW's mode now, not the panel's: with every
            // mode in one list, a preprocessing row has no Run button even while
            // the user is preparing a standalone job.
            const latestId = latestCompletedJob(all)?.id;
            const showMode = new Set(all.map(modeOf).filter(Boolean)).size > 1;
            const visible = new Set(this.plugin.visibleJobIds());
            const reportColumn = this.plugin.reportSlots().some(slot => slot.kind === "select");

            const groups = [];
            for (const group of DAY_GROUPS) {
                const rows = shown.filter(job => dayGroupOf(jobTime(job)) === group);
                if (!rows.length) continue;
                groups.push(div({ class: "text-[10px] uppercase tracking-wide opacity-50 mt-2 mb-1" },
                    this.t(`jobs.group.${group}`)));
                for (const job of rows) groups.push(this._row(job, { latestId, visible, showMode, reportColumn }));
            }

            if (matched.length > shown.length) {
                groups.push(p({ class: "text-xs opacity-60 mt-2" },
                    this.t("jobs.capped", { shown: shown.length, total: matched.length })));
            }
            return div({ class: "flex flex-col gap-1" }, ...groups);
        };
    }

    _row(job, { latestId, visible, showMode, reportColumn }) {
        const expanded = this.view.expandedJobId.val === job.id;
        const readOnly = modeOf(job) === "preprocessing";
        const workbench = this.plugin.workbench;
        const row = jobRow(this.plugin, job, {
            visible: visible.has(job.id),
            latest: job.id === latestId,
            expanded,
            showMode,
            report: {
                column: reportColumn,
                can: reportColumn && !!workbench.reportKeysOf?.(job)?.length,
                included: reportColumn && !!workbench.isJobInReport?.(job),
            },
            onToggleVisible: () => this.plugin.toggleJobOutput(job.id),
            onSolo: () => this.plugin.showOnlyJobOutput(job.id),
            onExpand: () => this._expand(job.id, job),
        });
        return div({ id: this._rowDomId(job.id), class: "flex flex-col" },
            row, expanded ? this._detail(job, readOnly) : span());
    }

    /**
     * The primitives that are NOT members of a per-region output collection.
     *
     * `queryPrimitives({jobs})` answers everything the job wrote, so a
     * five-rectangle run puts five nameless integers in the value table next to
     * the one average that actually belongs there. Those five are the per-region
     * table's rows; here they would be five blank lines.
     */
    _scalarPrimitives(outputs) {
        // A value that describes an ANNOTATION is not a result of the run — it is
        // a property of one shape, and `_attachPerAnnotationValues` has already
        // put it on that shape's label. Listing it here as well is what turned
        // TA04's ten per-point confidences into ten identical "confidence score
        // 0.9" table rows that name neither the point they belong to nor
        // anything the user could act on.
        //
        // The reference *chain* cannot decide this: TA04 declares
        // `items.reference: io.my_cells.items.items` on the INNER collection, so
        // `perItem` is false and the per-item collection below sees nothing. The
        // wire record is unambiguous where the EAD is awkward — use it.
        const all = (outputs?.primitives ?? [])
            .filter(p => p?.reference_type !== "annotation");

        const collected = new Set();
        for (const output of outputs?.outputs ?? []) {
            if (output?.spec?.perItem && output.items?.length) {
                for (const item of output.items) {
                    if (item?.reference_id) collected.add(String(item.reference_id));
                }
            }
        }
        // Keyed by what the value describes, because a collection member carries
        // no id of its own in the resolved form. A primitive naming no reference
        // is slide- or run-level and always belongs in the table.
        if (!collected.size) return all;
        return all.filter(p => !p?.reference_id || !collected.has(String(p.reference_id)));
    }

    /** Fetch an output the budget withheld, because the user asked for it. */
    _loadAnyway(jobId) {
        this.view.expandedOutputs.val = undefined;
        this._loadOutputs(jobId, this.plugin.loadJobOutputsForced(jobId),
            e => console.warn("empaia-app-ui: forced output load failed", e));
    }

    /**
     * Read an output that has not come back yet, now.
     *
     * Deliberately not `_loadAnyway`: that one means "fetch past the size
     * budget", this one means "the result never arrived, ask again". Sharing a
     * button made the second impossible, because the cache bypass it needed was
     * gated on the first one's flag.
     */
    _retryOutputs(jobId, job = undefined) {
        this.view.expandedOutputs.val = undefined;
        this._loadOutputs(jobId, this.plugin.retryJobOutputs(jobId, job),
            e => console.warn("empaia-app-ui: output retry failed", e));
    }

    /**
     * Re-read the open pane's outputs, because they changed under it.
     *
     * Only for the row that is actually open — every other job's results are
     * fetched when its row is expanded, and pre-loading them would put one query
     * per analysis on the wire for rows nobody looked at.
     */
    refreshExpandedOutputs(jobId) {
        if (!jobId || this.view.expandedJobId.val !== jobId) return;
        // Same arguments the expand used: a refresh that dropped the job record
        // resolved fewer outputs than the open that preceded it, so results
        // appeared and then vanished on the next job event.
        this._loadOutputs(jobId, this.plugin.loadJobOutputs(jobId, this.view.expandedJob.val),
            e => console.warn("empaia-app-ui: output refresh failed", e));
    }

    /** One detail pane at a time: several open at once is a wall, not a comparison. */
    _expand(jobId, job = undefined) {
        if (this.view.expandedJobId.val === jobId) {
            this.view.expandedJobId.val = undefined;
            this.view.expandedJob.val = undefined;
            this.view.expandedOutputs.val = undefined;
            return;
        }
        this.view.expandedJobId.val = jobId;
        this.view.expandedJob.val = job;
        this.view.expandedOutputs.val = undefined;
        // Fetched on demand: pre-loading every run's results would put one query
        // per analysis on the wire for rows nobody opened.
        this._loadOutputs(jobId, this.plugin.loadJobOutputs(jobId, job), e => {
            console.warn("empaia-app-ui: analysis outputs failed to load", e);
            this.view.expandedOutputs.val =
                { primitives: [], pixelmaps: [], annotations: [], lockedInputs: [] };
        });
    }

    /**
     * The expanded analysis.
     *
     * Laid out as *one meta row* — what it produced on the left, what you can do
     * to it on the right — followed only by sections that have something to say.
     * Every part used to get its own full-width line, including a heading above
     * an "there are none" sentence and a lone trash button, which is how a run
     * with a single annotation filled half the window with whitespace.
     */
    _detail(job, readOnly) {
        const shell = (...children) => div(
            { class: "rounded-b bg-base-100 border border-base-200 px-2 py-1.5 flex flex-col gap-1.5" },
            ...children.filter(Boolean),
        );

        return () => {
            const outputs = this.view.expandedOutputs.val;
            const visible = this.plugin.visibleJobIds().includes(job.id);

            // What the click can actually honour. While the analysis is shown
            // that is the canvas, not the query — a count the focus button
            // cannot frame is what made the panel promise "1 annotations" and
            // then answer "nothing to navigate to". The wire count still shows
            // (as a plain chip) in the gap between "shown" and "imported", so a
            // reconcile in flight does not read as "produced nothing".
            const resident = visible ? this.plugin.countJobOutput(job.id) : 0;
            const framable = visible && resident > 0;

            const summary = outputs
                ? outputChips(this.plugin, outputs, {
                    annotationCount: framable ? resident : (outputs.annotations ?? []).length,
                    visible: framable,
                    declaredCount: Object.keys(job.outputs ?? {}).length,
                    inputsVisible: visible,
                    // "Has not appeared yet" and "is too big to fetch" are
                    // different situations with different buttons — sharing one
                    // made the retry mean whichever the code checked first.
                    awaiting: this.plugin.isAwaitingOutputs(job.id),
                    validating: job.output_validation_status === "RUNNING",
                    group: statusGroup(job),
                    onFocus: () => this.plugin.focusJobOutput(job.id),
                    onFocusInputs: (ids) => this.plugin.focusAnnotations(ids),
                    onLoadAnyway: () => this._loadAnyway(job.id),
                    onRetry: () => this._retryOutputs(job.id, job),
                })
                : div({ class: "text-xs opacity-60" },
                    span({ class: "loading loading-spinner loading-xs mr-1" }),
                    this.t("jobs.loadingOutputs"));

            return shell(
                // Messages first: a failure is the reason the row was opened.
                jobMessages(this.plugin, job),
                div({ class: "flex items-start gap-2" },
                    div({ class: "flex-1 min-w-0" }, summary),
                    jobActions(this.plugin, job, { readOnly }),
                ),
                // Per-region first: for an app that computes one value per region
                // this IS the result, and the slide-wide scalars below it are the
                // summary of it.
                outputs && createRegionResultsSection(this.plugin, outputs, {
                    onFocusRegion: (regionId) => this.plugin.focusAnnotations([regionId]),
                }),
                // Per-object values before the run-level ones, for the same reason
                // the per-region table leads: for TA04/TA10 this IS the result,
                // and the scalars below it are the summary of it.
                outputs && createAnnotationValuesSection(this.plugin, outputs, {
                    canFocus: visible,
                    onFocus: (empaiaId) => this.plugin.focusAnnotations([empaiaId]),
                }),
                outputs && createResultsSection(this.plugin, this._scalarPrimitives(outputs)),
                outputs && createPixelmapsSection(this.plugin, outputs.pixelmaps),
                span({ class: "text-[10px] opacity-40 font-mono break-all select-all" }, job.id),
            );
        };
    }

}

/** A floating size that fits the current viewport, capped at the preferred one. */
function fittedSize(width, height) {
    const vw = globalThis.innerWidth || width, vh = globalThis.innerHeight || height;
    return {
        width: Math.max(320, Math.min(width, Math.round(vw * 0.9))),
        height: Math.max(320, Math.min(height, Math.round(vh * 0.8))),
    };
}
