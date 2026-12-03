// Opening a source file and the output target, shared by the stream-copy engine and the re-encoding one.
import {
    ALL_FORMATS, BufferTarget, EncodedPacketSink, EncodedVideoPacketSource, Input, Mp4OutputFormat, StreamTarget,
    type EncodedPacket, type InputAudioTrack, type InputVideoTrack, type StreamTargetChunk, type Target, type VideoCodec,
} from 'mediabunny'
import { clearOldOutputs } from './storage'
import { evictSavedParts } from './unitCache'
import { DiskFullError, OutputTargetError, fullKindOf, guardDisk, isDiskFullFromOpfs, storageFullMessage } from './diskFull'
import { fileSource } from './fileSource'
import { saveActionName } from '../utils/savePicker'
import { lengthSize } from './nal'
import { KeyFrameLog, splitMoov } from './sampleEntries'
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

/** A video source that records each key frame's in-band parameter sets as it is added (for `splitMoov`). */
class RecordingVideoSource extends EncodedVideoPacketSource {
    private readonly log: KeyFrameLog
    constructor(codec: VideoCodec, log: KeyFrameLog) { super(codec); this.log = log }
    override add(packet: EncodedPacket, meta?: EncodedVideoChunkMetadata): Promise<void> {
        this.log.add(packet.data, packet.type === 'key', meta?.decoderConfig?.description)
        return super.add(packet, meta)
    }
}

/**
 * Apple players need one sample entry per distinct set of parameter sets in a spliced MP4. Mediabunny writes the moov last
 * (`fastStart: false`) and reports it through `onMoov` before any of its bytes leave the target; the moov that goes to
 * disk is then the split one, built from it and the key frames recorded as they were added. No second pass over the file.
 */
function sampleEntryWriter() {
    let moov: { start: number; data: Uint8Array } | null = null
    let log: KeyFrameLog | null = null
    const format = new Mp4OutputFormat({ fastStart: false, onMoov: (data, start) => { moov = { start, data: data.slice() } } })
    const videoSource = (codec: VideoCodec): EncodedVideoPacketSource => {
        if (codec !== 'hevc' && codec !== 'avc') return new EncodedVideoPacketSource(codec)
        log = new KeyFrameLog(codec === 'hevc')
        return new RecordingVideoSource(codec, log)
    }
    /** Where the moov starts once mediabunny has written it (null before). */
    const moovStart = (): number | null => moov?.start ?? null
    /** The moov to write (split, or as muxed when nothing has to change or splitting fails), and whether it changed. */
    const finalMoov = (): { start: number; data: Uint8Array; split: boolean } | null => {
        if (!moov) return null
        try {
            const r = log && !(globalThis as { __noSplit?: boolean }).__noSplit ? splitMoov(moov.data, moov.start, log) : null
            if (r) return { start: moov.start, data: r.moov, split: true }
        } catch (e) { console.warn('Sample entries not split', e) }
        return { ...moov, split: false }
    }
    return { format, videoSource, moovStart, finalMoov }
}

/**
 * The output to mux into: use `format` and make the video track's source with `videoSource`, so the moov gets its Apple
 * sample entries as it is written.
 */
export type OutputTarget = {
    target: Target
    format: Mp4OutputFormat
    videoSource: (codec: VideoCodec) => EncodedVideoPacketSource
    result: () => Promise<File | Blob>
    discard: () => Promise<void>
}

export { OutputTargetError }

