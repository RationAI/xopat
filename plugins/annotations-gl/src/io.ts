import {tags, toast} from "./env";
import type {GLLayer, Host} from "./env";

const {div, span, select, option} = tags;

/** The domain annotation file formats are registered under: the engine's id. */
export const FORMAT_DOMAIN = "annotations-gl";
/** "Let the file say what it is" — an import choice only. */
export const AUTO_FORMAT = "auto";

export interface FormatInfo {
    id: string;
    title: string;
    description: string;
    /** What encoding loses, or "" when nothing. */
    lossy: string;
    binary: boolean;
    extensions: string[];
    contentType: string;
    exportsObjects: boolean;
    exportsPresets: boolean;
    options: Record<string, {type: string; default?: unknown; [key: string]: unknown}>;
}

const text = (v: unknown): string => (typeof v === "function" ? String(v()) : v === undefined || v === null ? "" : String(v));

const formats = (): any => (globalThis as any).IO_PIPELINE.formats;

/** The registered formats, read live: other elements add theirs whenever they load. */
export function listFormats(): FormatInfo[] {
    return (formats().list(FORMAT_DOMAIN) as any[]).map(f => ({
        id: f.id,
        title: text(f.title) || f.id,
        description: text(f.description),
        lossy: text(f.lossy),
        binary: !!f.binary,
        extensions: Array.isArray(f.extensions) ? f.extensions : [],
        contentType: f.contentType || (f.binary ? "application/octet-stream" : "text/plain"),
        // What a format carries is its own to say; silence means "both".
        exportsObjects: typeof f.encode === "function" && f.traits?.objects !== false,
        exportsPresets: typeof f.encode === "function" && f.traits?.presets !== false,
        options: f.options && typeof f.options === "object" ? f.options : {},
    }));
}

export function formatInfo(id: string): FormatInfo | undefined {
    return listFormats().find(f => f.id === id);
}

/** The format a file name belongs to (the longest matching extension wins), or undefined. */
export function formatOfFileName(name: string, list: Pick<FormatInfo, "id" | "extensions">[]): string | undefined {
    const lower = String(name ?? "").toLowerCase();
    let best: string | undefined, length = 0;
    for (const f of list) {
        for (const ext of f.extensions) {
            const e = String(ext).toLowerCase();
            if (e && lower.endsWith(e) && e.length > length) { best = f.id; length = e.length; }
        }
    }
    return best;
}

