// The re-encoding render (Full match "4K" / "1080p"): every frame is decoded, drawn onto a canvas of the output size
// (scaled, replay crop, cards, captions, score bug) and encoded to H.264 on the spot, so graphics cost no extra pass.
// The output is a constant frame rate with a key frame every ~2 s. Audio is copied when it is AAC, else encoded to AAC.
//
// Resumable like the stream-copy engine: the render is a list of units (title card, segments of at most
// SEGMENT_SEC of output, full-time card); each finished unit is a packet log in OPFS and the job is saved in IndexedDB.
// Every unit starts with a key frame from its own encoder, so units join anywhere; on the journaled path the encoders may
// differ (hardware/software, parts from another device): see encoderJoin. An interrupted render loses at
// most the unit in progress (about two minutes of output).
import { emptyStats } from './experiments'
import { devExperiments } from './devExperiments'
import { checkUnitJoins, importedLeftOut, takeImportedRestart } from './importedOff'
import { EncodedAudioPacketSource, EncodedPacket, EncodedPacketSink, EncodedVideoPacketSource, Output, VideoSampleSink, type VideoSample } from 'mediabunny'
import { RenderDiagnostics, errorInfo } from './diagnostics'
import type { LogRecord } from './packetLog'
import { RENDER_VERSION, digest, encodeDescription, evictForRoom, importedNote, opfsUnitStore, portableKey, type PortableReuseKeys } from './unitCache'
import { clipPartSeconds, replayPartAfter } from './captionJoin'
import { planAudio } from './audioPlan'
import { nominalFrameRate } from './frameGrid'
import { muxUnits } from './muxUnits'
import { ReuseLedger, pickCachedUnit, portableToKeep } from './cachedUnit'
import { admitsUnit, outputColorSpace, planEncoderJoin, sameVideo, type UnitVideo } from './encoderJoin'
import { toU8 } from './nal'
import { coverRect } from './outputSize'
import { markProgressLost } from './lostProgress'
import { type JobKind, type LogKind, canJournal, claimJournal, settleFailedJournal, discardJob, loadResumableJob, openUnit, readUnit, removeUnit, saveJob, withTarget, type JobState, type UnitWriter } from './renderJob'
import { GlScaler, isDownscale, probeDirectScale } from './downscale'
import { GpuPath } from './gpuScaler'
import { encodeReplayAudio } from './replayAudio'
import { makeSilentAudio, type SilentAudio } from './silentAudio'
import { isStorageFull } from './diskFull'
import { makeTarget, OutputTargetError, openSource, type OpenSource } from './sourceInput'
import { MIN_PARALLEL_UNIT_SEC, PARALLEL_UNITS, aacConfig, gridBlockFrames, gridSegments, keyEvery, orderUnits, outputDimensions, outputFrameSec, planFrames, planSegments, segmentSpan, type OrderedUnit, type Segment } from './transcodePlan'
import { runPool } from './unitPool'
import { OrderedSink } from './orderedSink'
import { pickH264Encoder, type H264Encoder } from './transcodeSupport'
import type { Cut, CutTiming, GraphicsReport, PrepareState, RenderCard, RenderGraphics, RenderOptions, RenderOverlay, RenderSource } from './types'
import { waitForQueue } from './yield'
import { abortable, anyAbort, cancelledError } from './abortable'
import { DEFAULT_COEF, WorkMeter, detectDeviceClass, factsOfSource, parallelFactor, planWork, priceUnits, ZERO_UNITS } from '../utils/renderTime'
import { cutTiming } from '../utils/chapterTimes'
import { AUDIO_BITRATE } from '../utils/outputQuality'

/** Longest stretch of output one unit covers (progress is saved after each). */
export const SEGMENT_SEC = 120
const OUTPUT_NAME = 'highlights.mp4'
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const isAbort = (e: unknown): boolean => e instanceof DOMException && e.name === 'AbortError'
/** The output cannot be written (disk full, picked file gone): another encoder or one-at-a-time cannot help, so the render stops at once. */
const unwritable = (e: unknown): boolean => isStorageFull(e) || e instanceof OutputTargetError

/** What one unit draws on: normally the engine's single canvas and WebGL scaler; parallel units each get their own. `work`: model seconds this unit has credited so far. */
type UnitEnv = { /** The unit being made (-1 = none yet). */ u: number; /** Its own H.264 record, once its encoder gave one (or the cached unit's). */ video: UnitVideo | null; /** Starts this unit's writer again (a damaged cached unit that was being copied in). */ reopen?: () => Promise<UnitWriter> | UnitWriter; canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D; gl: GlScaler | null; writer: UnitWriter | null; cancelled: boolean; /** Aborts when the pool gives up on this unit (a sibling failed): everything the unit awaits stops at once. */ stop: AbortController; work: number; /** Labels of the graphics this unit drew (kept with a cached unit). */ labels: Set<string>; /** Its audio could not be encoded and is silence: kept here, never a part for another device. */ audioReplaced?: boolean }

type Unit = OrderedUnit<Segment>

/** The preparer found no more room for its units (the disk filled up meanwhile): it stops instead of failing every unit. */
export class PrepareFull extends Error {
    constructor() { super('no room left for prepared parts'); this.name = 'PrepareFull' }
}

/** Frame bookkeeping for the diagnostics: every VideoFrame the engine made must be closed again. */
class FrameCount {
    made = 0
    closed = 0
    make(f: VideoFrame): VideoFrame { this.made++; return f }
    close(f: VideoFrame): void { f.close(); this.closed++ }
}

