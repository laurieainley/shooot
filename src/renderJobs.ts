// The one render that can run at a time, kept outside the Export panel: closing the panel, playing the video or
// opening sheets never touches it. Components subscribe; the panel, the top-bar chip and the fullscreen chip all show it.
import { PRODUCT_NAME } from './brand'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { useStore } from 'zustand'
import type { GraphicsReport } from './render/types'
import { RenderDiagnostics, publishReport, saveLastReport, type DiagnosticsReport } from './render/diagnostics'
import type { Cut, RenderFn, RenderGraphics, RenderSource, RenderTimeline } from './render/types'
import { saveTimeline } from './renderTimelines'
import { isStorageFull, storageFullMessage } from './render/storage'
import { browserErrorOf, fullKindOf, DiskFullError } from './render/diskFull'
import { progressLost, PROGRESS_LOST } from './render/lostProgress'
import { hasSavePicker, saveActionName } from './utils/savePicker'
import type { JobKind } from './render/renderJob'
import type { RenderQuality } from './utils/renderSources'
import type { OutputQuality } from './render/transcodePlan'
import { recordRender } from './utils/renderTime'
import { formatRenderProgress } from './utils/renderSources'
import { createRenderWakeLock, type RenderWakeLock } from './renderWakeLock'
import type { ReuseKeys } from './render/unitCache'
import type { PipelineStats } from './render/experiments'
import { recoverFromStaleChunk } from './staleBuildRecovery'

export type RenderRequest = {
    cuts: Cut[]
    sources: RenderSource[]
    graphics?: RenderGraphics
    outputName: string
    /** A rough size of the finished file (the export panel's estimate), so a full disk can say how much room to make. Left out when unknown. */
    bytes?: number
    /** Identity of the plan (ExportPlan.signature): the real cut times of a finished render are kept under it. */
    signature?: string
    /** Save progress so the render can carry on after a reload. */
    resumable?: { signature: string; kind: Exclude<JobKind, 'clip'> }
    /** Re-encode to H.264 at this quality instead of stream copying (Full match 4K / 1080p). */
    output?: { quality: '4k' | '1080p'; videoBitrate: number }
    /** Re-encodes: what the engine needs to reuse parts of the last export of this kind (see render/unitCache). */
    reuse?: ReuseKeys
    /**
     * Render and save… / "Save to file…": the MP4 ends up in this file, with no download. With `resumable` too the units are journaled in
     * browser storage and written into the file at the end (resume and parts from other devices work); without, it streams straight in.
     */
    targetFile?: FileSystemFileHandle
    /** "Export without prepared parts": the unit cache is off for this render (nothing reused, nothing kept): the baseline to compare with. */
    withoutPrepared?: boolean
    /** Called once when the render ends, whatever way: the timing log. Must not throw. */
    onFinish?: (end: FinishInfo) => void
}

/** What the engine and the job manager know when a render ends (for the timing log). */
export type FinishInfo = {
    outcome: 'done' | 'failed' | 'cancelled'
    /** Render pressed → file ready (or → the end). */
    wallMs: number
    stats: PipelineStats | null
    /** The diagnostics notes (the cache lines are among them). */
    notes: string[]
    error?: string
}

/** A first progress reading above this share means the render resumed a saved one. */
const RESUMED_AT = 0.05

export type JobPhase = 'running' | 'done' | 'failed'

export type RenderJob = {
    id: number
    kind: JobKind
    quality: RenderQuality
    /** What the render outputs: Original (stream copy), or a 4K / 1080p re-encode. */
    output?: OutputQuality
    /** The cost model's estimate of the whole render in seconds (typical device of this class), once the engine has priced the work. */
    estimateSec?: number
    /** How many parts of this re-encode came from the last export instead of being encoded. */
    reused?: { units: number; of: number }
    phase: JobPhase
    startedAt: number
    fraction: number
    status: string
    report: GraphicsReport | null
    /** Diagnostics of this render, set when it ends (done, failed or cancelled). */
    diagnostics?: DiagnosticsReport | null
    /** `savedTo`: the name of the file the render was written into ("Save to file…"); then there is no object URL (`url` is empty) and nothing to download. */
    result: { file: File; url: string; downloaded: boolean; savedTo?: string } | null
    error: string | null
    /** Waiting for the user: footage of another frame size will be re-encoded (Render / Cancel). */
    notice?: string | null
    finishedAt: number | null
}

/**
 * The full-storage message for a failed render: the size is what the export needs free (about 2.2x the file for a download, which the browser
 * also copies; 1.1x into a picked file, whose saved parts are deleted as they are copied in). A resumable render into a picked file also
 * fills browser storage with its parts: the picked place is only blamed when the engine says the write into it failed.
 */
