/**
 * The input form's state: what the user typed, what they can pick from, and
 * whether a run may start.
 *
 * The model (which inputs exist, how a value is read, what is still missing) is
 * the module's (`workbench.getInputPlan` / `inputProblems`); this only holds the
 * values and decides when to show what is wrong. Missing inputs are listed
 * quietly until the user presses Run, and only then marked as errors — marking
 * an empty form red the moment it opens tells the user nothing they did wrong.
 *
 * Kept out of the plugin class: it is one concern with its own state, and the
 * plugin already wires a dozen.
 */

const van = globalThis.van;

/** Refresh the pixel-map candidates at most this often while jobs move. */
const CHOICES_REFRESH_MS = 5000;

export class AppInputs {
    constructor(plugin) {
        this.plugin = plugin;
        this.workbench = plugin.workbench;
        this.state = {
            /** io key (and `<key>#class`) → raw form value. */
            values: van.state({}),
            /** `{slides, pixelmaps}` the pickers offer. */
            choices: van.state({ slides: [], pixelmaps: [] }),
            /** Marked only after the user asked to run. */
            showErrors: van.state(false),
            /** The form input a region is being drawn for, if any. */
            drawingFor: van.state(""),
            /** Bumped when the plan changes (mode switch, EAD read). */
            planRevision: van.state(0),
        };
        /** incrementId → form slot waiting for that region's server id. */
        this._pendingRegions = new Map();
        this._choicesAt = 0;
        this._drawAbort = undefined;
    }

    t(key, args) { return this.plugin.t(key, args); }

    /** What the form asks for in the active mode. */
    plan() {
        void this.state.planRevision.val;
        return this.workbench.getInputPlan?.() ?? { inputs: [], regionInputs: [], needsForm: false, hasRegionInput: true };
    }

    /** Every slot not ready: slot → InputValueError. */
    problems() {
        const plan = this.plan();
        if (!plan.needsForm) return new Map();
        return this.workbench.inputProblems(this.state.values.val, this.state.choices.val);
    }

    /** A problem as a sentence. */
    describe(error) {
        return this.workbench.describeInputProblem?.(error) ?? "";
    }

    // ── lifecycle ───────────────────────────────────────────────────────────

    /** Mode or app changed: start from empty values. */
    reset() {
        this.cancelDrawing();
        this._pendingRegions.clear();
        this.state.planRevision.val = this.state.planRevision.val + 1;
        this.state.showErrors.val = false;
        this.state.values.val = this.workbench.emptyInputValues?.(this.state.choices.val) ?? {};
        void this.refreshChoices(true);
    }

    /**
     * Another slide: regions belong to the old one and are dropped, typed
     * parameters are kept (the user meant them for the analysis, not the slide),
     * and pixel-map choices are re-read for the new slide.
     */
    onSlideChanged() {
        this.cancelDrawing();
        this._pendingRegions.clear();
        const plan = this.plan();
        const next = { ...this.state.values.val };
        for (const input of plan.inputs) {
            if (input.source === "region" || input.source === "pixelmap") next[input.key] = "";
        }
        this.state.values.val = next;
        this.state.showErrors.val = false;
        void this.refreshChoices(true);
    }

    /** Re-read what the pickers offer; cheap no-op when the plan has no picker that needs it. */
    async refreshChoices(force = false) {
        const plan = this.plan();
        const needsMaps = plan.inputs.some(i => i.source === "pixelmap"
            || (i.source === "collection" && /pixelmap$/.test(i.type)));
        const needsSlides = plan.inputs.some(i => i.type === "wsi");
        if (!needsMaps && !needsSlides) return;
        const now = Date.now();
        if (!force && now - this._choicesAt < CHOICES_REFRESH_MS) return;
        this._choicesAt = now;
        try {
            const choices = await this.workbench.getInputChoices();
            this.state.choices.val = choices;
            this.state.values.val = this.workbench.refreshInputValues(this.state.values.val, choices);
        } catch (e) {
            console.warn("empaia-app-ui: input choices could not be read", e);
        }
    }