export async function renderTranscoded(cuts: Cut[], sources: RenderSource[], opts: RenderOptions, diag: RenderDiagnostics): Promise<File | Blob> {
    const out = opts.output!
    const jobKind: JobKind = opts.resumable?.kind ?? 'fullMatch'
    const exp = opts.experiments ?? devExperiments()
    const stats = emptyStats()
    const perfStart = performance.now()
    const now = (): number => performance.now()
    const { onProgress, signal } = opts
    const outputName = opts.outputName ?? OUTPUT_NAME
    if (cuts.length === 0) throw new Error('Nothing to render')
    if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined' || typeof OffscreenCanvas === 'undefined') throw new Error('this browser cannot encode video')
    const g: RenderGraphics | undefined = opts.graphics
    const report: GraphicsReport = { applied: [], skipped: [] }
    const skip = (label: string, reason: string, error?: unknown): void => {
        if (!label || report.skipped.some((s) => s.label === label)) return
        report.skipped.push({ label, reason })
        diag.graphicSkipped(label, reason, error)
    }
    const frames = new FrameCount()
    let gl0: GlScaler | null = null
    let gpu0: GpuPath | null = null
    const used = new Set(cuts.map((c) => c.sourceIndex))
    const opened: OpenSource[] = []
    try {
        const endOpen = diag.begin('openSources')
        for (const [i, s] of sources.entries()) if (used.has(i)) opened[i] = await openSource(s)
        endOpen()
        const first = opened[cuts[0].sourceIndex]
        for (const i of used) {
            if (!(await opened[i].video.canDecode())) throw new Error(`${sources[i].name}: this browser cannot decode its ${opened[i].video.codec ?? 'video'}`)
        }

        // The output's colour label (sample entry colr box): BT.709 limited unless a source is something else (see encoderJoin).
        const colour = outputColorSpace([...used].map((i) => opened[i].config.colorSpace))
        if (!colour) diag.note('Colour: a source is not BT.709 limited, so the output carries no colour label of its own')

        // Output size and the constant frame rate.
        const { width: W, height: H } = outputDimensions(out.quality, first.video.displayWidth, first.video.displayHeight)
        const sample: number[] = []
        for await (const p of new EncodedPacketSink(first.video).packets(undefined, undefined, { metadataOnly: true })) {
            sample.push(p.timestamp)
            if (sample.length >= 120) break
        }
        const nominal = nominalFrameRate(sample)
        const frameSec = outputFrameSec(nominal)
        const fps = 1 / frameSec
        const keyFrames = keyEvery(frameSec, 2)
        diag.outputSize(W, H)
        diag.note(`Re-encode ${out.quality}: ${W}x${H} at ${fps.toFixed(3)} fps (source ~${nominal.toFixed(2)} fps), ${(out.videoBitrate / 1e6).toFixed(1)} Mbps, key frame every ${keyFrames} frames`)
        /** Experiment 7: the encoder's latency mode (the default config says 'quality'). */
        const tuned = async (e: H264Encoder | null): Promise<H264Encoder | null> => {
            if (!e || !exp?.latencyMode || e.config.latencyMode === exp.latencyMode) return e
            const config = { ...e.config, latencyMode: exp.latencyMode }
            const r = await VideoEncoder.isConfigSupported(config).catch(() => ({ supported: false }))
            if (!r.supported) throw new Error(`this browser's encoder does not support latencyMode '${exp.latencyMode}'`)
            return { ...e, config }
        }
        let encoder: H264Encoder | null = await tuned(await pickH264Encoder(W, H, out.videoBitrate, fps))
        if (!encoder) throw new Error(`this browser cannot encode H.264 at ${W}×${H}`)
        diag.finalEncoder(encoder.config)
        diag.note(`Video encoder: ${encoder.config.codec}, hardwareAcceleration ${encoder.hardware}, latencyMode ${encoder.config.latencyMode}`)
        /** Tests/bench only (`experiments.encoderFor`): the encoder a unit is made with, for mixed renders on demand. Otherwise the render's encoder. */
        const forced = new Map<string, Promise<VideoEncoderConfig>>()
        const unitEncoderConfig = (u: number): Promise<VideoEncoderConfig> => {
            const pick = u >= 0 ? exp?.encoderFor?.(u) : undefined
            if (!pick) return Promise.resolve(encoder!.config)
            let p = forced.get(pick)
            if (!p) {
                p = (async () => {
                    const e = await tuned(await pickH264Encoder(W, H, out.videoBitrate, fps, [pick === 'software' ? 'prefer-software' : 'prefer-hardware']))
                    if (!e) throw new Error(`this browser has no ${pick} H.264 encoder at ${W}×${H}`)
                    const config = pick === 'software' && exp?.softwareCodec ? { ...e.config, codec: exp.softwareCodec } : e.config
                    if (config !== e.config && !(await VideoEncoder.isConfigSupported(config).catch(() => ({ supported: false }))).supported) throw new Error(`the software encoder does not support ${config.codec}`)
                    diag.note(`Experiment: ${pick} encoder ${config.codec} for some units`)
                    return config
                })()
                forced.set(pick, p)
            }
            return p
        }
        /** The record the render's own encoder gives (one black frame): what a cached unit from another encoder is checked against. */
        let localProbe: Promise<UnitVideo> | null = null
        const localVideo = async (): Promise<UnitVideo> => {
            const p = (localProbe ??= probeRecord(encoder!.config, W, H, PROBE_TIMEOUT_MS))
            try { return await abortable(p, signal) } catch (e) {
                if (e instanceof ProbeTimeout && localProbe === p) localProbe = null // a slow encoder may answer next time; a real failure stands
                throw e
            }
        }

        // Scaling a 4K frame down: the 2D canvas is very slow in WebKit, so prefer the encoder (frames without graphics) and WebGL (with).
        const srcW = first.video.displayWidth
        const srcH = first.video.displayHeight
        const shrinks = !out.forceCanvas && isDownscale(srcW, srcH, W, H)
        let directScale = false
        const scaled = { direct: 0, webgl: 0, canvas: 0 }
        if (out.forceCanvas) diag.note('Scale path: 2D canvas only (forced)')
        else if (!shrinks) diag.note(`Scale path: 2D canvas (source ${srcW}x${srcH} is not a larger copy of ${W}x${H})`)
        else {
            const p = await probeDirectScale(encoder.config, srcW, srcH)
            directScale = p.ok
            gl0 = GlScaler.create(W, H)
            diag.note(`Scale path: ${p.ok ? 'encoder scales plain frames' : `${gl0 ? 'WebGL' : '2D canvas'} for plain frames (encoder scaling unusable: ${p.reason})`}; ${gl0 ? 'WebGL for frames with graphics' : '2D canvas for frames with graphics (no WebGL2)'}`)
        }

        // #11 (bench): WebGPU scales every frame that is not already the output size, and composites graphics in the same pass.
        const gpuPath = exp?.scaler === 'webgpu' ? gpu0 = await GpuPath.open(W, H, (t) => diag.note(t)) : null
        if (gpuPath) directScale = false

        // Which cuts exist (a cut outside its file is dropped), and where graphics attach.
        const valid: { ci: number; cut: Cut }[] = []
        cuts.forEach((c, ci) => {
            const src = opened[c.sourceIndex]
            const endSec = Math.min(c.endSec, src.endSec)
            if (c.startSec >= src.endSec || endSec <= c.startSec) return
            valid.push({ ci, cut: { ...c, endSec } })
        })
        if (valid.length === 0) throw new Error('Nothing to render: every cut is outside its file')
        const planCuts = valid.map((v) => v.cut)
        // Audio: one track. AAC in every file is copied; anything else is encoded to AAC at AUDIO_BITRATE.
        const usedList = [...used]
        const audioPlanned = planAudio(usedList.map((i) => opened[i].audio))
        if (!audioPlanned.ok) throw new Error('Clips use different audio formats and cannot be joined without re-encoding')
        const refAudio = audioPlanned.reference === null ? null : opened[usedList[audioPlanned.reference]].audio
        const hasAudio = !!refAudio?.codec
        const copyAac = hasAudio && usedList.every((i) => !opened[i].audio || opened[i].audio!.codec === 'aac')
        let aConfig: AudioDecoderConfig | null = null
        if (hasAudio && refAudio) {
            aConfig = copyAac
                ? (await refAudio.getDecoderConfig())!
                : { codec: 'mp4a.40.2', sampleRate: refAudio.sampleRate, numberOfChannels: refAudio.numberOfChannels, description: aacConfig(refAudio.sampleRate, refAudio.numberOfChannels) }
            if (!copyAac) diag.note(`Audio is ${refAudio.codec}: encoded to AAC at ${AUDIO_BITRATE / 1000} kbps`)
        }
        let silence: SilentAudio | null | undefined
        const silencePackets = async (durationSec: number): Promise<EncodedPacket[] | null> => {
            if (silence === undefined) silence = refAudio ? await makeSilentAudio({ sampleRate: refAudio.sampleRate, numberOfChannels: refAudio.numberOfChannels }).catch(() => null) : null
            return silence ? silence.packets(durationSec) : null
        }

        // Units run PARALLEL_UNITS at a time when the render is journaled (the bench can force 1, 2 or 3); the plan then makes sure there are enough of them.
        const prep = opts.prepare
        const journaled = opts.resumable && !prep ? await canJournal(jobKind) : false
        // A direct save into a picked file (no journal) runs units in parallel too: the unit in line streams into the file, the others buffer in memory (see orderedSink).
        const parallelN = journaled || exp?.targetFile ? Math.max(1, Math.floor(exp?.parallelUnits ?? PARALLEL_UNITS)) : 1
        // Units of the last export of this kind that no edit touched are reused (journaled re-encodes only); their boundaries must then not shift with the edit.
        // Reading cached units needs no journal: "Save to file…" and the background preparer reuse them too (only a journaled render also keeps new ones).
        const reuse = (journaled || exp?.targetFile || prep) && exp?.unitCache !== false ? opts.reuse : undefined
        if (prep && !reuse) throw new Error('nothing to prepare: no reuse keys')
        if (!journaled && !exp?.targetFile && (exp?.parallelUnits ?? 1) > 1) diag.note('Parallel units need a resumable (journaled) render or a file to save into: running one unit at a time')
        const maxFrames = Math.round((exp?.segmentSec ?? SEGMENT_SEC) / frameSec)
        // Reusable renders cut the footage into short blocks on the source's own frame grid, so an edit only spoils the blocks it touches (see gridSegments).
        // Audio built per block (silence, or re-encoded) needs blocks of whole AAC frames, or every join would drift.
        const perBlockAudio = hasAudio && refAudio ? (!copyAac || usedList.some((i) => !opened[i].audio) || planCuts.some((c) => c.silent)) : false
        const blockFrames = gridBlockFrames(frameSec, keyFrames, perBlockAudio && refAudio ? { sampleRate: refAudio.sampleRate, exact: true } : null)
        const segments = reuse
            ? gridSegments(planCuts, frameSec, exp?.segmentSec ? Math.max(1, Math.round(exp.segmentSec / frameSec)) : blockFrames, maxFrames)
            : planSegments(planCuts, frameSec, maxFrames, parallelN > 1 ? { units: parallelN, minFrames: Math.round(MIN_PARALLEL_UNIT_SEC / frameSec) } : undefined)
        if (reuse) diag.note(`Blocks of ${blockFrames} frames (${(blockFrames * frameSec).toFixed(2)} s) on the source frame grid: ${segments.length} units`)
        // Output order: title card, segments, full-time card; after a teaser the title card follows the teaser's segments
        // (introAfterCut counts the plan's cuts; segments count the valid ones, so it is mapped onto them).
        const introAfter = g?.introAfterCut ? valid.filter((v) => v.ci < g.introAfterCut!).length : 0
        const units: Unit[] = orderUnits(segments, introAfter)
        const cardFrames = (c: RenderCard | undefined): number => (c ? Math.max(1, Math.round(c.durationSec / frameSec)) : 0)

        const overlaysByCut = new Map<number, RenderOverlay[]>()
        for (const o of g?.overlays ?? []) {
            if (!cuts[o.cutIndex]) { skip(o.label, 'its clip is not in the reel'); continue }
            overlaysByCut.set(o.cutIndex, [...(overlaysByCut.get(o.cutIndex) ?? []), o])
        }
        // Overlays tied to the cut follow its exact extent here (cuts are not snapped to key frames).
        const endOfCut = (ci: number): number => planCuts[valid.findIndex((v) => v.ci === ci)]?.endSec ?? cuts[ci].endSec
        const resolved = new Map<number, RenderOverlay[]>()
        for (const v of valid) {
            const planned = overlaysByCut.get(v.ci)
            if (!planned) continue
            const cutStart = v.cut.startSec
            const length = Math.max(1e-3, v.cut.endSec - cutStart)
            const list: RenderOverlay[] = []
            for (const o of planned) {
                if (o.anchor === 'fromCutStart') {
                    const prev = o.follows ? overlaysByCut.get(v.ci - 1)?.find((x) => x.anchor === 'toCutEnd' && x.label === o.label) : undefined
                    if (o.follows && prev) {
                        const shown = clipPartSeconds(prev.startSec, prev.durationSec, endOfCut(v.ci - 1), o.follows.totalSec)
                        const after = replayPartAfter({ shownSec: shown, plannedOffsetSec: o.follows.offsetSec, totalSec: o.follows.totalSec, rate: o.follows.rate, replaySec: length })
                        if (after) list.push({ ...o, startSec: cutStart, durationSec: after.durationSec, paint: (ctx, t) => o.paint(ctx, t + after.paintShiftSec) })
                        continue
                    }
                    list.push({ ...o, startSec: cutStart })
                } else if (o.anchor === 'toCutEnd') {
                    list.push({ ...o, durationSec: clipPartSeconds(o.startSec, o.durationSec, v.cut.endSec, o.follows?.totalSec ?? 5) })
                } else if (o.anchor === 'wholeCut') {
                    const shift = cutStart - o.startSec
                    list.push({ ...o, startSec: cutStart, durationSec: length + 1, paint: (ctx, t) => o.paint(ctx, t + shift) })
                } else if (o.anchor === 'stretchToCut') {
                    const k = o.durationSec / length
                    list.push({ ...o, startSec: cutStart, durationSec: length + 1, paint: (ctx, t) => o.paint(ctx, Math.min(o.durationSec, t * k)) })
                } else list.push(o)
            }
            resolved.set(v.ci, list)
        }
        // Progress is the share of estimated WORK done, not frames: frames drawn on the canvas (cards, replay crops, graphics) cost more
        // than plain ones (utils/renderTime prices every cut and card with the same model the Export panel's hint uses).
        const pricing = { facts: factsOfSource({ width: srcW, height: srcH, codec: first.video.codec, fps: nominal, bytes: sources[cuts[0].sourceIndex].file.size, seconds: first.endSec }), output: out.quality, coef: DEFAULT_COEF[detectDeviceClass()] }
        const work = planWork({
            cuts: planCuts,
            overlays: valid.flatMap((v, vi) => (resolved.get(v.ci) ?? []).map((o) => ({ cutIndex: vi, startSec: o.startSec, durationSec: o.durationSec, ...(o.anchor === 'wholeCut' || o.anchor === 'stretchToCut' ? { whole: true } : {}) }))),
            introSec: g?.intro ? cardFrames(g.intro) * frameSec : 0, outroSec: g?.outro ? cardFrames(g.outro) * frameSec : 0,
        }, pricing)
        const fullWork = work.seconds || 1
        // Parts reused from the last export cost nothing: the work, the progress and the estimate below are for what is really rendered.
        let totalWork = fullWork
        let meter = new WorkMeter(totalWork)
        // Replay crops are done with the picture itself; only a failure to draw can lose them.
        for (const c of cuts) if (c.crop) diag.graphicApplied(c.cropLabel ?? 'Replay zoom')

        // ---- unit cache: which parts of the last export can be reused ----
        const store = reuse ? opfsUnitStore() : null
        /** Where unit logs are staged: the render's journal, or the preparer's own scratch folder (never the journal of a real export). */
        const scratchKind: LogKind = prep ? 'prepare' : jobKind
        let cacheOn = !!store
        let cached = new Set<string>()
        let reusedActual = 0
        let reusedPlanned = 0
        let reusedFrames = 0
        let encodedMs = 0 // wall time of units that were encoded / restored from the cache (summed over units, so parallel units add up)
        let restoredMs = 0
        let keyedUnits = 0
        const ledger = new ReuseLedger()
        // After this device's encoder could not join other devices' parts (importedOff.ts), the same render leaves them out.
        const signature = opts.resumable?.signature ?? null
        const skipImported = !!signature && importedLeftOut(signature)
        if (skipImported) diag.note('Parts prepared on other devices are left out: this device’s encoder could not join them last time')
        const usedKeys = ledger.usedKeys // unit -> key, for the units that came from or went to the cache
        let unitKeys: (string | null)[] = []
        /** Each unit's portable key (what another device calls it); null without one. */
        let portableKeys: (string | null)[] = []
        const unitFrames = (u: number): number => { const x = units[u]; return x.kind === 'intro' ? (g?.intro ? cardFrames(g.intro) : 0) : x.kind === 'outro' ? (g?.outro ? cardFrames(g.outro) : 0) : x.segment.frames }
        /** Everything the engine decides about a unit's packets: size, rate, bitrate, key frames, the encoder in use, the scale path and the audio. */
        const unitFacts = (): Record<string, unknown> => ({
            v: RENDER_VERSION, W, H, frameSec, quality: out.quality, bitrate: out.videoBitrate, keyFrames, encoder: { hw: encoder!.hardware, config: encoder!.config },
            scale: { direct: directScale, gl: !!gl0, canvas: !!out.forceCanvas }, audio: hasAudio ? { copyAac, codec: refAudio?.codec ?? null, rate: aConfig?.sampleRate ?? null, channels: aConfig?.numberOfChannels ?? null } : null,
        })
        /** What decides unit `u`'s pictures beyond the engine's facts, from the local or the portable reuse keys; null for a unit that is not cached. */
        const partOf = (u: number, reuse: PortableReuseKeys): unknown => {
            const unit = units[u]
            let part: unknown
            if (unit.kind === 'intro') part = g?.intro && reuse.intro ? { spec: reuse.intro, label: g.intro.label, sec: g.intro.durationSec } : null
            else if (unit.kind === 'outro') part = g?.outro && reuse.outro ? { spec: reuse.outro, label: g.outro.label, sec: g.outro.durationSec } : null
            else {
                const sg = unit.segment
                const v = valid[sg.cutIndex]
                const { a, b } = segmentSpan(v.cut, sg, frameSec)
                // What the prepared graphics will really draw here must agree with the plan the key was made from (a failed font or logo leaves graphics out).
                if (sg.grid !== undefined) {
                    // A block depends on its source frames alone: the overlays as the engine resolved them (edges of the cut applied) that draw inside it.
                    const drawn = (resolved.get(v.ci) ?? []).filter((o) => o.startSec < b + 1e-3 && o.startSec + o.durationSec > a - 1e-3).map((o) => [o.label, o.anchor ?? null, o.startSec, o.durationSec, o.follows ?? null])
                    part = { spec: reuse.block(v.ci, a, b), drawn, grid: sg.grid }
                } else {
                    const drawn = (g?.overlays ?? []).filter((o) => o.cutIndex === v.ci && (o.anchor !== undefined || (o.startSec < b + 1e-3 && o.startSec + o.durationSec > a - 1e-3))).map((o) => [o.label, o.anchor ?? null, o.startSec, o.durationSec, o.follows ?? null])
                    part = { spec: reuse.cut(v.ci, a, b), drawn, first: sg.firstFrame }
                }
            }
            return part
        }
        /** The key of unit `u` as it would be encoded now; null for a unit that is not cached (no card, or no reuse). */
        const unitKeyOf = async (u: number): Promise<string | null> => {
            if (!reuse) return null
            const part = partOf(u, reuse)
            if (part === null) return null
            return digest({ facts: unitFacts(), kind: units[u].kind, frames: unitFrames(u), part })
        }
        /** The device-independent key of unit `u` (see unitCache portableKey); null when the keys have no portable half. */
        const portableKeyOf = async (u: number): Promise<string | null> => {
            if (!reuse?.portable) return null
            const part = partOf(u, reuse.portable)
            if (part === null) return null
            return portableKey({ facts: unitFacts(), kind: units[u].kind, frames: unitFrames(u), part })
        }
        /** A unit whose local key misses but that a part prepared on another device may stand in for. */
        const importedHit = (u: number): boolean => !(unitKeys[u] && cached.has(unitKeys[u]!)) && !!portableKeys[u] && cached.has(portableKeys[u]!)
        const unitWork = (u: number): number => {
            const x = units[u]
            if (x.kind === 'intro') return work.sections[0].seconds
            if (x.kind === 'outro') return work.sections[work.sections.length - 1].seconds
            return work.sections[x.segment.cutIndex + 1].seconds * x.segment.frames / planFrames(valid[x.segment.cutIndex].cut, frameSec)
        }
        let reusedWork = 0
        if (reuse && store) {
            try {
                const total = units.reduce((a, _, u) => a + unitFrames(u), 0)
                const keys = await Promise.all(units.map((_, u) => unitKeyOf(u)))
                unitKeys = keys
                portableKeys = skipImported ? units.map(() => null) : await Promise.all(units.map((_, u) => portableKeyOf(u)))
                keyedUnits = keys.filter((k) => k !== null).length
                cached = await store.keys()
                // Room first: the render itself needs about twice its output (unit logs plus the file); cached units are reclaimable, the ones about to be reused last.
                // (Only a journaled render stages its output in browser storage; the preparer never evicts, it was admitted by its own room check.)
                const spare = (): Set<string> => new Set(units.flatMap((_, u) => (keys[u] && cached.has(keys[u]!) ? [keys[u]!] : importedHit(u) ? [portableKeys[u]!] : [])))
                const freed = journaled ? await evictForRoom(total * frameSec * out.videoBitrate / 8 * 2.2, spare()) : 0
                if (freed > 0) { cached = await store.keys(); diag.note(`Cleared ${(freed / 1e6).toFixed(0)} MB of saved parts from earlier exports to make room`) }
                keys.forEach((k, u) => { if ((k && cached.has(k)) || importedHit(u)) reusedWork += unitWork(u) })
                const local = keys.filter((k) => k && cached.has(k)).length
                const imported = units.filter((_, u) => importedHit(u)).length
                const n = local + imported
                if (local > 0) diag.note(`Unit cache: ${local} of ${keyedUnits} parts can be reused (prepared earlier or from the last export)`)
                if (imported > 0) diag.note(`Unit cache: ${imported} of ${keyedUnits} parts were prepared on another device (checked against this render as they are used)`)
                totalWork = Math.max(1e-3, fullWork - reusedWork)
                meter = new WorkMeter(totalWork)
                reusedPlanned = n
            } catch (e) { cacheOn = false; diag.note(`Unit cache unavailable: ${errorText(e)}`) }
        }
        // The estimate is for the render as it will run: units in parallel finish sooner (the same factor the Export panel's hint uses), reused parts are free.
        onProgress({ cutIndex: 0, cutCount: cuts.length, fraction: 0, stage: 'Starting', estimateSec: totalWork * (parallelN > 1 ? parallelFactor(detectDeviceClass(), out.quality, parallelN) : 1), ...(reusedPlanned > 0 ? { reused: { units: reusedPlanned, of: keyedUnits } } : {}) })

        // Journal (resumable) or direct output.
        let journal: { state: JobState } | null = null
        let startUnit = 0
        let timings: (CutTiming | null)[] = cuts.map(() => null)
        let timingsKnown = true
        let vConfig: VideoDecoderConfig | null = null
        /** Each unit's own H.264 record: on the journaled path units may come from different encoders (see encoderJoin); the file's entry is picked from these at the end. */
        let unitVideo: (UnitVideo | null)[] = units.map(() => null)
        let cursorFrames = 0
        let done = 0
        let copied = false
        let claim = 0
        if (journaled) {
            claim = claimJournal(jobKind)
            const prev = await loadResumableJob(jobKind, (t) => diag.note(t))
            // The saved progress of an attempt that failed to join other devices' parts holds those parts: start afresh (once).
            const fresh = takeImportedRestart(opts.resumable!.signature)
            const same = !fresh && prev && prev.signature === opts.resumable!.signature && prev.graphics === !!g && prev.unitCount === units.length
            if (same && prev.unitsDone > 0 && prev.video) {
                // The units are saved in browser storage; the file they end up in is whichever this run was given (a picked file, or none).
                journal = { state: withTarget(prev, exp?.targetFile) }
                await saveJob(journal.state)
                startUnit = prev.unitsDone
                vConfig = prev.video
                // (A job saved before units kept their own records had one encoder: its record stands for every finished unit.)
                const legacy: UnitVideo | null = prev.video?.description ? { codec: prev.video.codec, description: prev.video.description as Uint8Array } : null
                unitVideo = units.map((_, u) => (u < startUnit ? (prev.unitVideo ? prev.unitVideo[u] ?? null : legacy) : null))
                cursorFrames = Math.round(prev.cursor / frameSec)
                done = (prev.done / (prev.total || 1)) * totalWork // saved as a share of the work, whatever the units
                copied = prev.copied
                if (prev.timings?.length === cuts.length) timings = prev.timings
                else timingsKnown = false
                if (prev.report) {
                    report.applied.push(...prev.report.applied); report.skipped.push(...prev.report.skipped)
                    for (const l of prev.report.applied) diag.graphicApplied(l)
                    for (const s of prev.report.skipped) diag.graphicSkipped(s.label, s.reason)
                }
                diag.note(`Resumed after unit ${startUnit} of ${units.length}`)
            } else {
                await discardJob(jobKind)
                const state: JobState = {
                    kind: opts.resumable!.kind, signature: opts.resumable!.signature, outputName, graphics: !!g,
                    unitsDone: 0, unitCount: units.length, cursor: 0, done: 0, total: totalWork, copied: false, report: null,
                    video: null, audio: aConfig, updatedAt: Date.now(),
                    ...(exp?.targetFile ? { targetFile: exp.targetFile } : {}),
                }
                await saveJob(state)
                journal = { state }
            }
        }
        let direct: { output: Output; vOut: EncodedVideoPacketSource; aOut: EncodedAudioPacketSource | null; result: () => Promise<File | Blob>; discard: () => Promise<void> } | null = null
        if (!journal && !prep) {
            if (exp?.targetFile) diag.note(`Output: written straight to a file the user picked (no browser storage)${parallelN > 1 ? `; up to ${parallelN} units at once, those ahead buffered in memory` : ''}`)
            const { target, format, videoSource, result, discard } = await makeTarget(outputName, exp?.targetFile, (t) => diag.note(t))
            const output = new Output({ format, target })
            const vOut = videoSource('avc')
            output.addVideoTrack(vOut)
            const aOut = hasAudio ? new EncodedAudioPacketSource('aac') : null
            if (aOut) output.addAudioTrack(aOut)
            await output.start()
            direct = { output, vOut, aOut, result, discard }
        }
        let vFirst = true
        let aFirst = true
        const emitVideo = async (env: UnitEnv, p: EncodedPacket): Promise<void> => {
            if (env.writer) await abortable(env.writer.write({ track: 0, key: p.type === 'key', timestamp: p.timestamp, duration: p.duration, data: p.data }), signal)
            else { await abortable(direct!.vOut.add(p, vFirst ? { decoderConfig: { ...vConfig!, ...(colour ? { colorSpace: colour } : {}) } } : undefined), signal); vFirst = false }
        }
        const emitAudio = async (env: UnitEnv, p: EncodedPacket): Promise<void> => {
            if (env.writer) await abortable(env.writer.write({ track: 1, key: true, timestamp: p.timestamp, duration: p.duration, data: p.data }), signal)
            else { await abortable(direct!.aOut!.add(p, aFirst ? { decoderConfig: aConfig! } : undefined), signal); aFirst = false }
        }

        /** Writes one packet of a unit that was held back (parallel "Save to file…") into the output, where the head unit's own packets go through emitVideo / emitAudio. */
        const emitRecord = async (r: LogRecord): Promise<void> => {
            const p = new EncodedPacket(r.data, r.key ? 'key' : 'delta', r.timestamp, r.duration)
            if (r.track === 0) { await direct!.vOut.add(p, vFirst ? { decoderConfig: { ...vConfig!, ...(colour ? { colorSpace: colour } : {}) } } : undefined); vFirst = false }
            else if (direct!.aOut) { await direct!.aOut.add(p, aFirst ? { decoderConfig: aConfig! } : undefined); aFirst = false }
        }

        const makeEnv = (scaler: GlScaler | null): UnitEnv => {
            const canvas = new OffscreenCanvas(W, H)
            const ctx = canvas.getContext('2d')
            if (!ctx) throw new Error('no 2D canvas')
            ctx.imageSmoothingEnabled = true
            ctx.imageSmoothingQuality = 'high'
            return { u: -1, video: null, canvas, ctx, gl: scaler, writer: null, cancelled: false, stop: new AbortController(), work: 0, labels: new Set() }
        }
        const mainEnv = makeEnv(gl0)
        const durUs = Math.round(frameSec * 1e6)
        const tsUs = (frame: number): number => Math.round(frame * frameSec * 1e6)

        /** One encoder session for a unit: `produce` hands over frames; finished packets go to the writer in order. */
        const encodeUnit = async (env: UnitEnv, produce: (encode: (frame: VideoFrame, key: boolean) => Promise<void>) => Promise<void>): Promise<void> => {
            const pending: EncodedPacket[] = []
            let failure: unknown = null
            // (Before the encoder and the abort listeners exist: nothing to close if no encoder is to be had.)
            const config = await abortable(unitEncoderConfig(env.u), signal)
            const failed = new AbortController()
            // Cancel (or the pool giving up on this unit) must get through even when the encoder never answers again: it stops the encoder and every wait below.
            const stopper = anyAbort(signal, env.stop.signal)
            const onStop = (): void => { failure ??= cancelledError(); failed.abort() }
            /** A wait that ends with the failure (the encoder's error, or the cancel) instead of hanging. */
            const guard = <T,>(p: Promise<T>): Promise<T> => abortable(p, failed.signal).catch((e: unknown) => { throw failure ?? e })
            let description: Uint8Array | null = null
            let codec: string | null = null
            const enc = new VideoEncoder({
                output: (chunk, meta) => {
                    const data = new Uint8Array(chunk.byteLength)
                    chunk.copyTo(data)
                    pending.push(new EncodedPacket(data, chunk.type, chunk.timestamp / 1e6, (chunk.duration ?? durUs) / 1e6))
                    const d = meta?.decoderConfig?.description
                    if (meta?.decoderConfig && !codec) codec = meta.decoderConfig.codec
                    if (d && !description) description = d instanceof Uint8Array ? d.slice() : new Uint8Array(ArrayBuffer.isView(d) ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : (d as ArrayBuffer).slice(0))
                },
                error: (e) => { failure = e; failed.abort() },
            })
            env.video = null
            if (env.u >= 0) unitVideo[env.u] = null
            const drain = async (): Promise<void> => {
                if (pending.length === 0) return
                if (!env.video) {
                    if (!description) throw new Error('the encoder gave no parameter sets')
                    const own: UnitVideo = { codec: codec ?? config.codec, description }
                    // A journaled render stops at the first unit no sample entry can share with the others, not after all the encoding.
                    if (journal && env.u >= 0) checkUnitJoins(unitVideo, env.u, own, { signature, importedUsed: ledger.importedFrom.size > 0 })
                    env.video = own
                    if (env.u >= 0) unitVideo[env.u] = own
                }
                if (!vConfig) {
                    vConfig = { codec: env.video.codec, codedWidth: W, codedHeight: H, description: env.video.description }
                    diag.note(`H.264 sample entry ${vConfig.codec}`)
                } else if (direct && description && !sameBytes(vConfig.description as Uint8Array | undefined, description)) {
                    // One file written as it goes has one sample entry (journaled renders join units from different encoders at the end).
                    throw new Error('the encoder changed its profile or level since the render was saved: discard the saved render and start again')
                }
                while (pending.length) await emitVideo(env, pending.shift()!)
            }
            try {
                stopper.signal.addEventListener('abort', onStop, { once: true })
                if (stopper.signal.aborted) onStop()
                enc.configure(config)
                await produce(async (frame, key) => {
                    if (failure) { frames.close(frame); throw failure }
                    const t1 = now()
                    try { enc.encode(frame, { keyFrame: key }) } finally { frames.close(frame) }
                    const t2 = now()
                    await waitForQueue(enc, exp?.encodeQueue ?? 3, failed.signal)
                    const t3 = now()
                    if (failure) throw failure
                    await guard(drain())
                    const t4 = now()
                    stats.frames++; stats.encodeCallMs += t2 - t1; stats.backpressureMs += t3 - t2; stats.drainMs += t4 - t3
                })
                await guard(enc.flush())
                if (failure) throw failure
                await guard(drain())
            } finally {
                stopper.signal.removeEventListener('abort', onStop)
                stopper.dispose()
                if (enc.state !== 'closed') enc.close()
            }
        }

        const reportProgress = (stage?: string): void => onProgress({ cutIndex: 0, cutCount: cuts.length, fraction: (meter.set(done), meter.fraction()), ...(stage ? { stage } : {}) })
        const failedOverlays = new Set<RenderOverlay>()
        const paintOverlays = (env: UnitEnv, active: RenderOverlay[], tSrc: number): void => {
            const ctx = env.ctx
            for (const o of active) {
                if (failedOverlays.has(o)) continue
                ctx.save()
                try { o.paint(ctx, tSrc - o.startSec) } catch (e) { failedOverlays.add(o); skip(o.label, errorText(e), e) } finally { ctx.restore() }
            }
        }

        // ---- cards ----
        const runCard = async (env: UnitEnv, card: RenderCard, stage: string): Promise<void> => {
            const { canvas, ctx } = env
            const n = cardFrames(card)
            const paintAt = (t: number): void => {
                ctx.save()
                ctx.fillStyle = '#000'
                ctx.fillRect(0, 0, W, H)
                card.paint(ctx, t)
                ctx.restore()
            }
            // Fail before anything is written: a card that cannot be painted is left out.
            try { paintAt(card.fade ? card.durationSec / 2 : 0) } catch (e) { skip(card.label, errorText(e), e); return }
            let still: ImageBitmap | null = null
            if (card.fade) { paintAt(card.durationSec / 2); still = await createImageBitmap(canvas) }
            const startFrame = cursorFrames
            const frameW = (card === g?.intro ? work.sections[0] : work.sections[work.sections.length - 1]).seconds / n
            try {
                await encodeUnit(env, async (encode) => {
                    for (let i = 0; i < n; i++) {
                        if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError')
                        if (still && card.fade) {
                            ctx.fillStyle = '#000'
                            ctx.fillRect(0, 0, W, H)
                            ctx.globalAlpha = Math.max(0, Math.min(1, card.fade(i * frameSec)))
                            ctx.drawImage(still, 0, 0)
                            ctx.globalAlpha = 1
                        } else paintAt(i * frameSec)
                        await encode(frames.make(new VideoFrame(canvas, { timestamp: tsUs(startFrame + i), duration: durUs })), i % keyFrames === 0)
                        done += frameW
                        if (i % 30 === 0) reportProgress(stage)
                    }
                })
            } finally {
                still?.close()
            }
            report.applied.push(card.label)
            env.labels.add(card.label)
            diag.graphicApplied(card.label)
            if (hasAudio) for (const p of (await silencePackets(n * frameSec)) ?? []) await emitAudio(env, p.clone({ timestamp: startFrame * frameSec + p.timestamp }))
            cursorFrames += n
        }

        /** Where a cut's first segment landed: a block on the source grid starts at its first whole frame inside the cut. */
        const timingOf = (cut: Cut, seg: Segment, outSec: number): CutTiming => cutTiming(outSec, seg.grid !== undefined ? Math.max(cut.startSec, seg.grid * frameSec) : cut.startSec, cut.endSec, cut.speed ?? 1)

        // ---- footage segments ----
        const runSegment = async (env: UnitEnv, seg: Segment, startFrame: number, parallel = false): Promise<void> => {
            const { canvas, ctx } = env
            const v = valid[seg.cutIndex]
            const cut = v.cut
            const src = opened[cut.sourceIndex]
            const speed = cut.speed ?? 1
            const { a, b } = segmentSpan(cut, seg, frameSec)
            const overlays = resolved.get(v.ci) ?? []
            // The picture nearest in time: a source whose frames sit between output ticks (edit-list offsets, VFR) is at most half a frame off.
            const eps = frameSec * 0.5
            // Work per output frame of this cut: the plain share, plus the painting for frames drawn on the canvas.
            const sec = work.sections[seg.cutIndex + 1]
            const paintW = priceUnits({ ...ZERO_UNITS, paintSec: sec.units.paintSec }, pricing)
            const baseFrameW = (sec.seconds - paintW) / planFrames(cut, frameSec)
            const paintFrameW = paintW / Math.max(1, sec.units.paintSec / frameSec)
            const stopped = anyAbort(signal, env.stop.signal)
            const sink = new VideoSampleSink(src.video)
            const plainIterator = sink.samples(a)[Symbol.asyncIterator]()
            // Experiment 9: read decoded pictures ahead of the painting/encoding loop.
            const iterator = (exp?.decodeAhead ?? 0) > 0 ? readAhead(plainIterator, exp!.decodeAhead!) : plainIterator
            let cur: VideoSample | null = null
            let next: VideoSample | null = null
            let ended = false
            const advance = async (tSrc: number): Promise<void> => {
                for (;;) {
                    if (!next && !ended) {
                        const r = await abortable(iterator.next(), stopped.signal)
                        if (r.done) ended = true
                        else next = r.value
                    }
                    if (next && (!cur || next.timestamp <= tSrc + eps)) { cur?.close(); cur = next; next = null; continue }
                    return
                }
            }
            try {
                await encodeUnit(env, async (encode) => {
                    for (let j = 0; j < seg.frames; j++) {
                        if (signal?.aborted || env.cancelled) throw new DOMException('Render cancelled', 'AbortError')
                        if (prep) await prep.pace()
                        const tSrc = a + j * frameSec * speed
                        const tDec = now()
                        await advance(tSrc)
                        const tPaint = now()
                        stats.decodeWaitMs += tPaint - tDec
                        const s = cur as VideoSample | null
                        if (!s) throw new Error(`${sources[cut.sourceIndex].name}: no picture at ${a.toFixed(1)} s`)
                        const active = overlays.filter((o) => !failedOverlays.has(o) && tSrc >= o.startSec - 1e-6 && tSrc < o.startSec + o.durationSec)
                        const dw = s.displayWidth
                        const dh = s.displayHeight
                        const sameSize = dw === W && dh === H
                        const big = directScale && !cut.crop && s.rotation === 0 && isDownscale(dw, dh, W, H)
                        const plain = !cut.crop && active.length === 0 && s.rotation === 0 && !out.forceCanvas && (sameSize || big)
                        let frame: VideoFrame
                        let gpuFrame: VideoFrame | null = null
                        if (plain) {
                            const f = s.toVideoFrame()
                            // A larger frame goes to the encoder as it is; the encoder scales it to the configured size.
                            try { frame = frames.make(new VideoFrame(f, { timestamp: tsUs(startFrame + j), duration: durUs })) } finally { f.close() }
                            if (!sameSize) scaled.direct++
                        } else if (gpuPath && s.rotation === 0 && (gpuFrame = gpuPath.tryFrame(s, coverRect(dw, dh, W, H, cut.crop), active.length ? (c) => paintOverlays({ ...env, ctx: c }, active, tSrc) : null, tsUs(startFrame + j), durUs, (t) => diag.note(t)))) {
                            frame = frames.make(gpuFrame)
                            for (const o of active) if (!failedOverlays.has(o) && o.label && !report.applied.includes(o.label)) { report.applied.push(o.label); diag.graphicApplied(o.label) }
                        } else {
                            const r = coverRect(dw, dh, W, H, cut.crop)
                            let viaGl = false
                            if (env.gl && s.rotation === 0 && dw >= W * 1.4 && dh >= H * 1.4) {
                                const f = s.toVideoFrame()
                                try { env.gl.draw(f, r.sx, r.sy, r.sw, r.sh); ctx.drawImage(env.gl.canvas, 0, 0); viaGl = true } catch (e) {
                                    diag.note(`WebGL scaling failed (${errorText(e)}); using the 2D canvas from here`)
                                    env.gl.dispose(); env.gl = null
                                } finally { f.close() }
                            }
                            if (viaGl) scaled.webgl++
                            else {
                                if (dw >= W * 1.4) scaled.canvas++
                                if (r.sx === 0 && r.sy === 0 && Math.abs(r.sw - dw) < 1e-6 && Math.abs(r.sh - dh) < 1e-6) s.draw(ctx, 0, 0, W, H)
                                else s.draw(ctx, r.sx, r.sy, r.sw, r.sh, 0, 0, W, H)
                            }
                            paintOverlays(env, active, tSrc)
                            for (const o of active) if (!failedOverlays.has(o) && o.label) { env.labels.add(o.label); if (!report.applied.includes(o.label)) { report.applied.push(o.label); diag.graphicApplied(o.label) } }
                            frame = frames.make(new VideoFrame(canvas, { timestamp: tsUs(startFrame + j), duration: durUs }))
                        }
                        stats.paintMs += now() - tPaint
                        await encode(frame, j === 0 || ((seg.grid ?? seg.firstFrame) + j) % keyFrames === 0)
                        const w = baseFrameW + (plain ? 0 : paintFrameW)
                        done += w; env.work += w
                        if (j % 30 === 0) reportProgress()
                    }
                })
            } finally {
                ;(cur as VideoSample | null)?.close()
                ;(next as VideoSample | null)?.close()
                // A decoder that never answers would never let its iterator return: only wait for it when nothing was cancelled (the source input is disposed at the end anyway).
                if (stopped.signal.aborted) void iterator.return?.(undefined).catch(() => undefined)
                else await iterator.return?.(undefined).catch(() => undefined)
                stopped.dispose()
            }
            // Audio for the same stretch, on the same clock as the video.
            if (signal?.aborted || env.cancelled) throw cancelledError()
            if (hasAudio) {
                const outSec = seg.frames * frameSec
                const startSec = startFrame * frameSec
                let packets: EncodedPacket[] | null = null
                if (cut.silent || !src.audio) packets = await silencePackets(outSec)
                else if (speed !== 1 || (cut.gain ?? 1) !== 1 || !copyAac) {
                    packets = await encodeReplayAudio(src.audio, { startSec: a, endSec: b, speed, gain: cut.gain ?? 1, outDurationSec: outSec, bitrate: AUDIO_BITRATE })
                        .catch((e: unknown) => { console.warn('Audio: re-encoding failed, using silence', e); return null })
                    if (!packets) {
                        diag.note(`Audio at ${a.toFixed(1)} s of source #${cut.sourceIndex} could not be encoded: replaced by silence`)
                        env.audioReplaced = true
                        packets = await silencePackets(outSec)
                    }
                }
                if (packets) for (const p of packets) await emitAudio(env, p.clone({ timestamp: startSec + p.timestamp }))
                else {
                    const aSink = new EncodedPacketSink(src.audio!)
                    // (The first audio packet can start after the cut does, e.g. at 0.02 s when the cut starts at 0.)
                    const a0 = await aSink.getPacket(a) ?? await aSink.getFirstPacket()
                    if (a0) {
                        for await (const p of aSink.packets(a0)) {
                            if (p.timestamp >= b - 1e-6) break
                            if (p.timestamp < a - 1e-6) continue
                            await emitAudio(env, p.clone({ timestamp: startSec + (p.timestamp - a) }))
                        }
                    }
                }
            }
            if (seg.firstFrame === 0) timings[v.ci] = timingOf(v.cut, seg, startFrame * frameSec)
            if (!parallel) cursorFrames += seg.frames
            copied = true
        }

        const runUnit = async (u: number): Promise<void> => {
            const unit = units[u]
            if (unit.kind === 'intro') { if (g?.intro) await runCard(mainEnv, g.intro, 'Title card') }
            else if (unit.kind === 'outro') {
                if (!copied) throw new Error('Nothing to render: every cut is outside its file')
                if (g?.outro) await runCard(mainEnv, g.outro, g.outro.label || 'Full-time card')
            } else {
                const endCut = diag.begin('cuts')
                try { await runSegment(mainEnv, unit.segment, cursorFrames) } finally { endCut() }
            }
        }

        // ---- the unit cache: a unit whose key is in the store is copied into its log instead of being encoded ----
        /**
         * Whether cached unit `u`, made with record `v`, may join this (journaled) render: one sample entry must still cover it, the units
         * so far and, for a part that may come from another encoder, the local encoder (probed; see encoderJoin). A unit that does not fit is encoded here. One check at a time
         * (parallel units), and an admitted unit's record counts at once.
         */
        let admitting: Promise<unknown> = Promise.resolve()
        const admit = (u: number, v: UnitVideo, local: boolean): Promise<boolean> => {
            const run = admitting.then(async (): Promise<boolean> => {
                const known = unitVideo.filter((x): x is UnitVideo => !!x)
                let ok = known.some((k) => sameVideo(k, v))
                // A hit on a local key was made by this encoder config on this device (it is in the key): no probe, only the units so far.
                // Units this render encodes are checked as they come (drain).
                if (!ok && local) {
                    ok = admitsUnit(known, v)
                    if (!ok) diag.note(`Unit ${u}: its saved part (${v.codec}) cannot share this file's sample entry: encoded here`)
                } else if (!ok) {
                    const local = await localVideo().catch((e: unknown) => { diag.note(`Could not read this encoder's parameter sets (${errorText(e)})`); return null })
                    ok = !!local && admitsUnit([...known, local], v)
                    if (!ok) diag.note(`Unit ${u}: its saved part was made by another encoder (${v.codec}) that cannot share this file's sample entry: encoded here`)
                }
                if (ok) unitVideo[u] = v
                return ok
            })
            admitting = run.catch(() => undefined)
            return run
        }
        /** Copies unit `u` from the cache into the unit log `env.writer` (timestamps moved to where the unit sits now); false = miss, and the log is empty again. */
        const restoreUnit = async (u: number, startFrame: number, env: UnitEnv): Promise<boolean> => {
            if (!store || !cacheOn || !reuse) return false
            try {
                // The local key first; on a miss, a part prepared on another device under the unit's portable key (see cachedUnit).
                const pick = await pickCachedUnit({
                    u, store, cached, key: await unitKeyOf(u), portableKey: () => (skipImported ? Promise.resolve(null) : portableKeyOf(u)),
                    // A file written as it goes keeps one encoder's profile and level; a part from elsewhere must be this encoder's own record.
                    direct: direct ? { entry: (vConfig?.description as Uint8Array | undefined) ?? null, sameEntry: sameBytes } : null,
                    localVideo, admit: (v, local) => admit(u, v, local), note: (t) => diag.note(t),
                })
                if (!pick) return false
                const { key, hit, own } = pick
                const description = own.description
                const startSec = startFrame * frameSec
                try {
                    // Video lands back on the frame grid (the unit's first frame is frame `startFrame`); audio keeps its own times.
                    for await (const r of hit.records) await env.writer!.write({ ...r, timestamp: r.track === 0 ? tsUs(startFrame + Math.round(r.timestamp / frameSec)) / 1e6 : r.timestamp + startSec })
                } catch {
                    // A damaged cached unit counts as a miss: start the unit's log again and render it.
                    unitVideo[u] = null
                    await env.writer!.abort().catch(() => undefined)
                    env.writer = await (env.reopen?.() ?? openUnit(jobKind, u))
                    cached.delete(key)
                    await store.remove(key)
                    return false
                }
                if (!vConfig) vConfig = { codec: own.codec, codedWidth: W, codedHeight: H, description }
                env.video = own
                unitVideo[u] = own
                for (const l of hit.meta.applied) { env.labels.add(l); if (!report.applied.includes(l)) { report.applied.push(l); diag.graphicApplied(l) } }
                const unit = units[u]
                if (unit.kind === 'segment') {
                    const v = valid[unit.segment.cutIndex]
                    if (unit.segment.firstFrame === 0) timings[v.ci] = timingOf(v.cut, unit.segment, startSec)
                    copied = true
                }
                ledger.restored(u, pick)
                reusedActual++
                reusedFrames += unitFrames(u)
                return true
            } catch { return false }
        }
        /** Keeps a finished unit (its log is closed) in the cache. Never fails the render: no room, no storage or a skipped graphic just means it is not kept. */
        const keepUnit = async (u: number, startFrame: number, env: UnitEnv): Promise<void> => {
            if (!store || !cacheOn || !reuse || !env.video || report.skipped.length > 0 || (!journal && !prep)) return
            try {
                const key = await unitKeyOf(u)
                const video = env.video
                const description = encodeDescription(video.description)
                if (!key || !description) return
                const expected = unitFrames(u)
                const unitBytes = expected * frameSec * out.videoBitrate / 8
                const free = await store.free()
                // Keep the room the render itself still needs (its output file is written when the units are done); the preparer keeps what its room check set aside.
                if (free !== null && free < unitBytes * 1.3 + (prep ? prep.reserveBytes : fullFrames * frameSec * out.videoBitrate / 8 * 1.3)) { if (prep) throw new PrepareFull(); return }
                if (!(await store.hasRoomFor(unitBytes * 1.1))) return // the cache cap holds while an export runs, not only when it ends
                const startSec = startFrame * frameSec
                let videoFrames = 0
                async function* rel(): AsyncGenerator<LogRecord> { for await (const r of readUnit(scratchKind, u)) { if (r.track === 0) videoFrames++; yield { ...r, timestamp: r.timestamp - startSec } } }
                const portable = portableToKeep(await portableKeyOf(u), !!env.audioReplaced)
                if (!(await store.save(key, rel(), { applied: [...env.labels], video: { codec: video.codec, description }, ...(portable ? { portable } : {}) }))) { cacheOn = false; return }
                if (videoFrames !== expected) { await store.remove(key); return } // not every frame was drawn: not a unit to reuse
                usedKeys.set(u, key)
            } catch (e) { if (e instanceof PrepareFull) throw e /* not kept */ }
        }
        const fullFrames = units.reduce((a, _, u) => a + unitFrames(u), 0)

        // ---- segments encoded concurrently, each with its own decoder, encoder, canvas and WebGL scaler ----
        /** A hardware encoder that failed is replaced by a software one (once per failure); false when there is nothing to fall back to. */
        const switchToSoftware = async (u: number, e: unknown): Promise<boolean> => {
            if ((!journal && !prep) || isAbort(e) || unwritable(e) || encoder!.hardware === 'prefer-software') return false
            const soft = await tuned(await pickH264Encoder(W, H, out.videoBitrate, fps, ['prefer-software']))
            if (!soft) return false
            diag.note(`Unit ${u}: ${errorText(e)}; retrying with a software encoder`)
            encoder = soft
            localProbe = null
            diag.finalEncoder(soft.config)
            return true
        }
        const runParallel = async (first: number, last: number): Promise<void> => {
            type Job = { u: number; start: number; frames: number; work: number }
            let startAt = cursorFrames
            const baseDone = done
            const jobs: Job[] = []
            for (let u = first; u <= last; u++) {
                const frames = (units[u] as { segment: Segment }).segment.frames
                jobs.push({ u, start: startAt, frames, work: 0 })
                startAt += frames
            }
            const envs = new Set<UnitEnv>()
            const finished = new Set<Job>()
            let prefix = 0 // jobs[0 .. prefix) are all finished: what a reload may keep
            let saving: Promise<void> = Promise.resolve()
            const saveProgress = (): void => {
                if (!journal) return
                const before = prefix
                while (prefix < jobs.length && finished.has(jobs[prefix])) prefix++
                if (prefix === before) return
                const lastDone = jobs[prefix - 1]
                const credited = baseDone + jobs.slice(0, prefix).reduce((a, j) => a + j.work, 0)
                const state = { ...journal!.state, unitsDone: lastDone.u + 1, cursor: (lastDone.start + lastDone.frames) * frameSec, done: credited, total: totalWork, copied, timings, report: structuredClone(report), video: vConfig, unitVideo }
                saving = saving.then(() => saveJob(state))
            }
            diag.note(`Running up to ${parallelN} units at a time`)
            // Without a journal the units meet in an ordered sink: the head streams into the file, the rest wait in memory.
            const sink = journal ? null : new OrderedSink(jobs.map((j) => j.u), emitRecord)
            const onAbort = (): void => sink?.cancel(new DOMException('Render cancelled', 'AbortError'))
            signal?.addEventListener('abort', onAbort)
            const pool = await runPool<Job>({
                jobs, width: parallelN, isAbort, isFatal: unwritable,
                run: async (job) => {
                    const env = makeEnv(mainEnv.gl ? GlScaler.create(W, H) : null)
                    env.u = job.u
                    envs.add(env)
                    const t1 = now()
                    try {
                        env.reopen = () => (sink ? sink.open(job.u) : openUnit(jobKind, job.u))
                        env.writer = sink ? sink.open(job.u) : await openUnit(jobKind, job.u)
                        const fromCache = await restoreUnit(job.u, job.start, env)
                        if (!fromCache) {
                            const endCut = diag.begin('cuts')
                            try { await runSegment(env, (units[job.u] as { segment: Segment }).segment, job.start, true) } finally { endCut() }
                        }
                        await env.writer!.close()
                        env.writer = null
                        job.work = env.work
                        finished.add(job)
                        stats.unitSpans.push({ unit: job.u, startMs: t1 - perfStart, endMs: now() - perfStart })
                        if (fromCache) restoredMs += now() - t1; else encodedMs += now() - t1
                        saveProgress()
                        reportProgress()
                        if (!fromCache) await keepUnit(job.u, job.start, env)
                    } catch (e) {
                        // Whatever this unit credited is taken back (the unit goes again, or the render stops): the shown progress only waits.
                        done -= env.work
                        await env.writer?.abort(e).catch(() => undefined)
                        env.writer = null
                        throw e
                    } finally {
                        envs.delete(env)
                        env.gl?.dispose()
                    }
                },
                onFallback: (job, e) => diag.note(`Unit ${job.u} failed while ${parallelN} ran at once (${errorText(e)}): running one unit at a time for the rest of this render`),
                retrySerial: (job, e) => switchToSoftware(job.u, e),
                onFatal: () => { for (const env of envs) { env.cancelled = true; env.stop.abort() } sink?.cancel(new DOMException('Render cancelled', 'AbortError')) },
                order: (a, b) => a.u - b.u,
            })
            signal?.removeEventListener('abort', onAbort)
            await saving
            if (pool.fellBack) diag.note('Parallel units: fell back to one at a time')
            cursorFrames = startAt
        }

        // ---- the background preparer: encode the units the cache lacks, keep them, write no file ----
        const runPrepare = async (): Promise<void> => {
            const have = new Set<string>(unitKeys.filter((k): k is string => !!k && cached.has(k)))
            // A unit a part prepared on another device stands in for is not encoded here (the render checks it fits; if not, it encodes it then).
            units.forEach((_, u) => { if (importedHit(u)) have.add(unitKeys[u]!) })
            const snapshot = (): PrepareState => {
                const s: PrepareState = { totalUnits: 0, readyUnits: 0, totalSec: 0, readySec: 0, intro: !g?.intro, outro: !g?.outro, cuts: cuts.map(() => 1) }
                const cutAll = cuts.map(() => 0)
                const cutOk = cuts.map(() => 0)
                units.forEach((x, u) => {
                    const k = unitKeys[u]
                    if (!k) return
                    const ok = have.has(k)
                    const fr = unitFrames(u)
                    s.totalUnits++; s.totalSec += fr * frameSec
                    if (ok) { s.readyUnits++; s.readySec += fr * frameSec }
                    if (x.kind === 'intro') s.intro = ok
                    else if (x.kind === 'outro') s.outro = ok
                    else { const ci = valid[x.segment.cutIndex].ci; cutAll[ci] += fr; if (ok) cutOk[ci] += fr }
                })
                cutAll.forEach((n, ci) => { if (n > 0) s.cuts[ci] = cutOk[ci] / n })
                return s
            }
            prep!.onState(snapshot())
            // The plan lists the imported parts it relies on too, so no eviction takes them.
            await store!.prepare(reuse!.which, { keys: [...unitKeys.filter((k): k is string => !!k), ...units.flatMap((_, u) => (importedHit(u) ? [portableKeys[u]!] : []))], budget: prep!.budgetBytes, ...(prep!.owner ? { owner: prep!.owner } : {}) })
            await store!.trim() // units no plan refers to any more (older edits) go before new ones are added
            const todo = units.map((_, u) => u).filter((u) => unitKeys[u] && !have.has(unitKeys[u]!))
            const finishUnit = (u: number): void => { if (usedKeys.has(u)) { have.add(unitKeys[u]!); prep!.onState(snapshot()) } }
            if (todo.length === 0) return
            diag.note(`Preparing ${todo.length} of ${units.length} units`)
            const segs = todo.filter((u) => units[u].kind === 'segment')
            const envs = new Set<UnitEnv>()
            await runPool<number>({
                jobs: segs, width: PARALLEL_UNITS, isAbort, isFatal: unwritable,
                run: async (u) => {
                    const release = await prep!.acquire(signal)
                    const env = makeEnv(mainEnv.gl ? GlScaler.create(W, H) : null)
                    env.u = u
                    envs.add(env)
                    try {
                        env.writer = await openUnit(scratchKind, u)
                        await runSegment(env, (units[u] as { segment: Segment }).segment, 0, true)
                        await env.writer.close()
                        env.writer = null
                        await keepUnit(u, 0, env)
                        finishUnit(u)
                    } catch (e) {
                        await env.writer?.abort(e).catch(() => undefined)
                        env.writer = null
                        throw e
                    } finally {
                        envs.delete(env)
                        env.gl?.dispose()
                        await removeUnit(scratchKind, u)
                        release()
                    }
                },
                onFallback: (u, e) => diag.note(`Unit ${u} failed while ${PARALLEL_UNITS} ran at once (${errorText(e)}): one at a time from here`),
                retrySerial: (u, e) => switchToSoftware(u, e),
                onFatal: () => { for (const env of envs) { env.cancelled = true; env.stop.abort() } },
                order: (x, y) => x - y,
            })
            if (!cacheOn) throw new PrepareFull()
            // Cards last: they are quick and the full-time card changes with every goal.
            for (const u of todo.filter((x) => units[x].kind !== 'segment')) {
                if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError')
                const card = units[u].kind === 'intro' ? g?.intro : g?.outro
                if (!card) continue
                mainEnv.writer = await openUnit(scratchKind, u)
                mainEnv.labels = new Set(); mainEnv.audioReplaced = false
                mainEnv.u = u
                cursorFrames = 0
                try {
                    await runCard(mainEnv, card, card.label)
                    await mainEnv.writer.close()
                    mainEnv.writer = null
                    if (cursorFrames === unitFrames(u)) await keepUnit(u, 0, mainEnv)
                    finishUnit(u)
                } finally {
                    await mainEnv.writer?.abort().catch(() => undefined)
                    mainEnv.writer = null
                    await removeUnit(scratchKind, u)
                }
            }
        }
        if (prep) {
            try {
                await runPrepare()
                diag.note(`Prepared: ${usedKeys.size} units encoded and kept`)
                return new Blob([])
            } catch (e) {
                if (store && isAbort(e)) await store.trim()
                throw e
            } finally {
                await mainEnv.writer?.abort().catch(() => undefined)
                await discardJob('prepare')
            }
        }

        let pendingSave: (() => Promise<void>) | null = null
        const t0 = Date.now()
        try {
            for (let u = startUnit; u < units.length; u++) {
                if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError')
                if (parallelN > 1 && units[u].kind === 'segment') {
                    let last = u
                    while (last + 1 < units.length && units[last + 1].kind === 'segment') last++
                    await runParallel(u, last)
                    if (journal) await saveJob({ ...journal.state, unitsDone: last + 1, cursor: cursorFrames * frameSec, done, total: totalWork, copied, timings, report: structuredClone(report), video: vConfig, unitVideo })
                    u = last
                    reportProgress()
                    continue
                }
                const snapshot = { cursorFrames, done }
                const uStart = now()
                const reusedBefore = reusedActual
                for (let attempt = 0; ; attempt++) {
                    if (journal) mainEnv.writer = await openUnit(jobKind, u)
                    mainEnv.labels = new Set(); mainEnv.audioReplaced = false
                    mainEnv.u = u
                    try {
                        if (journal && await restoreUnit(u, cursorFrames, mainEnv)) { cursorFrames += unitFrames(u); break }
                        const startFrame = cursorFrames
                        await runUnit(u)
                        // Kept after the unit's log is closed (below), only when the unit really drew all its frames.
                        pendingSave = journal && cursorFrames - startFrame === unitFrames(u) ? () => keepUnit(u, startFrame, mainEnv) : null
                        break
                    } catch (e) {
                        await mainEnv.writer?.abort()
                        mainEnv.writer = null
                        // A hardware encoder that fails mid-way is retried once in software (journaled renders only: nothing was written yet).
                        if (attempt === 0 && await switchToSoftware(u, e)) {
                            cursorFrames = snapshot.cursorFrames; done = snapshot.done
                            continue
                        }
                        throw e
                    }
                }
                if (journal && mainEnv.writer) {
                    await mainEnv.writer.close()
                    mainEnv.writer = null
                    if (pendingSave) { const save = pendingSave; pendingSave = null; await save() }
                    await saveJob({ ...journal.state, unitsDone: u + 1, cursor: cursorFrames * frameSec, done, total: totalWork, copied, timings, report: structuredClone(report), video: vConfig, unitVideo })
                }
                stats.unitSpans.push({ unit: u, startMs: uStart - perfStart, endMs: now() - perfStart })
                if (reusedActual > reusedBefore) restoredMs += now() - uStart; else encodedMs += now() - uStart
                reportProgress()
            }
            diag.note(`Time breakdown (ms): decode wait ${Math.round(stats.decodeWaitMs)}, paint/scale ${Math.round(stats.paintMs)}, encode call ${Math.round(stats.encodeCallMs)}, encoder back-pressure ${Math.round(stats.backpressureMs)}, packet writes ${Math.round(stats.drainMs)} over ${stats.frames} frames`)
            if (shrinks) diag.note(`Scale path frames: ${scaled.direct} by the encoder, ${scaled.webgl} by WebGL, ${scaled.canvas} by the 2D canvas`)
            diag.note(`Re-encode took ${((Date.now() - t0) / 1000).toFixed(1)} s for ${cursorFrames} frames; VideoFrames made ${frames.made}, closed ${frames.closed}`)
            if (ledger.importedFrom.size > 0) diag.note(importedNote(ledger.importedFrom, units.length - startUnit - reusedActual))
            if (!vConfig) throw new Error('the encoder produced no video')
            let file: File | Blob
            if (journal) {
                // The file's sample entry covers every unit's own record; units from different encoders carry theirs in-band (see encoderJoin).
                const join = planEncoderJoin(unitVideo, W, H, colour)
                if (join.mixed) diag.note(`Units from different H.264 encoders joined: sample entry ${join.entry.codec}, each unit's parameter sets in-band on its key frames`)
                onProgress({ cutIndex: cuts.length - 1, cutCount: cuts.length, fraction: 1, stage: 'Saving', ...(reusedActual > 0 ? { reused: { units: reusedActual, of: keyedUnits } } : {}) })
                const endMux = diag.begin('finalize')
                file = await muxUnits(jobKind, journal.state.outputName, units.length, 'avc', hasAudio ? 'aac' : null, join.entry, aConfig, signal, exp?.targetFile, join.mixed ? { params: join.inband, lengthSize: join.lengthSize } : undefined, (t) => diag.note(t))
                await discardJob(jobKind)
                endMux()
                // This export becomes the kind's "last export" in the cache: the parts it used stay, older ones go.
                if (store && cacheOn && reuse && usedKeys.size > 0) {
                    const sections: { k: string; u: string[] }[] = []
                    const section = async (part: string | null, us: number[]): Promise<void> => {
                        const ks = us.map((u) => usedKeys.get(u))
                        if (part && us.length > 0 && ks.every((k): k is string => !!k)) sections.push({ k: await digest(part), u: ks })
                    }
                    await section(reuse.intro, units.flatMap((x, u) => (x.kind === 'intro' ? [u] : [])))
                    await section(reuse.outro, units.flatMap((x, u) => (x.kind === 'outro' ? [u] : [])))
                    for (const [vi, v] of valid.entries()) await section(reuse.wholeCut(v.ci), units.flatMap((x, u) => (x.kind === 'segment' && x.segment.cutIndex === vi ? [u] : [])))
                    await store.finish(reuse.which, { units: [...usedKeys.entries()].sort((x, y) => x[0] - y[0]).map(([, k]) => k), sections })
                }
            } else {
                const endFin = diag.begin('finalize')
                await abortable(direct!.output.finalize(), signal)
                file = await abortable(direct!.result(), signal)
                endFin()
            }
            if (timingsKnown) opts.onTimeline?.(timings)
            opts.onGraphics?.(report)
            stats.units = units.length
            if (keyedUnits > 0) stats.reused = { units: reusedActual, of: keyedUnits }
            stats.unitsTotal = units.length
            stats.reusedSec = reusedFrames * frameSec
            stats.encodedSec = Math.max(0, fullFrames - reusedFrames) * frameSec
            stats.encodeWallMs = Date.now() - t0
            stats.encodedUnitMs = encodedMs
            stats.restoredUnitMs = restoredMs
            stats.parallel = parallelN
            if (gpuPath) { stats.gpuFrames = gpuPath.frames; diag.note(`WebGPU path: ${gpuPath.frames} frames by WebGPU, ${stats.frames - gpuPath.frames} by the normal path${gpuPath.reason ? ` (stopped: ${gpuPath.reason})` : ''}`) }
            if (shrinks) stats.scalePath = `${scaled.direct} by the encoder, ${scaled.webgl} by WebGL, ${scaled.canvas} by the 2D canvas`
            opts.onStats?.(stats)
            return file
        } catch (e) {
            await mainEnv.writer?.abort()
            if (direct) {
                await direct.output.cancel().catch(() => undefined)
                await direct.discard()
            }
            // A cancelled render is forgotten; anything else (a frozen tab, a failure) can be resumed.
            // Saved progress that had to be thrown away is said in the message too (no Resume will be offered).
            const lost = !!journal && await settleFailedJournal(jobKind, claim, isAbort(e), (t) => diag.note(t)).catch(() => false)
            if (store && isAbort(e)) await store.trim() // the parts a cancelled export saved are not any kind's "last export"
            if (!isAbort(e)) diag.note(`Re-encode failed: ${errorInfo(e).message}`)
            throw lost ? markProgressLost(e) : e
        }
    } finally {
        for (const s of opened) s?.input.dispose()
        gl0?.dispose()
        gpu0?.dispose()
    }
}

