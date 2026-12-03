// The output's moov gets one sample entry per parameter-set set as it is written (no second pass over the file): the bytes
// must equal the old two-step path (mux with the moov last, then `splitSampleEntries` rewrites the moov), for every target.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BufferTarget, EncodedPacket, EncodedVideoPacketSource, Mp4OutputFormat, Output, type Target } from 'mediabunny'

vi.mock('./unitCache', () => ({ clearUnitCache: vi.fn(async () => undefined), unitCacheBytes: async () => 0 }))
import { makeTarget } from './sourceInput'
import { splitSampleEntries } from './sampleEntries'

const cat = (...p: Uint8Array[]): Uint8Array => { const o = new Uint8Array(p.reduce((a, x) => a + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length } return o }
const be = (...v: number[]): Uint8Array => { const o = new Uint8Array(v.length * 4); const d = new DataView(o.buffer); v.forEach((x, i) => d.setUint32(i * 4, x)); return o }
class W { bits: number[] = []; u(n: number, v: number): this { for (let i = n - 1; i >= 0; i--) this.bits.push(Math.floor(v / 2 ** i) & 1); return this } ue(v: number): this { const x = v + 1; const l = Math.floor(Math.log2(x)); return this.u(l, 0).u(l + 1, x) } bytes(): Uint8Array { const o = new Uint8Array(Math.ceil(this.bits.length / 8)); this.bits.forEach((b, i) => { o[i >> 3] |= b << (7 - (i & 7)) }); return o } }

// HEVC
const hSps = (level: number, height = 1088): Uint8Array => cat(new Uint8Array([0x42, 1]), new W().u(4, 0).u(3, 0).u(1, 1).u(2, 0).u(1, 0).u(5, 1).u(32, 0x60000000).u(16, 0x9000).u(16, 0).u(16, 0).u(8, level).ue(0).ue(1).ue(1920).ue(height).u(1, 0).ue(0).ue(0).u(8, 0x80).bytes())
const hVps = (n: number): Uint8Array => new Uint8Array([0x40, 1, 0x0c, n])
const hPps = (n: number): Uint8Array => new Uint8Array([0x44, 1, 0xc1, n])
const hvcC = (sets: Uint8Array[][]): Uint8Array => {
    const head = new Uint8Array(23); head[0] = 1; head[1] = 1; head[2] = 0x60; head[12] = 120; head[13] = 0xf0; head[15] = 0xfc; head[16] = 0xfd; head[17] = 0xf8; head[18] = 0xf8; head[21] = 0x0f; head[22] = sets.length
    const arrays = sets.map((list) => cat(new Uint8Array([0x80 | ((list[0][0] >> 1) & 63), 0, list.length]), ...list.map((n) => cat(new Uint8Array([n.length >> 8, n.length & 255]), n))))
    return cat(head, ...arrays)
}
// H.264
const aSps = (profile: number, level: number, refs: number): Uint8Array => cat(new Uint8Array([0x67, profile, 0, level]), new W().ue(0).ue(0).ue(0).ue(0).ue(refs).u(1, 0).ue(79).ue(44).u(1, 1).u(1, 1).u(1, 0).u(1, 0).u(1, 1).bytes())
const aPps = (n: number): Uint8Array => new Uint8Array([0x68, 0xce, 0x3c, n])
const avcC = (sps: Uint8Array, pps: Uint8Array): Uint8Array => cat(new Uint8Array([1, sps[1], sps[2], sps[3], 0xff, 0xe1, sps.length >> 8, sps.length & 255]), sps, new Uint8Array([1, pps.length >> 8, pps.length & 255]), pps)

const withLen = (n: Uint8Array): Uint8Array => cat(be(n.length), n)
type Frame = { key: boolean; sets?: Uint8Array[]; size: number }
const frameData = (f: Frame, hevc: boolean, fill: number): Uint8Array => cat(...(f.sets ?? []).map(withLen), withLen(new Uint8Array([...(hevc ? [f.key ? 38 : 2, 1] : [f.key ? 0x65 : 0x41]), ...new Array<number>(f.size).fill(fill)])))

type Clip = { codec: 'hevc' | 'avc'; description: Uint8Array; frames: Frame[] }

/** Muxes the clip the way the engines do; `video` makes the video source (the new path records its key frames). */
async function mux(clip: Clip, target: Target, format: Mp4OutputFormat, video: (codec: 'hevc' | 'avc') => EncodedVideoPacketSource): Promise<void> {
    const output = new Output({ format, target })
    const v = video(clip.codec)
    output.addVideoTrack(v)
    await output.start()
    const hevc = clip.codec === 'hevc'
    for (let i = 0; i < clip.frames.length; i++) {
        const f = clip.frames[i]
        const p = new EncodedPacket(frameData(f, hevc, i & 255), f.key ? 'key' : 'delta', i / 25, 1 / 25)
        await v.add(p, i === 0 ? { decoderConfig: { codec: hevc ? 'hev1.1.6.L120.90' : 'avc1.4d0028', codedWidth: 1280, codedHeight: 720, description: clip.description } } : undefined)
    }
    await output.finalize()
}

/** Today's two-step result: mux to memory with the moov last, then let `splitSampleEntries` rewrite the moov. */
async function oldPath(clip: Clip): Promise<Uint8Array> {
    const t = new BufferTarget()
    await mux(clip, t, new Mp4OutputFormat({ fastStart: false }), (c) => new EncodedVideoPacketSource(c))
    const raw = new Uint8Array(t.buffer!)
    const split = await splitSampleEntries({ size: raw.length, read: async (s, e) => raw.slice(s, e) })
    return split ? cat(raw.slice(0, split.moovStart), split.moov) : raw
}

/** An in-memory OPFS file whose writable applies positioned writes, truncates and records how it was opened. */
function fakeFile() {
    let bytes = new Uint8Array(0)
    const opened: unknown[] = []
    const handle = {
        createWritable: async (opts?: unknown) => {
            opened.push(opts)
            // Like the browser: writes go to a swap copy (empty unless keepExistingData), which replaces the file on close.
            let swap = (opts as { keepExistingData?: boolean } | undefined)?.keepExistingData ? bytes.slice() : new Uint8Array(0)
            let at = 0
            const resize = (n: number): void => { const b = new Uint8Array(n); b.set(swap.subarray(0, Math.min(n, swap.length))); swap = b }
            const put = (pos: number, data: Uint8Array): void => { if (pos + data.length > swap.length) resize(pos + data.length); swap.set(data, pos); at = pos + data.length }
            return {
                write: async (c: { type?: string; position?: number; data?: Uint8Array; size?: number } | Uint8Array) => {
                    if (c instanceof Uint8Array) put(at, c)
                    else if (c.type === 'truncate') resize(c.size!)
                    else if (c.type === 'seek') at = c.position!
                    else put(c.position ?? at, new Uint8Array(c.data!))
                },
                seek: async (p: number) => { at = p },
                truncate: async (n: number) => resize(n),
                close: async () => { bytes = swap },
                abort: async () => undefined,
            }
        },
        getFile: async () => new File([bytes.slice()], 'out.mp4'),
    }
    return { handle, opened, bytes: () => bytes }
}

const stubOpfs = (handle: unknown): void => {
    const root = { entries: async function* () { /* empty */ }, removeEntry: async () => undefined, getFileHandle: async () => handle }
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => root, estimate: async () => ({ quota: 1e12, usage: 0 }) } })
}

