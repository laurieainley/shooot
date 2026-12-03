// Resumable renders: each finished unit (title card, every cut, full-time card) is a packet log in OPFS
// (render-job-<kind>/u-NNNN.bin, committed when its writable closes) and the progress is saved in IndexedDB.
// One saved job per kind (highlights / fullMatch), so a short highlights render never discards an hour of full-match work. After a reload
// the same render (same signature) carries on after the last finished unit; the logs are muxed into the MP4 at the end.
import { del, get, set } from 'idb-keyval'
import { LogParser, encodeRecord, type LogRecord } from './packetLog'
import { OutputTargetError, asDiskFull, guardDisk } from './diskFull'
import type { CutTiming, GraphicsReport } from './types'

/** Before jobs were kept per kind there was one job under this key and folder. */
const LEGACY = 'render-job'
const KINDS: JobKind[] = ['highlights', 'fullMatch']
const keyOf = (kind: LogKind): string => `render-job:${kind}`
const dirOf = (kind: LogKind): string => `render-job-${kind}`

export type JobKind = 'highlights' | 'fullMatch' | 'clip'
/** Folders of unit logs: the renders' journals, and the preparer's scratch space (never a resumable job). */
export type LogKind = JobKind | 'prepare'

export type JobState = {
    kind: JobKind
    signature: string
    /** Output file name (highlights.mp4, full-match.mp4…). */
    outputName: string
    /** Whether this run draws graphics (a graphics failure re-renders without them: a different job). */
    graphics: boolean
    /** Units finished: 0 = none. Unit 0 is the title card, 1…n the cuts, n+1 the full-time card. */
    unitsDone: number
    unitCount: number
    /** Output timeline position and progress after the finished units. */
    cursor: number
    done: number
    total: number
    copied: boolean
    /** Where each cut landed in the output so far (null = not rendered); absent in jobs saved by older versions. */
    timings?: (CutTiming | null)[]
    report: GraphicsReport | null
    /** Sample entries of the output tracks (video: the first unit's record; the file's entry is chosen from `unitVideo` at the end). */
    video: VideoDecoderConfig | null
    /** Each unit's own H.264 record (units may come from different encoders); absent in jobs saved by older versions. */
    unitVideo?: ({ codec: string; description: Uint8Array } | null)[]
    audio: AudioDecoderConfig | null
    updatedAt: number
    /** The file the user picked to save into (Render and save… / Save to file…): IndexedDB keeps the handle, so a resume after a reload writes there too. */
    targetFile?: FileSystemFileHandle
}

/** The job, saving into `file` from now on (a resumed render may have been given another file, or none: a download). */
export function withTarget(state: JobState, file: FileSystemFileHandle | undefined): JobState {
    const next: JobState = { ...state }
    if (file) next.targetFile = file
    else delete next.targetFile
    return next
}

/** Moves a job saved under the old single key to its kind's key and folder (only the legacy job of this kind). */
async function migrateLegacy(kind: JobKind): Promise<void> {
    const old = await get<JobState>(LEGACY).catch(() => undefined)
    if (!old || typeof old !== 'object' || old.kind !== kind) return
    let moved = false
    try {
        const root = await navigator.storage.getDirectory()
        const from = await root.getDirectoryHandle(LEGACY)
        const to = await root.getDirectoryHandle(dirOf(kind), { create: true })
        const files = from as FileSystemDirectoryHandle & { entries?: () => AsyncIterable<[string, FileSystemHandle]> }
        moved = true
        for await (const [name, h] of files.entries!()) {
            const m = (h as FileSystemFileHandle & { move?: (d: FileSystemDirectoryHandle, n?: string) => Promise<void> }).move
            if (h.kind !== 'file' || typeof m !== 'function') { moved = false; break }
            await m.call(h, to, name)
        }
        if (moved) await root.removeEntry(LEGACY, { recursive: true }).catch(() => undefined)
    } catch { moved = false }
    if (moved) await set(keyOf(kind), old)
    else await discardLegacy()
    await del(LEGACY).catch(() => undefined)
}

