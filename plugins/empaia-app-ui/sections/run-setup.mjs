import { createRoiSection } from "./roi.mjs";
import { createBatchSection, createSelectionSection } from "./batch.mjs";
import { createInputFormSection } from "./input-form.mjs";

const van = globalThis.van;
const { div, span, p, button, i } = van.tags;

/**
 * The "New analysis" tab of the analyses window: everything needed to start a
 * run — which slide, which step, the step's inputs, regions, the canvas
 * selection and the staged batch.
 *
 * This used to be a fullscreen plugin menu. Setting up a run is done while
 * looking at the slide (drawing regions, selecting them), so a menu that covers
 * the slide was the wrong surface; it also duplicated what the window showed.
 *
 * Built once: every section follows the mode and the plan on its own. Re-
 * creating them on a mode or plan change is what made a save flash the panel.
 * Plain van.js like the rest of the window.
 */
export function createRunSetup(plugin) {
    const s = plugin.state;
    return () => s.status.val !== "ready" ? div() : div({ class: "flex flex-col gap-4 p-2 text-sm" },
        slidesSection(plugin),
        modeSection(plugin),
        createInputFormSection(plugin),
        createRoiSection(plugin),
        createSelectionSection(plugin),
        createBatchSection(plugin),
    );
}

/**
 * Switching slides. The window's context line already names the open slide, so
 * with a single slide there is nothing to show here.
 */
function slidesSection(plugin) {
    const t = (key, args) => plugin.t(key, args);
    const s = plugin.state;

    return () => {
        const slides = s.slides.val.filter(slide => !slide.deleted);
        if (!slides.length) return p({ class: "text-xs opacity-60" }, t("slides.empty"));
        if (slides.length === 1) return div();
        return div({ class: "flex flex-col gap-0.5" },
            span({ class: "text-xs opacity-60" }, t("slides.title")),
            div({ class: "flex flex-col gap-0.5 max-h-40 overflow-y-auto" },
                ...slides.map((slide, index) => slideRow(plugin, slide, index))),
        );
    };
}

/** The name a slide is shown under: its local id, else its position. The UUID is the tooltip. */
function slideLabel(plugin, slide, index) {
    return slide.local_id || plugin.t("slides.nth", { n: index + 1 });
}

function slideRow(plugin, slide, index) {
    const t = (key, args) => plugin.t(key, args);
    const s = plugin.state;
    const tags = [slide.stain?.name, slide.tissue?.name, slide.block].filter(Boolean).join(" · ");
    const active = s.activeSlideId.val === slide.id;

    return button({
        type: "button",
        class: "flex items-center gap-2 w-full rounded px-2 py-1 text-left border-l-2 "
            + (active ? "bg-base-200 border-primary" : "border-transparent hover:bg-base-200"),
        disabled: s.busy.val ? "disabled" : undefined,
        title: slide.id,
        "aria-current": active ? "true" : undefined,
        onclick: () => { if (!active) plugin.openSlide(slide.id); },
    },
        i({ class: `ph-light ${active ? "ph-eye text-primary" : "ph-image opacity-60"}` }),
        span({ class: "flex-1 min-w-0 flex flex-col leading-tight" },
            span({ class: "truncate text-xs font-medium" }, slideLabel(plugin, slide, index)),
            tags ? span({ class: "truncate text-[11px] opacity-60" }, tags) : span()),
        active ? span({ class: "badge badge-xs badge-primary" }, t("slides.open")) : span(),
    );
}

const MODE_ICONS = {
    standalone: "ph-play",
    preprocessing: "ph-gear-six",
    postprocessing: "ph-arrow-elbow-down-right",
    report: "ph-file-text",
};

