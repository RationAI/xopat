import { jobTime, relativeTime } from "./job-status.mjs";

const van = globalThis.van;
const { div, span, button, i, textarea, input, select, option } = van.tags;

const NUMERIC = new Set(["integer", "float"]);
/** Workbench string primitives — same bound as the input form (`MAX_STRING_LENGTH`). */
const MAX_TEXT = 200;

/**
 * The examination report — the analyses window's Report tab, and the one place
 * the report is read AND written.
 *
 * EMPAIA's report is a job, but not an analysis: it is never run, stays in
 * ASSEMBLY until the examination closes, and holds results the pathologist
 * CHOSE from finished runs plus, for some apps, values they type. Shown as a run
 * row it read as a stuck, empty analysis; split between this window (choosing)
 * and the plugin panel (typing) it was two places for one document.
 *
 * Structure matters here: the window re-renders on every poll, and a text area
 * rebuilt by a poll loses what is being typed (and visibly flashes on save). So
 * the parts are separate bindings — the header and the selected-results list
 * follow the report; the entries editor is built once per set of typed keys and
 * only its button and status line react afterwards.
 *
 * Renders nothing for an app without a report.
 *
 * @param plugin the app-ui plugin
 * @param opts.onLocate (jobId) => void — bring a run into view in the list
 */
export function createReportCard(plugin, opts = {}) {
    const t = (key, args) => plugin.t(key, args);
    const slots = van.derive(() => plugin.reportSlots());
    // Rebuild the editor only when WHICH values are typed changes (the app),
    // never when what is saved in them does.
    const typedKeys = van.derive(() => slots.val.filter(slot => slot.kind === "typed").map(slot => slot.key).join("\n"));

    return div({ class: () => slots.val.length ? "rounded border border-base-300 bg-base-200/60 flex flex-col" : "hidden" },
        () => {
            const all = slots.val;
            const filled = all.filter(slot => slot.valueId).length;
            return div({ class: "flex items-center gap-2 px-2 py-1" },
                i({ class: "ph-light ph-file-text" }),
                span({ class: "font-semibold text-xs" }, t("jobs.report.title")),
                span({ class: "badge badge-xs badge-ghost", title: t("jobs.report.draftHint") },
                    t("jobs.report.draft")),
                span({ class: `ml-auto text-xs tabular-nums ${filled ? "" : "opacity-60"}` },
                    t("jobs.report.filledCount", { filled, total: all.length })),
            );
        },
        div({ class: "flex flex-col gap-2 px-2 pb-2" },
            () => {
                const selectable = slots.val.filter(slot => slot.kind === "select");
                if (!selectable.length) return div();
                const jobs = plugin.state.jobs.val;
                return div({ class: "flex flex-col gap-0.5" },
                    ...selectable.map(slot => selectedRow(plugin, slot, jobs, opts)),
                    // Say how to fill it while anything is still empty — the
                    // checkbox column is easy to miss the first time.
                    selectable.some(slot => !slot.valueId)
                        ? span({ class: "text-[11px] opacity-60 mt-1" },
                            i({ class: "ph-light ph-info mr-1" }), t("jobs.report.howToAdd"))
                        : span());
            },
            // `rawVal`: read without subscribing, or every poll would rebuild
            // the fields under the user's cursor.
            () => typedKeys.val
                ? entriesEditor(plugin, slots.rawVal.filter(slot => slot.kind === "typed"))
                : div(),
        ),
    );
}

/** One slot filled by choosing a finished analysis. */
function selectedRow(plugin, slot, jobs, opts) {
    const t = (key, args) => plugin.t(key, args);
    const label = slotLabel(slot);

    if (!slot.valueId) {
        return div({ class: "flex items-center gap-2 min-h-6" }, label,
            span({ class: "text-xs flex-1 opacity-60 italic truncate" }, t("jobs.report.emptySlot")));
    }

    const source = slot.sourceJobId ? jobs.find(job => String(job.id) === slot.sourceJobId) : undefined;
    return div({ class: "flex items-center gap-2 min-h-6" }, label,
        span({ class: "text-xs flex-1 truncate flex items-center gap-1" },
            i({ class: "ph-light ph-check-square text-success" }),
            slot.sourceJobId
                ? [t("jobs.report.fromRun"),
                    span({ class: "font-mono", title: slot.sourceJobId }, slot.sourceJobId.slice(0, 8)),
                    source ? span({ class: "opacity-60" }, `· ${relativeTime(t, jobTime(source))}`) : span()]
                // Chosen from a run this slide's list does not hold (another
                // slide, or one no longer listed).
                : t("jobs.report.fromElsewhere")),
        slot.sourceJobId
            ? button({
                type: "button",
                class: "btn btn-ghost btn-xs px-1",
                title: t("jobs.report.locateHint"),
                "aria-label": t("jobs.report.locateHint"),
                onclick: () => opts.onLocate?.(slot.sourceJobId),
            }, i({ class: "ph-light ph-crosshair" }))
            : span(),
        button({
            type: "button",
            class: "btn btn-ghost btn-xs px-1",
            title: t("jobs.report.removeHint"),
            "aria-label": t("jobs.report.removeHint"),
            onclick: () => plugin.removeFromReport(slot.key),
        }, i({ class: "ph-light ph-x" })));
}