function fullMessage(e: unknown, req: RenderRequest | undefined, kind: JobKind): string {
    const picked = e instanceof DiskFullError ? e.picked : !!req?.targetFile && !req.resumable
    const needBytes = req?.bytes ? req.bytes * (req.targetFile ? 1.1 : 2.2) : undefined
    return storageFullMessage({ kind: fullKindOf(e), picked, ...(needBytes ? { needBytes } : {}), ...(hasSavePicker() && !req?.targetFile && kind !== 'clip' ? { saveToFile: saveActionName() } : {}) })
}

export type RenderJobDeps = {
    render: RenderFn
    /** Saves the file (programmatic download); false if it could not be started. */
    download: (url: string, name: string) => boolean
    /** Long render finished: desktop notification when hidden. */
    notify: (job: RenderJob, elapsedMs: number) => void
    now: () => number
    createUrl: (file: File) => string
    revokeUrl: (url: string) => void
    /** Keeps the screen awake while a render runs (default: the browser's Screen Wake Lock). */
    wakeLock?: () => RenderWakeLock
    /** How long a cancelled render may take to stop before it is given up on and the next export may start (default 8 s). */
    stopGraceMs?: number
}

/** A cancelled render that has not stopped after this long no longer blocks the next export. UI-side timer, never on the render path. */
export const STOP_GRACE_MS = 8_000
export const SLOW_STOP_NOTE = 'The previous export took too long to stop (it was given up on)'

export type RenderJobsState = {
    job: RenderJob | null
    /** A second render was asked for while one runs (the panel offers to cancel the current one). */
    conflict: boolean
    /** A cancelled render is still winding down (a few seconds at most: past STOP_GRACE_MS it is given up on). Its job is already gone from the UI; a new start waits for it. */
    stopping: boolean
    /** A render was asked for while the previous one is stopping; it starts when the stop completes. */
    queued: boolean
    running: () => boolean
    start: (what: { kind: JobKind; quality: RenderQuality; output?: OutputQuality }, prepare: () => Promise<RenderRequest>) => Promise<'started' | 'busy'>
    cancel: () => void
    /** Answers the pending notice: true carries on, false cancels the render. */
    answerNotice: (ok: boolean) => void
    /** Reports from preparing graphics (before the engine runs). */
    setReport: (report: GraphicsReport) => void
    clearConflict: () => void
    downloadAgain: () => void
}