const freshName = (name: string): string => name.replace(/(\.[^.]+)?$/, (ext) => `-${Date.now().toString(36)}${ext}`)
const errName = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e))
const memoryTooBig = (): string => `This render is too big to hold in memory in this window (the browser's private storage could not be used). Reload the tab and try again, or use "${saveActionName()}" so it is written straight to disk.`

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
        if (isDiskFullFromOpfs(first)) {
            const full = (e: unknown): DiskFullError => new DiskFullError(storageFullMessage({ kind: fullKindOf(e), picked: !!into }), errName(e), fullKindOf(e), !!into)
            // A picked file's place is not the browser's storage: never give up saved parts for it. Say which place is full.
            if (into) throw full(first)
            // Parts that can be made again go first (and old outputs); parts from another device are the very last thing given up.
            const attempt = async (n: string, imported: boolean): Promise<Awaited<ReturnType<typeof open>>> => {
                await evictSavedParts(imported)
                await clearOldOutputs()
                return open(n)
            }
            const steps: [string, boolean][] = [[name, false], [freshName(name), false], [freshName(name), true]]
            let last: unknown = first
            let got: Awaited<ReturnType<typeof open>> | undefined
            for (const [n, imported] of steps) {
                try {
                    got = await attempt(n, imported)
                    if (n !== name) { used = n; note?.(`Output target: OPFS file under a fresh name (first try: ${errName(first)})`) }
                    last = null
                    break
                } catch (e) {
                    last = e
                    if (!isDiskFullFromOpfs(e)) throw new OutputTargetError(`The browser could not open a file to render into (${errName(e)}; first try: ${errName(first)}).`)
                }
            }
            if (!got) throw full(last)
            opened = got
        } else {
            // The picked file cannot be written (permission lost, file locked or gone): say so, never fall back to memory for a file the user chose.
            if (into) throw new OutputTargetError(`Could not write to the file you picked (${errName(first)}). Pick it again, or choose another place.`)
            try {
                // Chrome can leave the stored entry for one name unusable: a fresh name side-steps it. The download keeps the
                // render's own name (renderJobs wraps the file), and the next render's clearOldOutputs() removes this one.
                await new Promise((r) => setTimeout(r, 400))
                used = freshName(name)
                opened = await open(used)
                note?.(`Output target: OPFS file under a fresh name (first try: ${errName(first)})`)
            } catch (second) {
                if (isDiskFullFromOpfs(second)) throw new DiskFullError(storageFullMessage({ kind: fullKindOf(second) }), errName(second), fullKindOf(second))
                throw new OutputTargetError(`The browser could not open a file to render into (${errName(second)}; first try: ${errName(first)}). Reload this tab and try again, or use "${saveActionName()}".`)
            }
        }
    }
    const { handle, writable } = opened
    if (used === name) note?.(into ? 'Output target: picked file' : 'Output target: OPFS file')
    const entries = sampleEntryWriter()
    let end = 0
    const sink = new WritableStream<StreamTargetChunk>({
        // The moov is held back (mediabunny reports it before its bytes arrive here) and written, split, on close.
        write: (c) => {
            const cut = entries.moovStart()
            const data = cut !== null && c.position + c.data.length > cut ? c.data.subarray(0, Math.max(0, cut - c.position)) : c.data
            if (!data.length) return
            end = Math.max(end, c.position + data.length)
            return guardDisk(() => writable.write({ type: 'write', position: c.position, data }), !!into)
        },
        close: () => guardDisk(async () => {
            const moov = entries.finalMoov()
            if (moov) {
                await writable.write({ type: 'write', position: moov.start, data: moov.data })
                if (end > moov.start + moov.data.length) await writable.truncate(moov.start + moov.data.length)
            }
            await writable.close()
        }, !!into),
        abort: () => writable.abort(),
    })
    const dir = root
    return {
        target: new StreamTarget(sink, { chunked: true }),
        format: entries.format,
        videoSource: entries.videoSource,
        result: async () => handle.getFile(),
        // A writable that was never closed keeps a swap copy of the file (in WebKit and Chrome): abort it first (a no-op once it is closed).
        discard: async () => { await writable.abort().catch(() => undefined); if (!into) await dir.removeEntry(used).catch(() => undefined) },
    }
}

function memoryTarget(): OutputTarget {
    const target = new BufferTarget()
    const entries = sampleEntryWriter()
    return {
        target,
        format: entries.format,
        videoSource: entries.videoSource,
        result: async () => {
            try {
                const whole = new Blob([target.buffer!], { type: 'video/mp4' })
                const moov = entries.finalMoov()
                return moov?.split ? new Blob([whole.slice(0, moov.start), moov.data as Uint8Array<ArrayBuffer>], { type: 'video/mp4' }) : whole
            } catch (e) {
                if (e instanceof RangeError) throw new OutputTargetError(memoryTooBig())
                throw e
            }
        },
        discard: async () => undefined,
    }
}
