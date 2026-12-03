import type { DiagnosticsReport } from './diagnostics'
import type { ReencodeQuality } from './transcodePlan'
import type { PipelineStats, RenderExperiments } from './experiments'
import type { ReuseKeys } from './unitCache'
export type Cut = {
    sourceIndex: number
    startSec: number
    endSec: number
    speed?: number    // < 1 = slow motion (timestamps stretched by 1/speed); default 1
    silent?: boolean  // replace source audio with silence
    gain?: number     // audio volume factor (re-encodes the audio when not 1); default 1
    /** Show only this part of the frame (fractions), scaled up to the full frame: the video is re-encoded. */
    crop?: { x: number; y: number; w: number; h: number }
    cropLabel?: string // how a failed crop is named in "Rendered without"
}

/**
 * Where one cut really landed in the output file: it starts at the key frame at/before the requested start, so
 * `sourceStartSec` can be up to a GOP earlier than `Cut.startSec`; `outDurationSec` is its real (speed-adjusted) length.
 */
export type CutTiming = { outStartSec: number; sourceStartSec: number; outDurationSec: number }

/** One entry per cut, in order; null for a cut that is not in the output (outside its file). */
export type RenderTimeline = (CutTiming | null)[]

export type RenderSource = {
    name: string
    file: File
}

export type RenderProgress = {
    cutIndex: number   // 0-based index of the cut being processed
    cutCount: number
    fraction: number   // 0..1 overall
    stage?: string     // e.g. "Title card" while a graphic is being made
    /** Sent once at the start: the cost model's estimate of the whole render in seconds on a typical device of this class (see utils/renderTime). */
    estimateSec?: number
    /** Re-encodes with a unit cache: how many of the render's parts came from the last export instead of being encoded. */
    reused?: { units: number; of: number }
}

/** Draws one frame of a graphic at `tSec` into a context the size of the output video (cleared beforehand). */
export type FramePainter = (ctx: OffscreenCanvasRenderingContext2D, tSec: number) => void

/** A generated full-frame segment (title / full-time card) with silent audio. */
export type RenderCard = {
    label: string
    durationSec: number
    paint: FramePainter
    /** When set, `paint` draws a still card (any t) and the engine fades it to/from black by this level (0..1). */
    fade?: (tSec: number) => number
}

/** Graphics drawn over footage of one cut, from `startSec` (source time) for `durationSec`. */
export type RenderOverlay = {
    label: string
    cutIndex: number
    startSec: number
    durationSec: number
    paint: FramePainter
    /** Pixel rows the overlay can touch, for a frame of this size (only these are read back and blended). */
    rows: (width: number, height: number) => [number, number]
    /**
     * Cuts start at the key frame at/before their requested start and end with whole GOPs. 'fromCutStart': the overlay
     * starts with the cut's first frame (a caption carried on over a replay). 'wholeCut': it covers every frame of the cut
     * (a score bug window running through it); `paint` still gets time from `startSec` (negative before it). 'stretchToCut': it covers
     * every frame of the cut and its own timeline is stretched over them (REPLAY tag: fades at the real edges). 'toCutEnd': starts at `startSec` and lasts to the cut's real end.
     */
    anchor?: 'fromCutStart' | 'toCutEnd' | 'wholeCut' | 'stretchToCut'
    /**
     * 'toCutEnd': the overlay runs on to the cut's real end (a caption that carries on into the replay). On the
     * overlay of the next cut, `follows` gives the caption clock it was planned with, so the engine can carry it on
     * from where the previous part really ended.
     */
    follows?: { offsetSec: number; rate: number; totalSec: number }
    /** Replaces the picture with this part of the frame (fractions), scaled to the full frame, before anything is drawn. */
    crop?: { x: number; y: number; w: number; h: number }
}

/** How far the background preparer has got: units of the plan that sit in the cache, and the share of each part. */
export type PrepareState = {
    totalUnits: number; readyUnits: number
    /** Output seconds of all the plan's units and of the ready ones. */
    totalSec: number; readySec: number
    intro: boolean; outro: boolean
    /** Ready share (0..1) of each cut of the request. */
    cuts: number[]
}