export function createRenderJobs(deps: RenderJobDeps): StoreApi<RenderJobsState> {
    let controller: AbortController | null = null
    let seq = 0
    let pending: ((ok: boolean) => void) | null = null
    // The run in flight, and, once cancelled, the promise that settles when it has really stopped.
    let current: { id: number; kind: JobKind; outputName: string; ended: Promise<void>; end: () => void } | null = null
    // Set by cancel(): resolves when the old run has really stopped, or when it was given up on after the grace time.
    let stopWait = null as { wait: Promise<void>; ended: Promise<void> } | null
    // Told to the next export's diagnostics when the run before it had to be given up on.
    let slowStop = false
    const stopOf = (): typeof stopWait => stopWait
    return createStore<RenderJobsState>()((set, get) => {
        const patch = (id: number, p: Partial<RenderJob>): void => {
            const job = get().job
            if (job && job.id === id) set({ job: { ...job, ...p } })
        }
        return {
            job: null,
            conflict: false,
            stopping: false,
            queued: false,
            running: () => get().job?.phase === 'running',
            start: async ({ kind, quality, output = 'original' }, prepare) => {
                if (stopWait) {
                    if (get().queued) return 'busy'
                    set({ queued: true })
                    while (stopWait) await stopWait.wait
                    set({ queued: false })
                }
                if (get().running()) { set({ conflict: true }); return 'busy' }
                const old = get().job?.result
                if (old?.url) deps.revokeUrl(old.url)
                const id = ++seq
                const startedAt = deps.now()
                controller = new AbortController()
                const lock = deps.wakeLock?.()
                void lock?.acquire().catch(() => {})
                const signal = controller.signal
                let end!: () => void
                const ended = new Promise<void>((r) => { end = r })
                current = { id, kind, outputName: '', ended, end }
                const tellSlowStop = slowStop
                slowStop = false
                set({ conflict: false, job: { id, kind, quality, output, phase: 'running', startedAt, fraction: 0, status: 'Preparing…', report: null, diagnostics: null, result: null, error: null, notice: null, finishedAt: null } })
                let req: RenderRequest | undefined
                let stats: PipelineStats | null = null
                let notes: string[] = []
                const finish = (outcome: FinishInfo['outcome'], error?: string): void => {
                    try { req?.onFinish?.({ outcome, wallMs: deps.now() - startedAt, stats, notes, ...(error ? { error } : {}) }) } catch { /* the log never gets in the way */ }
                }
                try {
                    req = await prepare()
                    if (signal.aborted) throw new DOMException('Render cancelled', 'AbortError')
                    if (current?.id === id) current.outputName = req.outputName
                    let timeline: RenderTimeline | null = null
                    // The engine's own clock, for the learned device rates: from the moment it has priced the work to the end.
                    const engine = { at: 0, resumed: null as boolean | null, started: false }
                    const out = await deps.render(req.cuts, req.sources, {
                        onProgress: (p) => {
                            if (p.estimateSec) { engine.at = deps.now(); engine.resumed = null; engine.started = true; patch(id, { estimateSec: p.estimateSec }) }
                            // A render picked up from a saved one starts part way in: its wall time says nothing about the whole.
                            else if (engine.started && engine.resumed === null) engine.resumed = p.fraction > RESUMED_AT
                            patch(id, { fraction: p.fraction, status: formatRenderProgress(p, kind), ...(p.reused ? { reused: p.reused } : {}) })
                        },
                        signal,
                        kind,
                        ...(lock ? { wakeLockStatus: () => lock.status() } : {}),
                        confirmMixedSizes: (notice) => new Promise<boolean>((resolve) => {
                            pending = resolve
                            patch(id, { notice, status: 'Waiting for you' })
                        }),
                        outputName: req.outputName,
                        onTimeline: (t) => { timeline = t },
                        ...(req.resumable ? { resumable: req.resumable } : {}),
                        ...(req.output ? { output: req.output } : {}),
                        ...(req.reuse ? { reuse: req.reuse } : {}),
                        ...(req.targetFile || req.withoutPrepared ? { experiments: { ...(req.targetFile ? { targetFile: req.targetFile } : {}), ...(req.withoutPrepared ? { unitCache: false } : {}) } } : {}),
                        onStats: (s) => { stats = s as PipelineStats },
                        // Reports also come for replay crops, which are drawn even when there are no graphics.
                        onGraphics: (report) => patch(id, { report }),
                        onDiagnostics: (report) => {
                            // The engine has already saved its report as the last one; this run also says if the one before it never stopped.
                            notes = report.notes
                            const diagnostics = tellSlowStop ? { ...report, notes: [...report.notes, SLOW_STOP_NOTE] } : report
                            if (tellSlowStop) saveLastReport(diagnostics)
                            patch(id, { diagnostics })
                        },
                        ...(req.graphics ? { graphics: req.graphics } : {}),
                    })
                    // Cancelled while it was finishing: the user said stop, so no file, no download, no notification.
                    if (signal.aborted) throw new DOMException('Render cancelled', 'AbortError')
                    if (timeline && req.signature && kind !== 'clip') saveTimeline(kind, req.signature, timeline)
                    const file = out instanceof File && (req.targetFile || out.name === req.outputName) ? out : new File([out], req.outputName, { type: 'video/mp4' })
                    const elapsed = deps.now() - startedAt
                    const priced = get().job?.id === id ? get().job!.estimateSec : undefined
                    // A run that reused parts of the last export is faster than the device is: it must not teach the learned rate.
                    // A render into a picked file records like any other: its units run in parallel as a journaled render's do (on the direct path the ones ahead wait in memory).
                    if (priced && engine.started && engine.resumed === false && !get().job?.reused?.units) recordRender(output, priced, (deps.now() - engine.at) / 1000)
                    // Saved straight to disk: no object URL, no download.
                    const result = req.targetFile ? { file, url: '', downloaded: false, savedTo: req.targetFile.name } : (() => { const url = deps.createUrl(file); return { file, url, downloaded: deps.download(url, file.name) } })()
                    patch(id, { phase: 'done', fraction: 1, status: `Done in ${Math.max(1, Math.round(elapsed / 1000))} s`, result, finishedAt: deps.now() })
                    finish('done')
                    deps.notify(get().job!, elapsed)
                } catch (e) {
                    if (signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) {
                        finish('cancelled')
                        if (get().job?.id === id) set({ job: null })
                    } else {
                        finish('failed', e instanceof Error ? e.message : String(e))
                        const full = isStorageFull(e)
                        const reason = full ? fullMessage(e, req, kind) : e instanceof Error ? e.message : String(e)
                        // The saved progress had to be thrown away (see settleFailedJournal): no Resume offer will appear, so say why.
                        const error = progressLost(e) ? `${reason} ${PROGRESS_LOST}` : reason
                        const fullNote = full ? `Disk full (browser error: ${browserErrorOf(e)})` : null
                        patch(id, { phase: 'failed', error, status: 'Render failed', finishedAt: deps.now() })
                        // The engine's report (if it got that far) says the disk was full too; Copy diagnostics shows it.
                        const reported = get().job?.id === id ? get().job?.diagnostics : null
                        if (fullNote && reported && !reported.notes.includes(fullNote)) {
                            const diagnostics = { ...reported, notes: [...reported.notes, fullNote] }
                            saveLastReport(diagnostics)
                            patch(id, { diagnostics })
                        }
                        // A failure the engine never got to report (preparing the request, a file that cannot be written): still a report, and the last one.
                        if (get().job?.id === id && !get().job?.diagnostics) {
                            try {
                                const d = new RenderDiagnostics({ kind, outputName: current?.outputName || 'export.mp4' })
                                if (tellSlowStop) d.note(SLOW_STOP_NOTE)
                                if (fullNote) d.note(fullNote)
                                d.note('The export failed before the render engine started or reported')
                                publishReport(d.report('failed', e), { onReport: (diagnostics) => patch(id, { diagnostics }) })
                            } catch { /* diagnostics must never hide the failure */ }
                        }
                    }
                } finally {
                    void lock?.release().catch(() => {})
                    if (seq === id) controller = null
                    if (current?.id === id) current = null
                    end()
                    if (stopOf()?.ended === ended) { stopWait = null; set({ stopping: false }) }
                }
                return 'started'
            },
            cancel: () => {
                const wasRunning = get().running()
                controller?.abort()
                get().answerNotice(false)
                // Hide the job at once; the engine may take a while to wind down, and nothing it reports afterwards is shown.
                if (wasRunning && current) {
                    const { ended, kind, outputName } = current
                    let giveUp!: () => void
                    const wait = new Promise<void>((resolve) => { giveUp = resolve; void ended.then(resolve) })
                    const stop = { wait, ended }
                    stopWait = stop
                    // A run that ignores the abort (a stuck codec, a file that never answers) must not block every later export.
                    const timer = setTimeout(() => {
                        if (stopWait !== stop) return
                        stopWait = null
                        slowStop = true
                        set({ stopping: false })
                        try {
                            const d = new RenderDiagnostics({ kind, outputName: outputName || 'export.mp4' })
                            d.note(`Cancelled, but the render did not stop within ${Math.round((deps.stopGraceMs ?? STOP_GRACE_MS) / 1000)} s: it was given up on so that the next export can start`)
                            publishReport(d.report('cancelled', new Error('The render did not stop after Cancel')))
                        } catch { /* ignore */ }
                        giveUp()
                    }, deps.stopGraceMs ?? STOP_GRACE_MS)
                    void ended.then(() => clearTimeout(timer))
                    set({ job: null, conflict: false, stopping: true })
                }
                else set({ conflict: false })
            },
            answerNotice: (ok) => {
                const resolve = pending
                pending = null
                const job = get().job
                if (job?.notice) set({ job: { ...job, notice: null, status: ok ? 'Preparing…' : job.status } })
                resolve?.(ok)
            },
            setReport: (report) => { const j = get().job; if (j) set({ job: { ...j, report } }) },
            clearConflict: () => set({ conflict: false }),
            downloadAgain: () => {
                const r = get().job?.result
                if (r && !r.savedTo) deps.download(r.url, r.file.name)
            },
        }
    })
}

