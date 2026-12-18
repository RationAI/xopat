/**
 * The input form: one control per value the app needs beyond the slide and the
 * selected region — parameters, classes, pixel maps, lists, further regions,
 * and the class of a region whose input is constrained to classes.
 *
 * The input model is the module's (`workbench.getInputPlan`); values live in
 * `plugin.inputs` (`app-inputs.mjs`). Labels are the EAD's own io keys and
 * descriptions — data, not UI strings — with the type named through i18n.
 *
 * Plain van.js like the rest of the window (see `run-setup.mjs`). Each control reads
 * its value inside its own binding, so typing re-renders that control only and
 * never the form around it (which would drop focus mid-word).
 */

const van = globalThis.van;
const { div, span, p, h3, select, option, input, button, i } = van.tags;

const NUMERIC = new Set(["integer", "float"]);
const PIXELMAPS = new Set(["continuous_pixelmap", "discrete_pixelmap", "nominal_pixelmap"]);
const CLASS_SUFFIX = "#class";

export function createInputFormSection(plugin) {
    const t = (key, args) => plugin.t(key, args);
    const inputs = plugin.inputs;

    return () => {
        void plugin.state.mode.val;
        const plan = inputs.plan();
        // A report with nothing to type is all selection — the report card
        // above the form says what it holds and how to fill it.
        if (!plan.needsForm) return div();

        const classSlots = [...plan.inputs, ...plan.regionInputs]
            .filter(input => input.classes?.length && plugin.workbench.getRegionClassOptions(input).length > 1);
        const formOnly = !plan.hasRegionInput;
        const report = plan.authored && plugin.state.mode.val === "report";
        const hint = plan.authored
            ? (report ? "input.hintReport" : "input.hintAuthored")
            : (formOnly ? "input.hintNoRegion" : "input.hint");

        return div({ class: "flex flex-col gap-2" },
            h3({ class: "font-semibold" }, t(report ? "input.titleReportTyped" : "input.title")),
            p({ class: "text-xs opacity-60" }, t(hint)),
            // Region classes first: they qualify the region the user selected.
            ...plan.regionInputs
                .filter(input => classSlots.includes(input))
                .map(input => field(plugin, input.key + CLASS_SUFFIX, titleOf(t, input, true), input.description,
                    () => regionClassControl(plugin, input))),
            ...plan.inputs.flatMap((input, index) => [
                // Authored outputs follow the inputs; mark where "what the
                // analysis needs" ends and "what you record" begins.
                // (Not for the report: everything in it is recorded.)
                !report && input.output && !plan.inputs[index - 1]?.output
                    ? h3({ class: "font-semibold text-xs mt-1" }, t("input.outputsTitle"))
                    : span(),
                field(plugin, input.key, titleOf(t, input), input.description,
                    () => control(plugin, input.node, [input.key], input),
                    classSlots.includes(input)
                        ? () => labelled(t("input.regionClass"), regionClassControl(plugin, input))
                        : undefined),
            ]),
            pending(plugin),
            // An app that takes no region has nothing on the canvas to start it
            // from; the form is where it runs. An authored step is always
            // submitted from here — there is no container run to start.
            formOnly || plan.authored ? runButton(plugin, plan.authored ? (report ? "input.saveReport" : "input.submitResult") : "input.run") : span(),
        );
    };
}

/** `my_threshold · float` — the EAD key, readable, with its type named. */
function titleOf(t, input, regionClass = false) {
    const name = String(input.key).replaceAll("_", " ");
    if (regionClass) return t("input.regionClassOf", { name });
    return `${name} · ${t(`input.type.${input.type}`)}`;
}

/** One labelled field with its description and (after Run) its error. */
function field(plugin, slot, title, description, render, extra) {
    const inputs = plugin.inputs;
    return div({ class: "flex flex-col gap-0.5" },
        span({ class: "text-xs font-medium" }, title),
        render(),
        extra ? extra() : span(),
        description ? p({ class: "text-xs opacity-60" }, description) : span(),
        () => {
            if (!inputs.state.showErrors.val) return span();
            const error = inputs.problems().get(slot);
            return error ? p({ class: "text-xs text-error" }, inputs.describe(error)) : span();
        },
    );
}

