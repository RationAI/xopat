import {tags} from "./env";
import type {Host} from "./env";
import type {AnnotationFiles, FormatInfo} from "./io";
import {AUTO_FORMAT, FORMAT_DOMAIN, formatInfo, listFormats} from "./io";
import type {ClosedMethod, CommentsWindow} from "./comments";

const {div, span, label, input, select, option, button, p} = tags;
const van: any = (globalThis as any).van;

export interface SettingsOptions {
    files: AnnotationFiles;
    comments: CommentsWindow;
    /** The export/import format the user last chose (`auto` on a first visit). */
    format: string;
    onFormat(format: string): void;
    importReplace: boolean;
    onImportReplace(replace: boolean): void;
}

/** Compact "<label> <control>" row, so every setting reads as one line. */
const fieldRow = (text: string, ...controls: unknown[]) => div({class: "flex items-center gap-2 text-sm"},
    span({class: "text-xs opacity-70 shrink-0", style: "min-width: 70px;"}, text), ...controls);

const toggleRow = (text: string, checked: () => boolean, onchange: (on: boolean) => void) =>
    label({class: "flex items-center justify-between cursor-pointer text-sm"},
        span(text),
        input({type: "checkbox", class: "toggle toggle-primary toggle-sm", checked, onchange: (e: any) => onchange(!!e.target.checked)}));

/**
 * Controls for the options a format declares (`IOFormat.options`). The
 * descriptor says what kind of control each one is; text a format supplies is
 * shown as text, never as markup.
 */
