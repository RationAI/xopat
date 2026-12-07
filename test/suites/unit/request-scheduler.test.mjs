/**
 * RequestScheduler admission rules.
 *
 * The scheduler is the only bound on client background traffic per origin, and
 * nothing tested it. These vectors pin its contract:
 *
 *   - bulk `background`: 2 in flight when idle, 0 while tiles load, with a
 *     starvation escape (1500 ms, at most 1 in flight);
 *   - urgent (`background-urgent`): queued ahead of bulk, one reserved slot that
 *     is granted even while tiles load, and a 250 ms starvation window;
 *   - interactive (`interactive`): user-blocking work, admitted while the
 *     origin's TOTAL scheduled in-flight count is under 4 idle / 3 busy; it
 *     counts against the bulk limit (bulk yields) but not against urgent's
 *     capacity or bulk's starvation escape; queued behind urgent, ahead of bulk.
 *
 * Time is driven through a stubbed `Date.now` and explicit pumps, so no vector
 * depends on real timer scheduling.
 */
import { test, expect } from "@xopat/test-harness";

globalThis.window = globalThis.window ?? globalThis;

const { RequestScheduler } = await import("../../../src/classes/app/request-scheduler.ts");

const ORIGIN = "https://app.example";

/** A fresh scheduler (bypasses the singleton) with a controllable clock and tile-load state. */
function setup({ options = {}, busy = false } = {}) {
    const state = { busy, now: 1_000_000 };
    globalThis.APPLICATION_CONTEXT = { getOption: (key) => options[key] };
    globalThis.VIEWER_MANAGER = { viewers: [{ imageLoader: { get jobsInProgress() { return state.busy ? 1 : 0; } } }] };
    const realNow = Date.now;
    Date.now = () => state.now;
    const sched = new RequestScheduler();
    const granted = [];
    /** Acquire a slot, recording the grant order under `name`. */
    const take = (name, opts = {}) => {
        const p = sched.acquire(ORIGIN, opts).then((release) => { granted.push(name); return release; });
        p.catch(() => {});
        return p;
    };
    const flush = () => new Promise((r) => setTimeout(r, 0));
    const advance = async (ms) => { state.now += ms; sched._pump(ORIGIN); await flush(); };
    const cleanup = () => {
        Date.now = realNow;
        for (const lane of sched._lanes.values()) if (lane.retryTimer) clearTimeout(lane.retryTimer);
        delete globalThis.APPLICATION_CONTEXT;
        delete globalThis.VIEWER_MANAGER;
    };
    return { sched, state, take, granted, flush, advance, cleanup };
}

test("idle: bulk background runs 2 at a time, FIFO", async () => {
    const s = setup();
    try {
        const a = s.take("a"); s.take("b"); s.take("c");
        await s.flush();
        expect(s.granted).toEqual(["a", "b"]);
        (await a)();
        await s.flush();
        expect(s.granted).toEqual(["a", "b", "c"]);
    } finally { s.cleanup(); }
});

test("busy: bulk background hard-yields, then starves through one slot at 1500 ms", async () => {
    const s = setup({ busy: true });
    try {
        s.take("a"); s.take("b");
        await s.flush();
        expect(s.granted).toEqual([]);
        await s.advance(1499);
        expect(s.granted).toEqual([]);
        await s.advance(1);
        expect(s.granted).toEqual(["a"]);
        await s.advance(5000);
        expect(s.granted).toEqual(["a"]);
    } finally { s.cleanup(); }
});

test("busy -> idle resumes queued bulk on the next pump", async () => {
    const s = setup({ busy: true });
    try {
        s.take("a"); s.take("b");
        await s.flush();
        s.state.busy = false;
        await s.advance(0);
        expect(s.granted).toEqual(["a", "b"]);
    } finally { s.cleanup(); }
});

test("urgent: reserved slot granted while tiles load, queued ahead of bulk", async () => {
    const s = setup({ busy: true });
    try {
        s.take("bulk");
        s.take("u1", { jumpQueue: true });
        s.take("u2", { jumpQueue: true });
        await s.flush();
        expect(s.granted).toEqual(["u1"]);
        const st = s.sched.stats()[ORIGIN];
        expect(st.urgentInFlight).toBe(1);
        expect(st.urgentQueued).toBe(1);
        expect(s.sched._lanes.get(ORIGIN).queue.map((q) => q.kind)).toEqual(["urgent", "bulk"]);
    } finally { s.cleanup(); }
});

