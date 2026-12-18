/**
 * RequestScheduler — a per-origin admission gate for *background* HTTP.
 *
 * The browser serves at most ~6 concurrent HTTP/1.1 connections per host. When
 * tiles and long-lived work (e.g. LLM vision-inference RPCs) resolve to the same
 * origin (tiles proxied through the app server), those slow POSTs occupy
 * connection slots and interactive tile requests queue behind them — navigation
 * stalls. There is otherwise no cross-cutting priority across all the native
 * `fetch` traffic in the app.
 *
 * This scheduler is the single client-side concurrency bound for background
 * traffic. Only the `background`, `background-urgent` and `interactive` priorities
 * are gated; `high`/`normal` requests never
 * enter here, which is what keeps the tile hot path free of it. Both
 * `HttpClient.request` and `HttpClient.fetchRaw` accept `priority` and consult
 * the scheduler only for those three values — `fetchRaw` is used for BOTH
 * tile downloads (normal, ungated) and bulk metadata/listing traffic
 * (background, gated), so the lane is chosen per call, not per method.
 * Background admission is capped per origin so a bounded share of the
 * connection pool is always left for tiles, and the cap drops further while
 * tiles are actively loading:
 *
 *   - busy (any viewer's `imageLoader.jobsInProgress > 0`) → {@link _busyLimit}
 *   - idle                                                 → {@link _idleLimit}
 *
 * With the defaults (2 idle / **0 busy**) background HARD-yields while tiles load —
 * tiles get the whole ~6-slot pool — while idle it runs 2 at a time. To keep
 * background from freezing under sustained navigation, a queued request that has
 * waited `maxStarveMs` (default 1500) is admitted anyway, capped at
 * {@link STARVE_MAX_INFLIGHT}=1. A ~150 ms lane heartbeat re-checks admission so a
 * busy→idle transition resumes background within ~150 ms without tile-event wiring.
 * All three are plain performance preferences (non-security, so `getOption` is
 * fine) — `requestSchedulerBgIdle` / `requestSchedulerBgBusy` /
 * `requestSchedulerMaxStarveMs`.
 *
 * **Reserved urgent slot.** Some background traffic is latency-critical rather
 * than bulk: live dictation transcription is useless if it lands 10 s late, and a
 * dropped/aborted segment loses words permanently. Callers mark it with
 * {@link AcquireOptions.jumpQueue} (`priority: "background-urgent"`), which — beyond
 * queue-jumping — reserves {@link DEFAULT_URGENT_RESERVED}=1 concurrent slot that is
 * granted *even while tiles load*, and shortens its starvation window to
 * {@link DEFAULT_URGENT_STARVE_MS}=250 ms. Bulk background still hard-yields at
 * busy-limit 0, so tiles keep all but one connection slot. Knobs:
 * `requestSchedulerUrgentReserved` / `requestSchedulerUrgentStarveMs`.
 *
 * **Interactive lane.** Work the user is actively waiting on but that is not tile
 * traffic — a report submit fanning out several inference RPCs — is neither bulk
 * (2 at a time, 0 while tiles load) nor safe to send unbounded (`"normal"` skips
 * the scheduler and competes with tiles freely). `priority: "interactive"`
 * ({@link AcquireOptions.lane}) is admitted while the origin's TOTAL scheduled
 * in-flight count (every class) is under {@link DEFAULT_INTERACTIVE_IDLE}=4 when
 * idle, {@link DEFAULT_INTERACTIVE_BUSY}=3 while tiles load — a bound on the
 * connection pool, not on the lane alone, so the rest of the pool always stays
 * with tiles. It waits while an urgent waiter is queued, and goes ahead of bulk.
 * It counts toward the bulk limit (bulk yields to it) but never toward urgent's
 * capacity, nor toward bulk's starvation escape — so dictation keeps its slots
 * and bulk never freezes behind a long interactive call. A full interactive lane
 * never blocks bulk queued behind it. Both limits are at least 1 (the lane has
 * no starvation escape of its own). Knobs:
 * `requestSchedulerInteractiveIdle` / `requestSchedulerInteractiveBusy`.
 *
 * Exposed as `APPLICATION_CONTEXT.requestScheduler` (constructed by the
 * application-context factory alongside `httpClient` / `networkStatus`).
 * `HttpClient.request` / `fetchRaw` acquire a slot when the caller passes one of
 * the gated priorities; inference + transcription RPCs and the z-plane
 * prefetcher tag their traffic that way.
 */

