/**
 * The registry behind a tutorial step's `visible` key.
 *
 * What these pin: a panel named by consecutive steps is held once (releasing
 * and taking it again would make it blink, and an overlay menu would animate
 * shut under the highlight), and every hold is undone exactly once, also when a
 * target throws.
 */
import { test, expect } from "@xopat/test-harness";

const { TourTargets } = await import("../../../src/classes/app/tutorial/tour-targets.ts");

function setup(...ids) {
    const targets = new TourTargets(), log = [];
    for (const id of ids) {
        targets.register(id, { hold: part => {
            const name = part === undefined ? id : `${id}/${part}`;
            log.push(`+${name}`);
            return () => log.push(`-${name}`);
        } });
    }
    return { targets, log };
}

test("a target named by consecutive steps stays held @unit", () => {
    const { targets, log } = setup("menu", "window");
    targets.hold(["menu"]);
    targets.hold(["menu", "window"]);
    expect(log).toEqual(["+menu", "+window"]);
    targets.hold(["window"]);
    expect(log).toEqual(["+menu", "+window", "-menu"]);
    targets.releaseAll();
    targets.releaseAll();
    expect(log).toEqual(["+menu", "+window", "-menu", "-window"]);
});

test("a new target is taken before the former one is released @unit", () => {
    const { targets, log } = setup("menu", "window");
    targets.hold(["menu"]);
    targets.hold(["window"]);
    expect(log).toEqual(["+menu", "+window", "-menu"]);
});

test("the part after the colon reaches the target, a full name wins @unit", () => {
    const { targets, log } = setup("side-menu", "side-menu:data");
    targets.hold(["side-menu:shaders", "side-menu:data"]);
    expect(log).toEqual(["+side-menu/shaders", "+side-menu:data"]);
});

test("an unknown or failing target does not stop the others @unit", () => {
    const { targets, log } = setup("menu");
    targets.register("broken", { hold: () => { throw new Error("no"); } });
    targets.register("stuck", { hold: () => () => { throw new Error("no"); } });
    targets.hold(["missing", "broken", "stuck", "menu"]);
    targets.releaseAll();
    expect(log).toEqual(["+menu", "-menu"]);
});

test("removing a registration leaves a later one of the same id @unit", () => {
    const { targets } = setup();
    const first = targets.register("window", { hold: () => {} });
    const second = targets.register("window", { hold: () => {} });
    first();
    expect(targets.has("window")).toBe(true);
    second();
    expect(targets.has("window")).toBe(false);
});
