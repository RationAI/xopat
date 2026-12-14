const { div, span, button, input, select, option, pre, i } = globalThis.van.tags;

function _fmtTs(ts) {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')} ${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}`;
}

function _appLabel(entry) {
    return entry.appName || entry.appId?.slice(0, 8) || '?';
}

/** The typed job name, or the app name when none was given. */
function _displayName(entry) {
    return entry.name || _appLabel(entry);
}

const spinner = () => span({ class: 'loading loading-spinner loading-xs' });

class JobHistory {
    constructor({ plugin, overlay, onShow, onRerun, onFetchResults }) {
        this._plugin = plugin;
        this._overlay = overlay;
        this._onShow = onShow;
        this._onRerun = onRerun;
        this._onFetchResults = onFetchResults;
        this._modal = null;
        this._resultsCache = new Map();
        // Bumped on every history or overlay visibility change; the panel re-renders from it.
        this.revision = van.state(0);
        this.searchQuery = van.state('');
        this.appFilter = van.state('');
        // jobId -> message, kept outside the cards so it survives a re-render
        this.entryErrors = van.state({});
    }

    /**
     * The most recently run apps, newest first, one per app, each with its newest job.
     * Entries without an appId and apps in hiddenAppIds are left out.
     */
    static recentApps(history, { limit = 5, hiddenAppIds = [] } = {}) {
        const hidden = new Set(hiddenAppIds.map(String));
        const seen = new Set();
        const result = [];
        for (const entry of [...history].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))) {
            const appId = entry.appId;
            if (!appId || seen.has(appId) || hidden.has(String(appId))) continue;
            seen.add(appId);
            result.push({ appId, appName: _appLabel(entry), entry });
            if (result.length >= limit) break;
        }
        return result;
    }

    getHistory() {
        try {
            const raw = this._plugin.getOption('jobHistory');
            if (!raw) return [];
            if (Array.isArray(raw)) return raw;
            return JSON.parse(raw);
        } catch (_) {
            return [];
        }
    }

    recordJob(entry) {
        const history = this.getHistory();
        history.unshift(entry);
        if (history.length > 50) history.splice(50);
        this._saveHistory(history);
    }

    updateJob(jobId, patch) {
        const history = this.getHistory();
        const idx = history.findIndex(e => e.jobId === jobId);
        if (idx !== -1) {
            history[idx] = { ...history[idx], ...patch };
            this._saveHistory(history);
        }
    }

    deleteJob(jobId) {
        this._saveHistory(this.getHistory().filter(e => e.jobId !== jobId));
    }

    clearHistory() {
        this._saveHistory([]);
    }

    _saveHistory(history) {
        this._plugin.setOption('jobHistory', JSON.stringify(history));
        this.refresh();
    }

    refresh() {
        this.revision.val++;
    }

    getAppOptions(history) {
        const names = new Set(history.map(_appLabel));
        return [...names].sort((a, b) => a.localeCompare(b));
    }

    getFilteredHistory(history) {
        const query = this.searchQuery.val.trim().toLowerCase();
        const appFilter = this.appFilter.val;
        return history.filter(entry => {
            if (query && !_displayName(entry).toLowerCase().includes(query)) return false;
            if (appFilter && _appLabel(entry) !== appFilter) return false;
            return true;
        });
    }

    isJobVisible(jobId) {
        const storeEntry = this._overlay._jobStore?.get(jobId);
        return storeEntry ? storeEntry.visible !== false : false;
    }

    isJobLoaded(jobId) {
        return !!this._overlay._jobStore?.get(jobId);
    }

    setJobVisible(jobId, visible) {
        this._overlay.setJobVisible(jobId, visible);
        this.refresh();
    }

    showEntryError(jobId, message) {
        this.entryErrors.val = { ...this.entryErrors.val, [jobId]: message };
        setTimeout(() => {
            if (this.entryErrors.val[jobId] !== message) return;
            const { [jobId]: _, ...rest } = this.entryErrors.val;
            this.entryErrors.val = rest;
        }, 4000);
    }

    showModal() {
        const { FloatingWindow } = globalThis.UI;
        if (this._modal) {
            this._modal.focus();
            return;
        }
        this.searchQuery.val = '';
        this.appFilter.val = '';
        this._resultsCache = new Map();
        const width = 480, height = 500;
        this._modal = new FloatingWindow({
            id: 'analyze-dev-job-history',
            title: 'Job History',
            width,
            height,
            startLeft: Math.round((window.innerWidth - width) / 2),
            startTop: Math.round((window.innerHeight - height) / 2),
            onClose: () => { this._modal = null; },
        });
        this._modal.attachTo(document.body);
        this._modal.setBody(new JobHistoryPanel({ history: this }));
        this._modal.focus();
    }
}

/**
 * Body of the job history window: header with count, search/app filter, and the card list.
 * The search input is rendered once so typing does not lose focus; only the count, the app
 * options and the list are reactive.
 */
class JobHistoryPanel extends UI.BaseComponent {
    constructor(options = undefined, ...children) {
        options = super(options, ...children).options;
        this.history = options.history;
        this.classMap.base = 'flex flex-col h-full overflow-hidden';
        this.refreshClassState();
    }