async function newPath(clip: Clip, where: 'opfs' | 'picked' | 'memory'): Promise<{ bytes: Uint8Array; opened: unknown[] }> {
    const f = fakeFile()
    if (where === 'memory') vi.stubGlobal('navigator', { storage: {} })
    else stubOpfs(where === 'opfs' ? f.handle : { getFile: async () => { throw new Error('not this one') } })
    const out = await makeTarget('a.mp4', where === 'picked' ? f.handle as unknown as FileSystemFileHandle : undefined)
    await mux(clip, out.target, out.format, out.videoSource)
    const result = await out.result()
    return { bytes: new Uint8Array(await result.arrayBuffer()), opened: f.opened }
}

const hevcSpliced = (): Clip => {
    // Footage (level 153, 2160p) with graphics GOPs from an encoder (level 150, its own VPS/PPS), entry = the footage's sets.
    const own = [[hVps(1)], [hSps(153, 2160)], [hPps(1)]]
    const footage = (): Frame => ({ key: true, sets: [hVps(1), hSps(153, 2160), hPps(1)], size: 900 })
    const card = (): Frame => ({ key: true, sets: [hVps(2), hSps(150, 2160), hPps(2)], size: 700 })
    const d = (size: number): Frame => ({ key: false, size })
    const frames: Frame[] = []
    for (let g = 0; g < 40; g++) frames.push(g % 5 === 2 ? card() : footage(), d(300), d(200), d(250))
    return { codec: 'hevc', description: hvcC(own), frames }
}
const avcMixed = (): Clip => {
    // Journaled units from two H.264 encoders: every unit's SPS/PPS in-band, the entry is unit A's record.
    const a = [aSps(77, 40, 1), aPps(1)], b = [aSps(77, 41, 4), aPps(2)]
    const frames: Frame[] = []
    for (let g = 0; g < 30; g++) frames.push({ key: true, sets: g % 3 === 1 ? b : a, size: 500 }, { key: false, size: 120 }, { key: false, size: 90 })
    return { codec: 'avc', description: avcC(a[0], a[1]), frames }
}
const singleSet = (): Clip => {
    const own = [[hVps(1)], [hSps(120)], [hPps(1)]]
    const frames: Frame[] = []
    for (let g = 0; g < 20; g++) frames.push({ key: true, sets: [hVps(1), hSps(120), hPps(1)], size: 400 }, { key: false, size: 100 })
    return { codec: 'hevc', description: hvcC(own), frames }
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-02T10:00:00Z')) })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('moov written with its sample entries first time', () => {
    for (const where of ['opfs', 'picked', 'memory'] as const) {
        it(`should write the same bytes as the two-step path for spliced HEVC (${where})`, async () => {
            const old = await oldPath(hevcSpliced())
            const { bytes } = await newPath(hevcSpliced(), where)
            expect(bytes.length).toBe(old.length)
            expect(Buffer.from(bytes).equals(Buffer.from(old))).toBe(true)
        })
    }

    it('should change the moov at all for spliced HEVC (the test exercises a split)', async () => {
        const clip = hevcSpliced()
        const t = new BufferTarget()
        await mux(clip, t, new Mp4OutputFormat({ fastStart: false }), (c) => new EncodedVideoPacketSource(c))
        expect((await oldPath(hevcSpliced())).length).toBeGreaterThan(t.buffer!.byteLength) // more entries: a bigger moov
    })

    it('should write the same bytes as the two-step path for H.264 units from different encoders', async () => {
        const old = await oldPath(avcMixed())
        const { bytes } = await newPath(avcMixed(), 'opfs')
        expect(Buffer.from(bytes).equals(Buffer.from(old))).toBe(true)
    })

    it('should leave a single-set file exactly as muxed', async () => {
        const t = new BufferTarget()
        await mux(singleSet(), t, new Mp4OutputFormat({ fastStart: false }), (c) => new EncodedVideoPacketSource(c))
        const { bytes } = await newPath(singleSet(), 'opfs')
        expect(Buffer.from(bytes).equals(Buffer.from(new Uint8Array(t.buffer!)))).toBe(true)
    })

    it('should never reopen the output to rewrite it (no keepExistingData copy)', async () => {
        const { opened } = await newPath(hevcSpliced(), 'opfs')
        expect(opened).toHaveLength(1)
        expect(opened.some((o) => (o as { keepExistingData?: boolean } | undefined)?.keepExistingData)).toBe(false)
    })

    it('should match the two-step path when the moov straddles a 16 MiB write chunk', async () => {
        // Pad the mdat so the moov starts just before 32 MiB: the target's chunks flush the patch, the tail and the moov in pieces.
        const build = (pad: number): Clip => { const c = hevcSpliced(); c.frames.splice(1, 0, { key: false, size: pad }); return c }
        const probe = await oldPath(build(1000))
        const view = new DataView(probe.buffer, probe.byteOffset)
        let moovAt = 0
        for (let o = 0; o < probe.length;) { const n = view.getUint32(o) === 1 ? Number(view.getBigUint64(o + 8)) : view.getUint32(o); if (String.fromCharCode(...probe.subarray(o + 4, o + 8)) === 'moov') { moovAt = o; break } o += n }
        for (const target of [2 ** 25 - 40, 2 ** 25 - (probe.length - moovAt)]) { // straddling; ending exactly on the chunk boundary
            const pad = 1000 + (target - moovAt)
            const old = await oldPath(build(pad))
            const { bytes } = await newPath(build(pad), 'opfs')
            expect(Buffer.from(bytes).equals(Buffer.from(old))).toBe(true)
        }
    }, 120_000) // builds four 32 MiB files: slow when the machine is busy
})
