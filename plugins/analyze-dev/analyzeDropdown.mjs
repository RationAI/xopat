const { Dropdown } = globalThis.UI;
const { div, span, p, label, input, select, option, textarea, button, i } = globalThis.van.tags;

/**
 * Put `content` into `fw` at a fixed width, with the height following the
 * content (capped to the viewport, scrolling beyond that). setBody() drops the
 * window's own scrolling body wrapper, so without this the content spills out.
 * Pair with `resizable: false`; the inline size also overrides any cached one.
 */
function setFittedBody(fw, content, width) {
    fw.setBody(div({ class: 'overflow-auto flex-1 min-h-0' }, content));
    const root = document.getElementById(fw.id);
    if (!root) return;
    root.style.width = `${width}px`;
    root.style.height = 'auto';
    root.style.maxHeight = 'calc(100vh - 80px)';
}

// Client logging channel (src/LOGGING.md) — resolved lazily: APPLICATION_CONTEXT
// may not be built yet when this file is evaluated.
let _log = null;
const log = () => (_log ??= APPLICATION_CONTEXT.log("plugin.analyze-dev"));

/**
 * The WebGL annotation engine (`annotations`; `annotations-gl` before the engine
 * rename), when it is the deployment's engine.
 */
const annotationsEngine = () => ['annotations', 'annotations-gl']
    .map(id => window.singletonModule?.(id))
    .find(m => m && typeof m.layerFor === 'function' && m.active !== false);

