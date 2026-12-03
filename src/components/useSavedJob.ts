import { useEffect, useState } from 'react'
import { discardJob, loadJob, missingUnits, type JobKind, type JobState } from '../render/renderJob'

/**
 * The saved render of this kind worth offering to resume: none when some of its finished parts are gone (the browser cleared the site's storage);
 * the render itself then discards it and starts from the beginning (see loadResumableJob), noting why in the diagnostics.
 */
export async function offeredJob(kind: JobKind): Promise<JobState | null> {
    const j = await loadJob(kind)
    if (!j || j.kind !== kind || j.unitsDone <= 0) return null
    const gone = await missingUnits(j)
    return gone && gone.length > 0 ? null : j
}

/** An unfinished render of this kind saved by an earlier session (re-read whenever a render stops). */
export function useSavedJob(kind: JobKind, busy: boolean): { job: JobState | null; discard: () => Promise<void> } {
    const [job, setJob] = useState<JobState | null>(null)
    useEffect(() => {
        if (busy) { setJob(null); return }
        let live = true
        void offeredJob(kind).then((j) => { if (live) setJob(j) }, () => { if (live) setJob(null) })
        return () => { live = false }
    }, [kind, busy])
    const discard = async (): Promise<void> => { await discardJob(kind); setJob(null) }
    return { job, discard }
}