/**
 * The control for one value at `path`; recursive for lists.
 *
 * `spec` is the form slot (ModeInput). Never name it `input`: that shadows
 * van's `input` tag, and the text field below then throws — van keeps the
 * previous DOM on a throw, so the whole form silently rendered as nothing for
 * any app with a typed parameter.
 */
function control(plugin, node, path, spec) {
    const t = (key, args) => plugin.t(key, args);
    const inputs = plugin.inputs;
    const value = () => inputs.get(path);
    const setTo = (v) => inputs.set(path, v);

    if (node.type === "collection") return listControl(plugin, node, path, spec);

    if (node.type === "bool") {
        return () => select({
            class: "select select-bordered select-xs w-full",
            onchange: e => setTo(e.target.value),
        },
            option({ value: "", selected: value() === "" }, t("input.choose")),
            option({ value: "true", selected: value() === "true" || value() === true }, t("input.true")),
            option({ value: "false", selected: value() === "false" || value() === false }, t("input.false")));
    }

    if (NUMERIC.has(node.type) || node.type === "string") {
        // Built once and never re-rendered by its own value: the browser owns
        // the text while the user types.
        return input({
            type: "text",
            class: "input input-bordered input-xs w-full",
            inputmode: node.type === "integer" ? "numeric" : node.type === "float" ? "decimal" : "text",
            maxlength: node.type === "string" ? 200 : undefined,
            value: String(inputs.peek(path) ?? ""),
            oninput: e => setTo(e.target.value),
        });
    }

    if (node.type === "class") {
        return () => select({
            class: "select select-bordered select-xs w-full",
            onchange: e => setTo(e.target.value),
        },
            option({ value: "", selected: !value() }, t("input.choose")),
            ...plugin.workbench.getClassChoices()
                .filter(c => c.name)
                .map(c => option({ value: c.value, selected: value() === c.value }, c.name)));
    }

    if (node.type === "wsi") {
        return () => {
            const slides = plugin.state.slides.val.filter(s => !s.deleted);
            return select({
                class: "select select-bordered select-xs w-full",
                onchange: e => setTo(e.target.value),
            },
                option({ value: "", selected: !value() }, t("input.choose")),
                ...slides.map(s => option({ value: s.id, selected: value() === s.id }, s.local_id || s.id)));
        };
    }

    if (PIXELMAPS.has(node.type)) {
        return () => {
            const maps = mapChoices(plugin, node);
            if (!maps.length) return p({ class: "text-xs opacity-60" }, t("input.noMaps"));
            return select({
                class: "select select-bordered select-xs w-full",
                onchange: e => setTo(e.target.value),
            },
                option({ value: "", selected: !value() }, t("input.choose")),
                ...maps.map(map => option({ value: map.id, selected: value() === map.id },
                    plugin.workbench.getPixelmapName(map, maps))));
        };
    }

    // A further region: drawn for this input, the user's tool comes back after.
    return regionControl(plugin, spec ?? { key: path[0], type: node.type });
}

/** Pixel maps of this type on the slide the input refers to. */
function mapChoices(plugin, node) {
    const choices = plugin.inputs.state.choices.val;
    const slide = plugin.state.activeSlideId.val;
    return (choices.pixelmaps ?? []).filter(map => map.type === node.type
        && (!node.reference || !slide || String(map.reference_id ?? "") === String(slide)));
}

function listControl(plugin, node, path, spec) {
    const t = (key, args) => plugin.t(key, args);
    const inputs = plugin.inputs;
    // Re-render the rows only when the list grows or shrinks — a row's own
    // typing must not rebuild the list around it.
    const length = van.derive(() => {
        const list = inputs.get(path);
        return Array.isArray(list) ? list.length : 0;
    });
    return () => {
        void length.val;
        const current = inputs.peek(path);
        const list = Array.isArray(current) ? current : [];
        return div({ class: "flex flex-col gap-1 pl-2 border-l border-base-300" },
            ...list.map((_, index) => div({ class: "flex items-start gap-1" },
                div({ class: "flex-1 min-w-0" }, control(plugin, node.items, [...path, index], spec)),
                button({
                    type: "button",
                    class: "btn btn-ghost btn-xs btn-square",
                    title: t("input.removeItem"),
                    "aria-label": t("input.removeItem"),
                    onclick: () => inputs.set(path, (inputs.peek(path) ?? []).filter((__, j) => j !== index)),
                }, i({ class: "ph-light ph-x" })))),
            button({
                type: "button",
                class: "btn btn-ghost btn-xs self-start",
                onclick: () => inputs.set(path,
                    [...(inputs.peek(path) ?? []), node.items?.type === "collection" ? [] : ""]),
            }, i({ class: "ph-light ph-plus mr-1" }), t("input.addItem")),
        );
    };
}

