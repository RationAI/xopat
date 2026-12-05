/**
 * A destination that refuses a change is authoritative: the change must not
 * stay on screen. The hard part is reverting the *right* one — dispatch is
 * queued, so by the time op N is refused the top of the undo stack is rarely
 * op N, and `history.undo()` is offered to every provider before it touches the
 * buffer at all.
 *
 * These vectors pin that the resource reverts through its own history handle,
 * exactly once, for exactly the refused op — and that a guard refusal still
 * happens before anything is committed at all.
 */
import { test, expect } from "@xopat/test-harness";

globalThis.window = globalThis.window ?? globalThis;

// `history.ts` is a browser script extending OSD's event bus; give it one.
class EventSource {
    constructor() { this._h = new Map(); }
    addHandler(name, fn) { (this._h.get(name) ?? this._h.set(name, []).get(name)).push(fn); }
    removeHandler(name, fn) {
        const l = this._h.get(name);
        if (l) this._h.set(name, l.filter(x => x !== fn));
    }
    raiseEvent(name, payload) { for (const fn of this._h.get(name) ?? []) fn(payload); }
}
// Another suite in this worker may have installed its own OSD stub; only the
// piece history.ts needs has to be present.
globalThis.OpenSeadragon = globalThis.OpenSeadragon ?? {};
globalThis.OpenSeadragon.EventSource = globalThis.OpenSeadragon.EventSource ?? EventSource;

const { IOResourceImpl } = await import("../../../src/classes/io/io-resource.ts");
const { XOpatHistory } = await import("../../../src/classes/history.ts");

/** Sink layer that answers whatever the test tells it to. */
function makePipeline({ refuse = () => false } = {}) {
    const dispatched = [];
    const guards = [];
    return {
        dispatched,
        guards,
        refusals: [],
        isEnabled: () => true,
        async dispatch(ctx, payload) {
            dispatched.push({ direction: ctx.direction, itemId: ctx.itemId, payload });
            if (refuse(ctx)) {
                return { ok: false, refused: true, reason: "nope", code: "W_TEST_REFUSED" };
            }
            return { ok: true };
        },
        runGuards(ctx, payload) {
            for (const g of guards) {
                const r = g(ctx, payload);
                if (r && !r.ok) return r;
            }
            return { ok: true };
        },
        emitQueueEvent_(name, payload) { this.refusals.push({ name, payload }); },
        surfaceRefusal_() {},
    };
}

function makeResource(pipeline) {
    return new IOResourceImpl({
        ownerUid: "module.test",
        ownerId: "test",
        xoType: "module",
        pipeline,
        def: {
            name: "thing",
            identityOf: (item) => String(item?.id ?? ""),
            coalesce: true,
            persistOutbox: false,
        },
    });
}

/** Real history, so provider interception and buffer state are the real thing. */
function installHistory() {
    const history = new XOpatHistory(99);
    globalThis.window.APPLICATION_CONTEXT = { history };
    return history;
}

const drain = async (resource, history) => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
    await resource.flush();
    await history.whenIdle();
    for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** A tiny world the apply/inverseApply closures mutate. */
function makeWorld(initial = []) {
    const items = new Map(initial.map(i => [i.id, i]));
    return {
        items,
        has: (id) => items.has(id),
        add: (item) => items.set(item.id, item),
        remove: (id) => items.delete(id),
    };
}

test("a refused delete puts the item back", { tag: ["@unit"] }, async () => {
    const pipeline = makePipeline({ refuse: (ctx) => ctx.direction === "delete" });
    const history = installHistory();
    const resource = makeResource(pipeline);
    const item = { id: "A", shape: "polygon" };
    const world = makeWorld([item]);

    resource.delete("A", {
        apply: () => world.remove("A"),
        inverseApply: () => world.add(item),
        inversePayload: item,
    });
    expect(world.has("A")).toBe(false);       // optimistic local commit

    await drain(resource, history);

    expect(world.has("A")).toBe(true);        // …undone by the refusal
    // No inverse op on the wire: the delete never reached the destination.
    expect(pipeline.dispatched).toHaveLength(1);
    expect(pipeline.dispatched[0].direction).toBe("delete");
});

