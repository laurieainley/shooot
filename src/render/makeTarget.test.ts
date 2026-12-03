import { afterEach, describe, it, expect, vi } from 'vitest'

vi.mock('./unitCache', () => ({ evictSavedParts: vi.fn(async () => 0), unitCacheBytes: async () => 0 }))
import { evictSavedParts } from './unitCache'
import { makeTarget, OutputTargetError } from './sourceInput'
import { DiskFullError } from './diskFull'

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

const writable = () => ({ write: async () => undefined, close: async () => undefined, abort: async () => undefined })
const quota = () => new DOMException('over quota', 'QuotaExceededError')
const stubRoot = (getFileHandle: () => Promise<unknown>) => {
    const root = { entries: async function* () { /* empty */ }, removeEntry: async () => undefined, getFileHandle }
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => root, estimate: async () => ({ quota: 4e9, usage: 4e9 }) } })
}
const goodHandle = { createWritable: async () => writable(), getFile: async () => new File([], 'x.mp4') }

describe('makeTarget', () => {
    it('should use memory only when OPFS is unavailable, and note it', async () => {
        vi.stubGlobal('navigator', { storage: {} })
        const notes: string[] = []
        const t = await makeTarget('a.mp4', undefined, (n) => notes.push(n))
        expect(t.target.constructor.name).toBe('BufferTarget')
        expect(notes.join()).toMatch(/Output target: memory/)
    })

    it('should use memory when getDirectory itself rejects', async () => {
        vi.stubGlobal('navigator', { storage: { getDirectory: async () => { throw new DOMException('denied', 'SecurityError') } } })
        const notes: string[] = []
        const t = await makeTarget('a.mp4', undefined, (n) => notes.push(n))
        expect(t.target.constructor.name).toBe('BufferTarget')
        expect(notes.join()).toMatch(/memory \(OPFS failed: SecurityError: denied\)/)
    })

    it('should clear the unit cache on a quota error and retry once', async () => {
        let calls = 0
        stubRoot(async () => { if (calls++ === 0) throw quota(); return goodHandle })
        const notes: string[] = []
        const t = await makeTarget('a.mp4', undefined, (n) => notes.push(n))
        expect(t.target.constructor.name).toBe('StreamTarget')
        expect(evictSavedParts).toHaveBeenCalledTimes(1)
        expect(notes.join()).toMatch(/Output target: OPFS file/)
    })

    it('should throw the storage-full message when the quota error persists, never buffering', async () => {
        stubRoot(async () => { throw quota() })
        await expect(makeTarget('a.mp4')).rejects.toThrow(/isn't enough storage space/)
        await expect(makeTarget('a.mp4')).rejects.toBeInstanceOf(OutputTargetError)
    })

    it('should retry once after another OPFS error', async () => {
        let calls = 0
        stubRoot(async () => { if (calls++ === 0) throw new DOMException('locked', 'NoModificationAllowedError'); return goodHandle })
        const t = await makeTarget('a.mp4')
        expect(t.target.constructor.name).toBe('StreamTarget')
    })

    const chromeFull = () => new DOMException('An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.', 'InvalidStateError')

    it('should call Chrome\'s InvalidStateError a full disk: plain parts first, then a fresh name (still plain parts only), then phone parts and the same-again, never "reload"', async () => {
        const names: string[] = []
        stubRoot(async (...args: unknown[]) => { names.push(args[0] as string); throw chromeFull() })
        const err = await makeTarget('a.mp4').catch((e) => e)
        expect(err).toBeInstanceOf(OutputTargetError)
        expect(err).toBeInstanceOf(DiskFullError)
        expect(String(err.message)).toMatch(/^This device's disk is full, or nearly/)
        expect(String(err.message)).not.toMatch(/reload/i)
        expect(err.browserError).toMatch(/InvalidStateError: .*read from disk/)
        expect(names).toHaveLength(4)
        expect(names[1]).toBe('a.mp4')
        expect(names[2]).not.toBe('a.mp4')
        expect(vi.mocked(evictSavedParts).mock.calls.map((c) => c[0])).toEqual([false, false, true])
    })

    it('should word a quota error without "computer" and keep imported parts for the second try', async () => {
        stubRoot(async () => { throw quota() })
        const err = await makeTarget('a.mp4').catch((e) => e)
        expect(err.kind).toBe('storage')
        expect(err.message).toMatch(/isn't enough storage space/)
        expect(err.message).not.toMatch(/computer/)
    })

    it('should never give up saved parts for a picked file, and name the picked place', async () => {
        stubRoot(async () => goodHandle)
        const err = await makeTarget('a.mp4', { createWritable: async () => { throw quota() } } as unknown as FileSystemFileHandle).catch((e) => e)
        expect(err).toBeInstanceOf(DiskFullError)
        expect(err.message).toMatch(/place you picked to save to is full/)
        expect(evictSavedParts).not.toHaveBeenCalled()
    })

    it('should recover when the disk-full error clears on the retry', async () => {
        let calls = 0
        stubRoot(async () => { if (calls++ === 0) throw chromeFull(); return goodHandle })
        const t = await makeTarget('a.mp4')
        expect(t.target.constructor.name).toBe('StreamTarget')
    })

    it('should call it a full disk when createWritable fails, and for a picked file', async () => {
        stubRoot(async () => ({ createWritable: async () => { throw chromeFull() }, getFile: async () => new File([], 'x') }))
        await expect(makeTarget('a.mp4')).rejects.toBeInstanceOf(DiskFullError)
        await expect(makeTarget('a.mp4', { createWritable: async () => { throw quota() } } as unknown as FileSystemFileHandle)).rejects.toBeInstanceOf(DiskFullError)
    })

    it('should still retry under a fresh name for other errors', async () => {
        const names: string[] = []
        stubRoot(async (...args: unknown[]) => {
            const n = args[0] as string
            names.push(n)
            if (n === 'a.mp4') throw new DOMException('locked', 'NoModificationAllowedError')
            return goodHandle
        })
        const notes: string[] = []
        await makeTarget('a.mp4', undefined, (x) => notes.push(x))
        expect(names.at(-1)).not.toBe('a.mp4')
        expect(notes.join()).toMatch(/fresh name.*NoModificationAllowedError/)
    })

    it('should turn a failure while writing or closing into a full-disk error', async () => {
        const fail = { write: async () => { throw chromeFull() }, close: async () => { throw quota() }, abort: async () => undefined }
        stubRoot(async () => ({ createWritable: async () => fail, getFile: async () => new File([], 'x') }))
        const t = await makeTarget('a.mp4')
        type Chunk = { type: 'write'; data: Uint8Array; position: number }
        const stream = (t.target as unknown as { _writable: WritableStream<Chunk> })._writable
        const writer = stream.getWriter()
        await expect(writer.write({ type: 'write', data: new Uint8Array(4), position: 0 })).rejects.toBeInstanceOf(DiskFullError)
        const w2 = (await makeTarget('b.mp4').then((x) => (x.target as unknown as { _writable: WritableStream<Chunk> })._writable.getWriter()))
        await expect(w2.close()).rejects.toBeInstanceOf(DiskFullError)
    })

    it('should say the picked place is full when writing or closing a picked file fails for want of room', async () => {
        const fail = { write: async () => { throw chromeFull() }, close: async () => { throw quota() }, abort: async () => undefined }
        stubRoot(async () => goodHandle)
        const picked = { name: 'mine.mp4', createWritable: async () => fail, getFile: async () => new File([], 'mine.mp4') } as unknown as FileSystemFileHandle
        type Chunk = { type: 'write'; data: Uint8Array; position: number }
        const writerOf = async () => ((await makeTarget('a.mp4', picked)).target as unknown as { _writable: WritableStream<Chunk> })._writable.getWriter()
        const onWrite = await (await writerOf()).write({ type: 'write', data: new Uint8Array(4), position: 0 }).catch((e) => e)
        expect(onWrite).toBeInstanceOf(DiskFullError)
        expect(onWrite.picked).toBe(true)
        const onClose = await (await writerOf()).close().catch((e) => e)
        expect(onClose).toBeInstanceOf(DiskFullError)
        expect(onClose.picked).toBe(true)
    })

    it('should keep blaming browser storage (not a picked place) for its own file', async () => {
        const fail = { write: async () => { throw chromeFull() }, close: async () => undefined, abort: async () => undefined }
        stubRoot(async () => ({ createWritable: async () => fail, getFile: async () => new File([], 'x') }))
        type Chunk = { type: 'write'; data: Uint8Array; position: number }
        const w = ((await makeTarget('a.mp4')).target as unknown as { _writable: WritableStream<Chunk> })._writable.getWriter()
        const e = await w.write({ type: 'write', data: new Uint8Array(4), position: 0 }).catch((x) => x)
        expect(e.picked).toBe(false)
    })

    it('should name the save button the user has in its hints', async () => {
        stubRoot(async () => { throw new DOMException('locked', 'NoModificationAllowedError') })
        await expect(makeTarget('a.mp4')).rejects.toThrow(/use "Save to file…"/)
        vi.stubGlobal('showSaveFilePicker', () => undefined)
        await expect(makeTarget('a.mp4')).rejects.toThrow(/use "Render and save…"/)
    })

    it('should name the browser error when OPFS keeps failing, never buffering', async () => {
        stubRoot(async () => { throw new DOMException('locked', 'NoModificationAllowedError') })
        const p = makeTarget('a.mp4')
        await expect(p).rejects.toThrow(/NoModificationAllowedError: locked.*Reload this tab/is)
    })

    it('should turn a Blob RangeError on the memory result into a plain message', async () => {
        vi.stubGlobal('navigator', { storage: {} })
        const t = await makeTarget('a.mp4')
        const RealBlob = globalThis.Blob
        vi.stubGlobal('Blob', class { constructor() { throw new RangeError('Failed to construct Blob: size exceeds') } })
        const err = await t.result().catch((e) => e)
        vi.stubGlobal('Blob', RealBlob)
        expect(err).toBeInstanceOf(OutputTargetError)
        expect(String(err.message)).toMatch(/too big to hold in memory.*Save to file/is)
    })
})

describe('graphics retry', () => {
    it('should not re-render without graphics for an output error', async () => {
        const { isGraphicsFailure } = await import('./mediabunnyEngine')
        expect(isGraphicsFailure(new OutputTargetError('x'))).toBe(false)
        expect(isGraphicsFailure(quota())).toBe(false)
        expect(isGraphicsFailure(new Error('shader failed'))).toBe(true)
        const { markProgressLost } = await import('./lostProgress')
        const lost = new Error('mux failed')
        markProgressLost(lost)
        expect(isGraphicsFailure(lost)).toBe(false)
    })
})