function regionControl(plugin, input) {
    const t = (key, args) => plugin.t(key, args);
    const inputs = plugin.inputs;
    return () => {
        const id = inputs.get([input.key]);
        const drawing = inputs.state.drawingFor.val === input.key;
        const saving = inputs.isSaving(input.key);
        return div({ class: "flex items-center gap-2" },
            drawing
                ? button({ type: "button", class: "btn btn-xs btn-outline", onclick: () => inputs.cancelDrawing() },
                    span({ class: "loading loading-spinner loading-xs mr-1" }), t("input.drawCancel"))
                : button({ type: "button", class: "btn btn-xs btn-outline", onclick: () => inputs.drawRegion(input) },
                    i({ class: "ph-light ph-selection-plus mr-1" }),
                    t(id ? "input.redraw" : "input.draw", { type: t(`input.type.${input.type}`) })),
            saving
                ? span({ class: "text-xs opacity-60" }, span({ class: "loading loading-spinner loading-xs mr-1" }), t("input.saving"))
                : id
                    ? button({
                        type: "button", class: "btn btn-ghost btn-xs",
                        title: t("input.focusRegion"),
                        onclick: () => plugin.focusAnnotations([id]),
                    }, i({ class: "ph-light ph-crosshair mr-1" }), t("input.regionReady"))
                    : span(),
        );
    };
}

function regionClassControl(plugin, input) {
    const t = (key, args) => plugin.t(key, args);
    const inputs = plugin.inputs;
    const slot = [input.key + CLASS_SUFFIX];
    return () => select({
        class: "select select-bordered select-xs w-full",
        onchange: e => inputs.set(slot, e.target.value),
    },
        option({ value: "", selected: !inputs.get(slot) }, t("input.choose")),
        ...plugin.workbench.getRegionClassOptions(input)
            .map(c => option({ value: c.value, selected: inputs.get(slot) === c.value }, c.name)));
}

/** Before Run: a quiet list of what is still needed. After: nothing (fields say it). */
function pending(plugin) {
    const t = (key, args) => plugin.t(key, args);
    const inputs = plugin.inputs;
    return () => {
        void inputs.state.values.val;
        void inputs.state.choices.val;
        const problems = inputs.problems();
        if (!problems.size || inputs.state.showErrors.val) return span();
        const names = [...problems.keys()].map(slot => slot.replace(CLASS_SUFFIX, "").replaceAll("_", " "));
        return p({ class: "text-xs opacity-60" }, t("input.stillNeeded", { names: names.join(", ") }));
    };
}

function runButton(plugin, labelKey = "input.run") {
    const t = (key, args) => plugin.t(key, args);
    const authored = labelKey !== "input.run";
    return () => button({
        type: "button",
        class: "btn btn-sm btn-primary",
        disabled: plugin.state.busy.val || !!plugin.state.incompatibility.val,
        // A form-only app has no region; an authored step with a region input
        // takes the selected one, like any run from the canvas.
        onclick: () => plugin.runAnalysis(authored ? {} : { roiIds: [] }),
    }, plugin.state.busy.val
        ? span({ class: "loading loading-spinner loading-xs mr-1" })
        : i({ class: `ph-light ${authored ? "ph-floppy-disk" : "ph-play"} mr-1` }), t(labelKey));
}

function labelled(text, control) {
    return div({ class: "flex items-center gap-2" },
        span({ class: "text-xs opacity-60 shrink-0" }, text),
        div({ class: "flex-1 min-w-0" }, control));
}
