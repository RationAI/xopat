/**
 * Where each engine tool lives in the toolbar.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */

/** Tools that pick annotations; they stay available with editing switched off. */
export const SELECT_TOOLS = ["select", "select-rect", "select-lasso"];
export const BRUSH_TOOLS = ["brush-add", "brush-remove"];
/** Tools that derive a shape from the image or a setting rather than from a drawn outline. */
export const AUTO_TOOLS = ["magic-wand", "brush-correct", "viewport-segmentation", "fixed-area"];
export const EDIT_TOOL = "edit";

export type ToolSlot = "select" | "shape" | "brush" | "auto" | "edit" | "custom";

/**
 * Which toolbar slot a tool belongs to. Anything unknown is "custom": a tool an
 * extension registered, or a built-in shape left out of `shapes` (the toolbar
 * shows no button for the latter).
 */
export function toolSlot(id: string, shapes: readonly string[]): ToolSlot {
    if (SELECT_TOOLS.includes(id)) return "select";
    if (shapes.includes(id)) return "shape";
    if (BRUSH_TOOLS.includes(id)) return "brush";
    if (AUTO_TOOLS.includes(id)) return "auto";
    return id === EDIT_TOOL ? "edit" : "custom";
}