/** Admission class of one waiter. */
export type SchedulerLaneKind = "bulk" | "urgent" | "interactive";

interface AcquireOptions {
    /** Aborts a *queued* wait — a superseded/cancelled caller frees its slot. */
    signal?: AbortSignal;
    /**
     * Admission class (see the file header). Defaults to `"bulk"`, or `"urgent"`
     * when {@link jumpQueue} is set.
     */
    lane?: SchedulerLaneKind;
    /**
     * Same as `lane: "urgent"`, kept for existing callers.
     * Enqueue ahead of bulk background waiters AND claim the reserved urgent slot
     * (see the file header): admitted even while tiles load, with a 250 ms
     * starvation window instead of 1500 ms. For latency-sensitive background
     * traffic — e.g. dictation transcription, where a late or aborted request
     * loses spoken words. FIFO is preserved among jumpers.
     */
    jumpQueue?: boolean;
}

interface Lane {
    inFlight: number;
    /** Subset of `inFlight` admitted as urgent — bounded by `_urgentReserved`. */
    urgentInFlight: number;
    /** Subset of `inFlight` admitted as interactive — bounded by the interactive limit. */
    interactiveInFlight: number;
    queue: Array<{
        grant: () => void;
        reject: (reason?: any) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
        /** Wall-clock enqueue time, for anti-starvation admission. */
        enqueuedAt: number;
        /** Admission class; the queue is kept ordered urgent → interactive → bulk. */
        kind: SchedulerLaneKind;
    }>;
    /** ~RETRY_INTERVAL_MS heartbeat while `queue` is non-empty (picks up busy→idle + starvation). */
    retryTimer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_IDLE_LIMIT = 2;
/** While tiles load, admit ZERO background (tiles take the whole pool); starvation is the escape. */
const DEFAULT_BUSY_LIMIT = 0;
/** A queued background request waiting this long is admitted even while busy, so it never freezes. */
const DEFAULT_MAX_STARVE_MS = 1500;
/** Max concurrent background admitted *via starvation* while busy — keep tiles maximally free. */
const STARVE_MAX_INFLIGHT = 1;
/** Concurrent slots held open for `jumpQueue` traffic regardless of the busy cap. */
const DEFAULT_URGENT_RESERVED = 1;
/** Starvation window for `jumpQueue` waiters that exceed the reserved slots. */
const DEFAULT_URGENT_STARVE_MS = 250;
/**
 * Interactive is admitted while the origin's total scheduled in-flight count is
 * below this (no tiles loading). Below the ~6-socket HTTP/1.1 pool on purpose.
 */
const DEFAULT_INTERACTIVE_IDLE = 4;
/** Same bound while tiles load — leaves at least half the pool to tiles. */
const DEFAULT_INTERACTIVE_BUSY = 3;
/** Re-check cadence while the queue is backed up (no tile-event wiring needed). */
const RETRY_INTERVAL_MS = 150;

function abortReason(signal?: AbortSignal): any {
    if (signal && (signal as any).reason !== undefined) return (signal as any).reason;
    try { return new DOMException("Aborted", "AbortError"); }
    catch (_) { const e = new Error("Aborted"); (e as any).name = "AbortError"; return e; }
}

/** One origin's entry in {@link RequestScheduler.stats}. */
export interface RequestSchedulerOriginStats {
    inFlight: number;
    urgentInFlight: number;
    interactiveInFlight: number;
    queued: number;
    urgentQueued: number;
    interactiveQueued: number;
    bgLimit: number;
    urgentSlots: number;
    interactiveLimit: number;
    busy: boolean;
    oldestWaitMs: number;
}

export class RequestScheduler {
    private static _instance: RequestScheduler | null = null;