addPlugin('analyze-dev', class extends XOpatPlugin {
    constructor(id, params) {
        super(id);
        this.params = params || {};
        // plugin-level stored recent jobs can be configured via params or saved options
        this.recentJobs = this.getOption('recentJobs') || [];
    }

    pluginReady() {
        this._overlay = new JobResultsOverlay();
        this._jobHistory = new JobHistory({
            plugin: this,
            overlay: this._overlay,
            onShow: async (entry) => {
                const api = singletonModule('empation-api')?.V3;
                if (!api) throw new Error('EmpationAPI not available');
                const examination = await api.examinations.create(entry.caseId, entry.appId);
                const scope = await api.getScopeFrom(examination);
                const viewerId = String(this._requireViewerFor(entry).uniqueId);
                return await this._fetchAndRenderResults(
                    { id: entry.jobId, _scope: scope },
                    entry.appId,
                    viewerId
                );
            },
            onRerun: async (entry) => {
                // Before any modal: a job whose slide is not open has nowhere to go.
                this._requireViewerFor(entry);
                this._jobHistory._modal?.close();
                return this._runFromEntry(entry, { asRerun: true });
            },
            onFetchResults: async (entry) => {
                const api = singletonModule('empation-api')?.V3;
                if (!api) throw new Error('EmpationAPI not available');
                const examination = await api.examinations.create(entry.caseId, entry.appId);
                const scope = await api.getScopeFrom(examination);
                return await this._fetchOutputValues({ id: entry.jobId, _scope: scope }, entry.appId);
            },
        });
        UTILITIES.loadPlugin('gui_annotations');

        const tOr = (key, fallback) => {
            const translated = $.t(key);
            return (translated && translated !== key) ? translated : fallback;
        };

        const title = tOr('analyze.title', 'Analyze');
        const tab = USER_INTERFACE.AppBar.addTab(
            this.id,
            title,
            'fa-magnifying-glass',
            [],
            Dropdown
        );

        if (tab) {
            const btnId = `${tab.parentId}-b-${tab.id}`;
            const btnEl = document.getElementById(btnId);
            if (btnEl) {
                let wrapper = btnEl.closest('.dropdown');
                if (!wrapper) {
                    const newWrapper = tab.create();
                    const parent = btnEl.parentElement;
                    if (parent) {
                        parent.insertBefore(newWrapper, btnEl);
                        btnEl.remove();
                        wrapper = newWrapper;
                    }
                }
                if (wrapper) {
                    const trigger = wrapper.querySelector('[tabindex]') || wrapper;
                    trigger.addEventListener('click', (e) => {
                        wrapper.classList.toggle('dropdown-open');
                        if (!wrapper.classList.contains('dropdown-open')) {
                            tab.hideRecent?.();
                        }
                        e.stopPropagation();
                    });
                }
            }
        }

        if (tab && typeof tab.addItem === 'function') {
            tab.addSection({ id: 'recent', title: '' });
            tab.widthClass = 'w-64';
            if (tab._contentEl) tab._contentEl.classList.add('w-64');

            tab.addItem({
                id: 'job-history',
                section: 'recent',
                label: 'Job History',
                onClick: () => {
                    this._collapseDropdown(tab);
                    this._jobHistory.showModal();
                    return false;
                },
            });

            // Same section as Apps and added just before it, so it renders directly above.
            tab.addItem({
                id: 'recent-apps',
                label: tOr('analyze.recentApps', 'Recent Apps'),
                children: [],
                disabled: true,
            });

            tab.addItem({
                id: 'apps-list',
                label: tOr('analyze.apps', 'Apps'),
                onClick: async () => {
                    this._collapseDropdown(tab);
                    await this._showAppsWindow(tOr);
                    return false;
                }
            });

            this._analyzeTab = tab;
            // Runs now and again on every history change (revision is bumped by each save).
            van.derive(() => {
                this._jobHistory.revision.val;
                this._refreshRecentApps();
            });
            // Job History stores the app name from when the job ran; load the current names
            // so a renamed app is not listed under its old name.
            this._loadAppNames();
        }

        if (tab && !tab.__analyzeDocCloserAttached) {
            const btnId = `${tab.parentId}-b-${tab.id}`;
            document.addEventListener('click', (ev) => {
                const btnEl = document.getElementById(btnId);
                document.querySelectorAll('.dropdown.dropdown-open').forEach((wrapper) => {
                    if (btnEl && (btnEl === ev.target || btnEl.contains(ev.target))) return;
                    wrapper.classList.remove('dropdown-open');
                });
                tab.hideRecent?.();
            }, true);
            document.addEventListener('keydown', (ev) => {
                if (ev.key === 'Escape') {
                    document.querySelectorAll('.dropdown.dropdown-open').forEach(w => w.classList.remove('dropdown-open'));
                    tab.hideRecent?.();
                }
            }, true);
            tab.__analyzeDocCloserAttached = true;
        }
    }

    // Hardcoded case ID for now - should be made configurable
    // TODO: this plugin is currently tightly coupled to the Empaia WorkBench API
    //  (EmpaiaStandaloneJobs, EmpationAPI, Empaia-specific app/case/EAD models).
    //  Future work should generalize to support other backends (DICOM, HuggingFace, generic REST)
    //  via an adapter/provider pattern, with the plugin only depending on an abstract interface.

    /**
     * Resolve the case ID for the currently open slide.
     * Priority: current slide lookup → static config → empaia active scope.
     */
    async _resolveCaseId(viewer = VIEWER_MANAGER.get()) {
        const slideId = viewer?.scalebar?.getReferencedTiledImage()?.source?.getEmpaiaId();
        if (slideId) {
            const api = singletonModule('empation-api')?.V3;
            if (!api) return null;
            const cases = await api.cases.list();
            for (const c of cases.items) {
                const slides = await api.cases.slides(c.id);
                if (slides.items.some(s => s.id === slideId)) return c.id;
            }
        }

        return this.getOption('caseId') || this.params.caseId || plugin('empaia')?.scopeAPI?.activeCaseId || null;
    }

    /**
     * Draw the job's annotation outputs on the results overlay.
     * @returns {Promise<boolean|undefined>} true when something was drawn, false when the job
     *   has no annotations, undefined when that could not be determined
     */
    async _fetchAndRenderResults(finalJob, appId, viewerId) {
        // Formats live in the IO format registry under the annotations domain; the
        // 'empaia' one is registered by whichever EMPAIA integration is loaded.
        const formats = window.IO_PIPELINE?.formats;
        // The annotations domain: the owner id of annotation data.
        const domain = annotationsEngine()?.constructor?.DOMAIN ?? 'annotations';
        if (!formats?.has(domain, 'empaia')) {
            log().warn("empaia annotation format not available");
            return;
        }

        try {
            const ead = await window.EmpaiaStandaloneJobs?.getEAD?.(appId) || null;
            if (!ead?.io) {
                log().warn("no EAD io definition — cannot identify annotation outputs");
                return;
            }

            const annotationKeys = Object.entries(ead.io)
                .filter(([, spec]) => spec.type === 'collection' && spec.items?.reference != null)
                .map(([key]) => key);

            if (!annotationKeys.length) {
                return false;
            }

            const scope = finalJob._scope;
            if (!scope) { log().warn("no scope on finalJob"); return; }

            const job = await scope.jobs.get(finalJob.id);
            if (!job?.outputs) {
                log().warn({ jobId: job?.id }, "job has no outputs field");
                return;
            }

            const groups = [];
            let fetchFailed = false;
            for (const key of annotationKeys) {
                const collectionId = job.outputs[key];
                if (!collectionId) {
                    continue;
                }
                try {
                    const result = await scope.collections.queryItems(collectionId, {});
                    if (!result?.items?.length) {
                        continue;
                    }
                    // The registry hands the annotation engine's own model back, whatever
                    // model the codec speaks.
                    const decoded = await formats.decode(domain, 'empaia', { items: result.items, presets: [] }, {
                        io: { direction: 'import', ownerId: domain, viewerId, meta: {} },
                    });
                    const model = decoded?.model;
                    if (model?.objects?.length) groups.push({ key, model });
                } catch (e) {
                    fetchFailed = true;
                    log().warn({ key, err: e }, "failed to fetch/decode annotations for output");
                }
            }

            if (!groups.length) {
                return fetchFailed ? undefined : false;
            }

            await this._overlay.addJobResults(finalJob.id, groups, viewerId);
            return true;

        } catch (e) {
            log().error(e, "_fetchAndRenderResults failed");
        }
    }

    async _fetchOutputValues(finalJob, appId) {
        try {
            const ead = await window.EmpaiaStandaloneJobs?.getEAD?.(appId) || null;
            if (!ead?.io) {
                return [];
            }

            const valueKeys = Object.entries(ead.io)
                .filter(([, spec]) => spec.type === 'collection' && !spec.items?.reference)
                .map(([key]) => key);

            if (!valueKeys.length) {
                return [];
            }

            const scope = finalJob._scope;
            if (!scope) { log().warn("_fetchOutputValues: no scope on finalJob"); return []; }

            const job = await scope.jobs.get(finalJob.id);
            if (!job?.outputs) {
                log().warn({ jobId: job?.id }, "_fetchOutputValues: job has no outputs field");
                return [];
            }

            const results = [];
            for (const key of valueKeys) {
                const collectionId = job.outputs[key];
                if (!collectionId) {
                    continue;
                }
                try {
                    const result = await scope.collections.queryItems(collectionId, {});
                    if (!result?.items?.length) {
                        continue;
                    }
                    results.push({ key, items: result.items });
                } catch (e) {
                    log().warn({ key, err: e }, "failed to fetch values for output");
                }
            }
            return results;
        } catch (e) {
            log().error(e, "_fetchOutputValues failed");
            return [];
        }
    }

    _showOutputValuesWindow(valueOutputs) {
        const { FloatingWindow } = globalThis.UI;
        const id = `${this.id}-output-values-window`;
        const width = 360;
        const height = 420;
        const startLeft = Math.max(8, Math.round((window.innerWidth - width) / 2));
        const startTop = Math.max(8, Math.round((window.innerHeight - height) / 2));

        const fw = new FloatingWindow({ id, title: 'Job Results', width, height, startLeft, startTop });
        fw.attachTo(document.body);

        fw.setBody(div({ class: 'p-3 space-y-4 overflow-auto h-full' },
            valueOutputs.map(output => window.renderJobOutputValues(output)),
        ));
        fw.focus();
    }

    _collapseDropdown(tab) {
        try {
            const btnId = `${tab.parentId}-b-${tab.id}`;
            const btnEl = document.getElementById(btnId);
            const wrapper = btnEl?.closest('.dropdown');
            wrapper?.classList.remove('dropdown-open');
            try { tab.hideRecent?.(); } catch(_) {}
        } catch(_) {}
    }

    /** Why a job failed: the job's error_message, else the thrown error, else its status. */
    _jobErrorMessage(job, err) {
        return job?.error_message || err?.message || (job?.status ? `Job ended with status ${job.status}` : 'Unknown error');
    }

    /** Failed-job banner: the message is shortened in the label, the full text is in the tooltip. */
    _setJobFailedBanner(appLabel, message, bounds, viewer = undefined) {
        const short = message.length > 15 ? `${message.slice(0, 14)}…` : message;
        this._setJobBanner(`${appLabel}: Failed: ${short}`, 'ERROR', bounds, message, viewer);
    }

    /**
     * The viewer a job belongs to. A job outlives the click that started it, and
     * the focused viewer may be another slide by the time its results arrive —
     * the focused one is only the fallback for a viewer that is gone, or for
     * history entries recorded before the viewer was stored.
     */
    _viewerFor(viewerId) {
        return (viewerId && VIEWER_MANAGER.getViewer(viewerId, false)) || VIEWER_MANAGER.get();
    }

    /**
     * The viewer of a stored job. Unlike {@link _viewerFor}, a job whose slide is
     * no longer open is refused rather than drawn onto whatever slide has focus;
     * only an entry recorded before `viewerId` was stored falls back to focus.
     * @throws {Error} with a user-facing message when the job's slide is not open
     */
    _requireViewerFor(entry) {
        if (!entry?.viewerId) return VIEWER_MANAGER.get();
        const viewer = VIEWER_MANAGER.getViewer(entry.viewerId, false);
        if (!viewer) throw new Error(this.t('analyze.jobSlideNotOpen'));
        return viewer;
    }

    _setJobBanner(label, colorKey, bounds, detail = undefined, viewer = undefined) {
        const bannerId = 'banner';
        const hint = bounds ? 'Click to focus ROI' : 'Click to dismiss';
        USER_INTERFACE.AppBar.addBadge(bannerId, {
            label,
            color: colorKey.toLowerCase(),
            dot: colorKey === 'WARNING',
            pulse: colorKey === 'WARNING',
            title: detail ? `${detail}\n\n${hint}` : hint,
            onClick: () => {
                if (bounds) {
                    const target = this._viewerFor(viewer?.uniqueId);
                    const tiledImage = target?.scalebar?.getReferencedTiledImage();
                    if (tiledImage) {
                        const rect = tiledImage.imageToViewportRectangle(bounds.left, bounds.top, bounds.width, bounds.height);
                        target.viewport.fitBounds(rect, false);
                    }
                }
                USER_INTERFACE.AppBar.removeBadge(bannerId);
            },
        });
    }

    /**
     * Hide the FloatingWindow, activate rectangle drawing mode, wait for the user
     * to draw one annotation, then restore everything and return the annotation ID.
     *
     * The annotation engine restores the previous tool and class itself; restored
     * here: the enabled state and window visibility.
     * Escape key cancels and rejects with Error('cancelled').
     *
     * @param {FloatingWindow} fw the apps FloatingWindow to hide during drawing
     * @returns {Promise<string>} Empaia annotation ID
     */
    async _captureAnnotation(fw, scope) {
        const gl = annotationsEngine();
        if (!gl) throw new Error('Annotations module not available');

        // Borrow the toolbar for one rectangle; the previous tool and class come
        // back on their own (also when the user picks another tool instead).
        const abort = new AbortController();
        const onEscape = (e) => { if (e.key === 'Escape') abort.abort(); };
        document.addEventListener('keydown', onEscape, true);
        // The user asked for a region: lift the user's own "off" of interaction and
        // visibility for the capture and put it back afterwards. An "off" another
        // owner holds (a capability gate) is not ours to lift.
        const lent = ['interaction', 'visible'].filter(n => gl.switchedOffBy(n).includes('user'));
        const lend = (on) => lent.forEach(n => n === 'visible' ? gl.setVisible(on) : gl.setInteractionEnabled(on));
        lend(true);
        if (fw._rootEl) fw._rootEl.style.display = 'none';

        let id = null;
        try {
            id = await gl.armTool('rect', { signal: abort.signal });
        } finally {
            document.removeEventListener('keydown', onEscape, true);
            lend(false);
            if (id === null && fw._rootEl) fw._rootEl.style.display = '';
        }
        if (id === null) throw new Error('cancelled');
        // The viewer the region was drawn in, not whichever has focus now.
        const found = gl.locate(id);
        const b = found?.layer.bbox(id);
        if (!found || !b) {
            if (fw._rootEl) fw._rootEl.style.display = '';
            throw new Error('cancelled');
        }
        const drawnIn = found.layer.viewer;
        const annotObj = { left: b.minX, top: b.minY, width: b.maxX - b.minX, height: b.maxY - b.minY };

        try {
            // The viewer the region was drawn in, not whichever has focus now.
            const viewer = drawnIn;
            const tileSource = viewer.scalebar.getReferencedTiledImage()?.source;
            if (!tileSource) throw new Error('No active tiled image source');
            const slideId = tileSource.getEmpaiaId?.();
            if (!slideId) throw new Error('Could not get slide ID from tiled image source');
            const encoded = {
                type: 'rectangle',
                name: 'input_roi',
                description: 'rect',
                creator_type: 'scope',
                creator_id: scope.id,
                reference_type: 'wsi',
                reference_id: slideId,
                npp_created: Math.round(viewer.scalebar?.currentResolution?.() ?? 1),
                upper_left: [Math.max(0, Math.round(annotObj.left)), Math.max(0, Math.round(annotObj.top))],
                width: Math.round(annotObj.width),
                height: Math.round(annotObj.height),
            };
            const created = await scope.annotations.create(encoded);
            return { id: created.id, bounds: { left: annotObj.left, top: annotObj.top, width: annotObj.width, height: annotObj.height } };
        } catch (e) {
            log().error(e, "_captureAnnotation failed");
            throw e;
        } finally {
            if (fw._rootEl) fw._rootEl.style.display = '';
        }
    }

    async _showAppsWindow(tOr) {
        let items = [];
        try {
            const resp = await window.EmpaiaStandaloneJobs?.getApps?.();
            const all = Array.isArray(resp?.items) ? resp.items : [];
            // app ids to leave out of the list (plugin option, e.g. the generic script launcher)
            const hiddenApps = new Set((this.getOption('hiddenApps') || []).map(String));
            items = all.filter(app => {
                const desc = (app?.store_description || '').toUpperCase();
                if (desc.includes('NO-OP') || desc.includes('NO_OP')) return false;
                return !hiddenApps.has(String(app?.id || app?.app_id));
            });
            this._rememberAppNames(all);
        } catch (e) {
            log().warn(e, "failed to fetch apps, showing empty list");
        }

        const { FloatingWindow } = globalThis.UI;
        const fw = new FloatingWindow({
            id: `${this.id}-apps-window`,
            title: tOr('analyze.apps', 'Apps'),
            width: 520,
            resizable: false,
        });
        fw.attachTo(document.body);

        setFittedBody(fw, div({ class: 'p-2 space-y-3' },
            items.length
                ? items.map((app, idx) => this._createAppCard(app, idx, tOr, fw))
                : div({ class: 'p-2 text-sm opacity-70' }, tOr('analyze.noApps', 'No apps available.')),
        ), 520);
        fw.focus();
    }

    async _openInputsForm(appId, fw) {
        const api = singletonModule('empation-api')?.V3;
        if (!api) throw new Error('EmpationAPI V3 is not available');
        const caseId = await this._resolveCaseId();
        if (!caseId) throw new Error('No active case found');
        const examination = await api.examinations.create(caseId, appId);
        const scope = await api.getScopeFrom(examination);
        const onCapture = () => this._captureAnnotation(fw, scope);
        return this._buildInputsForm(appId, scope, onCapture, 'STANDALONE');
    }

    /**
     * Per-input settings from the app's `aigopath_viewer` config (V2, stored in
     * MPS configuration.global): default value, visibility, bounds, options, label.
     * Returns {} when the app has no config or it cannot be fetched.
     */
    async _resolveViewerInputs(appId, ead, mode) {
        const lib = globalThis.EmpationAPI?.V3;
        const api = singletonModule('empation-api')?.V3;
        if (!lib?.normalizeViewerConfig || !api) return {};
        try {
            const raw = await api.rationai?.viewerConfig?.get?.(appId);
            const { config, issues } = lib.normalizeViewerConfig(raw, ead);
            // 'info' issues lose nothing (e.g. annotation outputs that only carry a label)
            const problems = issues.filter(issue => issue.severity !== 'info');
            if (problems.length) log().warn({ appId, problems }, "viewer config issues");
            return lib.resolveModeInputs(config, ead, mode.toLowerCase());
        } catch (e) {
            log().warn({ appId, err: e }, "failed to fetch viewer config");
            return {};
        }
    }

    _createAppCard(app, idx, tOr, fw) {
        const appId = app?.id || app?.app_id;
        const nameInput = input({
            type: 'text',
            class: 'input input-bordered input-sm w-full mb-2',
            placeholder: 'Job name (optional)',
        });

        // Inputs section (hidden by default), loaded on first open
        const settingsOpen = van.state(false);
        const inputsContent = van.state(div({ class: 'text-xs opacity-50' }, 'Loading inputs...'));
        let inputsForm = null;
        let inputsLoaded = false;

        const toggleSettings = async () => {
            settingsOpen.val = !settingsOpen.val;
            if (inputsLoaded || !settingsOpen.val) return;
            try {
                inputsForm = await this._openInputsForm(appId, fw);
                inputsContent.val = inputsForm.container;
                inputsLoaded = true;
            } catch (e) {
                inputsContent.val = div({ class: 'text-xs text-error' }, `Failed to load inputs: ${e?.message || String(e)}`);
            }
        };

        // One run per card at a time: until the inputs round-trip returns the
        // window is still open, and a second click would start a second job.
        let running = false;
        const runJob = async () => {
            if (running) return;
            running = true;
            try { await runJobOnce(); } finally { running = false; }
        };
        const runJobOnce = async () => {
            // Bound at the click; everything after the awaits below uses it.
            const viewer = VIEWER_MANAGER.get();
            const viewerId = String(viewer.uniqueId);
            const bannerId = 'banner';
            const appLabel = app?.name_short || app?.name || 'Job';
            // '' when not given: the history shows the app name instead
            const name = nameInput.value.trim();
            const setJobBanner = (label, colorKey, bounds) => this._setJobBanner(label, colorKey, bounds, undefined, viewer);

            if (!inputsLoaded) {
                try {
                    inputsForm = await this._openInputsForm(appId, fw);
                    inputsLoaded = true;
                } catch (e) {
                    log().error(e, "failed to load inputs for run");
                }
            }

            fw.close();

            if (inputsForm?.captureAnnotation) {
                if (!this.getOption('skipDrawROIModal')) {
                    const shouldDraw = await this._showDrawROIModal();
                    if (!shouldDraw) return;
                }
                try {
                    await inputsForm.captureAnnotation();
                } catch (e) {
                    if (e?.message !== 'cancelled') log().error(e, "annotation capture failed");
                    return;
                }
            }

            let annotBounds = null;
            try {
                setJobBanner(`${appLabel}: Pending`, 'WARNING', null);

                const inputs = inputsForm?.getInputs?.() || {};
                const ead = inputsForm?.ead || null;
                annotBounds = inputsForm?.getAnnotBounds?.() || null;

                const caseId = await this._resolveCaseId(viewer);
                if (!caseId) throw new Error('No active case found');
                const res = await window.EmpaiaStandaloneJobs?.createAndRunJob?.({
                    appId,
                    caseId,
                    mode: 'STANDALONE',
                    inputs,
                    ead
                });

                const isSuccess = res?.status === 'COMPLETED';
                let hasAnnotations = false;
                if (isSuccess) {
                    setJobBanner(`${appLabel}: Completed`, 'SUCCESS', annotBounds);
                    hasAnnotations = await this._fetchAndRenderResults(res, appId, viewerId);
                    const valueOutputs = await this._fetchOutputValues(res, appId);
                    if (valueOutputs.length > 0) {
                        this._showOutputValuesWindow(valueOutputs);
                    }
                } else {
                    this._setJobFailedBanner(appLabel, this._jobErrorMessage(res), annotBounds, viewer);
                }
                if (res?.id) {
                    this._jobHistory.recordJob({
                        jobId: res.id,
                        appId,
                        appName: appLabel,
                        caseId,
                        name,
                        viewerId,
                        status: isSuccess ? 'COMPLETED' : 'FAILED',
                        ...(isSuccess ? {} : { errorMessage: this._jobErrorMessage(res) }),
                        hasAnnotations,
                        timestamp: Date.now(),
                        inputs,
                        bounds: annotBounds,
                        hasRectInput: !!inputsForm?.captureAnnotation,
                    });
                }
            } catch (err) {
                log().error(err, "failed to run app job");
                this._setJobFailedBanner(appLabel, this._jobErrorMessage(null, err), annotBounds, viewer);
            }
        };

        return div({ class: 'p-3 rounded-box bg-base-200 border border-base-300' },
            div({ class: 'flex items-center justify-between' },
                span({ class: 'font-medium' }, app?.name_short || app?.name || `App ${idx + 1}`),
                button({ type: 'button', class: 'btn btn-xs btn-ghost', onclick: toggleSettings },
                    tOr('analyze.advancedSettings', 'Advanced settings')),
            ),
            app?.store_description ? div({ class: 'text-xs opacity-70 mt-1' }, app.store_description) : null,
            nameInput,
            div({ class: () => settingsOpen.val ? 'mt-2' : 'mt-2 hidden' }, () => inputsContent.val),
            div({ class: 'flex items-center gap-2 mt-2' },
                button({ type: 'button', class: 'btn btn-sm btn-primary', onclick: runJob }, tOr('analyze.run', 'Run')),
                span({ class: 'text-xs flex-1' }, tOr('analyze.jobReady', 'Ready')),
            ),
        );
    }

    _showDrawROIModal() {
        const { FloatingWindow } = globalThis.UI;
        return new Promise(resolve => {
            let resolved = false;
            const finish = (result) => {
                if (resolved) return;
                resolved = true;
                resolve(result);
            };

            const width = 320, height = 190;
            const modal = new FloatingWindow({
                id: `${this.id}-draw-roi-modal`,
                title: 'Draw Region of Interest',
                width,
                height,
                startLeft: Math.round((window.innerWidth - width) / 2),
                startTop: Math.round((window.innerHeight - height) / 2),
                resizable: false,
                onClose: () => finish(false),
            });
            modal.attachTo(document.body);

            const dontShowAgain = input({ type: 'checkbox', class: 'checkbox checkbox-xs' });
            const body = div({ class: 'p-4 flex flex-col gap-3' },
                p({ class: 'text-sm' }, 'Draw a rectangular region on the slide to define the area of interest for analysis.'),
                label({ class: 'flex items-center gap-2 text-xs cursor-pointer' },
                    dontShowAgain,
                    span("Don't show again"),
                ),
                button({
                    type: 'button',
                    class: 'btn btn-sm btn-primary w-full',
                    onclick: () => {
                        if (dontShowAgain.checked) this.setOption('skipDrawROIModal', true);
                        finish(true);
                        modal.close();
                    },
                }, 'Draw ROI'),
            );

            setFittedBody(modal, body, width);
            modal.focus();
        });
    }

    async _loadAppNames() {
        try {
            const resp = await window.EmpaiaStandaloneJobs?.getApps?.();
            this._rememberAppNames(Array.isArray(resp?.items) ? resp.items : []);
        } catch (e) {
            log().warn(e, "failed to fetch app names for Recent Apps");
        }
    }

    /** Keep the current app names (app id -> name) and relabel Recent Apps with them. */
    _rememberAppNames(apps) {
        this._appNames = new Map(apps
            .map(app => [String(app?.id || app?.app_id), app?.name_short || app?.name])
            .filter(([, name]) => name));
        this._refreshRecentApps();
    }

    /** Rebuild the Recent Apps submenu from the job history. */
    _refreshRecentApps() {
        const tab = this._analyzeTab;
        const item = tab?.getItem?.('recent-apps');
        if (!item) return;
        const recent = JobHistory.recentApps(this._jobHistory.getHistory(), {
            hiddenAppIds: this.getOption('hiddenApps') || [],
        });
        item.children = recent.map(({ appId, appName, entry }) => ({
            id: `recent-app-${appId}`,
            label: this._appNames?.get(String(appId)) || appName,
            onClick: () => {
                this._collapseDropdown(tab);
                this._runRecentApp(entry);
                return false;
            },
        }));
        item.disabled = item.children.length === 0;
        // Dropdown decides leaf vs. submenu when rendering, so re-render the items.
        if (tab._contentEl) tab._rebuildContent();
    }

    async _runRecentApp(entry) {
        try {
            await this._runFromEntry(entry, { asRerun: false });
        } catch (e) {
            log().error(e, "recent app run failed");
            this._setJobFailedBanner(entry.appName || entry.appId || 'Job', this._jobErrorMessage(null, e), null);
        }
    }

    /**
     * Run a job from a history entry, after the user edits its inputs and name.
     * asRerun (Job History "Rerun"): keeps the entry's case and records rerunOf.
     * Otherwise (Recent Apps): the case comes from the open slide, no rerunOf.
     */
    async _runFromEntry(entry, { asRerun }) {
        const api = singletonModule('empation-api')?.V3;
        if (!api) throw new Error('EmpationAPI not available');
        // Rerun: the entry's own slide, refused when it is no longer open. Recent
        // Apps: the slide focused at the click; both are bound before any await.
        let viewer = asRerun ? this._requireViewerFor(entry) : VIEWER_MANAGER.get();
        const caseId = asRerun ? entry.caseId : await this._resolveCaseId(viewer);
        if (!caseId) throw new Error('No active case found');
        const examination = await api.examinations.create(caseId, entry.appId);
        const scope = await api.getScopeFrom(examination);
        const onCapture = () => this._captureAnnotation({ _rootEl: null }, scope);

        const appLabel = entry.appName || entry.appId || 'Job';
        const inputsForm = await this._buildInputsForm(entry.appId, scope, onCapture, 'STANDALONE', entry.inputs || {});
        const choice = await this._showRunFromEntryModal({
            title: asRerun ? 'Edit inputs before rerun' : `Run ${appLabel}`,
            confirmLabel: asRerun ? 'Rerun' : 'Run',
            container: inputsForm.container,
            nameInit: entry.name || '',
            namePlaceholder: appLabel,
        });
        if (!choice) return;
        let annotBounds = entry.bounds;

        if (inputsForm.captureAnnotation) {
            if (!this.getOption('skipDrawROIModal')) {
                const shouldDraw = await this._showDrawROIModal();
                if (!shouldDraw) return;
            }
            try {
                const result = await inputsForm.captureAnnotation();
                annotBounds = result.bounds;
            } catch (e) {
                if (e?.message !== 'cancelled') log().error(e, "annotation capture failed");
                return;
            }
        }

        const inputs = inputsForm.getInputs();
        // The slide may have closed while the inputs modal was open.
        if (asRerun) viewer = this._requireViewerFor(entry);
        const viewerId = String(viewer.uniqueId);
        this._setJobBanner(`${appLabel}: Pending`, 'WARNING', null, undefined, viewer);
        const res = await window.EmpaiaStandaloneJobs?.createAndRunJob?.({
            appId: entry.appId,
            caseId,
            mode: 'STANDALONE',
            inputs,
            ead: inputsForm.ead,
        });

        const status = res?.status === 'COMPLETED' ? 'COMPLETED' : 'FAILED';
        let hasAnnotations = false;
        if (status === 'COMPLETED') {
            this._setJobBanner(`${appLabel}: Completed`, 'SUCCESS', annotBounds, undefined, viewer);
            hasAnnotations = await this._fetchAndRenderResults(res, entry.appId, viewerId);
        }
        if (res?.id) this._jobHistory.recordJob({
            jobId: res.id,
            appId: entry.appId,
            appName: entry.appName,
            caseId,
            name: choice.name,
            ...(asRerun ? { rerunOf: entry.jobId } : {}),
            viewerId,
            status,
            ...(status === 'COMPLETED' ? {} : { errorMessage: this._jobErrorMessage(res) }),
            hasAnnotations,
            timestamp: Date.now(),
            inputs,
            bounds: annotBounds,
            hasRectInput: !!inputsForm.captureAnnotation,
        });

        if (status === 'COMPLETED') {
            const valueOutputs = await this._fetchOutputValues(res, entry.appId);
            if (valueOutputs.length > 0) this._showOutputValuesWindow(valueOutputs);
        } else {
            this._setJobFailedBanner(appLabel, this._jobErrorMessage(res), annotBounds, viewer);
        }
    }

    /** Popup with a job name field and the inputs form. Resolves { name } on confirm, null otherwise. */
    _showRunFromEntryModal({ title, confirmLabel, container, nameInit, namePlaceholder }) {
        const { FloatingWindow } = globalThis.UI;
        return new Promise(resolve => {
            let resolved = false;
            const finish = (result) => {
                if (resolved) return;
                resolved = true;
                resolve(result);
            };

            const width = 360, height = 420;
            const modal = new FloatingWindow({
                id: `${this.id}-rerun-inputs-modal`,
                title,
                width,
                height,
                startLeft: Math.round((window.innerWidth - width) / 2),
                startTop: Math.round((window.innerHeight - height) / 2),
                onClose: () => finish(null),
            });
            modal.attachTo(document.body);

            const nameInput = input({
                type: 'text',
                class: 'input input-bordered input-sm w-full',
                placeholder: namePlaceholder,
                value: nameInit,
            });
            const choose = (confirmed) => {
                finish(confirmed ? { name: nameInput.value.trim() } : null);
                modal.close();
            };
            const body = div({ class: 'p-3 flex flex-col gap-3 overflow-auto h-full' },
                label({ class: 'flex flex-col gap-1 text-xs font-medium' }, 'Job name', nameInput),
                container,
                div({ class: 'flex gap-2' },
                    button({ type: 'button', class: 'btn btn-sm btn-primary flex-1', onclick: () => choose(true) }, confirmLabel),
                    button({ type: 'button', class: 'btn btn-sm btn-ghost flex-1', onclick: () => choose(false) }, 'Cancel'),
                ),
            );

            modal.setBody(body);
            modal.focus();
        });
    }

    async _buildInputsForm(appId, scope, onCapture, mode = 'STANDALONE', initialValues = {}) {
        const formContainer = (...children) => div({ class: 'space-y-2 mt-2' }, ...children);
        const note = (text) => formContainer(div({ class: 'text-xs opacity-50' }, text));

        try {
            const ead = await window.EmpaiaStandaloneJobs?.getEAD?.(appId, scope);
            if (!ead) {
                return { container: note('No EAD available'), getInputs: () => ({}) };
            }

            const requiredInputs = window.EmpaiaStandaloneJobs?.getRequiredInputs?.(ead, mode) || [];
            if (requiredInputs.length === 0) {
                return { container: note('No inputs required'), getInputs: () => ({}), ead };
            }

            const viewerInputs = await this._resolveViewerInputs(appId, ead, mode);
            const currentSlideId = VIEWER_MANAGER.get()?.scalebar?.getReferencedTiledImage()?.source?.getEmpaiaId() || '';
            const inputFields = {};
            const container = formContainer(requiredInputs.map(spec =>
                this._createInputRow(spec, currentSlideId, inputFields, initialValues, viewerInputs[spec.key])));

            const getInputs = () => {
                const result = {};
                for (const [key, el] of Object.entries(inputFields)) {
                    if (el.type === 'checkbox') {
                        result[key] = el.checked ? 'true' : 'false';
                    } else {
                        result[key] = el.value?.trim() ?? '';
                    }
                }
                return result;
            };

            const getAnnotBounds = () => {
                for (const el of Object.values(inputFields)) {
                    if (el.bounds) return el.bounds;
                }
                return null;
            };

            const rectInput = requiredInputs.find(i => i.type === 'rectangle');
            const captureAnnotation = rectInput ? async () => {
                const result = await onCapture();
                inputFields[rectInput.key].value = result.id;
                inputFields[rectInput.key].bounds = result.bounds;
                return result;
            } : null;

            return { container, getInputs, getAnnotBounds, captureAnnotation, ead };
        } catch (e) {
            log().error(e, "failed to build inputs form");
            return {
                container: formContainer(div({ class: 'text-xs text-error' }, `Error: ${e.message}`)),
                getInputs: () => ({}),
            };
        }
    }

    /**
     * Build the field for one EAD input and register it in inputFields.
     * Inputs filled automatically (wsi, rectangle) get a value holder and no row.
     * `cfg` is the input's resolved viewer config (EmpationAPI resolveInput):
     * a saved value in `initialValues` (Job History rerun) wins over `cfg.value`;
     * `cfg.prompt === false` sends the value without showing a field.
     */
    _createInputRow(spec, currentSlideId, inputFields, initialValues = {}, cfg = {}) {
        if (spec.type === 'wsi') {
            inputFields[spec.key] = { value: currentSlideId };
            return null;
        }
        if (spec.type === 'rectangle') {
            inputFields[spec.key] = { value: '' };
            return null;
        }

        const def = initialValues[spec.key] !== undefined ? initialValues[spec.key] : cfg.value;
        if (cfg.prompt === false && def !== undefined) {
            inputFields[spec.key] = { value: String(def) };
            return null;
        }
        const initial = def !== undefined ? { value: def } : {};
        let fieldEl;

        if (spec.type === 'bool') {
            fieldEl = input({ type: 'checkbox', class: 'checkbox checkbox-xs', checked: def === true || def === 'true' });
        } else if (spec.type === 'integer' || spec.type === 'float') {
            fieldEl = input({
                type: 'number',
                class: 'input input-xs input-bordered flex-1',
                step: cfg.step ?? (spec.type === 'float' ? 'any' : 1),
                ...(cfg.min !== undefined ? { min: cfg.min } : {}),
                ...(cfg.max !== undefined ? { max: cfg.max } : {}),
                ...initial,
            });
        } else if (spec.type === 'string' && Array.isArray(cfg.options)) {
            const opts = (def !== undefined && !cfg.options.some(o => o.value === String(def)))
                ? [...cfg.options, { value: String(def) }] : cfg.options;
            fieldEl = select({ class: 'select select-xs select-bordered flex-1' },
                opts.map(opt => option({ value: opt.value }, opt.label ?? opt.value)));
            // options must exist before the value can select one
            if (def !== undefined) fieldEl.value = String(def);
        } else if (spec.type === 'string') {
            const lengthLimit = cfg.maxLength !== undefined ? { maxlength: cfg.maxLength } : {};
            fieldEl = (cfg.multiline || cfg.kind === undefined)
                ? textarea({
                    class: 'textarea textarea-xs textarea-bordered flex-1 font-mono text-xs',
                    rows: 4,
                    placeholder: 'Enter text value…',
                    ...lengthLimit,
                    ...initial,
                })
                : input({ type: 'text', class: 'input input-xs input-bordered flex-1', ...lengthLimit, ...initial });
        } else {
            fieldEl = input({ type: 'text', class: 'input input-xs input-bordered flex-1', placeholder: `${spec.type} ID` });
        }

        inputFields[spec.key] = fieldEl;
        const description = cfg.description ?? spec.spec?.description;
        let infoEl = null;
        if (description) {
            infoEl = i({ class: 'ph-light ph-info opacity-60', 'aria-label': description });
            // the global tooltip floats above the window, so the window cannot clip it,
            // and it flips/clamps to stay in the viewport
            USER_INTERFACE.Tooltip?.bind?.(infoEl, {
                content: description, placement: 'right', trigger: 'hover', interactive: false, offset: 6,
            });
        }
        const labelEl = label({ class: 'text-xs font-medium flex-1 min-w-0 flex items-center gap-1' },
            span(cfg.label ?? `${spec.key} (${spec.type})`),
            infoEl,
        );

        // Free text gets the full width under its label; numbers, checkboxes and
        // selects sit in a fixed column on the right, followed by their unit.
        // (inline widths: the prebuilt Tailwind bundle lacks w-* sizes)
        const isFreeText = fieldEl.tagName === 'TEXTAREA' || (fieldEl.tagName === 'INPUT' && fieldEl.type === 'text');
        if (isFreeText) {
            fieldEl.classList.add('w-full');
            return div({ class: 'flex flex-col gap-1' }, labelEl, fieldEl);
        }
        fieldEl.classList.remove('flex-1');
        if (fieldEl.type !== 'checkbox') fieldEl.style.width = '7rem';
        return div({ class: 'flex items-center gap-2' },
            labelEl,
            div({ class: 'flex justify-end shrink-0', style: 'width: 7rem' }, fieldEl),
            span({ class: 'text-xs opacity-70 shrink-0', style: 'width: 1.5rem' }, cfg.unit ?? ''),
        );
    }

});