function modeSection(plugin) {
    const t = (key, args) => plugin.t(key, args);
    const s = plugin.state;

    return div({ class: "flex flex-col gap-1" },
        // The active mode is always stated, even when there is only one. Hiding
        // it is what left an app with a single, unrunnable mode (TA12) looking
        // like a broken panel: a "Draw region" button that did nothing, and no
        // indication of what step the viewer thought it was on.
        () => {
            const modes = s.modes.val;
            if (!modes.length) return div();
            if (modes.length === 1) {
                return div({ class: "flex items-center gap-2" },
                    span({ class: "opacity-60" }, t("mode.label")),
                    span({ class: "badge badge-ghost badge-sm" }, t(`mode.${modes[0]}`)));
            }
            // Steps as tabs, not a dropdown: there are two or three, and which
            // one is active decides everything below — it should be visible
            // without opening anything.
            return div({ class: "join w-full", role: "tablist", "aria-label": t("mode.label") },
                ...modes.map(mode => {
                    const active = mode === s.mode.val;
                    return button({
                        type: "button",
                        role: "tab",
                        "aria-selected": active ? "true" : "false",
                        class: `btn btn-sm join-item flex-1 normal-case ${active ? "btn-primary" : "btn-ghost bg-base-200"}`,
                        onclick: () => { if (!active) plugin.setMode(mode); },
                    }, i({ class: `ph-light ${MODE_ICONS[mode] ?? "ph-circle"} mr-1` }), t(`mode.${mode}`));
                }));
        },
        // What this step will be built on. A postprocessing run consumes a
        // preprocessing job's outputs, and *which* one is decided by what the
        // user is looking at — so name it, and offer the switch where the choice
        // actually lives.
        () => {
            void s.mode.val;
            void s.jobs.val;
            void s.visibilityRevision.val;
            const source = plugin.sourceJob();
            // No result to build on yet. Silence here is what left the panel
            // showing an empty analyses list and a refusal with no connection
            // between them — name the step being waited on, and where to watch it.
            if (!source) return waitingOnSource(plugin);
            return div({ class: "flex items-center gap-2 text-xs" },
                i({ class: "ph-light ph-arrow-elbow-down-right opacity-60" }),
                span({ class: "opacity-60" }, t("mode.builtOn")),
                span({ class: "font-mono", title: source.id }, String(source.id).slice(0, 8)),
                plugin.sourceJobCount() > 1
                    ? button({
                        type: "button",
                        class: "btn btn-ghost btn-xs",
                        title: t("mode.builtOnPick"),
                        onclick: () => plugin.showJobsWindow(undefined, undefined, "analyses"),
                    }, t("mode.builtOnChange"))
                    : span(),
            );
        },

        () => {
            const report = s.incompatibility.val;
            if (!report) return div();
            // The same sentences the run buttons refuse with — one source, so the
            // banner can never promise something a button then denies.
            return div({ class: "alert alert-warning py-2 flex-col items-start gap-0.5" },
                span({ class: "font-semibold text-xs" }, t("mode.incompatibleTitle")),
                ...report.reasons.map(reason => span({ class: "text-xs" }, reason)),
            );
        },
    );
}

/**
 * The step this one is waiting on, when no result of it exists yet.
 *
 * The counterpart of the "Built on analysis" row: same place, same shape, for the
 * state *before* there is anything to name. Without it the panel said nothing at
 * all — and "No analyses for this slide yet" three sections down reads as an
 * unremarkable fact rather than the reason the run button refuses.
 */
function waitingOnSource(plugin) {
    const t = (key, args) => plugin.t(key, args);
    const waiting = plugin.sourceModeWaiting();
    if (!waiting) return div();

    const status = waiting.job?.status;
    return div({ class: "flex items-center gap-2 text-xs" },
        i({ class: "ph-light ph-hourglass-medium opacity-60" }),
        span({ class: "opacity-60 flex-1" },
            t("mode.waitingFor", { mode: t(`mode.${waiting.mode}`) })),
        status
            ? span({ class: "badge badge-ghost badge-xs" }, t(`jobs.status.${status}`))
            : span(),
        button({
            type: "button",
            class: "btn btn-ghost btn-xs",
            onclick: () => plugin.showJobsWindow(undefined, undefined, "analyses"),
        }, t("jobs.showAnalyses")),
    );
}