    private _lanes = new Map<string, Lane>();
    private _idleLimit = DEFAULT_IDLE_LIMIT;
    private _busyLimit = DEFAULT_BUSY_LIMIT;
    private _maxStarveMs = DEFAULT_MAX_STARVE_MS;
    private _urgentReserved = DEFAULT_URGENT_RESERVED;
    private _urgentStarveMs = DEFAULT_URGENT_STARVE_MS;
    private _interactiveIdle = DEFAULT_INTERACTIVE_IDLE;
    private _interactiveBusy = DEFAULT_INTERACTIVE_BUSY;
    private _limitsRead = false;

    private constructor() {}

    /** Lazy singleton accessor. */
    static instance(): RequestScheduler {
        if (!RequestScheduler._instance) {
            RequestScheduler._instance = new RequestScheduler();
        }
        return RequestScheduler._instance;
    }

    /**
     * Acquire a background slot for `origin`. Resolves with a `release()` once a
     * slot is free (immediately when under the current cap, otherwise FIFO). If
     * `signal` aborts while queued, the entry is dropped and the promise rejects
     * so a stale caller never wastes a slot. `release()` is idempotent.
     */
    acquire(origin: string, opts: AcquireOptions = {}): Promise<() => void> {
        const { signal } = opts;
        if (signal?.aborted) return Promise.reject(abortReason(signal));

        const kind: SchedulerLaneKind = opts.lane === "interactive" || opts.lane === "urgent" || opts.lane === "bulk"
            ? opts.lane
            : (opts.jumpQueue ? "urgent" : "bulk");
        const lane = this._lane(origin);
        return new Promise<() => void>((resolve, reject) => {
            const grant = () => {
                lane.inFlight++;
                if (kind === "urgent") lane.urgentInFlight++;
                else if (kind === "interactive") lane.interactiveInFlight++;
                let released = false;
                resolve(() => {
                    if (released) return;
                    released = true;
                    lane.inFlight--;
                    if (kind === "urgent") lane.urgentInFlight--;
                    else if (kind === "interactive") lane.interactiveInFlight--;
                    this._pump(origin);
                });
            };

            // Fast path: nobody of a class that must go first is waiting, and the
            // class's own rule admits now. An urgent caller may take its reserved
            // slot immediately — it must not queue behind bulk waiters that the
            // busy cap is (correctly) holding back. Interactive waits behind any
            // queued urgent. Queued interactive waiters do not hold bulk back:
            // they are bounded by their own limit, not by a free slot bulk could use.
            const noneAhead = kind === "urgent"
                ? !lane.queue.some((q) => q.kind === "urgent")
                : kind === "interactive"
                    ? !lane.queue.some((q) => q.kind === "urgent" || q.kind === "interactive")
                    : !lane.queue.some((q) => q.kind !== "interactive");
            if (noneAhead && this._canAdmit(lane, kind, 0)) {
                grant();
                return;
            }

            const entry: Lane["queue"][number] = { grant, reject, signal, enqueuedAt: Date.now(), kind };
            if (signal) {
                entry.onAbort = () => {
                    const i = lane.queue.indexOf(entry);
                    if (i >= 0) lane.queue.splice(i, 1);
                    this._syncRetryTimer(origin, lane);
                    reject(abortReason(signal));
                };
                signal.addEventListener("abort", entry.onAbort, { once: true });
            }
            // Keep the queue ordered urgent → interactive → bulk, FIFO within a class.
            const rank = (k: SchedulerLaneKind) => (k === "urgent" ? 0 : k === "interactive" ? 1 : 2);
            let i = 0;
            while (i < lane.queue.length && rank(lane.queue[i]!.kind) <= rank(kind)) i++;
            lane.queue.splice(i, 0, entry);
            // Attempt admission now (covers idle-with-queue: a slot may be free but
            // FIFO made us queue) and arm the heartbeat for whatever stays queued.
            this._pump(origin);
        });
    }