export function renderFormatOptions(host: Host, format: FormatInfo): Node[] {
    const gl = host.gl;
    const chosen = gl.formatOptions(format.id);
    const out: Node[] = [];
    // A label may be a function (translated when shown); older formats put markup in theirs.
    const plain = (v: unknown) => String((typeof v === "function" ? v() : v) ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    for (const [name, o] of Object.entries(format.options)) {
        const type = String(o?.type ?? "");
        // Names starting with "_" are a format's notes to the reader, not settings.
        if (!type || (name.startsWith("_") && type !== "text" && type !== "header")) continue;
        const text = plain(o.label ?? o.content ?? name);
        const value = name in chosen ? chosen[name] : o.default;
        const set = (v: unknown) => gl.setFormatOption(format.id, name, v);
        switch (type) {
            case "header": out.push(div({class: "font-semibold"}, text)); break;
            case "text": out.push(p({class: "opacity-70"}, text)); break;
            case "newline": out.push(div()); break;
            case "checkBox":
                out.push(label({class: "flex items-start gap-2 cursor-pointer"},
                    input({type: "checkbox", class: "checkbox checkbox-xs mt-0.5", checked: value === true, onchange: (e: any) => set(!!e.target.checked)}),
                    span(text)));
                break;
            case "numberInput":
                out.push(fieldRow(text, input({type: "number", class: "input input-bordered input-xs flex-1 min-w-0", "aria-label": text,
                    value: value === undefined ? "" : String(value),
                    onchange: (e: any) => { const n = Number(e.target.value); set(e.target.value === "" || !Number.isFinite(n) ? undefined : n); }})));
                break;
            case "textInput":
            case "colorInput":
                out.push(fieldRow(text, input({type: type === "colorInput" ? "color" : "text",
                    class: type === "colorInput" ? "flex-1" : "input input-bordered input-xs flex-1 min-w-0", "aria-label": text,
                    value: value === undefined ? "" : String(value), onchange: (e: any) => set(e.target.value)})));
                break;
            case "select": {
                const choices = Array.isArray(o.options) ? o.options : Object.entries((o.options as Record<string, unknown>) ?? {}).map(([v, l]) => ({value: v, label: l}));
                out.push(fieldRow(text, select({class: "select select-bordered select-xs flex-1 min-w-0", "aria-label": text, onchange: (e: any) => set(e.target.value)},
                    choices.map((c: any) => {
                        const v = String(c?.value ?? c);
                        return option({value: v, selected: String(value) === v}, plain(c?.label ?? v));
                    }))));
                break;
            }
            case "numberArray": {
                // A list of numbers typed as JSON; the field turns red until it parses.
                const field: HTMLInputElement = input({type: "text", class: "input input-bordered input-xs flex-1 min-w-0", "aria-label": text,
                    value: value === undefined ? "" : JSON.stringify(value),
                    onchange: () => {
                        let parsed: unknown;
                        try { parsed = field.value.trim() ? JSON.parse(field.value) : undefined; } catch { parsed = null; }
                        const ok = parsed === undefined || (Array.isArray(parsed) && parsed.every(n => typeof n === "number" && Number.isFinite(n)));
                        field.classList.toggle("input-error", !ok);
                        if (ok) set(parsed);
                    }});
                out.push(fieldRow(text, field));
                break;
            }
            // "button" options carried string handlers in older formats: code from a descriptor is never run.
        }
    }
    return out;
}

/** The fullscreen settings panel: file import/export, comments, display and snapping. */
export function createSettingsMenu(host: Host, o: SettingsOptions): Node {
    const gl = host.gl;
    const t = (key: string, options?: Record<string, unknown>) => host.t(key, options);
    const fs = USER_INTERFACE.FullscreenMenu;

    const format = van.state(o.format);
    const scope = van.state("all");
    const mode = van.state("export");
    const replace = van.state(o.importReplace);
    const exportViewer = van.state(null as string | null);
    const importViewer = van.state(null as string | null);
    // Bumped when viewers open/close, formats register, or the engine's settings change.
    const viewersTick = van.state(0), formatsTick = van.state(0), stateTick = van.state(0), optionsTick = van.state(0);

    const bumpViewers = () => { viewersTick.val++; };
    const onViewerGone = (e: any) => {
        const gone = String(e?.viewer?.id ?? "");
        if (gone && exportViewer.val === gone) exportViewer.val = null;
        if (gone && importViewer.val === gone) importViewer.val = null;
        bumpViewers();
    };
    const onFormats = (e: any) => { if (e?.domain === FORMAT_DOMAIN) formatsTick.val++; };
    const onState = () => { stateTick.val++; };
    VIEWER_MANAGER.addHandler("viewer-create", bumpViewers);
    VIEWER_MANAGER.addHandler("viewer-destroy", onViewerGone);
    VIEWER_MANAGER.addHandler("active-viewer-changed", bumpViewers);
    const pipeline = (globalThis as any).IO_PIPELINE;
    pipeline.addHandler("io:format-registered", onFormats);
    pipeline.addHandler("io:format-unregistered", onFormats);
    gl.addHandler("state", onState);
    host.onDispose(() => {
        VIEWER_MANAGER.removeHandler("viewer-create", bumpViewers);
        VIEWER_MANAGER.removeHandler("viewer-destroy", onViewerGone);
        VIEWER_MANAGER.removeHandler("active-viewer-changed", bumpViewers);
        pipeline.removeHandler("io:format-registered", onFormats);
        pipeline.removeHandler("io:format-unregistered", onFormats);
        gl.removeHandler("state", onState);
    });

    // Viewports are told apart by their slot id: two of them may show the same slide.
    const viewers = (): any[] => (VIEWER_MANAGER.viewers || []).filter(Boolean);
    const activeId = (): string | null => { const v = VIEWER_MANAGER.get?.(); return v ? String(v.id) : null; };
    const viewerOf = (state: {val: string | null}) => {
        viewersTick.val; // eslint-disable-line @typescript-eslint/no-unused-expressions
        const id = state.val ?? activeId();
        return viewers().find(v => String(v.id) === id) ?? null;
    };
    const current = (): FormatInfo | undefined => {
        formatsTick.val; // eslint-disable-line @typescript-eslint/no-unused-expressions
        return format.val === AUTO_FORMAT ? undefined : formatInfo(format.val);
    };

    const viewerField = (text: string, state: {val: string | null}) => () => {
        viewersTick.val; // eslint-disable-line @typescript-eslint/no-unused-expressions
        const list = viewers();
        if (!list.length) return div({class: "hidden"});
        const active = activeId();
        return fieldRow(text, select({class: "select select-bordered select-xs flex-1 min-w-0", "aria-label": text,
                onchange: (e: any) => { state.val = e.target.value || null; }},
            list.map(v => {
                const id = String(v.id);
                const name = o.files.viewerLabel(v);
                return option({value: id, selected: state.val ? id === state.val : id === active},
                    id === active ? `${name} ${t("io.focusedMarker")}` : name);
            })));
    };

    const exportPanel = () => div({class: "space-y-2"},
        () => current()?.exportsObjects
            ? fieldRow(t("io.scopeLabel"), div({class: "join flex-1"}, ["all", "selected"].map(s => button({
                type: "button", class: () => `join-item btn btn-xs flex-1 ${scope.val === s ? "btn-active" : ""}`,
                onclick: () => { scope.val = s; },
            }, t(`io.scope.${s}`)))))
            : div({class: "hidden"}),
        viewerField(t("io.fromSlide"), exportViewer),
        () => { const f = current(); return f?.lossy ? div({class: "alert alert-warning text-xs py-1"}, f.lossy) : div({class: "hidden"}); },
        () => {
            const f = current();
            if (!f) return p({class: "text-xs opacity-60"}, t("io.autoExportHint"));
            const run = (objects: boolean, presets: boolean) => {
                const viewer = viewerOf(exportViewer);
                if (viewer) o.files.exportFile({viewer, format: f.id, objects, presets, scope: scope.val as "all" | "selected"});
            };
            return div({class: "flex gap-2"},
                button({type: "button", class: "btn btn-sm btn-primary flex-1", disabled: !f.exportsObjects, onclick: () => run(true, f.exportsPresets)}, t("io.downloadAnnotations")),
                button({type: "button", class: "btn btn-sm flex-1", disabled: !f.exportsPresets, onclick: () => run(false, true)}, t("io.downloadPresets")));
        });

    const fileInput: HTMLInputElement = input({type: "file", class: "hidden", "aria-hidden": "true", tabindex: -1,
        onchange: async (e: any) => {
            const file: File | undefined = e.target.files?.[0];
            // Cleared at once, so picking the same file again raises a change.
            e.target.value = "";
            const viewer = viewerOf(importViewer);
            if (file && viewer) await o.files.importFile(file, {viewer, format: format.val, replace: replace.val});
        }});
    const importPanel = () => div({class: "space-y-2"},
        viewerField(t("io.intoSlide"), importViewer),
        toggleRow(t("io.replaceOnImport"), () => replace.val, on => { replace.val = on; o.onImportReplace(on); }),
        fileInput,
        button({type: "button", class: "btn btn-sm btn-primary w-full", onclick: () => fileInput.click()}, t("io.chooseFile")));

    const ioCard = fs.card(t("io.section"),
        div({class: "join w-full mb-2"}, ["export", "import"].map(m => button({
            type: "button", class: () => `join-item btn btn-sm flex-1 ${mode.val === m ? "btn-active" : ""}`, onclick: () => { mode.val = m; },
        }, t(`io.mode.${m}`)))),
        // Re-rendered when a format registers: other elements add theirs whenever they load.
        () => (formatsTick.val, fieldRow(t("io.formatLabel"), select({
                class: "select select-bordered select-xs flex-1 min-w-0", "aria-label": t("io.formatLabel"),
                onchange: (e: any) => { format.val = e.target.value; o.onFormat(e.target.value); },
            },
            option({value: AUTO_FORMAT, selected: format.val === AUTO_FORMAT, title: t("io.autoFormatHint")}, t("io.autoFormat")),
            listFormats().map(f => option({value: f.id, selected: format.val === f.id, title: f.description}, f.title))))),
        () => {
            optionsTick.val; // eslint-disable-line @typescript-eslint/no-unused-expressions
            const f = current();
            const controls = f ? renderFormatOptions(host, f) : [];
            return controls.length ? div({class: "bg-base-200/60 p-2 mt-1 rounded text-xs space-y-2"}, ...controls) : div({class: "hidden"});
        },
        div({class: "mt-2 pt-2 border-t border-base-300/60"}, () => (mode.val === "import" ? importPanel() : exportPanel())));

    const methods: ClosedMethod[] = ["none", "global", "individual"];
    const commentsCard = fs.card(t("comments.title"),
        toggleRow(t("comments.enable"), () => (stateTick.val, gl.settings.commentsEnabled), on => o.comments.setEnabled(on)),
        fieldRow(t("comments.rememberState"), select({class: "select select-bordered select-xs flex-1 min-w-0", "aria-label": t("comments.rememberState"),
                onchange: (e: any) => o.comments.setClosedMethod(e.target.value)},
            methods.map(m => option({value: m, selected: o.comments.closedMethod === m}, t(`comments.rememberOptions.${m}`))))));

    const slider = (key: string, setting: "strokePx" | "fillOpacity", attrs: Record<string, number>) => fieldRow(t(key),
        input({type: "range", class: "range range-primary range-xs flex-1 min-w-0", "aria-label": t(key), ...attrs,
            value: () => (stateTick.val, String(setting === "fillOpacity" && gl.settings.outlineOnly ? 0 : gl.settings[setting])),
            oninput: (e: any) => gl.updateSettings({[setting]: Number.parseFloat(e.target.value)})}));
    const displayCard = fs.card(t("display.title"),
        toggleRow(t("display.outlineOnly"), () => (stateTick.val, gl.settings.outlineOnly), on => gl.updateSettings({outlineOnly: on})),
        slider("display.border", "strokePx", {min: 1, max: 10, step: 0.5}),
        slider("display.opacity", "fillOpacity", {min: 0, max: 1, step: 0.05}),
        div({class: "flex flex-col gap-1 pt-2 border-t border-base-300/60"},
            fieldRow(t("display.density"), select({class: "select select-bordered select-xs flex-1 min-w-0", "aria-label": t("display.density"),
                    onchange: (e: any) => gl.updateSettings({densityMode: e.target.value})},
                ["cluster", "cull", "off"].map(m => option({value: m, selected: () => (stateTick.val, (gl.settings.densityMode ?? "off") === m)},
                    t(`display.densityOptions.${m}`))))),
            p({class: "text-xs opacity-60"}, t("display.densityHint"))),
        gl.settings.labelMaxCount > 0 ? div({class: "flex flex-col gap-1 pt-2 border-t border-base-300/60"},
            toggleRow(t("display.measurementLabels"), () => (stateTick.val, gl.settings.showLabels), on => gl.updateSettings({showLabels: on})),
            p({class: "text-xs opacity-60"}, t("display.measurementLabelsHint", {count: gl.settings.labelMaxCount}))) : null,
        div({class: "flex flex-col gap-1 pt-2 border-t border-base-300/60"},
            toggleRow(t("display.ghostOtherPlanes"), () => (stateTick.val, gl.settings.zOffPlane === "ghost"),
                on => gl.updateSettings({zOffPlane: on ? "ghost" : "hide"})),
            p({class: "text-xs opacity-60"}, t("display.ghostOtherPlanesHint"))));

    const snappingCard = fs.card(t("snapping.title"),
        toggleRow(t("snapping.enable"), () => (stateTick.val, gl.settings.snapEnabled), on => gl.updateSettings({snapEnabled: on})),
        fieldRow(t("snapping.radius"), input({type: "number", class: "input input-bordered input-xs flex-1 min-w-0", "aria-label": t("snapping.radius"),
            min: 2, max: 64, step: 1, value: () => (stateTick.val, String(gl.settings.snapPx)),
            onchange: (e: any) => gl.updateSettings({snapPx: Number(e.target.value)})})),
        p({class: "text-xs opacity-60"}, t("snapping.hint")));

    // Two columns, so the short cards stack beside the tall file card instead of being stretched by it.
    return fs.layout(t("menu.title"),
        div({class: "flex flex-col gap-4"}, ioCard),
        div({class: "flex flex-col gap-4"}, commentsCard, displayCard, snappingCard));
}