/** `tumor cell count`, the EAD description as its tooltip. */
function slotLabel(slot) {
    return span({
        class: "text-xs font-medium truncate shrink-0 max-w-[40%]",
        title: slot.description || slot.key,
    }, String(slot.key).replaceAll("_", " "));
}

/**
 * The values the pathologist writes into the report.
 *
 * Fields are built once and own their text: the browser keeps what is typed,
 * and nothing reactive ever replaces them. Saved values are read once and only
 * fill a field the user has not touched yet.
 */
function entriesEditor(plugin, typed) {
    const t = (key, args) => plugin.t(key, args);
    const values = {};
    const fields = new Map();
    const dirty = van.state(false);
    const saving = van.state(false);
    const message = van.state(undefined); // {kind: "ok"|"error", text}

    const edited = (key, value) => {
        values[key] = value;
        dirty.val = true;
        message.val = undefined;
    };

    const rows = typed.map(slot => {
        const length = van.state(0);
        const control = fieldFor(t, slot, value => {
            length.val = String(value).length;
            edited(slot.key, value);
        });
        fields.set(slot.key, { control, length });
        values[slot.key] = "";
        const text = !NUMERIC.has(slot.type) && slot.type !== "bool";
        return div({ class: "flex flex-col gap-0.5" },
            div({ class: "flex items-baseline gap-2" },
                span({ class: "text-xs font-medium flex-1", title: slot.description || slot.key },
                    String(slot.key).replaceAll("_", " ")),
                text ? span({ class: "text-[11px] opacity-50 tabular-nums" }, () => `${length.val}/${MAX_TEXT}`) : span()),
            control,
            slot.description ? span({ class: "text-[11px] opacity-60" }, slot.description) : span());
    });

    plugin.workbench.readReportEntries?.()
        .then(saved => {
            if (dirty.val) return;
            for (const [key, value] of Object.entries(saved ?? {})) {
                const field = fields.get(key);
                if (!field || value === undefined || value === null) continue;
                values[key] = String(value);
                field.control.value = String(value);
                field.length.val = String(value).length;
            }
        })
        .catch(e => {
            console.warn("empaia-app-ui: report entries could not be read", e);
            message.val = { kind: "error", text: t("jobs.report.loadFailed") };
        });

    const save = async () => {
        saving.val = true;
        message.val = undefined;
        try {
            await plugin.saveReportEntries({ ...values });
            dirty.val = false;
            message.val = { kind: "ok", text: t("jobs.report.saved") };
        } catch (e) {
            message.val = { kind: "error", text: plugin.workbench.describeError?.(e, t("jobs.reportFailed")) ?? t("jobs.reportFailed") };
        } finally {
            saving.val = false;
        }
    };

    return div({ class: "flex flex-col gap-2 border-t border-base-300 pt-2" },
        span({ class: "text-xs font-semibold" }, t("jobs.report.entriesTitle")),
        ...rows,
        div({ class: "flex items-center gap-2" },
            () => button({
                type: "button",
                class: "btn btn-sm btn-primary",
                disabled: saving.val || !dirty.val ? "disabled" : undefined,
                onclick: save,
            }, saving.val
                ? span({ class: "loading loading-spinner loading-xs mr-1" })
                : i({ class: "ph-light ph-floppy-disk mr-1" }),
            t("jobs.report.save")),
            () => {
                const m = message.val;
                if (m) {
                    return span({ class: `text-xs ${m.kind === "error" ? "text-error" : "text-success"} break-words` },
                        m.kind === "ok" ? i({ class: "ph-light ph-check mr-1" }) : span(), m.text);
                }
                return dirty.val ? span({ class: "text-xs opacity-60" }, t("jobs.report.unsaved")) : span();
            },
        ),
    );
}

/** The control for one typed value. Text gets room: a conclusion is prose. */
function fieldFor(t, slot, onChange) {
    if (slot.type === "bool") {
        return select({
            class: "select select-bordered select-sm w-full",
            onchange: e => onChange(e.target.value),
        },
            option({ value: "" }, t("input.choose")),
            option({ value: "true" }, t("input.true")),
            option({ value: "false" }, t("input.false")));
    }
    if (NUMERIC.has(slot.type)) {
        return input({
            type: "text",
            class: "input input-bordered input-sm w-full",
            inputmode: slot.type === "integer" ? "numeric" : "decimal",
            oninput: e => onChange(e.target.value),
        });
    }
    return textarea({
        class: "textarea textarea-bordered textarea-sm w-full leading-snug",
        rows: 5,
        maxlength: MAX_TEXT,
        oninput: e => onChange(e.target.value),
    });
}