async function discardLegacy(): Promise<void> {
    await del(LEGACY).catch(() => undefined)
    try { await (await navigator.storage.getDirectory()).removeEntry(LEGACY, { recursive: true }) } catch { /* nothing stored */ }
}

export async function loadJob(kind: JobKind): Promise<JobState | null> {
    try {
        let v = await get<JobState>(keyOf(kind))
        if (!v) { await migrateLegacy(kind); v = await get<JobState>(keyOf(kind)) }
        return v && typeof v === 'object' && typeof v.signature === 'string' ? v : null
    } catch {
        return null
    }
}

export async function saveJob(state: JobState): Promise<void> {
    await set(keyOf(state.kind), { ...state, updatedAt: Date.now() })
}

async function dir(kind: LogKind, create: boolean): Promise<FileSystemDirectoryHandle | null> {
    try {
        const root = await navigator.storage.getDirectory()
        return await root.getDirectoryHandle(dirOf(kind), { create })
    } catch {
        return null
    }
}

const journalClaims = new Map<JobKind, number>()
/**
 * A journaled run takes the folder of its kind. A cancelled run that got stuck and was given up on (renderJobs' stop time-out) may
 * wake up later and clean up after itself: it may only delete the journal while its claim is still the latest, never one a newer run owns.
 */
export function claimJournal(kind: JobKind): number {
    const n = (journalClaims.get(kind) ?? 0) + 1
    journalClaims.set(kind, n)
    return n
}
export const ownsJournal = (kind: JobKind, claim: number): boolean => journalClaims.get(kind) === claim

/** Forgets the saved job of this kind (all kinds, and the pre-per-kind one, when omitted) and deletes its logs. */
export async function discardJob(kind?: LogKind): Promise<void> {
    for (const k of kind ? [kind] : KINDS) {
        await del(keyOf(k)).catch(() => undefined)
        try { await (await navigator.storage.getDirectory()).removeEntry(dirOf(k), { recursive: true }) } catch { /* nothing stored */ }
    }
    if (!kind) await discardLegacy()
    else {
        const old = await get<JobState>(LEGACY).catch(() => undefined)
        if (old && old.kind === kind) await discardLegacy()
    }
}

const isNotFound = (e: unknown): boolean => e instanceof DOMException && e.name === 'NotFoundError'

/**
 * The finished units of a saved job whose logs are gone ([] when all are there). Chrome deletes a site's whole storage when the disk fills up
 * in the middle of a write, while the job record in IndexedDB may survive; a final copy that failed part way has deleted the units it copied.
 * null when the browser cannot say (a full disk fails every open): then nothing is concluded.
 */
export async function missingUnits(state: JobState): Promise<number[] | null> {
    const all = Array.from({ length: Math.max(0, state.unitsDone) }, (_, i) => i)
    let d: FileSystemDirectoryHandle
    try {
        d = await (await navigator.storage.getDirectory()).getDirectoryHandle(dirOf(state.kind))
    } catch (e) { return isNotFound(e) ? all : null }
    const gone: number[] = []
    for (const i of all) {
        try { await d.getFileHandle(unitName(i)) } catch (e) { if (isNotFound(e)) gone.push(i); else return null }
    }
    return gone
}

const goneNote = (gone: number, of: number): string => `${gone} of ${of} saved parts of this render were gone`

/**
 * The saved job of this kind, ready to resume: one whose finished units are gone (the browser cleared the site's storage) is discarded and
 * the render starts again from the beginning, with `note` saying why. Never throws for that: it is not the user's problem to solve.
 */
export async function loadResumableJob(kind: JobKind, note?: (text: string) => void): Promise<JobState | null> {
    const job = await loadJob(kind)
    if (!job || job.unitsDone <= 0) return job
    const gone = await missingUnits(job)
    if (!gone || gone.length === 0) return job
    note?.(`${goneNote(gone.length, job.unitsDone)} (the browser clears a site's storage when the disk fills up): started again from the beginning`)
    await discardJob(kind)
    return null
}