    create() {
        const history = this.history;
        const entries = () => {
            history.revision.val;
            return history.getHistory();
        };

        return div({ ...this.commonProperties },
            div({ class: 'flex items-center justify-between px-3 py-2 border-b border-base-300 flex-shrink-0' },
                () => span({ class: 'text-xs opacity-60' }, this._countLabel(entries())),
                () => entries().length
                    ? button({ type: 'button', class: 'btn btn-xs btn-ghost', onclick: () => history.clearHistory() }, 'Clear all')
                    : span(),
            ),
            () => entries().length ? this._renderFilterBar() : span({ class: 'hidden' }),
            () => this._renderList(entries()),
        );
    }

    _countLabel(all) {
        const history = this.history;
        const total = all.length;
        if (!total) return 'No jobs run yet.';
        if (history.searchQuery.val || history.appFilter.val) {
            return `${history.getFilteredHistory(all).length} of ${total} job${total === 1 ? '' : 's'}`;
        }
        return `${total} job${total === 1 ? '' : 's'} run`;
    }

    _renderFilterBar() {
        const history = this.history;
        const appOptions = history.getAppOptions(history.getHistory());
        if (history.appFilter.rawVal && !appOptions.includes(history.appFilter.rawVal)) {
            history.appFilter.val = '';
        }
        const appSelect = select({
                class: 'select select-xs w-24',
                onchange: e => { history.appFilter.val = e.target.value; },
            },
            option({ value: '' }, 'All apps'),
            ...appOptions.map(name => option({ value: name }, name)),
        );
        appSelect.value = history.appFilter.rawVal;

        return div({ class: 'flex items-center gap-2 px-3 py-2 border-b border-base-300 flex-shrink-0' },
            input({
                type: 'text',
                class: 'input input-xs w-32',
                placeholder: 'Search by job name...',
                value: history.searchQuery.rawVal,
                oninput: e => { history.searchQuery.val = e.target.value; },
            }),
            appSelect,
        );
    }

    _renderList(all) {
        if (!all.length) {
            return div({ class: 'flex-1 flex items-center justify-center text-sm opacity-50' }, 'No jobs run yet.');
        }
        const filtered = this.history.getFilteredHistory(all);
        return div({ class: 'flex-1 overflow-auto p-2' },
            filtered.length
                ? filtered.map(entry => new JobHistoryCard({ history: this.history, entry }).create())
                : div({ class: 'flex items-center justify-center text-sm opacity-50 py-4' }, 'No jobs match your search/filter.'),
        );
    }
}

/**
 * One history entry: a single row with status, name, time and the actions, plus the
 * inline results panel. The eye is hidden for jobs known to have no annotations.
 */
class JobHistoryCard extends UI.BaseComponent {
    constructor(options = undefined, ...children) {
        options = super(options, ...children).options;
        this.history = options.history;
        this.entry = options.entry;
        this.resultsOpen = van.state(false);
        this.confirmDelete = van.state(false);
        this.busy = van.state('');
        const visible = this.history.isJobVisible(this.entry.jobId);
        this.classMap.base = 'p-2 rounded-box bg-base-200 mb-1';
        this.classMap.ring = visible ? 'ring ring-primary ring-offset-1' : '';
        this.refreshClassState();
    }

    create() {
        const { entry, history } = this;
        const completed = entry.status === 'COMPLETED';
        const name = _displayName(entry);
        const app = _appLabel(entry);
        return div({ ...this.commonProperties },
            div({ class: 'flex items-center gap-1 text-xs' },
                span({
                    class: 'w-2 h-2 rounded-full flex-shrink-0 ' + (completed ? 'bg-success' : 'bg-error'),
                    title: completed ? 'Completed' : (entry.errorMessage ? `Failed: ${entry.errorMessage}` : 'Failed'),
                }),
                span({ class: 'font-medium truncate min-w-0', title: name }, name),
                entry.rerunOf ? span({ class: 'badge badge-xs badge-outline opacity-60 flex-shrink-0' }, 'rerun') : null,
                name !== app ? span({ class: 'opacity-50 truncate min-w-0' }, `· ${app}`) : null,
                span({ class: 'ml-auto opacity-50 whitespace-nowrap flex-shrink-0' }, _fmtTs(entry.timestamp)),
                div({ class: 'flex items-center flex-shrink-0' },
                    entry.hasAnnotations === false ? null : this._renderToggleButton(),
                    this._renderActionButton('rerun', 'ph-arrow-clockwise', 'Rerun', () => this._rerun()),
                    completed
                        ? this._renderActionButton('results', 'ph-list-bullets', 'Results', () => this._toggleResults())
                        : null,
                    this._renderDeleteButton(),
                ),
            ),
            !completed && entry.errorMessage
                ? div({ class: 'text-xs text-error mt-1 break-words' }, entry.errorMessage)
                : null,
            () => this.resultsOpen.val
                ? this._renderResults(history._resultsCache.get(entry.jobId) || [])
                : span({ class: 'hidden' }),
            () => {
                const message = history.entryErrors.val[entry.jobId];
                return message ? div({ class: 'text-xs text-error mt-1' }, message) : span({ class: 'hidden' });
            },
        );
    }

