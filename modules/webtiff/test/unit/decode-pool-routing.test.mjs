/**
 * Where the proxy pool sends files and reads, and when it lets a worker go.
 *
 * The memory bug this pins: every tile went to the least busy worker, so every
 * worker opened every slide and each slide's block cache was paid once per
 * worker. A slide now lives on at most `workersPerFile` workers, an idle worker
 * with a large heap is recycled, a crashed one is replaced, and a failed open
 * leaves nothing behind.
 *
 * Fake workers stand in for `decode.proxy.worker.mjs`: they answer the same ops
 * and report a configurable heap, so routing is tested without wasm.
 */
import { test, expect } from "@xopat/test-harness";
import { ProxyDecoderPool, CachedByteSource } from "../../decode-pool.mjs";

/** A stand-in for the proxy worker. `hold` keeps reads pending until released. */
class FakeWorker {
    constructor(registry, behaviour = {}) {
        this.listeners = { message: new Set(), error: new Set() };
        this.opened = new Set();
        this.reads = 0;
        this.terminated = false;
        this.heapBytes = behaviour.heapBytes ?? 0;
        this.failOpen = behaviour.failOpen ?? false;
        this.held = [];
        this.hold = false;
        this.id = registry.length;
        registry.push(this);
        setTimeout(() => this.emit({ kind: "ready" }), 0);
    }
    addEventListener(type, fn) { this.listeners[type]?.add(fn); }
    removeEventListener(type, fn) { this.listeners[type]?.delete(fn); }
    emit(data) { for (const fn of [...this.listeners.message]) fn({ data }); }
    crash() { for (const fn of [...this.listeners.error]) fn({ message: "boom" }); }
    terminate() { this.terminated = true; }
    reply(id, ok, result) {
        setTimeout(() => this.emit(ok ? { id, ok, result } : { id, ok, error: result }), 0);
    }
    postMessage(message) {
        if (message.kind === "bytes" || message.op === "abort") return;
        switch (message.op) {
            case "init": return this.reply(message.id, true, { buildInfo: {} });
            case "open":
                if (this.failOpen) return this.reply(message.id, false, { message: "open-failed" });
                this.opened.add(message.srcId);
                return this.reply(message.id, true, { remoteId: message.srcId * 100, meta: { directories: [] } });
            case "read":
                this.reads++;
                if (this.hold) {
                    this.held.push(() => this.reply(message.id, true, { header: {}, bands: [], packs: [] }));
                    return;
                }
                return this.reply(message.id, true, { header: {}, bands: [], packs: [] });
            case "close":
                return this.reply(message.id, true, { files: [], cacheBytes: 0, heapBytes: this.heapBytes });
            case "stats":
                return this.reply(message.id, true, { files: [], cacheBytes: 0, heapBytes: this.heapBytes });
        }
    }
    release() { for (const fn of this.held.splice(0)) fn(); }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const bytes = () => new Uint8Array(4096);

function makePool(options = {}, behaviour = () => ({})) {
    const workers = [];
    const pool = new ProxyDecoderPool({
        size: 4,
        recycleHeapBytes: 0,
        ...options,
        createWorker: () => new FakeWorker(workers, behaviour(workers.length)),
    });
    return { pool, workers };
}

test("new files go to the worker holding the fewest files @unit", async () => {
    const { pool, workers } = makePool();
    await pool.open(bytes());
    await pool.open(bytes());
    await pool.open(bytes());
    const counts = workers.map(w => w.opened.size);
    expect(counts.filter(c => c === 1).length).toBe(3);
    expect(Math.max(...counts)).toBe(1);
});

test("a busy file spreads to at most workersPerFile workers @unit", async () => {
    const { pool, workers } = makePool({ workersPerFile: 2 });
    const { id } = await pool.open(bytes());
    for (const worker of workers) worker.hold = true;

    // One tick's worth of tiles, as an OSD update issues them.
    const reads = Array.from({ length: 8 }, () => pool.read(id, {}));
    await tick();
    const holders = workers.filter(w => w.opened.size > 0);
    expect(holders.length).toBe(2);
    // Reserved before the await: the burst did not all land on one worker.
    expect(Math.min(...holders.map(w => w.reads))).toBeGreaterThan(0);

    for (const worker of workers) { worker.hold = false; worker.release(); }
    await Promise.all(reads);
});

test("an idle file stays on its one worker @unit", async () => {
    const { pool, workers } = makePool({ workersPerFile: 2 });
    const { id } = await pool.open(bytes());
    for (let i = 0; i < 5; i++) await pool.read(id, {});
    expect(workers.filter(w => w.opened.size > 0).length).toBe(1);
});

test("closing the last file recycles a worker whose heap passed the threshold @unit", async () => {
    const { pool, workers } = makePool({ size: 1, recycleHeapBytes: 1000 }, () => ({ heapBytes: 5000 }));
    const { id } = await pool.open(bytes());
    pool.close(id);
    await tick();
    expect(workers[0].terminated).toBe(true);
    expect(workers.length).toBe(2);
    // The fresh worker serves the next slide.
    const next = await pool.open(bytes());
    await pool.read(next.id, {});
    expect(workers[1].reads).toBe(1);
});

test("a worker with a small heap, or still holding a file, is kept @unit", async () => {
    const { pool, workers } = makePool({ size: 1, recycleHeapBytes: 1000 }, () => ({ heapBytes: 10 }));
    const a = await pool.open(bytes());
    pool.close(a.id);
    await tick();
    expect(workers[0].terminated).toBe(false);

    workers[0].heapBytes = 5000;
    const b = await pool.open(bytes());
    const c = await pool.open(bytes());
    pool.close(b.id);
    await tick();
    expect(workers[0].terminated).toBe(false);   // c is still open on it
    pool.close(c.id);
    await tick();
    expect(workers[0].terminated).toBe(true);
});

test("a crashed worker is replaced and its file reopens elsewhere @unit", async () => {
    const { pool, workers } = makePool({ size: 2 });
    const { id } = await pool.open(bytes());
    const crashed = workers.find(w => w.opened.size > 0);
    crashed.crash();
    expect(crashed.terminated).toBe(true);
    expect(workers.length).toBe(3);

    await pool.read(id, {});
    expect(workers.filter(w => !w.terminated && w.opened.size > 0).length).toBe(1);
});

test("a failed open leaves no source behind @unit", async () => {
    const { pool } = makePool({ size: 1 }, () => ({ failOpen: true }));
    await expect(pool.open(bytes())).rejects.toThrow("open-failed");
    expect(pool._sources.size).toBe(0);
});

test("the byte cache is bounded by bytes, not by entries @unit", async () => {
    const source = {
        getSize: async () => 1 << 20,
        read: async (offset, length) => new Uint8Array(length),
    };
    const cache = new CachedByteSource(source, 300);
    await cache.read(0, 100);
    await cache.read(100, 100);
    await cache.read(200, 100);
    expect(cache.byteLength).toBe(300);
    await cache.read(300, 250);                 // one coalesced, larger range
    expect(cache.byteLength).toBeLessThanOrEqual(300);
    // The newest entry is kept even when it alone exceeds the budget.
    await cache.read(600, 400);
    expect(cache.byteLength).toBe(400);
});