    /** Debug/verify snapshot: per-origin background occupancy and the live caps. */
    stats(): Record<string, RequestSchedulerOriginStats> {
        this._ensureLimits();
        const busy = this._busy();
        const limit = busy ? this._busyLimit : this._idleLimit;
        const interactiveLimit = busy ? this._interactiveBusy : this._interactiveIdle;
        const now = Date.now();
        const out: Record<string, RequestSchedulerOriginStats> = {};
        for (const [origin, lane] of this._lanes) {
            const count = (k: SchedulerLaneKind) => lane.queue.reduce((n, q) => n + (q.kind === k ? 1 : 0), 0);
            out[origin] = {
                inFlight: lane.inFlight,
                urgentInFlight: lane.urgentInFlight,
                interactiveInFlight: lane.interactiveInFlight,
                queued: lane.queue.length,
                urgentQueued: count("urgent"),
                interactiveQueued: count("interactive"),
                bgLimit: limit,
                urgentSlots: this._urgentReserved,
                interactiveLimit,
                busy,
                // The queue is ordered by class, not age: take the oldest of all.
                oldestWaitMs: lane.queue.reduce((m, q) => Math.max(m, now - q.enqueuedAt), 0),
            };
        }
        return out;
    }

    private _lane(origin: string): Lane {
        let lane = this._lanes.get(origin);
        if (!lane) { lane = { inFlight: 0, urgentInFlight: 0, interactiveInFlight: 0, queue: [], retryTimer: null }; this._lanes.set(origin, lane); }
        return lane;
    }

    /**
     * Admit queued waiters (called on release, on enqueue, and on the retry
     * heartbeat). Each class is admitted from its own FIFO head: urgent first,
     * then interactive, then bulk. Bulk normally admits up to `bgLimit` (0 while
     * tiles load); its head is also admitted once it has starved (`maxStarveMs`),
     * capped at `STARVE_MAX_INFLIGHT`, so background never freezes under sustained
     * tile load. A queued urgent waiter holds both interactive and bulk back; a
     * queued interactive waiter does not hold bulk back (it waits on its own limit).
     */
    private _pump(origin: string): void {
        const lane = this._lanes.get(origin);
        if (!lane) return;
        for (;;) {
            const urgent = lane.queue.find((q) => q.kind === "urgent");
            const interactive = urgent ? undefined : lane.queue.find((q) => q.kind === "interactive");
            const bulk = urgent ? undefined : lane.queue.find((q) => q.kind === "bulk");
            const entry = [urgent, interactive, bulk].find(
                (q) => q && this._canAdmit(lane, q.kind, Date.now() - q.enqueuedAt));
            if (!entry) break;
            lane.queue.splice(lane.queue.indexOf(entry), 1);
            if (entry.onAbort && entry.signal) entry.signal.removeEventListener("abort", entry.onAbort);
            entry.grant();
        }
        this._syncRetryTimer(origin, lane);
    }

    /**
     * Whether a waiter of `kind` that has waited `waitedMs` may be admitted right
     * now. Interactive: while the origin's total scheduled in-flight count is under
     * the interactive limit (a pool bound — see the file header). Urgent: under the
     * live cap counted without interactive, else into a reserved slot, else via a
     * short starvation escape. Bulk: under the live cap counted WITH interactive
     * (bulk yields to it), else via the starvation escape counted without it, so a
     * long interactive call can never freeze bulk.
     */
    private _canAdmit(lane: Lane, kind: SchedulerLaneKind, waitedMs: number): boolean {
        if (kind === "interactive") return lane.inFlight < this._interactiveLimit();
        const background = lane.inFlight - lane.interactiveInFlight;
        if (kind === "urgent") {
            const slots = this._urgentSlots();
            if (background < this._bgLimit()) return true;
            if (lane.urgentInFlight < slots) return true;
            return waitedMs >= this._urgentStarveMs
                && background < Math.max(STARVE_MAX_INFLIGHT, slots);
        }
        if (lane.inFlight < this._bgLimit()) return true;
        return waitedMs >= this._maxStarveMs
            && background < STARVE_MAX_INFLIGHT;
    }