test("urgent: second urgent waiter does not starve-admit past max(1, reserved)", async () => {
    const s = setup({ busy: true });
    try {
        s.take("u1", { jumpQueue: true });
        s.take("u2", { jumpQueue: true });
        await s.flush();
        await s.advance(250);
        expect(s.granted).toEqual(["u1"]);
    } finally { s.cleanup(); }
});

test("urgent: idle uses the ordinary limit before the reserved slot", async () => {
    const s = setup();
    try {
        s.take("u1", { jumpQueue: true });
        s.take("u2", { jumpQueue: true });
        s.take("u3", { jumpQueue: true });
        await s.flush();
        expect(s.granted).toEqual(["u1", "u2"]);
    } finally { s.cleanup(); }
});

test("abort while queued rejects and frees the queue", async () => {
    const s = setup({ busy: true });
    try {
        const ctl = new AbortController();
        const p = s.take("a", { signal: ctl.signal });
        await s.flush();
        ctl.abort();
        await expect(p).rejects.toBeTruthy();
        expect(s.sched.stats()[ORIGIN].queued).toBe(0);
    } finally { s.cleanup(); }
});

test("release is idempotent", async () => {
    const s = setup();
    try {
        const release = await s.take("a");
        release(); release();
        expect(s.sched.stats()[ORIGIN].inFlight).toBe(0);
    } finally { s.cleanup(); }
});

test("deployment knobs override the defaults", async () => {
    const s = setup({ options: { requestSchedulerBgIdle: 3 } });
    try {
        s.take("a"); s.take("b"); s.take("c"); s.take("d");
        await s.flush();
        expect(s.granted).toEqual(["a", "b", "c"]);
    } finally { s.cleanup(); }
});

// ---- interactive lane -------------------------------------------------------

test("interactive: 4 in flight when idle, beyond the bulk limit", async () => {
    const s = setup();
    try {
        for (let i = 0; i < 6; i++) s.take(`i${i}`, { lane: "interactive" });
        await s.flush();
        expect(s.granted).toEqual(["i0", "i1", "i2", "i3"]);
        expect(s.sched.stats()[ORIGIN].interactiveInFlight).toBe(4);
        expect(s.sched.stats()[ORIGIN].interactiveQueued).toBe(2);
    } finally { s.cleanup(); }
});

test("interactive: 3 in flight while tiles load", async () => {
    const s = setup({ busy: true });
    try {
        for (let i = 0; i < 6; i++) s.take(`i${i}`, { lane: "interactive" });
        await s.flush();
        expect(s.granted).toEqual(["i0", "i1", "i2"]);
    } finally { s.cleanup(); }
});

test("interactive: the limit bounds the origin's total in flight, not the lane alone", async () => {
    const s = setup();
    try {
        s.take("b0"); s.take("b1");
        for (let i = 0; i < 4; i++) s.take(`i${i}`, { lane: "interactive" });
        await s.flush();
        // 2 bulk already hold sockets: interactive may only fill the pool up to 4.
        expect(s.granted).toEqual(["b0", "b1", "i0", "i1"]);
    } finally { s.cleanup(); }
});

test("interactive: urgent keeps its idle capacity while interactive is in flight", async () => {
    const s = setup();
    try {
        for (let i = 0; i < 4; i++) s.take(`i${i}`, { lane: "interactive" });
        s.take("u1", { jumpQueue: true });
        s.take("u2", { jumpQueue: true });
        await s.flush();
        expect(s.granted).toEqual(["i0", "i1", "i2", "i3", "u1", "u2"]);
    } finally { s.cleanup(); }
});

test("interactive: does not jump a queued urgent waiter", async () => {
    const s = setup({ busy: true });
    try {
        const u1 = s.take("u1", { jumpQueue: true });
        s.take("u2", { jumpQueue: true });
        s.take("i0", { lane: "interactive" });
        await s.flush();
        expect(s.granted).toEqual(["u1"]);
        (await u1)();
        await s.flush();
        expect(s.granted).toEqual(["u1", "u2", "i0"]);
    } finally { s.cleanup(); }
});

