/**
 * What a region on the slide is going through: an analysis running on it, or
 * the last one that used it having failed.
 *
 * The canvas shows it (a marching outline, a label with the app and its
 * progress) so a run started from the context menu is visible where the user
 * is looking, not only in a list. Pure — testable without an engine; the module
 * applies the answer as transient annotation styles and props.
 */

import { displayStatus, FAILED_JOB_STATUSES, type Job } from "./types";

export type RegionRunState = "running" | "failed";

export interface RegionRun {
    state: RegionRunState;
    jobId: string;
    /** 0..1 when the app reports it. */
    progress?: number;
}

const at = (job: Job) => Number(job?.ended_at ?? job?.started_at ?? job?.created_at ?? 0);

/**
 * Region server id → its state, decided by the NEWEST job that used it: a
 * re-run that succeeded clears an older failure, and a region that is only an
 * input of finished, healthy runs gets no entry at all.
 *
 * `membersOf(jobId)` adds regions the job consumed through a collection (its
 * `inputs` name the collection, not them).
 */
export function regionRuns(jobs: Job[], membersOf: (jobId: string) => Iterable<string> = () => []): Map<string, RegionRun> {
    const newest = new Map<string, Job>();
    for (const job of jobs ?? []) {
        const id = String(job?.id ?? "");
        if (!id || job.status === "ASSEMBLY" || job.status === "NONE") continue;
        const regions = new Set<string>([
            ...Object.values(job.inputs ?? {}).filter(Boolean).map(String),
            ...membersOf(id),
        ]);
        for (const region of regions) {
            const known = newest.get(region);
            if (!known || at(job) >= at(known)) newest.set(region, job);
        }
    }
    const out = new Map<string, RegionRun>();
    for (const [region, job] of newest) {
        const status = displayStatus(job);
        if (status === "SCHEDULED" || status === "RUNNING" || status === "READY") {
            const progress = Number(job.progress);
            out.set(region, {
                state: "running", jobId: String(job.id),
                ...(job.progress !== undefined && job.progress !== null && Number.isFinite(progress)
                    ? { progress: Math.max(0, Math.min(1, progress)) } : {}),
            });
        } else if (status && FAILED_JOB_STATUSES.has(status)) {
            out.set(region, { state: "failed", jobId: String(job.id) });
        }
    }
    return out;
}
