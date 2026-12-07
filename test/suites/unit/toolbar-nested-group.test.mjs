/**
 * A nested ToolbarGroup is a slot of its selectable parent, addressed by its
 * `itemID` — the brush pair of the annotation toolbar lost its highlight when
 * the parent knew it only by its DOM id.
 */
import { test, expect, installVan } from "@xopat/test-harness";

let dom, ToolbarGroup, ToolbarItem;
const previous = { add: globalThis.addEventListener, node: globalThis.Node };
test.beforeAll(async () => {
    dom = await installVan();
    // BaseComponent listens for layout changes on window; the stub document has no Node class.
    if (typeof globalThis.addEventListener !== "function") globalThis.addEventListener = () => {};
    if (typeof globalThis.Node !== "function") globalThis.Node = class Node {};
    ({ ToolbarGroup } = await import("../../../ui/classes/components/toolbar/toolbarGroup.mjs"));
    ({ ToolbarItem } = await import("../../../ui/classes/components/toolbar/toolbarItem.mjs"));
});
test.afterAll(() => {
    dom?.restore();
    if (previous.add === undefined) delete globalThis.addEventListener;
    if (previous.node === undefined) delete globalThis.Node;
});

const tick = () => new Promise(r => setTimeout(r, 0));
const primary = item => item._button.classMap.selection === "btn-primary";

test("selecting a nested group by its itemID highlights the item it holds", async () => {
    const a = new ToolbarItem({ itemID: "a", icon: "ph-cursor" });
    const b1 = new ToolbarItem({ itemID: "b1", icon: "ph-paint-brush" });
    const b2 = new ToolbarItem({ itemID: "b2", icon: "ph-eraser" });
    const inner = new ToolbarGroup({ id: "inner-dom-id", itemID: "brushes", selectable: true }, b1, b2);
    const outer = new ToolbarGroup({ id: "outer", selectable: true, defaultSelected: "a" }, a, inner);
    expect(inner.itemID).toBe("brushes");
    outer.create();
    await tick();
    expect(primary(a)).toBe(true);

    outer.setSelected("brushes", false);
    inner.setSelected("b2", false);
    await tick();
    expect(primary(a)).toBe(false);
    expect(primary(b2)).toBe(true);
    expect(primary(b1)).toBe(false);

    outer.setSelected("a", false);
    await tick();
    expect(primary(b2)).toBe(false);
    expect(primary(a)).toBe(true);
});

test("a toggle item reports its state through aria-pressed and its tooltip", () => {
    const item = new ToolbarItem({ itemID: "t", icon: "ph-crop", label: "off", toggle: true });
    item.create();
    expect(item._button.propertiesMap["aria-pressed"]).toBe("false");
    item.setPressed(true, "on");
    expect(item._button.propertiesMap["aria-pressed"]).toBe("true");
    expect(item._button.propertiesMap.title).toBe("on");
    // Never the selection colour a tool gets.
    expect(item._button.classMap.selection).toBeUndefined();
});