/**
 * A journaled render ended without a file. Cancelled: the job is forgotten. Failed: it stays for Resume unless some of its finished units are
 * gone (storage cleared, or the final copy into the file had deleted the units it copied before it failed); then it is discarded at once
 * (its other units free their space) and the next export starts from the beginning: true then, so the user is told (lostProgress).
 * Only while `claim` still owns the journal.
 */
export async function settleFailedJournal(kind: JobKind, claim: number, cancelled: boolean, note?: (text: string) => void): Promise<boolean> {
    if (!ownsJournal(kind, claim)) return false
    if (cancelled) { await discardJob(kind); return false }
    const job = await loadJob(kind)
    if (!job || job.unitsDone <= 0) return false
    const gone = await missingUnits(job)
    if (!gone || gone.length === 0) return false
    note?.(`${goneNote(gone.length, job.unitsDone)} after the failure: the saved progress was discarded, so the next export starts again from the beginning`)
    await discardJob(kind)
    return true
}

/** True when this browser can keep unit logs (OPFS writable files). */
export async function canJournal(kind: LogKind): Promise<boolean> {
    const d = await dir(kind, true)
    if (!d) return false
    try {
        const h = await d.getFileHandle('probe', { create: true })
        const ok = typeof (h as FileSystemFileHandle & { createWritable?: unknown }).createWritable === 'function'
        await d.removeEntry('probe').catch(() => undefined)
        return ok
    } catch {
        return false
    }
}

const unitName = (i: number): string => `u-${String(i).padStart(4, '0')}.bin`
const FLUSH_BYTES = 4 * 1024 * 1024

export type UnitWriter = { write: (r: LogRecord) => Promise<void>; close: () => Promise<void>; abort: (reason?: unknown) => Promise<void> }

export async function openUnit(kind: LogKind, index: number): Promise<UnitWriter> {
    const d = await dir(kind, true)
    if (!d) throw new Error('no storage for the render')
    const writable = await guardDisk(async () => (await d.getFileHandle(unitName(index), { create: true })).createWritable())
    let parts: Uint8Array[] = []
    let size = 0
    const flush = async (): Promise<void> => {
        if (size === 0) return
        const chunk = new Uint8Array(size)
        let o = 0
        for (const p of parts) { chunk.set(p, o); o += p.byteLength }
        parts = []
        size = 0
        await guardDisk(() => writable.write(chunk))
    }
    return {
        write: async (r) => {
            const rec = encodeRecord(r)
            parts.push(rec)
            size += rec.byteLength
            if (size >= FLUSH_BYTES) await flush()
        },
        close: async () => { await flush(); await guardDisk(() => writable.close()) },
        abort: async () => { await writable.abort().catch(() => undefined) },
    }
}

/** (An output problem, never a graphics one: no re-render without graphics.) A unit to copy into the file is gone (Chrome clears a site's storage when the disk fills up); the saved job is then discarded and PROGRESS_LOST follows. */
const CLEARED = 'The browser cleared this render\'s saved parts (it does that when the disk fills up).'

/** Reads a finished unit's packets in order (8 MB at a time). */
export async function* readUnit(kind: LogKind, index: number): AsyncGenerator<LogRecord> {
    // Only a NotFoundError means the parts were cleared; a full disk fails every open (InvalidStateError) and says so.
    let file: File
    try {
        const d = await (await navigator.storage.getDirectory()).getDirectoryHandle(dirOf(kind))
        file = await (await d.getFileHandle(unitName(index))).getFile()
    } catch (e) { throw isNotFound(e) ? new OutputTargetError(CLEARED) : asDiskFull(e) }
    const parser = new LogParser()
    const STEP = 8 * 1024 * 1024
    for (let o = 0; o < file.size; o += STEP) {
        const chunk = new Uint8Array(await file.slice(o, Math.min(file.size, o + STEP)).arrayBuffer())
        yield* parser.push(chunk)
    }
    if (parser.pending > 0) throw new Error('a saved part of the render is damaged')
}

export async function removeUnit(kind: LogKind, index: number): Promise<void> {
    const d = await dir(kind, false)
    await d?.removeEntry(unitName(index)).catch(() => undefined)
}
