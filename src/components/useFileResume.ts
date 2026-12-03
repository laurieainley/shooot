import { useState } from 'react'
import type { JobKind, JobState } from '../render/renderJob'
import type { ExportPlan } from '../utils/exportPlans'
import { resumeIntoFile, saveExportToFile } from './renderRequest'

export type FileResume = {
    /** Asking whether it may still write to the picked file (a permission prompt may be open): Resume is disabled meanwhile. */
    asking: boolean
    /** It may not write there any more: the offer asks where to save instead. */
    repick: boolean
    /** Resume into the job's picked file (call from the click). */
    resume: (plan: ExportPlan) => void
    /** Pick where to save, then carry on (call from the click). */
    choose: (plan: ExportPlan) => void
}

/**
 * Resuming an unfinished render that was saving into a picked file. "Choose where to save…" belongs to the saved job it was asked for:
 * once another render has run (the saved job is a newer one, or none) it is forgotten.
 */
export function useFileResume(kind: Exclude<JobKind, 'clip'>, job: JobState | null, long: boolean): FileResume {
    const [asking, setAsking] = useState(false)
    const [repickFor, setRepickFor] = useState<number | null>(null)
    const repick = !!job && repickFor !== null && repickFor === (job.updatedAt ?? 0)
    return {
        asking,
        repick,
        resume: (plan) => {
            if (!job?.targetFile || asking) return
            const at = job.updatedAt ?? 0
            setAsking(true)
            void resumeIntoFile(kind, plan, job.targetFile, long)
                .then((ok) => setRepickFor(ok ? null : at))
                .finally(() => setAsking(false))
        },
        choose: (plan) => {
            setRepickFor(null)
            void saveExportToFile(kind, plan, long)
        },
    }
}
