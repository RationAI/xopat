import {tags} from "../env";
import type {GLLayer, Host} from "../env";

const {div, span, input, button, label} = tags;

type FilterSpec = AnnotationsGL.FilterSpec;

/** Value filters the dialog offers, with the fixed id each one is stored under. */
const VALUE_FIELDS: {id: string; type: FilterSpec["type"]; source: keyof AnnotationsGL.FilterValues; label: string}[] = [
    {id: "class", type: "preset", source: "presets", label: "filters.fields.preset"},
    {id: "kind", type: "kind", source: "kinds", label: "filters.fields.kind"},
    {id: "author", type: "author", source: "authors", label: "filters.fields.author"},
    {id: "layer", type: "layer", source: "layers", label: "filters.fields.layer"},
    {id: "group", type: "group", source: "groups", label: "filters.fields.group"},
];
const IDS_FILTER = "ids";
const AREA_FILTER = "area";

/** "12, 15 18" → [12, 15, 18]; anything that is not a positive whole number is dropped. */
export function parseIds(text: string): number[] {
    const out = new Set<number>();
    for (const part of String(text ?? "").split(/[\s,;]+/)) {
        if (/^\d{1,15}$/.test(part) && Number(part) > 0) out.add(Number(part));
    }
    return Array.from(out);
}

/** A rectangle filter needs four finite numbers and a positive size. */
export function parseRect(x: string, y: string, w: string, h: string): {x: number; y: number; width: number; height: number} | null {
    const n = [x, y, w, h].map(v => (String(v).trim() === "" ? NaN : Number(v)));
    if (!n.every(Number.isFinite) || n[2] <= 0 || n[3] <= 0) return null;
    return {x: n[0], y: n[1], width: n[2], height: n[3]};
}

/**
 * The filter dialog: which annotations stay visible. Choices are what is
 * actually on this slide; applying sets the filters of every viewer.
 */
export function openFilterModal(host: Host, layer: GLLayer) {
    const gl = host.gl;
    const t = (key: string) => host.t(key);
    const available = layer.availableFilterValues();
    const current = new Map(gl.getFilters().map(f => [f.id, f]));

    const selects: {field: typeof VALUE_FIELDS[number]; control: any}[] = [];
    const sections: Node[] = [];
    for (const field of VALUE_FIELDS) {
        if (field.type === "layer" && !gl.layersEnabled) continue;
        const options = available[field.source];
        // A filter set earlier keeps its values even when nothing on the slide carries them now.
        const chosen = (current.get(field.id)?.values ?? []).map(String);
        if (!options.length && !chosen.length) continue;
        const known = new Set(options.map(o => o.value));
        const control = new UI.TagSelect({
            placeholder: t("filters.selectPlaceholder"),
            searchPlaceholder: t("filters.searchPlaceholder"),
            emptyText: t("filters.noneAvailable"),
            options: [...options, ...chosen.filter(v => !known.has(v)).map(v => ({value: v, label: v}))]
                .map(o => ({value: o.value, label: o.label, keywords: [o.label]})),
            selected: chosen,
            maxVisible: 20,
        });
        selects.push({field, control});
        sections.push(div({class: "flex flex-col gap-1"}, span({class: "text-sm font-medium"}, t(field.label)), control.create()));
    }

    const ids: HTMLInputElement = input({
        type: "text", class: "input input-sm input-bordered w-full", placeholder: t("filters.idsPlaceholder"),
        "aria-label": t("filters.fields.id"), value: (current.get(IDS_FILTER)?.values ?? []).join(", "),
    });
    sections.push(label({class: "flex flex-col gap-1"}, span({class: "text-sm font-medium"}, t("filters.fields.id")), ids));

    const rect = current.get(AREA_FILTER)?.rect;
    const num = (key: string, value: number | undefined): HTMLInputElement => input({
        type: "number", class: "input input-sm input-bordered w-full", placeholder: t(key), "aria-label": t(key),
        value: value === undefined ? "" : String(value),
    });
    const rx = num("filters.rect.x", rect?.x), ry = num("filters.rect.y", rect?.y);
    const rw = num("filters.rect.width", rect?.width), rh = num("filters.rect.height", rect?.height);
    sections.push(div({class: "flex flex-col gap-1"},
        span({class: "text-sm font-medium"}, t("filters.fields.rect")),
        div({class: "grid grid-cols-4 gap-1"}, rx, ry, rw, rh),
        span({class: "text-xs opacity-60"}, t("filters.rect.hint"))));

    const close = () => {
        modal.close?.();
        modal.root?.remove?.();
    };
    const apply = () => {
        const specs: unknown[] = [];
        for (const {field, control} of selects) {
            const values = control.getValue();
            if (Array.isArray(values) && values.length) specs.push({id: field.id, type: field.type, values});
        }
        const picked = parseIds(ids.value);
        if (picked.length) specs.push({id: IDS_FILTER, type: "id", values: picked});
        const area = parseRect(rx.value, ry.value, rw.value, rh.value);
        // Entirely inside the rectangle: what "annotations in this region" means to a user.
        if (area) specs.push({id: AREA_FILTER, type: "rect", mode: "contain", rect: area});
        // Filters other parts of the application set keep standing.
        const own = new Set([...VALUE_FIELDS.map(f => f.id), IDS_FILTER, AREA_FILTER]);
        gl.setFilters([...gl.getFilters().filter(f => !own.has(f.id)), ...specs]);
        close();
    };
    const modal = new UI.Modal({
        header: t("filters.modalTitle"),
        body: div({class: "flex flex-col gap-3"}, ...sections),
        footer: div({class: "flex w-full justify-between gap-2"},
            button({type: "button", class: "btn btn-ghost btn-sm", onclick: () => { gl.clearFilters(); close(); }}, t("filters.clear")),
            div({class: "flex gap-2"},
                button({type: "button", class: "btn btn-ghost btn-sm", onclick: close}, $.t("common.cancel")),
                button({type: "button", class: "btn btn-primary btn-sm", onclick: apply}, t("filters.apply")))),
        width: "min(32rem, 92vw)",
        allowClose: true,
        isBlocking: true,
    });
    modal.create();
    document.body.appendChild(modal.root);
    modal.open();
}