test("a refusal reverts its own op, not whatever is on top of the stack", { tag: ["@unit"] }, async () => {
    // Only the first op is refused; a second, unrelated op lands after it.
    let seen = 0;
    const pipeline = makePipeline({ refuse: () => seen++ === 0 });
    const history = installHistory();
    const resource = makeResource(pipeline);
    const a = { id: "A" }, b = { id: "B" };
    const world = makeWorld([a, b]);

    resource.delete("A", {
        apply: () => world.remove("A"),
        inverseApply: () => world.add(a),
        inversePayload: a,
    });
    resource.delete("B", {
        apply: () => world.remove("B"),
        inverseApply: () => world.add(b),
        inversePayload: b,
    });

    await drain(resource, history);

    expect(world.has("A")).toBe(true);        // refused → restored
    expect(world.has("B")).toBe(false);       // accepted → stays deleted
});

test("a history provider that swallows undo cannot block the revert", { tag: ["@unit"] }, async () => {
    const pipeline = makePipeline({ refuse: () => true });
    const history = installHistory();
    history.registerProvider({
        importance: 100,
        async undo() { return true; },        // claims every undo
        async redo() { return true; },
        canUndo() { return true; },
        canRedo() { return true; },
    });
    const resource = makeResource(pipeline);
    const item = { id: "A" };
    const world = makeWorld([item]);

    resource.delete("A", {
        apply: () => world.remove("A"),
        inverseApply: () => world.add(item),
        inversePayload: item,
    });
    await drain(resource, history);

    expect(world.has("A")).toBe(true);
});

test("an op the user already undid is not reverted twice", { tag: ["@unit"] }, async () => {
    const pipeline = makePipeline({ refuse: () => true });
    const history = installHistory();
    const resource = makeResource(pipeline);
    const item = { id: "A" };
    const world = makeWorld([item]);
    let inverseRuns = 0;

    resource.delete("A", {
        apply: () => world.remove("A"),
        inverseApply: () => { inverseRuns++; world.add(item); },
        inversePayload: item,
    });
    await history.whenIdle();
    await history.undo();                     // user undoes before the refusal lands
    await drain(resource, history);

    expect(inverseRuns).toBe(1);
    expect(world.has("A")).toBe(true);
});

test("revert is the default; opting out keeps the local change", { tag: ["@unit"] }, async () => {
    const pipeline = makePipeline({ refuse: () => true });
    const history = installHistory();
    const resource = makeResource(pipeline);
    const item = { id: "A" };
    const world = makeWorld([item]);

    resource.delete("A", {
        apply: () => world.remove("A"),
        inverseApply: () => world.add(item),
        inversePayload: item,
        rollbackOnAsyncRefuse: false,
    });
    await drain(resource, history);

    expect(world.has("A")).toBe(false);       // divergence, explicitly chosen
});

test("a guard refusal commits nothing and dispatches nothing", { tag: ["@unit"] }, async () => {
    const pipeline = makePipeline();
    const history = installHistory();
    pipeline.guards.push((ctx) => ctx.direction === "pre-delete"
        ? { ok: false, refused: true, reason: "denied", code: "W_PERM_DENIED" }
        : { ok: true });
    const resource = makeResource(pipeline);
    const item = { id: "A" };
    const world = makeWorld([item]);
    let applied = false;

    const result = resource.delete("A", {
        apply: () => { applied = true; world.remove("A"); },
        inverseApply: () => world.add(item),
        inversePayload: item,
    });

    expect(result.ok).toBe(false);
    expect(applied).toBe(false);
    expect(world.has("A")).toBe(true);
    await drain(resource, history);
    expect(pipeline.dispatched).toHaveLength(0);
    expect(history.hasStackUndo()).toBe(false);   // nothing recorded either
});

test("canDelete reports the veto without committing or dispatching", { tag: ["@unit"] }, async () => {
    const pipeline = makePipeline();
    installHistory();
    pipeline.guards.push(() => ({ ok: false, refused: true, reason: "denied", code: "W_PERM_DENIED" }));
    const resource = makeResource(pipeline);

    const veto = resource.canDelete("A");
    expect(veto.ok).toBe(false);
    expect(veto.code).toBe("W_PERM_DENIED");
    expect(pipeline.dispatched).toHaveLength(0);
});

/**
 * A create refused while the user kept editing the item: the update/delete
 * queued behind it must not be sent (the destination has no record to apply
 * them to), and their rollback must not resurrect the item the create's own
 * rollback removed.
 */