test("interactive: bulk still starves through while interactive is in flight", async () => {
    const s = setup({ busy: true });
    try {
        s.take("i0", { lane: "interactive" });
        s.take("i1", { lane: "interactive" });
        s.take("bulk");
        await s.flush();
        expect(s.granted).toEqual(["i0", "i1"]);
        await s.advance(1500);
        expect(s.granted).toEqual(["i0", "i1", "bulk"]);
    } finally { s.cleanup(); }
});

test("interactive: a busy limit below 1 is refused (the lane has no starvation escape)", async () => {
    for (const bad of [0, null, ""]) {
        const s = setup({ busy: true, options: { requestSchedulerInteractiveBusy: bad } });
        try {
            s.take("i0", { lane: "interactive" });
            await s.flush();
            expect(s.granted).toEqual(["i0"]);
        } finally { s.cleanup(); }
    }
});

test("stats: oldestWaitMs reports the oldest waiter, not the queue head", async () => {
    const s = setup({ busy: true, options: { requestSchedulerUrgentReserved: 0 } });
    try {
        s.take("bulk");
        await s.flush();
        s.state.now += 1000;
        s.take("u0", { jumpQueue: true });
        await s.flush();
        expect(s.sched._lanes.get(ORIGIN).queue[0].kind).toBe("urgent");
        expect(s.sched.stats()[ORIGIN].oldestWaitMs).toBe(1000);
    } finally { s.cleanup(); }
});

test("interactive: queued ahead of bulk, behind urgent", async () => {
    const s = setup({ busy: true });
    try {
        s.take("bulk");
        s.take("i0", { lane: "interactive" });
        s.take("u0", { jumpQueue: true });
        await s.flush();
        expect(s.granted).toEqual(["i0", "u0"]);
        const order = s.sched._lanes.get(ORIGIN).queue.map((q) => q.kind);
        expect(order).toEqual(["bulk"]);
    } finally { s.cleanup(); }
});

test("queue order: urgent, then interactive, then bulk", async () => {
    const s = setup({ busy: true, options: { requestSchedulerUrgentReserved: 0 } });
    try {
        // No reserved slot while busy: u0 queues, and holds the interactive waiters.
        s.take("bulk");
        s.take("u0", { jumpQueue: true });
        s.take("i0", { lane: "interactive" });
        s.take("i1", { lane: "interactive" });
        await s.flush();
        expect(s.granted).toEqual([]);
        expect(s.sched._lanes.get(ORIGIN).queue.map((q) => q.kind)).toEqual(["urgent", "interactive", "interactive", "bulk"]);
        await s.advance(250);
        expect(s.granted).toEqual(["u0", "i0", "i1"]);
    } finally { s.cleanup(); }
});

test("interactive: a full interactive lane does not block bulk behind it", async () => {
    const s = setup({ options: { requestSchedulerInteractiveIdle: 1 } });
    try {
        s.take("i0", { lane: "interactive" });
        s.take("i1", { lane: "interactive" });
        s.take("bulk");
        await s.flush();
        // i0 occupies one of the two bulk-limit slots too (bulk yields to interactive),
        // so one bulk request still fits.
        expect(s.granted).toEqual(["i0", "bulk"]);
    } finally { s.cleanup(); }
});

test("interactive: bulk yields — interactive in flight counts against the bulk limit", async () => {
    const s = setup();
    try {
        s.take("i0", { lane: "interactive" });
        s.take("i1", { lane: "interactive" });
        s.take("bulk");
        await s.flush();
        expect(s.granted).toEqual(["i0", "i1"]);
    } finally { s.cleanup(); }
});

test("interactive knobs override the defaults", async () => {
    const s = setup({ options: { requestSchedulerInteractiveIdle: 2 } });
    try {
        for (let i = 0; i < 4; i++) s.take(`i${i}`, { lane: "interactive" });
        await s.flush();
        expect(s.granted).toEqual(["i0", "i1"]);
    } finally { s.cleanup(); }
});