/** Same H.264 profile and level in two avcC records (the SPS may differ in its colour signalling between key frames). */
function sameBytes(a: Uint8Array | undefined, b: Uint8Array): boolean {
    return !!a && a.length >= 4 && b.length >= 4 && a[1] === b[1] && a[3] === b[3]
}

const PROBE_TIMEOUT_MS = 10_000
class ProbeTimeout extends Error {
    constructor() { super('the encoder did not answer in time'); this.name = 'ProbeTimeout' }
}

/** The record an encoder gives for this config: one black frame encoded and thrown away. Gives up (ProbeTimeout) after `timeoutMs`. */
async function probeRecord(config: VideoEncoderConfig, W: number, H: number, timeoutMs: number): Promise<UnitVideo> {
    let record: UnitVideo | null = null
    let failure: unknown = null
    const enc = new VideoEncoder({
        output: (_chunk, meta) => {
            const d = meta?.decoderConfig?.description
            if (d && !record) record = { codec: meta!.decoderConfig!.codec, description: toU8(d).slice() }
        },
        error: (e) => { failure = e },
    })
    try {
        enc.configure(config)
        const canvas = new OffscreenCanvas(W, H)
        canvas.getContext('2d')!.fillRect(0, 0, W, H)
        const frame = new VideoFrame(canvas, { timestamp: 0 })
        try { enc.encode(frame, { keyFrame: true }) } finally { frame.close() }
        // A timer, not render/yield: only a limit (a throttled background tab just waits longer).
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            await Promise.race([enc.flush(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ProbeTimeout()), timeoutMs) })])
        } finally { clearTimeout(timer) }
    } finally {
        if (enc.state !== 'closed') enc.close()
    }
    if (!record) throw failure ?? new Error('the encoder gave no parameter sets')
    return record
}

