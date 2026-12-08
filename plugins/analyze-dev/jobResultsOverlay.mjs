const COLOR_PALETTE = ['#e11d48', '#2563eb', '#16a34a', '#d97706', '#7c3aed', '#0891b2'];

// Client logging channel (src/LOGGING.md), resolved lazily.
let _log = null;
const log = () => (_log ??= APPLICATION_CONTEXT.log("plugin.analyze-dev:job-overlay"));

/**
 * The WebGL annotation engine (`annotations`; `annotations-gl` before the engine
 * rename), when it is the deployment's engine.
 */
const annotationsEngine = () => ['annotations', 'annotations-gl']
    .map(id => window.singletonModule?.(id))
    .find(m => m && typeof m.layerFor === 'function' && m.active !== false);

/**
 * Job results on the slide. Each output of a job is loaded into the viewer's
 * annotation layer as one *group* with a class of its own colour: loaded data,
 * not an edit — no undo step, no unsaved mark, never sent to a persistence sink —
 * shown, hidden and dropped as one.
 */
class JobResultsOverlay {
    constructor() {
        this._jobStore = new Map(); // jobId → { outputs: [{group, presetId}], viewerId, visible }
        this._colorIndex = 0;
    }

    _layer(viewerId) {
        const gl = annotationsEngine();
        const viewer = VIEWER_MANAGER.viewers.find(v => v && String(v.uniqueId) === String(viewerId));
        return { gl, viewer, layer: gl && viewer ? gl.layerFor(viewer) : undefined };
    }

    /**
     * Render a job's output annotations, one group and one coloured class per output.
     * @param {string} jobId
     * @param {Array<{key: string, model: {objects: Array, presets?: Array}}>} groups output key and its decoded model
     * @param {string} viewerId
     */
    async addJobResults(jobId, groups, viewerId) {
        const nonEmpty = (groups || []).filter(g => g?.model?.objects?.length);
        if (!nonEmpty.length) {
            return;
        }

        // Clear any existing results for this job before loading new ones.
        if (this._jobStore.has(jobId)) {
            await this.clearJob(jobId);
        }

        const { gl, viewer, layer } = this._layer(viewerId);
        if (!gl) {
            log().warn("annotations engine not available");
            return;
        }
        if (!viewer || !layer) {
            log().warn({ viewerId }, "viewer or its annotation layer not found");
            return;
        }

        const shortId = String(jobId).slice(0, 8);
        const entry = { outputs: [], viewerId: String(viewerId), visible: true };
        // Registered before anything is loaded so clearJob can remove a partially added job.
        this._jobStore.set(jobId, entry);

        for (const { key, model } of nonEmpty) {
            const color = COLOR_PALETTE[this._colorIndex++ % COLOR_PALETTE.length];
            const presetId = `job-${jobId}-${key}`;
            const group = `job:${jobId}:${key}`;
            try {
                gl.presets.upsert({
                    presetID: presetId, color, factoryID: 'polygon',
                    meta: { category: { name: 'Category', value: `${key} (job ${shortId})` } },
                });
                entry.outputs.push({ group, presetId });
                layer.load(model.objects.map(o => ({ ...o, presetId })), { group });
            } catch (e) {
                log().error({ jobId, key, err: e }, "failed to add job results for output");
            }
        }
    }

    setJobVisible(jobId, visible) {
        const entry = this._jobStore.get(jobId);
        if (!entry) return;
        const { layer } = this._layer(entry.viewerId);
        if (!layer) return;
        // Also applies to annotations loaded into the group later.
        for (const { group } of entry.outputs) layer.setGroupVisible(group, !!visible);
        entry.visible = visible;
    }

    async clearJob(jobId) {
        const entry = this._jobStore.get(jobId);
        if (!entry) return;
        const { gl, layer } = this._layer(entry.viewerId);
        for (const { group, presetId } of entry.outputs) {
            try {
                layer?.evict({ group });
            } catch (e) {
                log().warn({ group, err: e }, "failed to drop job results");
            }
            try {
                // Added with upsert (no destination saw it), so taken back the same way.
                if (gl && !gl.presetInUse?.(presetId)) gl.presets.remove(presetId, { bookkeeping: true });
            } catch (e) {
                log().warn({ presetId, err: e }, "failed to remove preset");
            }
        }
        this._jobStore.delete(jobId);
    }

    async destroy(viewerId) {
        const toRemove = [...this._jobStore.keys()]
            .filter(id => String(this._jobStore.get(id).viewerId) === String(viewerId));
        await Promise.all(toRemove.map(id => this.clearJob(id)));
    }
}

window.JobResultsOverlay = JobResultsOverlay;
