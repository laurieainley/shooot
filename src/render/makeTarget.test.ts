import { afterEach, describe, it, expect, vi } from 'vitest'

vi.mock('./unitCache', () => ({ clearUnitCache: vi.fn(async () => undefined), unitCacheBytes: async () => 0 }))
import { clearUnitCache } from './unitCache'
import { makeTarget, OutputTargetError } from './sourceInput'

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
        expect(clearUnitCache).toHaveBeenCalledTimes(1)
        expect(notes.join()).toMatch(/Output target: OPFS file/)
    })

    it('should throw the storage-full message when the quota error persists, never buffering', async () => {
        stubRoot(async () => { throw quota() })
        await expect(makeTarget('a.mp4')).rejects.toThrow(/Not enough browser storage/)
        await expect(makeTarget('a.mp4')).rejects.toBeInstanceOf(OutputTargetError)
    })

    it('should retry once after another OPFS error', async () => {
        let calls = 0
        stubRoot(async () => { if (calls++ === 0) throw new DOMException('locked', 'NoModificationAllowedError'); return goodHandle })
        const t = await makeTarget('a.mp4')
        expect(t.target.constructor.name).toBe('StreamTarget')
    })

    it('should retry under a fresh name when the entry for this name is stuck (InvalidStateError)', async () => {
        const names: string[] = []
        stubRoot(async (...args: unknown[]) => {
            const n = args[0] as string
            names.push(n)
            if (n === 'a.mp4') throw new DOMException('state had changed since it was read from disk', 'InvalidStateError')
            return goodHandle
        })
        const notes: string[] = []
        const t = await makeTarget('a.mp4', undefined, (x) => notes.push(x))
        expect(t.target.constructor.name).toBe('StreamTarget')
        expect(names[0]).toBe('a.mp4')
        expect(names.at(-1)).not.toBe('a.mp4')
        expect(names.at(-1)).toMatch(/\.mp4$/)
        expect(notes.join()).toMatch(/fresh name.*InvalidStateError/)
    })

    it('should name the browser error when OPFS keeps failing, never buffering', async () => {
        stubRoot(async () => { throw new DOMException('locked', 'NoModificationAllowedError') })
        const p = makeTarget('a.mp4')
        await expect(p).rejects.toThrow(/NoModificationAllowedError: locked.*reload.*Save to file/is)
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
    })
})
