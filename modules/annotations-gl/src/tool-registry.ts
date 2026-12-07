/**
 * Tool (interaction mode) registry.
 *
 * A tool is described once on the module and instantiated per viewer layer, on
 * first use. The built-in tools are registered through the same call as
 * anything an extension adds, so the toolbar, the shortcuts and `setTool` have
 * a single source of truth.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import type {Tool, ToolHost} from "./tools";

export interface ToolControlsContext {
    /** The viewer layer whose tool instance the controls configure. */
    host: ToolHost;
    /** The tool instance of that layer. */
    tool: Tool;
    /** Ask the panel to render again (after the controls changed their own state). */
    refresh(): void;
}

export interface ToolDescriptor {
    /** Unique id, `[a-z0-9][a-z0-9_-]*`. Also the suffix of the shortcut id. */
    id: string;
    /** Phosphor icon class, e.g. `ph-lightning`. */
    icon: string;
    /** Full translation key of the title (`<namespace>:<key>` or a core key). */
    titleKey?: string;
    /** Full translation key of a one-line usage hint. */
    hintKey?: string;
    /**
     * The tool never changes annotations (it selects or inspects), so it stays
     * available while editing is switched off. Default false.
     */
    readOnly?: boolean;
    /** Toolbar position; built-in drawing tools use 10–110 in steps of 10, selection and edit sit below 10. Default 1000. */
    order?: number;
    /** Default key combos (see `src/SHORTCUTS.md`). Default: unbound. */
    defaultCombos?: string[];
    /**
     * The shortcut is press-and-hold: the tool is active while the key is down
     * and the previous tool returns on release. Default: a press switches for good.
     */
    hold?: boolean;
    /** Build the tool for one viewer layer. */
    create(host: ToolHost): Tool;
    /**
     * Options shown under the toolbar while the tool is active: a DOM node or a
     * `BaseComponent`. Build it from UI components — never from HTML strings.
     */
    controls?(ctx: ToolControlsContext): unknown;
}

export interface RegisteredTool extends ToolDescriptor {
    readonly order: number;
    readonly builtin: boolean;
}

export type ToolRegistryEvent = "added" | "removed";

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class ToolRegistry {
    private readonly _tools = new Map<string, RegisteredTool>();
    private readonly _listeners = new Set<(ev: ToolRegistryEvent, tool: RegisteredTool) => void>();

    register(desc: ToolDescriptor, builtin = false): () => void {
        if (!desc || typeof desc.id !== "string" || !ID_RE.test(desc.id)) {
            throw new Error("annotations-gl: a tool needs an id matching [a-z0-9][a-z0-9_-]{0,63}");
        }
        if (typeof desc.create !== "function") throw new Error(`annotations-gl: tool '${desc.id}' needs create(host)`);
        if (this._tools.has(desc.id)) throw new Error(`annotations-gl: tool '${desc.id}' is already registered`);
        const reg: RegisteredTool = Object.freeze({
            ...desc,
            icon: typeof desc.icon === "string" && /^ph-[a-z0-9-]+$/.test(desc.icon) ? desc.icon : "ph-cursor-click",
            order: typeof desc.order === "number" && Number.isFinite(desc.order) ? desc.order : 1000,
            builtin,
        });
        this._tools.set(reg.id, reg);
        this._emit("added", reg);
        return () => {
            if (this._tools.get(reg.id) !== reg) return;
            this._tools.delete(reg.id);
            this._emit("removed", reg);
        };
    }

    get(id: string): RegisteredTool | undefined {
        return this._tools.get(id);
    }

    has(id: string): boolean {
        return this._tools.has(id);
    }

    /** Toolbar order. */
    list(): RegisteredTool[] {
        return Array.from(this._tools.values()).sort((a, b) => a.order - b.order);
    }

    on(fn: (ev: ToolRegistryEvent, tool: RegisteredTool) => void): () => void {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    private _emit(ev: ToolRegistryEvent, tool: RegisteredTool) {
        for (const fn of Array.from(this._listeners)) fn(ev, tool);
    }
}
