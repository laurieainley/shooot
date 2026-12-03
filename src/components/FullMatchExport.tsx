import { useMemo, useState } from 'react'
import { useAppState } from '../state'
import { useShallow } from 'zustand/react/shallow'
import { estimatePlanTime, fullMatchExport, planOutput, sourceFactsFor, type ExportPlan, type ExportState, type PlanOutput } from '../utils/exportPlans'
import { formatBytes, PHONE_SIZE_WARNING } from '../utils/fullMatch'
import { finalWhistleSec } from '../utils/matchClock'
import { linkedEvents } from '../utils/relink'
import type { RenderQuality } from '../utils/renderSources'
import { applyStorageFit, qualityOptions, saveToFileQuality, type OutputQuality } from '../utils/outputQuality'
import { hasSavePicker } from '../utils/savePicker'
import { fullMatchSummary, renderSummaryLine } from '../utils/renderSummary'
import { MAX_INTERVAL_MIN, MIN_INTERVAL_MIN, type ScoreBugMode } from '../utils/scoreBug'
import { ExportDisclosure } from './ExportDisclosure'
import { OutputQualityField } from './OutputQualityField'
import { MissingFullFiles } from './MissingFullFiles'
import { RenderStatus } from './RenderStatus'
import { ResumeOffer } from './ResumeOffer'
import { ExportActions } from './ExportActions'
import { resumeIntoFile, saveExportToFile, startExport } from './renderRequest'
import { useRenderJobs } from '../renderJobs'
import { usePartsSave } from '../prepare/partsSave'
import { useBaseline } from '../prepare/baseline'
import { COARSE_QUERY, useMediaQuery } from './useMediaQuery'
import { useSavedJob } from './useSavedJob'
import { useReencodeSupport } from './useReencodeSupport'
import { useReusableParts } from './useReusableParts'
import { useStorageRoom } from './useStorageRoom'
import { formatReelLength } from '../utils/reel'

const BUG_MODES: [ScoreBugMode, string][] = [['off', 'Off'], ['goals', 'After goals'], ['periodic', 'Periodic']]
const INTERVALS = Array.from({ length: MAX_INTERVAL_MIN - MIN_INTERVAL_MIN + 1 }, (_, i) => i + MIN_INTERVAL_MIN)

