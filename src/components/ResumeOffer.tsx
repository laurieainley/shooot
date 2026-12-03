import type { JobState } from '../render/renderJob'
import { usePartsSave } from '../prepare/partsSave'

interface ResumeOfferProps {
    job: JobState
    /** The job can carry on: same plan and files as now. */
    matches: boolean
    filesLoaded: boolean
    busy: boolean
    /** The render was saving into a picked file it may no longer write to (moved, deleted or not allowed): ask where to save instead. */
    repick?: boolean
    onResume: () => void
    /** Pick where to save, then carry on. */
    onRepick?: () => void
    onDiscard: () => void
}

/** An unfinished render saved before a reload: resume it, or say why it can only start again. */
export function ResumeOffer({ job, matches, filesLoaded, busy: rendering, repick = false, onResume, onRepick, onDiscard }: ResumeOfferProps) {
    // Like Render: no resuming while a prepared parts file is being saved (it points at the cache's parts).
    const saving = usePartsSave((s) => s.phase === 'saving')
    const busy = rendering || saving
    const pct = Math.round((job.done / (job.total || 1)) * 100)
    const into = job.targetFile?.name
    return (
        <div className="resume-offer" role="region" aria-label="Unfinished render">
            {matches ? (
                <>
                    <p>
                        An unfinished render of <b>{job.outputName}</b> stopped at {pct}%.
                        {into && !repick && <> <span>Saving into <b>{into}</b>.</span></>}
                    </p>
                    {repick && <p role="alert">Can’t save into <b>{into}</b> any more (moved, deleted or not allowed). Choose where to save it to carry on.</p>}
                    <div className="flex flex-wrap gap-2">
                        {repick
                            ? <button type="button" className="btn-primary" disabled={busy} onClick={onRepick}>Choose where to save…</button>
                            : <button type="button" className="btn-primary" disabled={busy} onClick={onResume}>Resume render</button>}
                        <button type="button" className="btn-quiet" disabled={busy} onClick={onDiscard}>Discard</button>
                    </div>
                </>
            ) : (
                <>
                    <p>
                        {filesLoaded
                            ? <>An unfinished render of <b>{job.outputName}</b> ({pct}%) can’t be resumed: the files or the plan changed. Rendering starts again.</>
                            : <>An unfinished render of <b>{job.outputName}</b> ({pct}%) is waiting for its videos: relink them to resume.</>}
                    </p>
                    <div><button type="button" className="btn-quiet" disabled={busy} onClick={onDiscard}>Discard</button></div>
                </>
            )}
        </div>
    )
}
