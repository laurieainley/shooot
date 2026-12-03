import { useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useAppState } from '../state'
import { estimatePlanTime, highlightsExport, planOutput, sourceFactsFor, type ExportPlan, type ExportState, type PlanOutput } from '../utils/exportPlans'
import { resumeIntoFile, saveExportToFile, startExport } from './renderRequest'
import { useRenderJobs } from '../renderJobs'
import { usePartsSave } from '../prepare/partsSave'
import { useBaseline } from '../prepare/baseline'
import type { RenderQuality } from '../utils/renderSources'
import { applyStorageFit, qualityOptions, resolveHighlightsQuality, saveToFileQuality, type OutputQuality } from '../utils/outputQuality'
import { hasSavePicker } from '../utils/savePicker'
import { MissingFullFiles } from './MissingFullFiles'
import { OutputQualityField } from './OutputQualityField'
import { RenderStatus } from './RenderStatus'
import { ResumeOffer } from './ResumeOffer'
import { ExportActions } from './ExportActions'
import { COARSE_QUERY, useLayout, useMediaQuery } from './useMediaQuery'
import { useReencodeSupport } from './useReencodeSupport'
import { useSavedJob } from './useSavedJob'
import { useReusableParts } from './useReusableParts'
import { useStorageRoom } from './useStorageRoom'
import { renderSummaryLine } from '../utils/renderSummary'

