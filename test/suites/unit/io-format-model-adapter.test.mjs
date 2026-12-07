/**
 * A domain's owner may change the model its data travels in — the annotation
 * engine switch did: the WebGL engine took over the `annotations` domain with a
 * model of its own, while formats other elements registered there (DICOM SR,
 * EMPAIA, third-party codecs) speak the fabric engine's model.
 *
 * Pinned here: the owner installs a model adapter once, and every such format —
 * registered before or after — is served through it, unchanged in its own
 * source; formats declaring the owner's model pass as they are; removing the
 * adapter restores the originals; unregistering still works on adapted formats.
 */
import { test, expect, fromRoot } from "@xopat/test-harness";

const { IOFormatRegistry } = await import(fromRoot("src/classes/io/io-formats.ts"));

const D = "annotations";
/** A codec of the "old" model: objects with `points`. */
const legacy = (id) => ({
    domain: D, id, title: id, extensions: [".x"],
    encode: (model) => JSON.stringify({ old: model.objects.map(o => o.points) }),
    decode: (data) => ({ objects: JSON.parse(data).old.map(points => ({ points })) }),
});
/** Adapter: new model `{items:[{xy}]}` ⇄ old model `{objects:[{points}]}`. */
const adapter = {
    model: "gl",
    adapt: (f) => ({
        ...f,
        encode: (model, fctx) => f.encode({ objects: model.items.map(i => ({ points: i.xy })) }, fctx),
        decode: async (data, fctx) => ({ items: (await f.decode(data, fctx)).objects.map(o => ({ xy: o.points })) }),
    }),
};

test("formats of the old model registered before and after the adapter are both served through it @unit", async () => {
    const r = new IOFormatRegistry();
    r.register(legacy("before"));
    r.setModelAdapter(D, adapter);
    r.register(legacy("after"));
    for (const id of ["before", "after"]) {
        const text = await r.encode(D, id, { items: [{ xy: [1, 2] }] });
        expect(JSON.parse(text)).toEqual({ old: [[1, 2]] });
        expect((await r.decode(D, id, text)).model).toEqual({ items: [{ xy: [1, 2] }] });
        expect(r.get(D, id).model).toBe("gl");
    }
});

test("a format declaring the owner's model is not wrapped @unit", async () => {
    const r = new IOFormatRegistry();
    r.setModelAdapter(D, adapter);
    const own = { domain: D, id: "native", title: "n", extensions: [".json"], model: "gl",
        encode: (m) => JSON.stringify(m), decode: (d) => JSON.parse(d) };
    r.register(own);
    expect(await r.encode(D, "native", { items: [] })).toBe('{"items":[]}');
});

test("removing the adapter restores the original codecs; unregister works on adapted ones @unit", async () => {
    const r = new IOFormatRegistry();
    const off = r.register(legacy("x"));
    const remove = r.setModelAdapter(D, adapter);
    remove();
    expect(JSON.parse(await r.encode(D, "x", { objects: [{ points: [3] }] }))).toEqual({ old: [[3]] });
    r.setModelAdapter(D, adapter);
    off();
    expect(r.has(D, "x")).toBe(false);
});

test("other domains are untouched @unit", async () => {
    const r = new IOFormatRegistry();
    r.setModelAdapter(D, adapter);
    r.register({ ...legacy("y"), domain: "scores" });
    expect(r.get("scores", "y").model).toBeUndefined();
});

test("a format the adapter cannot serve is withheld, not served with the wrong model @unit", () => {
    const r = new IOFormatRegistry();
    r.setModelAdapter(D, { model: "gl", adapt: () => { throw new Error("no"); } });
    const errors = []; const orig = console.error; console.error = (...a) => errors.push(a);
    try { r.register(legacy("bad")); } finally { console.error = orig; }
    expect(r.has(D, "bad")).toBe(false);
    expect(errors.length).toBe(1);
});