    // ── values ──────────────────────────────────────────────────────────────

    /** Set one value. `path` is `[key, index, index, …]` for list items. */
    set(path, value) {
        const values = { ...this.state.values.val };
        const [key, ...rest] = path;
        values[key] = rest.length ? setIn(values[key], rest, value) : value;
        this.state.values.val = values;
    }

    /** Read a value — inside a van binding this subscribes to every value change. */
    get(path) {
        return pick(this.state.values.val, path);
    }

    /** Read a value WITHOUT subscribing: for controls the browser owns while typing. */
    peek(path) {
        return pick(this.state.values.rawVal, path);
    }

    // ── regions drawn for a form input ──────────────────────────────────────

    /** Draw one region for a `region` input; the user's tool comes back afterwards. */
    drawRegion(input) {
        this.cancelDrawing();
        // The panel is a fullscreen menu over the slide; drawing needs the slide.
        globalThis.UI?.Services?.FullscreenMenus?.close?.();
        this.state.drawingFor.val = input.key;
        this._drawAbort = new AbortController();
        const drawing = this.workbench.activateRoiTool(input.type, { once: true, signal: this._drawAbort.signal });
        if (!drawing) {
            this.state.drawingFor.val = "";
            return;
        }
        drawing.then(id => {
            // Null: the user switched tools or cancelled. Nothing was drawn for us.
            if (id === null || id === undefined) this.state.drawingFor.val = "";
        }).catch(e => {
            this.state.drawingFor.val = "";
            console.warn("empaia-app-ui: drawing an input region failed", e);
        });
    }

    cancelDrawing() {
        this._drawAbort?.abort();
        this._drawAbort = undefined;
        this.state.drawingFor.val = "";
    }

    /**
     * A region was just drawn. If it was drawn FOR a form input, claim it: it
     * waits for its server id and fills that slot, and must not also start a
     * quick run or join the batch. Returns whether it was claimed.
     */
    claimDrawn(incrementId) {
        const key = this.state.drawingFor.val;
        if (!key || !incrementId) return false;
        this._pendingRegions.set(String(incrementId), key);
        this.state.drawingFor.val = "";
        this._drawAbort = undefined;
        this.set([key], "");
        return true;
    }

    /** A region got its server id; fill the slot it was drawn for. */
    onLinked(incrementId, empaiaId) {
        const key = this._pendingRegions.get(String(incrementId));
        if (!key || !empaiaId) return false;
        this._pendingRegions.delete(String(incrementId));
        this.set([key], String(empaiaId));
        return true;
    }

    /** Is a region for this slot drawn but not stored yet? */
    isSaving(key) {
        void this.state.values.val;
        return [...this._pendingRegions.values()].includes(key);
    }

    // ── run gate ────────────────────────────────────────────────────────────

    /**
     * The values to run with, or undefined when the form is not ready — in
     * which case the problems are now marked and the user is told where.
     */
    valuesForRun() {
        // Values even without a form: a region class with a single option is
        // filled in silently and still has to reach the writer.
        const problems = this.problems();
        if (!problems.size) return this.state.values.val;
        this.state.showErrors.val = true;
        this.plugin.openPanel?.();
        Dialogs.show(this.t("input.missingToast", { count: problems.size }), 6000, Dialogs.MSG_WARN);
        return undefined;
    }

    /** Whether a run right after drawing a region can start without asking anything. */
    canRunWithoutForm() {
        const plan = this.plan();
        return !plan.needsForm || !this.problems().size;
    }
}

function pick(values, path) {
    let value = values?.[path[0]];
    for (const index of path.slice(1)) value = Array.isArray(value) ? value[index] : undefined;
    return value;
}

/** Immutable set inside nested arrays. */
function setIn(list, path, value) {
    const copy = Array.isArray(list) ? [...list] : [];
    const [index, ...rest] = path;
    copy[index] = rest.length ? setIn(copy[index], rest, value) : value;
    return copy;
}