/** Export highlights: quality (Original / 4K / 1080p), the Render button with its size and time, preview with proxies, and the render's progress. */
export function RenderHighlights() {
    // Only what the plan reads (not the playhead), so the panel does not re-plan the reel while the video plays.
    const st = useAppState(useShallow((s): ExportState => ({
        files: s.files, events: s.events, cumulativeOffsets: s.cumulativeOffsets,
        lengthBeforeGoalSec: s.lengthBeforeGoalSec, lengthAfterGoalSec: s.lengthAfterGoalSec, replayBeforeSec: s.replayBeforeSec,
        replayAfterSec: s.replayAfterSec, replaySpeed: s.replaySpeed, graphics: s.graphics, teams: s.teams, matchdayLabel: s.matchdayLabel,
        fullMatch: s.fullMatch, highlightsTeaser: s.highlightsTeaser, goalAreas: s.goalAreas,
    })))
    const choice = useAppState((s) => s.highlightsQuality)
    const setQuality = useAppState((s) => s.setHighlightsQuality)
    const { files } = st
    const layout = useLayout()
    // Original is the slowest option on a phone, so a phone defaults to 1080p until the user chooses.
    const phone = layout === 'phone' || layout === 'landscape'
    const coarse = useMediaQuery(COARSE_QUERY)
    const hasEvents = useAppState((s) => s.events.some((e) => !e.unlinked))
    const busy = useRenderJobs((s) => s.job?.phase === 'running')
    const baseline = useBaseline()
    const saved = useSavedJob('highlights', busy)
    const [note, setNote] = useState<string | null>(null)
    const [missing, setMissing] = useState<string[]>([])
    const [repick, setRepick] = useState(false)

    const hasProxies = files.some((f) => f.kind === 'proxy')
    const savingParts = usePartsSave((s) => s.phase === 'saving') // the parts file being saved points at the cache's parts
    const disabled = files.length === 0 || !hasEvents || savingParts
    const base = useMemo(() => {
        const p = highlightsExport(st, 'full')
        return { file: p.sources[p.cuts[0]?.sourceIndex ?? 0]?.file, seconds: p.seconds, bytes: p.bytes, plan: p }
    }, [st])
    const known = files[0]?.width && files[0]?.height ? { width: files[0].width, height: files[0].height } : null
    const { source, support } = useReencodeSupport(base.file, known)
    // The time hints follow the plan (ticked cards, captions, replays) and the footage, not a fixed multiple of the reel length.
    const facts = useMemo(() => sourceFactsFor(files, source), [files, source])
    const room = useStorageRoom(busy)
    // Parts of the last export that are still saved are not encoded again: the time hints count them out.
    const reusable = useReusableParts('highlights', base.plan, busy)
    // A choice that is not available here (4K on 1080p footage, a codec this browser cannot handle) renders as Original;
    // one that will not fit in the browser's storage gives way to the largest that does.
    const { options, effective, note: fitNote, privateHint } = applyStorageFit(
        qualityOptions({ source, support, seconds: base.seconds, originalBytes: base.bytes, time: (q) => estimatePlanTime(base.plan, q, facts, reusable(q)) }),
        room, resolveHighlightsQuality(choice, phone))

    const chosen = options.find((o) => o.id === effective) ?? options[0]

    // Saving into a picked file keeps the chosen quality even when it is too big for the browser's storage: that one is then written
    // straight into the file (not resumable); the rest are built in browser storage first, as a download is, so they can resume.
    const canSave = hasSavePicker()
    const first = canSave && !coarse
    const saveQuality = canSave ? saveToFileQuality(options, resolveHighlightsQuality(choice, phone), effective) : effective
    // Original highlights are never resumable (a stream copy, quick): saved, they stream into the file as before.
    const saveResumable = useMemo(() => highlightsExport(st, 'full', planOutput(saveQuality)).resumable, [st, saveQuality])
    const direct = !saveResumable || !!options.find((o) => o.id === saveQuality)?.noRoom
    /** The plan for this render, or null (and the missing full files listed) when some are not loaded. */
    const planFor = (quality: RenderQuality, output?: PlanOutput): ExportPlan | null => {
        const plan = highlightsExport(useAppState.getState(), quality, output)
        if (plan.missing.length > 0) { setMissing(plan.missing); return null }
        setMissing([])
        return plan
    }
    const saveToFile = (): void => {
        const plan = planFor('full', planOutput(saveQuality))
        if (plan) void saveExportToFile('highlights', plan, false, { direct }) // the picker opens first, inside the click
    }

    const run = (quality: RenderQuality, output?: PlanOutput): void => {
        const plan = planFor(quality, output)
        if (plan) startExport('highlights', quality, plan, false)
    }

    const job = saved.job
    // A saved render resumes as what it was: stream copy, a re-encode at either size, or the preview.
    const candidates: { quality: RenderQuality; output?: PlanOutput }[] = [{ quality: 'full' }, { quality: 'full', output: planOutput('4k') }, { quality: 'full', output: planOutput('1080p') }, { quality: 'preview' }]
    const matching = job ? candidates.find((c) => highlightsExport(useAppState.getState(), c.quality, c.output).signature === job.signature) : undefined
    // A render that was saving into a picked file carries on into it (asking again for permission from this click), else asks where to save.
    const resume = (): void => {
        const plan = planFor(matching!.quality, matching!.output)
        if (!plan) return
        if (!job?.targetFile) { startExport('highlights', matching!.quality, plan, false); return }
        void resumeIntoFile('highlights', plan, job.targetFile, false).then((ok) => setRepick(!ok))
    }
    const repickFile = (): void => {
        const plan = planFor(matching!.quality, matching!.output)
        if (plan) { setRepick(false); void saveExportToFile('highlights', plan, false) }
    }
    const summary = (q: OutputQuality): string => {
        const o = options.find((x) => x.id === q) ?? chosen
        return renderSummaryLine({ bytes: o.bytes, timeRange: o.timeRange, basis: o.timeBasis, seconds: base.seconds })
    }

    return (
        <div className="flex flex-col gap-2">
            <OutputQualityField name="highlights-quality" options={options} effective={effective} saveToFile={canSave ? { selected: saveQuality, first } : undefined} onChange={setQuality} fitNote={fitNote}>
                {privateHint && <span className="toggle-row__hint">Private windows have very little storage; use a normal window for a long reel.</span>}
            </OutputQualityField>
            <ExportActions noun="highlights" effective={effective} saveQuality={canSave ? saveQuality : null} saveFirst={first} direct={direct}
                disabled={disabled} busy={busy} baseline={baseline} summary={summary} onRender={() => run('full', planOutput(effective))} onSave={saveToFile} />
            {job && (
                <ResumeOffer job={job} matches={!!matching} filesLoaded={files.length > 0} busy={busy} repick={repick}
                    onResume={resume} onRepick={repickFile} onDiscard={() => { setRepick(false); void saved.discard() }} />
            )}
            {hasProxies && (
                <button onClick={() => run('preview')} disabled={disabled} className="btn-quiet w-full justify-center">
                    Preview with proxies
                </button>
            )}
            <MissingFullFiles missing={missing} onChange={(m, msg) => { setMissing(m); setNote(msg) }} onPreviewInstead={() => run('preview')} />
            {note && <p role="note" className="export-hint">{note}</p>}
            <RenderStatus kind="highlights" />
        </div>
    )
}
