/**
 * A built-in tool reused under another id still draws.
 *
 * `Tool.id` is the registry identity — the toolbar marks the active tool by it
 * and `annotation-drawn` reports it — so an extension that offers a built-in
 * drawing under its own entry (EMPAIA's "draw region and analyse") sets `id` on
 * the instance it creates. `DragShapeTool` used to pick its geometry with
 * `switch (this.id)`: relabelled, it drew no preview and created nothing.
 */
import { test, expect } from "@xopat/test-harness";
import { makeBuilder } from "./build-helper.mjs";

const { build, cleanup } = makeBuilder("tool-identity");
const { DragShapeTool } = await build("tools");
test.afterAll(cleanup);

const VIEW = { m: [1, 0, 0, 1, 0, 0], scale: 1, cssW: 800, cssH: 600, dpr: 1 };

function drag(tool) {
    tool.onPress({ x: 100, y: 100 }, {});
    tool.onDrag({ x: 240, y: 180 }, {});
    tool.onRelease();
}

for (const shape of ["rect", "ellipse", "line", "arrow"]) {
    test(`${shape} draws the same under an alias id`, () => {
        const make = (alias) => {
            const created = [];
            const tool = new DragShapeTool({ view: () => VIEW, requestRender() {}, create: rec => created.push(rec) }, shape);
            if (alias) tool.id = alias;
            drag(tool);
            return created;
        };
        const plain = make();
        const aliased = make("x-alias");
        expect(plain).toHaveLength(1);
        expect(aliased, "the relabelled tool still creates its shape").toHaveLength(1);
        expect(aliased[0].type).toBe(plain[0].type);
        expect(aliased[0].rings).toEqual(plain[0].rings);
    });
}

test("the id defaults to the shape", () => {
    const tool = new DragShapeTool({ view: () => VIEW, requestRender() {}, create() {} }, "ellipse");
    expect(tool.id).toBe("ellipse");
    expect(tool.shape).toBe("ellipse");
});