    private _interactiveLimit(): number {
        this._ensureLimits();
        return this._busy() ? this._interactiveBusy : this._interactiveIdle;
    }

    /** Concurrent slots held open for urgent traffic irrespective of the busy cap. */
    private _urgentSlots(): number {
        this._ensureLimits();
        return this._urgentReserved;
    }

    /** Keep a ~RETRY_INTERVAL_MS heartbeat alive iff the queue is non-empty. */
    private _syncRetryTimer(origin: string, lane: Lane): void {
        if (lane.queue.length > 0) {
            if (lane.retryTimer === null) {
                lane.retryTimer = setTimeout(() => { lane.retryTimer = null; this._pump(origin); }, RETRY_INTERVAL_MS);
            }
        } else if (lane.retryTimer !== null) {
            clearTimeout(lane.retryTimer);
            lane.retryTimer = null;
        }
    }

    private _bgLimit(): number {
        this._ensureLimits();
        return this._busy() ? this._busyLimit : this._idleLimit;
    }

    /** True while any viewer is actively loading tiles — reserve the pool then. */
    private _busy(): boolean {
        try {
            const vm = (globalThis as any).VIEWER_MANAGER;
            const viewers: any[] = vm?.viewers;
            if (!Array.isArray(viewers)) return false;
            for (const v of viewers) {
                if ((v?.imageLoader?.jobsInProgress || 0) > 0) return true;
            }
        } catch (_) { /* degrade to "idle" — never block on a probe failure */ }
        return false;
    }

    /** Read the perf caps once, lazily (getOption isn't ready at construction). */
    private _ensureLimits(): void {
        if (this._limitsRead) return;
        try {
            const ac = (globalThis as any).APPLICATION_CONTEXT;
            if (ac && typeof ac.getOption === "function") {
                // No caller defaults: the DEFAULT_* constants already seed the
                // private fields, and a literal here would shadow the
                // deployment `ENV.setup` value (see getOption precedence).
                const idle = Number(ac.getOption("requestSchedulerBgIdle"));
                const busy = Number(ac.getOption("requestSchedulerBgBusy"));
                const starve = Number(ac.getOption("requestSchedulerMaxStarveMs"));
                const urgent = Number(ac.getOption("requestSchedulerUrgentReserved"));
                const urgentStarve = Number(ac.getOption("requestSchedulerUrgentStarveMs"));
                const interactiveIdle = Number(ac.getOption("requestSchedulerInteractiveIdle"));
                const interactiveBusy = Number(ac.getOption("requestSchedulerInteractiveBusy"));
                if (Number.isFinite(idle) && idle >= 1) this._idleLimit = Math.floor(idle);
                if (Number.isFinite(busy) && busy >= 0) this._busyLimit = Math.floor(busy);
                if (Number.isFinite(starve) && starve >= 0) this._maxStarveMs = Math.floor(starve);
                if (Number.isFinite(urgent) && urgent >= 0) this._urgentReserved = Math.floor(urgent);
                if (Number.isFinite(urgentStarve) && urgentStarve >= 0) this._urgentStarveMs = Math.floor(urgentStarve);
                if (Number.isFinite(interactiveIdle) && interactiveIdle >= 1) this._interactiveIdle = Math.floor(interactiveIdle);
                // >= 1: the interactive lane has no starvation escape, so 0 would
                // hang it for as long as any viewer loads tiles.
                if (Number.isFinite(interactiveBusy) && interactiveBusy >= 1) this._interactiveBusy = Math.floor(interactiveBusy);
                this._limitsRead = true;
            }
        } catch (_) { /* keep defaults */ }
    }
}
