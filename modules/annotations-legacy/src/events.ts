/**
 * A minimal event source (the subset of `OpenSeadragon.EventSource` old code
 * uses), and the translation of the WebGL engine's events to the fabric
 * engine's names and payloads.
 *
 * Translation subscribes to the engine only once somebody listens to a legacy
 * event; until then the shim costs the engine nothing. Every handler of
 * third-party code runs isolated: one that throws is logged, not propagated.
 */
import {LOG} from "./log";

type Handler = (e: any) => void;

export class LegacyEventSource {
    private readonly _handlers = new Map<string, {fn: Handler; once: boolean; priority: number}[]>();
    /** Called with the event name when the first handler of any event is added. */
    protected _onListen(_name: string) {}

    addHandler(name: string, fn: Handler, _userData?: unknown, priority = 0) {
        if (typeof fn !== "function") return;
        const list = this._handlers.get(name) ?? [];
        list.push({fn, once: false, priority});
        list.sort((a, b) => b.priority - a.priority);
        this._handlers.set(name, list);
        this._onListen(name);
    }

    addOnceHandler(name: string, fn: Handler, _userData?: unknown, _times?: number, priority = 0) {
        if (typeof fn !== "function") return;
        const list = this._handlers.get(name) ?? [];
        list.push({fn, once: true, priority});
        this._handlers.set(name, list);
        this._onListen(name);
    }

    removeHandler(name: string, fn: Handler) {
        const list = this._handlers.get(name);
        if (!list) return;
        const rest = list.filter(h => h.fn !== fn);
        if (rest.length) this._handlers.set(name, rest); else this._handlers.delete(name);
    }

    removeAllHandlers(name?: string) {
        if (name) this._handlers.delete(name); else this._handlers.clear();
    }

    numberOfHandlers(name: string): number {
        return this._handlers.get(name)?.length ?? 0;
    }

    hasListeners(name: string): boolean {
        return this.numberOfHandlers(name) > 0;
    }

    raiseEvent(name: string, payload: Record<string, unknown> = {}) {
        const list = this._handlers.get(name);
        if (!list?.length) return;
        const e = {...payload, eventSource: this, eventName: name};
        for (const h of list.slice()) {
            if (h.once) this.removeHandler(name, h.fn);
            try {
                h.fn(e);
            } catch (err) {
                LOG.once("unsupported", `handler:${name}`, `[annotations-legacy] a '${name}' handler threw: ${String((err as any)?.message ?? err)}`);
            }
        }
    }

    async raiseEventAwaiting(name: string, payload: Record<string, unknown> = {}) {
        const list = this._handlers.get(name);
        if (!list?.length) return;
        const e = {...payload, eventSource: this, eventName: name};
        for (const h of list.slice()) {
            if (h.once) this.removeHandler(name, h.fn);
            try {
                await h.fn(e);
            } catch (err) {
                LOG.once("unsupported", `handler:${name}`, `[annotations-legacy] a '${name}' handler threw: ${String((err as any)?.message ?? err)}`);
            }
        }
    }
}

/** Per-viewer legacy events and where they come from. */
export const VIEWER_EVENTS = new Set([
    "annotation-create", "annotation-delete", "annotation-replace", "annotation-loaded", "annotation-preset-change",
    "annotation-set-private", "annotation-readonly-change", "annotation-lock-change", "annotation-add-comment",
    "annotation-delete-comment", "annotation-selection-changed", "annotation-edit", "annotation-edit-end",
    "annotation-persisted", "layer-objects-changed", "active-layer-changed", "layer-selection-changed",
    "layer-visibility-changed", "layer-added", "layer-removed", "annotations-visibility-changed",
    "visual-property-changed", "export", "export-partial", "canvas-release", "nonprimary-release-not-handled",
    "annotation-replace-doppelganger",
]);

/** Legacy events nothing on the WebGL engine can raise. */
export const NEVER_RAISED = new Set(["annotation-replace-doppelganger", "author-annotation-styling-toggle",
    "annotation-board-save-request"]);
