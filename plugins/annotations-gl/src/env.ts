/// <reference path="../../../src/types/globals.d.ts" />
/// <reference path="../../../src/types/loader.d.ts" />
/// <reference path="../../../modules/annotations-gl/annotations-gl.ext.d.ts" />

/**
 * What every part of the plugin shares: the engine's types, the van tags and a
 * few one-line helpers. No state lives here.
 */
export type GL = AnnotationsGL.Module;
export type GLLayer = AnnotationsGL.Layer;
export type Preset = AnnotationsGL.Preset;
export type Rec = AnnotationsGL.AnnotationRecord;
export type Button = "primary" | "secondary";

/** The plugin as its parts see it. */
export interface Host {
    readonly id: string;
    readonly gl: GL;
    t(key: string, options?: Record<string, unknown>): string;
    /** Deployment switch: may classes be created, changed and deleted. */
    readonly presetModify: boolean;
    /** Shape tools this deployment offers, in toolbar order. */
    readonly shapes: string[];
    /** Run when the plugin goes away. */
    onDispose(fn: () => void): void;
    log(level: "warn" | "error", ...args: unknown[]): void;
}

export const tags: any = (globalThis as any).van.tags;

export function icon(name: string, extra = ""): HTMLElement {
    return tags.i({class: `ph-light ${name} ${extra}`.trim()});
}

export function iconButton(name: string, title: string, onclick: (e: MouseEvent) => void, extra = ""): HTMLButtonElement {
    return tags.button({
        type: "button", class: `btn btn-ghost btn-xs btn-square ${extra}`.trim(), title, "aria-label": title,
        onclick: (e: MouseEvent) => { e.stopPropagation(); onclick(e); },
    }, icon(name));
}

export type ToastKind = "info" | "warn" | "error";

/** A toast; with a viewer, inside that viewport. */
export function toast(text: string, kind: ToastKind = "info", ms = 4000, viewer?: unknown) {
    const dialogs = (globalThis as any).Dialogs;
    if (!dialogs) return;
    const level = kind === "error" ? dialogs.MSG_ERR : kind === "warn" ? dialogs.MSG_WARN : dialogs.MSG_INFO;
    const target = viewer ? (dialogs.forViewer?.(viewer, {position: "top"}) ?? dialogs) : dialogs;
    target.show(text, ms, level);
}

/** The engine's layer of a viewer, or of the focused one. */
export function layerOf(gl: GL, viewer?: unknown): GLLayer | undefined {
    return (viewer ? gl.layerFor(viewer) : undefined) ?? gl.activeLayer();
}

/** Keys of a shortcut as the user bound them ("Shift+1"), or null when it is unbound. */
export function shortcutLabel(id: string): string | null {
    const shortcuts = (globalThis as any).APPLICATION_CONTEXT?.shortcuts;
    const combo = shortcuts?.getBinding?.(id)?.combos?.[0];
    if (!combo) return null;
    const parts = shortcuts.comboDisplayParts?.(combo);
    return Array.isArray(parts) && parts.length ? parts.join("+") : String(combo);
}

/** Coalesce calls into one per animation frame. */
export function framed(fn: () => void): () => void {
    let pending = 0;
    return () => {
        if (pending) return;
        pending = requestAnimationFrame(() => { pending = 0; fn(); });
    };
}