/** Experiment 9: pulls up to `depth` pictures ahead of the consumer from a sample iterator (so decoding overlaps painting and encoding). */
export function readAhead(source: AsyncIterator<VideoSample>, depth: number): AsyncIterator<VideoSample> {
    const queue: VideoSample[] = []
    let ended = false
    let failure: unknown = null
    let pump: Promise<void> | null = null
    let closed = false
    let wake: (() => void) | null = null
    const notify = (): void => { const w = wake; wake = null; w?.() }
    const fill = (): Promise<void> => {
        if (!pump) {
            pump = (async () => {
                try {
                    while (!ended && !closed && queue.length < depth) {
                        const r = await source.next()
                        if (r.done) ended = true
                        else if (closed) r.value.close()
                        else { queue.push(r.value); notify() }
                    }
                } catch (e) { failure = e; ended = true }
                pump = null
                notify()
            })()
        }
        return pump
    }
    return {
        async next(): Promise<IteratorResult<VideoSample>> {
            for (;;) {
                const v = queue.shift()
                if (v) { void fill(); return { done: false, value: v } }
                if (failure) throw failure
                if (ended) return { done: true, value: undefined }
                await new Promise<void>((resolve) => { wake = resolve; void fill() })
            }
        },
        async return(): Promise<IteratorResult<VideoSample>> {
            closed = true
            await pump
            for (const v of queue.splice(0)) v.close()
            await source.return?.(undefined)
            return { done: true, value: undefined }
        },
    }
}