/** Export full match: every file end to end from Kick off to Final whistle, stream copied, with optional cards and score bug. */
export function FullMatchExport() {
    // Only what the plan reads (not the playhead), so the panel does not recompute while the video plays.
    const st = useAppState(useShallow((s): ExportState => ({
        files: s.files, events: s.events, cumulativeOffsets: s.cumulativeOffsets,
        lengthBeforeGoalSec: s.lengthBeforeGoalSec, lengthAfterGoalSec: s.lengthAfterGoalSec, replayBeforeSec: s.replayBeforeSec,
        replayAfterSec: s.replayAfterSec, replaySpeed: s.replaySpeed, graphics: s.graphics, teams: s.teams, matchdayLabel: s.matchdayLabel,
        fullMatch: s.fullMatch, highlightsTeaser: s.highlightsTeaser,
    })))
    const setFullMatch = useAppState((s) => s.setFullMatch)
    const { files, events, cumulativeOffsets, fullMatch } = st
    const phone = useMediaQuery(COARSE_QUERY)
    const busy = useRenderJobs((s) => s.job?.phase === 'running')
    const baseline = useBaseline()
    const saved = useSavedJob('fullMatch', busy)
    const [note, setNote] = useState<string | null>(null)
    const [missing, setMissing] = useState<string[]>([])
    const [repick, setRepick] = useState(false)

    const firstSource = useMemo(() => {
        const base = fullMatchExport(st, 'full')
        return { file: base.sources[base.cuts[0]?.sourceIndex ?? 0]?.file, seconds: base.seconds, bytes: base.bytes, plan: base }
    }, [st])
    const known = files[0]?.width && files[0]?.height ? { width: files[0].width, height: files[0].height } : null
    const { source, support } = useReencodeSupport(firstSource.file, known)
    const facts = useMemo(() => sourceFactsFor(files, source), [files, source])
    const room = useStorageRoom(busy)
    // Parts of the last export that are still saved are not encoded again: the time hints count them out.
    const reusable = useReusableParts('fullMatch', firstSource.plan, busy)
    // A choice that is not available here (e.g. 4K chosen in a saved project, now on 1080p footage) renders as Original;
    // one that will not fit in the browser's storage gives way to the largest that does.
    const { options, effective, note: fitNote, privateHint } = applyStorageFit(
        qualityOptions({ source, support, seconds: firstSource.seconds, originalBytes: firstSource.bytes, time: (q) => estimatePlanTime(firstSource.plan, q, facts, reusable(q)) }), room, fullMatch.quality)
    const plan = useMemo(() => fullMatchExport(st, 'full', planOutput(effective)), [st, effective])
    const linked = linkedEvents(events)
    const hasKickOff = linked.some((e) => e.type === 'kick_off')
    const hasWhistle = finalWhistleSec(linked, cumulativeOffsets) !== null
    const hasProxies = files.some((f) => f.kind === 'proxy')
    // While prepared parts are being saved, the file points at the cache's parts: no render until it is written.
    const savingParts = usePartsSave((s) => s.phase === 'saving')
    const disabled = plan.cuts.length === 0 || savingParts
    const chosen = options.find((o) => o.id === effective) ?? options[0]

    // Saving into a picked file keeps the chosen quality even when it is too big for the browser's storage: that one is then written
    // straight into the file (not resumable); the rest are built in browser storage first, as a download is, so they can resume.
    const canSave = hasSavePicker()
    const first = canSave && !phone
    const saveQuality = canSave ? saveToFileQuality(options, fullMatch.quality, effective) : effective
    const direct = !!options.find((o) => o.id === saveQuality)?.noRoom
    /** The plan for this render, or null (and the missing full files listed) when some are not loaded. */
    const planFor = (quality: RenderQuality, output?: PlanOutput): ExportPlan | null => {
        const p = fullMatchExport(useAppState.getState(), quality, quality === 'full' ? output : undefined)
        if (p.missing.length > 0) { setMissing(p.missing); return null }
        setMissing([])
        return p
    }
    const saveToFile = (): void => {
        const p = planFor('full', planOutput(saveQuality))
        if (p) void saveExportToFile('fullMatch', p, true, { direct }) // the picker opens first, inside the click
    }

    const run = (quality: RenderQuality, output?: PlanOutput): void => {
        const p = planFor(quality, output)
        if (p) startExport('fullMatch', quality, p, true)
    }
    const job = saved.job
    // A saved render resumes as what it was: stream copy, a re-encode at either size, or the preview.
    const candidates: { quality: RenderQuality; output?: PlanOutput }[] = [{ quality: 'full' }, { quality: 'full', output: planOutput('4k') }, { quality: 'full', output: planOutput('1080p') }, { quality: 'preview' }]
    const matching = job ? candidates.find((c) => fullMatchExport(useAppState.getState(), c.quality, c.output).signature === job.signature) : undefined
    // A render that was saving into a picked file carries on into it (asking again for permission from this click), else asks where to save.
    const resume = (): void => {
        const p = planFor(matching!.quality, matching!.output)
        if (!p) return
        if (!job?.targetFile) { startExport('fullMatch', matching!.quality, p, true); return }
        void resumeIntoFile('fullMatch', p, job.targetFile, true).then((ok) => setRepick(!ok))
    }
    const repickFile = (): void => {
        const p = planFor(matching!.quality, matching!.output)
        if (p) { setRepick(false); void saveExportToFile('fullMatch', p, true) }
    }
    const summary = (q: OutputQuality): string => {
        const o = options.find((x) => x.id === q) ?? chosen
        return renderSummaryLine({ bytes: o.bytes, timeRange: o.timeRange, basis: o.timeBasis, seconds: firstSource.seconds })
    }

    if (files.length === 0) return <p className="export-body text-muted m-0 py-3">Load the match videos first.</p>

    return (
        <div className="flex flex-col gap-2">
            <div role="group" aria-label="Full match summary" className="reel-summary">
                <p className="reel-summary__length m-0">
                    <b className="tc">{formatReelLength(plan.seconds)}</b>
                    <span> · Kick off to Final whistle</span>
                </p>
                {(!hasKickOff || !hasWhistle) && <p className="reel-summary__settings m-0">{phone ? 'Tag Kick off and Final whistle to trim the warm-up and the end.' : 'Tag Kick off (K) and Final whistle (W) to trim the warm-up and the end.'}</p>}
            </div>
            {phone && plan.bytes > PHONE_SIZE_WARNING && (
                <p role="alert" className="export-note">This file will be over 2 GB ({formatBytes(plan.bytes)}): make sure the phone has room, or render the preview from the proxies.</p>
            )}

            <OutputQualityField name="full-match-quality" options={options} effective={effective} saveToFile={canSave ? { selected: saveQuality, first } : undefined} onChange={(q) => setFullMatch({ quality: q })} fitNote={fitNote}>
                {privateHint && <span className="toggle-row__hint">Private windows have very little storage; use a normal window for a full match.</span>}
            </OutputQualityField>
            <ExportActions noun="full match" effective={effective} saveQuality={canSave ? saveQuality : null} saveFirst={first} direct={direct}
                disabled={disabled} busy={busy} baseline={baseline} summary={summary} onRender={() => run('full', planOutput(effective))} onSave={saveToFile} />
            {job && (
                <ResumeOffer job={job} matches={!!matching} filesLoaded={files.length > 0} busy={busy} repick={repick}
                    onResume={resume} onRepick={repickFile} onDiscard={() => { setRepick(false); void saved.discard() }} />
            )}
            {hasProxies && (
                <button type="button" onClick={() => run('preview')} disabled={disabled} className="btn-quiet w-full justify-center">Preview with proxies</button>
            )}
            <MissingFullFiles missing={missing} onChange={(m, msg) => { setMissing(m); setNote(msg) }} onPreviewInstead={() => run('preview')} />
            {note && <p role="note" className="export-hint">{note}</p>}
            <RenderStatus kind="fullMatch" />

            <ExportDisclosure id="fullMatchIncluded" title="Included" summary={fullMatchSummary(fullMatch)}>
                <label className="toggle-row">
                    <input type="checkbox" checked={fullMatch.cards} onChange={(e) => setFullMatch({ cards: e.target.checked })} />
                    <span className="toggle-row__text">Title &amp; full-time cards<span className="toggle-row__hint">VS card before Kick off, final score after the Final whistle</span></span>
                </label>
                <label className="toggle-row">
                    <input type="checkbox" checked={fullMatch.captions} onChange={(e) => setFullMatch({ captions: e.target.checked })} />
                    <span className="toggle-row__text">Event captions<span className="toggle-row__hint">Who scored (and the assist) just after each goal, as in the highlights</span></span>
                </label>
                <label className="toggle-row">
                    <input type="checkbox" checked={fullMatch.replays} onChange={(e) => setFullMatch({ replays: e.target.checked })} />
                    <span className="toggle-row__text">Slow-mo replays<span className="toggle-row__hint">After each goal with a replay, as in the highlights</span></span>
                </label>
                <fieldset className="segmented-field">
                    <legend>Score bug</legend>
                    <div className="segmented" role="radiogroup" aria-label="Score bug">
                        {BUG_MODES.map(([mode, label]) => (
                            <label key={mode} className="segmented__option">
                                <input type="radio" name="full-match-bug" value={mode} checked={fullMatch.scoreBug === mode} onChange={() => setFullMatch({ scoreBug: mode })} />
                                <span>{label}</span>
                            </label>
                        ))}
                    </div>
                    {fullMatch.scoreBug === 'periodic' && (
                        <label className="segmented-field__interval">
                            <span>every</span>
                            <select aria-label="Show the score every" className="field" value={fullMatch.intervalMin} onChange={(e) => setFullMatch({ intervalMin: Number(e.target.value) })}>
                                {INTERVALS.map((m) => <option key={m} value={m}>{m} min</option>)}
                            </select>
                        </label>
                    )}
                    <span className="toggle-row__hint">
                        {fullMatch.scoreBug === 'off' ? 'No score on screen.'
                            : fullMatch.scoreBug === 'goals' ? 'Shows the new score just after each goal, as in the highlights.'
                            : 'After each goal, at Kick off and Half time, and every few minutes.'}
                    </span>
                </fieldset>
            </ExportDisclosure>
        </div>
    )
}
