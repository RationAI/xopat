/**
 * Lock policies and privacy providers: what an integration says about flags the
 * module carries but cannot give a meaning to on its own.
 *
 * `locked` is the user's own lock, `readOnly` a lock imposed from outside. Who
 * may release a lock, and why an annotation is locked at all, is known only to
 * whoever owns the data — a policy states that once, and every reader (the
 * edit tools, the padlock, a list badge, the context menu) follows.
 *
 * `private` is likewise inert until something in the deployment acts on it:
 * the toggle is offered only while a privacy provider is registered.
 *
 * Policies run when an annotation is about to be edited or its lock is shown —
 * never per frame and never per annotation in view.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import type {AnnotationRecord, LockState} from "./types";

/**
 * Returns a partial override of the state so far, or nothing for "no opinion".
 * Policies compose in registration order. Must be cheap and free of side effects.
 */
export type LockPolicy = (record: AnnotationRecord, state: LockState) => Partial<LockState> | void;

const NONE: LockState = Object.freeze({locked: false, mutable: true, releasable: true});
const USER: LockState = Object.freeze({locked: true, mutable: false, releasable: true});
const IMPOSED: LockState = Object.freeze({locked: true, mutable: false, releasable: false});

/** The lock state the flags alone give. */
export function baseLockState(locked: boolean, readOnly: boolean): LockState {
    return readOnly ? IMPOSED : locked ? USER : NONE;
}

/**
 * Fields a lock does not cover: discussion and filing are not the annotation
 * (the fabric engine's lock guard draws the same line).
 */
const LOCK_EXEMPT = new Set(["comments", "layerId"]);

/** Absent, null and false are one value here: records drop unset flags. */
const isUnset = (v: unknown) => v === undefined || v === null || v === false;

function sameValue(a: any, b: any): boolean {
    if (a === b || (isUnset(a) && isUnset(b))) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!sameValue(a[k], b[k])) return false;
    return true;
}

/**
 * Whether a lock in `state` lets `before` become `after` (null = deleted). An
 * immutable annotation may still be commented on and filed under another layer,
 * and its `locked` flag may be toggled when the lock is releasable — nothing else.
 */
export function lockAllows(state: LockState, before: AnnotationRecord, after: AnnotationRecord | null): boolean {
    if (state.mutable) return true;
    if (!after) return false;
    let lockToggled = false;
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (LOCK_EXEMPT.has(k) || sameValue((before as any)[k], (after as any)[k])) continue;
        if (k !== "locked") return false;
        lockToggled = true;
    }
    return !lockToggled || state.releasable;
}

type Listener = () => void;

export class PolicyRegistry {
    private readonly _lock = new Map<string, LockPolicy>();
    private readonly _privacy = new Map<string, object>();
    private readonly _listeners = new Set<Listener>();

    on(fn: Listener): () => void {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    private _emit() {
        for (const fn of Array.from(this._listeners)) fn();
    }

    /** Are lock policies registered (callers skip building a record when not). */
    get hasLockPolicies(): boolean {
        return this._lock.size > 0;
    }

    /** Re-registering under the same owner replaces. Returns the function that removes it. */
    registerLockPolicy(ownerId: string, policy: LockPolicy): () => void {
        if (typeof ownerId !== "string" || !ownerId) throw new Error("annotations-gl: registerLockPolicy needs an owner id");
        if (typeof policy !== "function") throw new Error("annotations-gl: registerLockPolicy needs a function");
        this._lock.set(ownerId, policy);
        this._emit();
        return () => {
            if (this._lock.get(ownerId) !== policy) return;
            this._lock.delete(ownerId);
            this._emit();
        };
    }

    /**
     * Lock state of a record. A policy that throws has no opinion, so a broken
     * rule cannot lock every annotation.
     */
    lockState(record: AnnotationRecord, onError?: (ownerId: string, e: unknown) => void): LockState {
        let state = baseLockState(!!record.locked, !!record.readOnly);
        for (const [ownerId, policy] of this._lock) {
            try {
                const patch = policy(record, state);
                if (!patch || typeof patch !== "object") continue;
                const next: LockState = {...state};
                if (typeof patch.locked === "boolean") next.locked = patch.locked;
                if (typeof patch.mutable === "boolean") next.mutable = patch.mutable;
                if (typeof patch.releasable === "boolean") next.releasable = patch.releasable;
                if (typeof patch.reason === "string") next.reason = patch.reason.slice(0, 512);
                state = next;
            } catch (e) {
                onError?.(ownerId, e);
            }
        }
        return state;
    }

    /** Declare that something here acts on `private`. Returns the function that withdraws it. */
    registerPrivacyProvider(ownerId: string): () => void {
        if (typeof ownerId !== "string" || !ownerId) throw new Error("annotations-gl: registerPrivacyProvider needs an owner id");
        const token = {};
        this._privacy.set(ownerId, token);
        this._emit();
        return () => {
            if (this._privacy.get(ownerId) !== token) return;
            this._privacy.delete(ownerId);
            this._emit();
        };
    }

    get privacySupported(): boolean {
        return this._privacy.size > 0;
    }
}