/** The background preparer's hooks into the engine (RenderOptions.prepare): the engine only encodes the units the cache lacks and keeps them; the editor decides when and how fast. */
export type PrepareHooks = {
    /** Resolves when one more unit may start (the editor decides how many run at once); the result ends it. Rejects when `signal` aborts. */
    acquire: (signal: AbortSignal | undefined) => Promise<() => void>
    /** Awaited before every frame: at once while the editor is idle, later while the video plays. */
    pace: () => Promise<void> | void
    /** Free bytes to leave on the device (the room the real export needs when it builds its file in browser storage). */
    reserveBytes: number
    /** Bytes the plan's units are expected to take: the cache may grow to that. */
    budgetBytes: number
    onState: (s: PrepareState) => void
    /** Whose plan this is (project id and plan signature), kept with the plan so a remembered prepared share can be checked against what is stored. */
    owner?: { project: string | null; signature: string }
}

export type RenderGraphics = {
    intro?: RenderCard
    outro?: RenderCard
    overlays: RenderOverlay[]
    /** The title card comes after cuts 0 … introAfterCut-1 (a teaser) instead of first. Omitted or 0 = first. */
    introAfterCut?: number
}

export type GraphicsReport = { applied: string[]; skipped: { label: string; reason: string }[] }

export type RenderOptions = {
    onProgress: (p: RenderProgress) => void
    signal?: AbortSignal
    /** Optional match graphics. Any that cannot be made are left out (never failing the render) and reported. */
    graphics?: RenderGraphics
    onGraphics?: (report: GraphicsReport) => void
    /** Called once at the end of every render (done, failed or cancelled) with the diagnostics report. */
    onDiagnostics?: (report: DiagnosticsReport) => void
    /** What the screen wake lock did for this render (shown in the diagnostics). */
    wakeLockStatus?: () => string
    /**
     * Called before anything is rendered when some used files have another frame size than the first: they will be
     * re-encoded scaled to cover it. Resolve false to cancel the render.
     */
    confirmMixedSizes?: (notice: string) => Promise<boolean>
    /** Called once when the file is complete, with where every cut really landed (see CutTiming). */
    onTimeline?: (timeline: RenderTimeline) => void
    /** Which kind of render this is, for the diagnostics report (default highlights). A resumable job's own kind wins. */
    kind?: 'highlights' | 'fullMatch' | 'clip'
    /** Output file name (default highlights.mp4). */
    outputName?: string
    /**
     * Save progress after every unit (card / cut) so an interrupted render can carry on after a reload. The signature
     * identifies the render (plan, sources, graphics): a saved job with another signature is discarded.
     */
    resumable?: { signature: string; kind: 'highlights' | 'fullMatch' }
    /**
     * Re-encodes (journaled) only: what the caller knows about each part, so the engine can reuse parts of the last export of the
     * same kind that no edit touched (see unitCache.ts). Omitted = nothing is cached or reused.
     */
    reuse?: ReuseKeys
    /** The background preparer (needs `reuse` and `output`): encode the units the cache lacks, keep them, and write no file. */
    prepare?: PrepareHooks
    /** Benchmarks only: opt-in speed-up experiments (see experiments.ts). Omitted = production behaviour. */
    experiments?: RenderExperiments
    /** Benchmarks: called at the end of a render with cheap counters (re-encode time breakdown, re-encoded spans). */
    onStats?: (stats: PipelineStats | Record<string, unknown>) => void
    /**
     * Re-encode the whole render to H.264 at this quality instead of stream copying (Full match "4K" / "1080p"): graphics are
     * drawn into the frames as they are encoded. Omitted = stream copy ("Original").
     */
    output?: { quality: ReencodeQuality; videoBitrate: number; /** Benchmarks: always go through the canvas, even when the frame could pass straight to the encoder. */ forceCanvas?: boolean }
}

export type RenderFn = (cuts: Cut[], sources: RenderSource[], opts: RenderOptions) => Promise<File | Blob>