/** File name of an export: slide, viewport, date, what is inside. Characters a file system dislikes are replaced. */
export function exportFileName(o: {slide: string; viewport: string; date: string; content: "all" | "annotations" | "presets"; selection: boolean; extension: string}): string {
    const clean = (s: string) => String(s ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").trim();
    const parts = [clean(o.slide) || "slide"];
    if (o.viewport) parts.push(`-viewer-${clean(o.viewport)}`);
    const ext = o.extension ? (o.extension.startsWith(".") ? o.extension : `.${o.extension}`) : "";
    return `${parts.join("-")}-${clean(o.date)}-${o.content}${o.selection ? "-selection" : ""}${ext}`;
}

export interface ExportRequest {
    viewer: any;
    format: string;
    objects: boolean;
    presets: boolean;
    scope: "all" | "selected";
}

/** Import and export of annotation files. */
export class AnnotationFiles {
    constructor(private readonly host: Host) {}

    private t(key: string, options?: Record<string, unknown>): string {
        return this.host.t(key, options);
    }

    private _viewerLabel(viewer: any): string {
        const ctx = (UTILITIES as any).getViewerIOContext?.(viewer);
        return String(ctx?.title || ctx?.fileName || ctx?.label || viewer?.uniqueId || this.t("menu.title"));
    }

    viewerLabel(viewer: any): string {
        return this._viewerLabel(viewer);
    }

    /**
     * Which viewport a file goes into when the caller did not say: the one the
     * file name was exported from, else the user decides.
     */
    async resolveImportTarget(file: File): Promise<any | null> {
        const viewers: any[] = (VIEWER_MANAGER.viewers || []).filter(Boolean);
        if (!viewers.length) return null;
        const named = (UTILITIES as any).resolveOpenedViewerFromExportFileName?.(file.name);
        if (named && viewers.includes(named)) return named;
        const active = VIEWER_MANAGER.get?.() ?? viewers[0];
        if (viewers.length === 1) {
            const ok = await UI.Modal.confirm({
                header: this.t("io.importTitle"),
                body: this.t("io.confirmTarget", {file: file.name, slide: this._viewerLabel(viewers[0])}),
                confirmLabel: this.t("io.import"),
            });
            return ok ? viewers[0] : null;
        }
        let chosen = String(active.id);
        const picker = select({class: "select select-bordered select-sm w-full", "aria-label": this.t("io.intoSlide"),
                onchange: (e: any) => { chosen = e.target.value; }},
            viewers.map(v => option({value: String(v.id), selected: v === active}, this._viewerLabel(v))));
        const ok = await UI.Modal.confirm({
            header: this.t("io.importTitle"),
            body: div({class: "flex flex-col gap-2"}, span(this.t("io.chooseTarget", {file: file.name})), picker),
            confirmLabel: this.t("io.import"),
        });
        return ok ? viewers.find(v => String(v.id) === chosen) ?? null : null;
    }

    /** Read a file into a viewer's annotations. Tells the user how it went. */
    async importFile(file: File, options: {viewer?: any; format?: string; replace?: boolean} = {}): Promise<boolean> {
        const gl = this.host.gl;
        const viewer = options.viewer ?? await this.resolveImportTarget(file);
        const layer = viewer ? gl.layerFor(viewer) : undefined;
        if (!layer) return false;
        const chosen = options.format && options.format !== AUTO_FORMAT ? options.format : undefined;
        const list = listFormats();
        const binary = !!list.find(f => f.id === (chosen ?? formatOfFileName(file.name, list)))?.binary;
        let data: string | ArrayBuffer;
        try {
            data = await UTILITIES.readLocalFile(file, binary ? "bytes" : "text");
        } catch (e: any) {
            // The user withdrew the permission to read: nothing to report.
            if (e?.code !== "W_PERM_DENIED") this._failed(file.name, e, viewer);
            return false;
        }
        try {
            const result = await gl.importInto(layer, data, options.replace !== false, file.name, chosen ?? AUTO_FORMAT);
            const used = formatInfo(result.format)?.title ?? result.format;
            if (!result.added) {
                toast(this.t("io.noData", {file: file.name}), "warn", 5000, viewer);
                return false;
            }
            toast(this.t(result.skipped ? "io.loadedSkipped" : "io.loaded",
                {count: result.added, skipped: result.skipped, slide: this._viewerLabel(viewer), format: used}), "info", 5000, viewer);
            return true;
        } catch (e) {
            this._failed(file.name, e, viewer);
            return false;
        }
    }

    private _failed(fileName: string, e: unknown, viewer: any) {
        this.host.log("warn", `import of '${fileName}' failed:`, e);
        toast(this.t("io.importFailed", {file: fileName}), "error", 6000, viewer);
    }

    /** Ids an export of "the selection" covers: selected annotations and everything in selected layers. */
    selectionOf(layer: GLLayer): number[] {
        const ids = new Set<number>(layer.selectedIds());
        for (const layerId of layer.layers.selected()) for (const id of layer.idsOf({layerId})) ids.add(id);
        return Array.from(ids);
    }

    /** Write a viewer's annotations and/or classes to a file the browser downloads. */
    async exportFile(request: ExportRequest): Promise<boolean> {
        const gl = this.host.gl;
        const layer = gl.layerFor(request.viewer);
        const info = formatInfo(request.format);
        if (!layer || !info) return false;
        const selection = request.objects && request.scope === "selected";
        const ids = selection ? this.selectionOf(layer) : undefined;
        if (selection && !ids!.length) {
            toast(this.t("io.nothingSelected"), "warn", 3500, request.viewer);
            return false;
        }
        try {
            const data = await gl.encode(layer, request.format, {ids, objects: request.objects, presets: request.presets});
            const io = (UTILITIES as any).getViewerIOContext?.(request.viewer);
            const descriptor = formats().descriptor(FORMAT_DOMAIN, request.format);
            const name = exportFileName({
                slide: (APPLICATION_CONTEXT as any).referencedName?.(true) || io?.fileName || "",
                viewport: io?.fileToken ?? "",
                date: (UTILITIES as any).todayISOReversed?.() ?? new Date().toISOString().slice(0, 10),
                content: request.objects && request.presets ? "all" : request.objects ? "annotations" : "presets",
                selection,
                extension: info.extensions[0] ?? descriptor.fileExt,
            });
            UTILITIES.downloadAsFile(name, new Blob([data as BlobPart], {type: info.contentType}));
            if (info.lossy) toast(this.t("io.lossy", {format: info.title, reason: info.lossy}), "warn", 8000, request.viewer);
            return true;
        } catch (e) {
            this.host.log("warn", `export as '${request.format}' failed:`, e);
            toast(this.t("io.exportFailed"), "error", 6000, request.viewer);
            return false;
        }
    }
}
