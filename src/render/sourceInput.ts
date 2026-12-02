// Opening a source file and the output target, shared by the stream-copy engine and the re-encoding one.
import {
    ALL_FORMATS, BufferTarget, EncodedPacketSink, Input, StreamTarget,
    type InputAudioTrack, type InputVideoTrack, type StreamTargetChunk, type Target,
} from 'mediabunny'
import { clearOldOutputs, clearSavedParts, isStorageFull, storageFullMessage } from './storage'
import { fileSource } from './fileSource'
import { lengthSize } from './nal'
import { splitSampleEntries, type ByteSource } from './sampleEntries'
import type { RenderSource } from './types'

export type OpenSource = {
    input: Input
    video: InputVideoTrack
    audio: InputAudioTrack | null
    /** End of the last video frame (presentation time), i.e. the real end of the file. */
    endSec: number
    config: VideoDecoderConfig
    /** NAL length-field size of the samples (avcC/hvcC). */
    nalLength: number
}

export async function openSource(src: RenderSource): Promise<OpenSource> {
    const input = new Input({ source: fileSource(src.file), formats: ALL_FORMATS })
    const video = await input.getPrimaryVideoTrack()
    if (!video?.codec) {
        input.dispose()
        throw new Error(`${src.name}: no readable video track`)
    }
    const last = await new EncodedPacketSink(video).getPacket(Infinity)
    const endSec = last ? last.timestamp + last.duration : await video.computeDuration()
    const config = await video.getDecoderConfig()
    if (!config) {
        input.dispose()
        throw new Error(`${src.name}: video cannot be read in this browser`)
    }
    const hevc = video.codec === 'hevc'
    const nalLength = config.description ? lengthSize(config.description, hevc) : 4
    return { input, video, audio: await input.getPrimaryAudioTrack(), endSec, config, nalLength }
}

const blobSource = (b: Blob): ByteSource => ({ size: b.size, read: async (s, e) => new Uint8Array(await b.slice(s, e).arrayBuffer()) })

/** Gives a finished spliced MP4 one sample entry per distinct set of parameter sets (Apple players need that); a file that does not need it, or any failure, leaves it as written. */
async function withSampleEntries(file: File, handle: FileSystemFileHandle): Promise<File> {
    try {
        if ((globalThis as { __noSplit?: boolean }).__noSplit) return file
        const split = await splitSampleEntries(blobSource(file))
        if (!split) return file
        const w = await handle.createWritable({ keepExistingData: true })
        try {
            await w.seek(split.moovStart)
            await w.write(split.moov)
            await w.truncate(split.moovStart + split.moov.length)
            await w.close()
        } catch (e) { await w.abort().catch(() => undefined); throw e }
        return await handle.getFile()
    } catch (e) {
        console.warn('Sample entries not split', e)
        return file
    }
}

export type OutputTarget = { target: Target; result: () => Promise<File | Blob>; discard: () => Promise<void> }

/** The output could not be written (browser storage, a picked file, or memory): not a graphics problem, so rendering again without graphics cannot help. */
export class OutputTargetError extends Error {
    constructor(message: string) { super(message); this.name = 'OutputTargetError' }
}

const errName = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e))
const MEMORY_TOO_BIG = 'This render is too big to hold in memory in this window (the browser\'s private storage could not be used). Reload the tab and try again, or use "Save to file…" so it is written straight to disk.'

/**
 * Opens the output. Memory is used only when the browser's private storage (OPFS) does not exist or cannot be opened at all (e.g. a private
 * window): a long render never silently falls into memory, which cannot hold a multi-GB file. A quota error clears the saved parts of
 * earlier exports and old outputs and retries once; any other error retries once after a moment; then the browser's error is named.
 * `note` receives which target was used (for the render diagnostics).
 */
export async function makeTarget(name: string, into?: FileSystemFileHandle, note?: (text: string) => void): Promise<OutputTarget> {
    let root: FileSystemDirectoryHandle | null = null
    let opfsError: unknown = null
    if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') opfsError = new Error('not available in this browser')
    else {
        try { root = await navigator.storage.getDirectory() } catch (e) { opfsError = e }
    }
    if (!root) {
        // The picked file does not need OPFS, but its swap file does in some browsers: keep going only if we are not asked for a picked file.
        if (into) throw new OutputTargetError(`Could not write to the file you picked (${errName(opfsError)}). Pick it again, or choose another place.`)
        note?.(`Output target: memory (OPFS failed: ${errName(opfsError)})`)
        return memoryTarget()
    }
    let used = name
    const open = async (n: string) => {
        await clearOldOutputs() // earlier renders (other names included) would otherwise fill the site's storage
        if (!into) await root.removeEntry(n).catch(() => undefined)
        // Benchmarks (experiment 4): `into` is a file the user picked; the MP4 is streamed straight into it.
        const handle = into ?? await root.getFileHandle(n, { create: true })
        return { handle, writable: await handle.createWritable() }
    }
    let opened: Awaited<ReturnType<typeof open>>
    try {
        opened = await open(name)
    } catch (first) {
        // The picked file cannot be written (permission lost, file locked or gone): say so, never fall back to memory for a file the user chose.
        if (into) throw new OutputTargetError(`Could not write to the file you picked (${errName(first)}). Pick it again, or choose another place.`)
        try {
            if (isStorageFull(first)) {
                await clearSavedParts().catch(() => undefined)
                await clearOldOutputs()
                opened = await open(name)
            } else {
                // Chrome can leave the stored entry for one name unusable (InvalidStateError "state had changed since it was read
                // from disk", seen after a day of big renders in one tab): a fresh name side-steps it. The download keeps the
                // render's own name (renderJobs wraps the file), and the next render's clearOldOutputs() removes this one.
                await new Promise((r) => setTimeout(r, 400))
                used = name.replace(/(\.[^.]+)?$/, (ext) => `-${Date.now().toString(36)}${ext}`)
                opened = await open(used)
                note?.(`Output target: OPFS file under a fresh name (first try: ${errName(first)})`)
            }
        } catch (second) {
            if (isStorageFull(second)) throw new OutputTargetError(await storageFullMessage(true))
            throw new OutputTargetError(`The browser could not open a file to render into (${errName(second)}; first try: ${errName(first)}). Reload this tab and try again, or use "Save to file…".`)
        }
    }
    const { handle, writable } = opened
    if (used === name) note?.(into ? 'Output target: picked file' : 'Output target: OPFS file')
    const sink = new WritableStream<StreamTargetChunk>({
        write: (c) => writable.write({ type: 'write', position: c.position, data: c.data }),
        close: () => writable.close(),
        abort: () => writable.abort(),
    })
    const dir = root
    return {
        target: new StreamTarget(sink, { chunked: true }),
        result: async () => withSampleEntries(await handle.getFile(), handle),
        // A writable that was never closed keeps a swap copy of the file (in WebKit and Chrome): abort it first (a no-op once it is closed).
        discard: async () => { await writable.abort().catch(() => undefined); if (!into) await dir.removeEntry(used).catch(() => undefined) },
    }
}

function memoryTarget(): OutputTarget {
    const target = new BufferTarget()
    return {
        target,
        result: async () => {
            try {
                const whole = new Blob([target.buffer!], { type: 'video/mp4' })
                const split = await splitSampleEntries(blobSource(whole)).catch(() => null)
                return split ? new Blob([whole.slice(0, split.moovStart), split.moov], { type: 'video/mp4' }) : whole
            } catch (e) {
                if (e instanceof RangeError) throw new OutputTargetError(MEMORY_TOO_BIG)
                throw e
            }
        },
        discard: async () => undefined,
    }
}