/** Starts a download of an object URL without leaving the page. */
export function clickDownload(url: string, name: string): boolean {
    try {
        const a = document.createElement('a')
        a.href = url
        a.download = name
        a.rel = 'noopener'
        a.style.display = 'none'
        document.body.appendChild(a)
        a.click()
        a.remove()
        return true
    } catch {
        return false
    }
}

let defaultDeps: RenderJobDeps | null = null
let instance: StoreApi<RenderJobsState> | null = null

/** The app's render jobs (the engine is loaded lazily, so importing this stays cheap). */
export function renderJobs(): StoreApi<RenderJobsState> {
    if (!instance) {
        defaultDeps ??= {
            render: async (...args) => {
                let engine: typeof import('./render')
                try {
                    engine = await import('./render')
                } catch (e) {
                    // This tab is running an older build whose engine file is gone after a deploy.
                    if (recoverFromStaleChunk(e)) throw new Error(`A new version of ${PRODUCT_NAME} is available — reloading…`)
                    throw e
                }
                return engine.renderReel(...args)
            },
            download: clickDownload,
            notify: (job, ms) => { void import('./components/notify').then((n) => { if (ms >= 20_000) n.notifyIfHidden('Render finished', `${job.result?.file.name ?? 'Your video'} is ready`) }) },
            now: () => Date.now(),
            createUrl: (f) => URL.createObjectURL(f),
            revokeUrl: (u) => URL.revokeObjectURL(u),
            wakeLock: () => createRenderWakeLock(),
        }
        instance = createRenderJobs(defaultDeps)
    }
    return instance
}

export function useRenderJobs<T>(selector: (s: RenderJobsState) => T): T {
    return useStore(renderJobs(), selector)
}

/** Tests: forget the running job and start from a fresh manager. */
export function resetRenderJobs(): void {
    instance?.getState().cancel()
    instance = null
}
