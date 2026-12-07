/**
 * Change guards: an extension's say over a create / update / delete before it
 * is committed.
 *
 * A guard is a business rule of whoever owns part of the data ("an annotation
 * that a job is running on must not be edited", "every new annotation gets my
 * job id") — not a permission system. Who may export or persist at all is
 * decided by the IO pipeline's capability gates, ahead of this module.
 *
 * Guards are synchronous and run once, when the change is requested by a tool
 * or through the layer API. They do not run for undo/redo (the change was
 * accepted when it was made) nor for bulk import / IO restore.
 *
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import type {AnnotationRecord} from "./types";

export type ChangeKind = "create" | "update" | "delete";
/** `user`: a tool gesture or the delete key. `api`: a call on the layer. */
export type ChangeSource = "user" | "api";

export interface GuardChange {
    kind: ChangeKind;
    source: ChangeSource;
    viewer: unknown;
    layer: unknown;
    /** The annotation as it is (null for a create). Do not mutate. */
    before: AnnotationRecord | null;
    /** The annotation as it would become (null for a delete). Do not mutate; return a changed copy instead. */
    after: AnnotationRecord | null;
}

/**
 * `true`/`undefined` accepts. `false` or `{reason}` refuses — the reason is shown
 * to the user for their own gestures, so pass translated text. A returned record
 * replaces `after` (create/update only) and is validated like any input.
 */
export type GuardResult = boolean | void | {reason?: string} | AnnotationRecord;
export type Guard = (change: GuardChange) => GuardResult;

export interface GuardVerdict {
    ok: boolean;
    /** The (possibly replaced) record to commit. */
    after: AnnotationRecord | null;
    reason?: string;
    ownerId?: string;
}

const isRecord = (v: any): v is AnnotationRecord => !!v && typeof v === "object" && typeof v.type === "number" && Array.isArray(v.rings);

export class GuardRegistry {
    private readonly _guards: {ownerId: string; fn: Guard}[] = [];

    register(ownerId: string, fn: Guard): () => void {
        if (typeof ownerId !== "string" || !ownerId) throw new Error("annotations-gl: registerGuard needs an owner id");
        if (typeof fn !== "function") throw new Error("annotations-gl: registerGuard needs a function");
        const entry = {ownerId, fn};
        this._guards.push(entry);
        return () => {
            const i = this._guards.indexOf(entry);
            if (i >= 0) this._guards.splice(i, 1);
        };
    }

    get size(): number {
        return this._guards.length;
    }

    /**
     * Ask every guard, in registration order. A guard that throws refuses: a
     * broken rule must not let through what it was written to stop.
     */
    run(change: GuardChange, onError?: (ownerId: string, e: unknown) => void): GuardVerdict {
        let after = change.after;
        for (const {ownerId, fn} of this._guards) {
            let res: GuardResult;
            try {
                res = fn({...change, after});
            } catch (e) {
                onError?.(ownerId, e);
                return {ok: false, after, ownerId};
            }
            if (res === false) return {ok: false, after, ownerId};
            if (res === true || res === undefined || res === null) continue;
            if (isRecord(res)) {
                if (change.kind !== "delete") after = res;
                continue;
            }
            const reason = typeof (res as any).reason === "string" ? String((res as any).reason).slice(0, 512) : undefined;
            return {ok: false, after, reason, ownerId};
        }
        return {ok: true, after};
    }
}