    _renderToggleButton() {
        const visible = this.history.isJobVisible(this.entry.jobId);
        return button({
            type: 'button',
            class: 'btn btn-xs btn-square ' + (visible ? 'btn-primary' : 'btn-ghost'),
            title: visible ? 'Hide annotations' : 'Show annotations',
            disabled: () => this.busy.val === 'toggle',
            onclick: () => this._toggleVisibility(visible),
        }, () => this.busy.val === 'toggle'
            ? spinner()
            : i({ class: `ph-light ${visible ? 'ph-eye' : 'ph-eye-slash'}` }));
    }

    _renderActionButton(key, icon, title, onclick) {
        return button({
            type: 'button',
            class: 'btn btn-xs btn-square btn-ghost',
            title,
            disabled: () => this.busy.val === key,
            onclick,
        }, () => this.busy.val === key ? spinner() : i({ class: `ph-light ${icon}` }));
    }

    /** Two-step delete: the first click arms the button for 3 s, the second one deletes. */
    _renderDeleteButton() {
        return button({
            type: 'button',
            class: () => this.confirmDelete.val
                ? 'btn btn-xs btn-error'
                : 'btn btn-xs btn-square btn-ghost text-error',
            title: () => this.confirmDelete.val ? 'Click again to delete' : 'Delete from history',
            onclick: () => {
                if (this.confirmDelete.val) {
                    this.history.deleteJob(this.entry.jobId);
                    return;
                }
                this.confirmDelete.val = true;
                setTimeout(() => { this.confirmDelete.val = false; }, 3000);
            },
        }, () => this.confirmDelete.val ? span('Delete?') : i({ class: 'ph-light ph-trash' }));
    }

    async _toggleVisibility(visible) {
        const { entry, history } = this;
        if (visible || history.isJobLoaded(entry.jobId)) {
            history.setJobVisible(entry.jobId, !visible);
            return;
        }
        this.busy.val = 'toggle';
        try {
            const hasAnnotations = await history._onShow(entry);
            // Learned on first show for entries recorded before `hasAnnotations` existed.
            if (hasAnnotations === false) history.updateJob(entry.jobId, { hasAnnotations });
            else history.refresh();
        } catch (e) {
            console.error('[job-history] show failed', e);
            history.showEntryError(entry.jobId, e?.message || 'Failed to load annotations');
        } finally {
            this.busy.val = '';
        }
    }

    async _rerun() {
        const { entry, history } = this;
        this.busy.val = 'rerun';
        try {
            await history._onRerun(entry);
            history.refresh();
        } catch (e) {
            if (e?.message !== 'cancelled') {
                console.error('[job-history] rerun failed', e);
                history.showEntryError(entry.jobId, e?.message || 'Rerun failed');
            }
        } finally {
            this.busy.val = '';
        }
    }

    async _toggleResults() {
        const { entry, history } = this;
        if (history._resultsCache.has(entry.jobId)) {
            this.resultsOpen.val = !this.resultsOpen.val;
            return;
        }
        this.busy.val = 'results';
        try {
            history._resultsCache.set(entry.jobId, await history._onFetchResults(entry));
            this.resultsOpen.val = true;
        } catch (e) {
            console.error('[job-history] fetch results failed', e);
            history.showEntryError(entry.jobId, e?.message || 'Failed to fetch results');
        } finally {
            this.busy.val = '';
        }
    }

    _renderResults(valueOutputs) {
        if (!valueOutputs.length) {
            return div({ class: 'mt-1 text-xs opacity-50 py-1' }, 'No output values for this job.');
        }
        return div({ class: 'mt-1' }, valueOutputs.map(output => renderOutputValues(output, 'text-xs')));
    }
}

/** A value with at most 3 decimals and no trailing zeroes (123, 0.5, 12.346); non-numbers as they are. */
function formatOutputValue(value) {
    const n = typeof value === 'number' ? value : Number(value);
    if (value === null || value === '' || typeof value === 'boolean' || !Number.isFinite(n)) return String(value);
    // + 0 turns a -0 left by rounding (e.g. -0.0004) into 0
    const rounded = Math.round(n * 1000) / 1000 + 0;
    return rounded.toLocaleString('en-US', { maximumFractionDigits: 3, useGrouping: false });
}

/**
 * One output collection: its label from the viewer config (else the EAD key) and its values.
 * A single value is shown alone; several keep their position in the collection.
 */
function renderOutputValues({ key, label, items }, headingSize = 'text-sm') {
    const lines = items.length === 1
        ? [formatOutputValue(items[0].value)]
        : items.map((item, idx) => `${idx}: ${formatOutputValue(item.value)}`);
    return div({ class: 'mb-2' },
        div({ class: `${headingSize} font-medium mb-1` }, label || key),
        pre({ class: 'text-xs font-mono opacity-80 whitespace-pre-wrap' }, lines.join('\n')),
    );
}

window.JobHistory = JobHistory;
window.renderJobOutputValues = renderOutputValues;