function makeGatedPipeline() {
    let release;
    const gate = new Promise(r => { release = r; });
    const pipeline = makePipeline({ refuse: (ctx) => ctx.direction === "create" && ctx.itemId === undefined });
    const plain = pipeline.dispatch.bind(pipeline);
    let first = true;
    pipeline.dispatch = async (ctx, payload) => {
        if (first) { first = false; await gate; }
        return plain(ctx, payload);
    };
    return { pipeline, release: () => release() };
}

test("ops queued behind a refused create are dropped unsent and not reverted", { tag: ["@unit"] }, async () => {
    const { pipeline, release } = makeGatedPipeline();
    const history = installHistory();
    const resource = makeResource(pipeline);
    const world = makeWorld();
    const item = { id: "A", v: 1 };
    const runs = { create: 0, update: 0, del: 0 };

    resource.create(item, {
        apply: () => world.add(item),
        inverseApply: () => { runs.create++; world.remove("A"); },
    });
    for (let i = 0; i < 10; i++) await Promise.resolve();   // create is in flight
    const upd = resource.update("A", { id: "A", v: 2 }, {
        apply: () => world.add({ id: "A", v: 2 }),
        inverseApply: () => { runs.update++; world.add(item); },
    });
    const del = resource.delete("A", {
        apply: () => world.remove("A"),
        inverseApply: () => { runs.del++; world.add({ id: "A", v: 2 }); },
    });
    release();
    await drain(resource, history);

    expect(pipeline.dispatched.map(d => d.direction)).toEqual(["create"]);
    // The pending update was superseded by the delete (coalescing); the delete is dropped.
    expect((await upd.settled).payload?.coalesced).toBe(true);
    expect((await del.settled).code).toBe("W_IO_PREDECESSOR_REFUSED");
    expect(runs).toEqual({ create: 1, update: 0, del: 0 });
    expect(world.has("A")).toBe(false);
    const dropped = pipeline.refusals.filter(e => e.name === "io:dropped");
    expect(dropped.map(e => e.payload.direction)).toEqual(["delete"]);
    expect(dropped[0].payload.cause.code).toBe("W_TEST_REFUSED");
});

test("followers of a create that was not rolled back are dropped and reverted", { tag: ["@unit"] }, async () => {
    const { pipeline, release } = makeGatedPipeline();
    const history = installHistory();
    const resource = makeResource(pipeline);
    const world = makeWorld();
    const item = { id: "A", v: 1 };
    let updateReverts = 0;

    resource.create(item, { apply: () => world.add(item), rollbackOnAsyncRefuse: false });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    resource.update("A", { id: "A", v: 2 }, {
        apply: () => world.add({ id: "A", v: 2 }),
        inverseApply: () => { updateReverts++; world.add(item); },
    });
    release();
    await drain(resource, history);

    expect(pipeline.dispatched.map(d => d.direction)).toEqual(["create"]);
    expect(updateReverts).toBe(1);
    expect(world.items.get("A")).toBe(item);
});

test("a later create of the same item is still sent", { tag: ["@unit"] }, async () => {
    const { pipeline, release } = makeGatedPipeline();
    const history = installHistory();
    // No coalescing: otherwise the delete and the second create cancel out before dispatch.
    const resource = new IOResourceImpl({
        ownerUid: "module.test", ownerId: "test", xoType: "module", pipeline,
        def: { name: "thing", identityOf: (i) => String(i?.id ?? ""), coalesce: false, persistOutbox: false },
    });
    const world = makeWorld();
    const item = { id: "A" };

    resource.create(item, { apply: () => world.add(item), inverseApply: () => world.remove("A") });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    resource.delete("A", { apply: () => world.remove("A"), inverseApply: () => world.add(item) });
    const again = resource.create(item, { apply: () => world.add(item), inverseApply: () => world.remove("A") });
    release();
    await drain(resource, history);

    // The delete is dropped; the second create is its own op (the stub refuses it too).
    expect(pipeline.dispatched.map(d => d.direction)).toEqual(["create", "create"]);
    expect(pipeline.refusals.filter(e => e.name === "io:dropped").map(e => e.payload.direction)).toEqual(["delete"]);
    expect((await again.settled).code).toBe("W_TEST_REFUSED");
});
