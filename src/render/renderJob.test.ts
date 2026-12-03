import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = new Map<string, unknown>()
vi.mock('idb-keyval', () => ({
    get: vi.fn(async (k: string) => store.get(k)),
    set: vi.fn(async (k: string, v: unknown) => { store.set(k, v) }),
    del: vi.fn(async (k: string) => { store.delete(k) }),
}))

import { DiskFullError } from './diskFull'
import { claimJournal, discardJob, openUnit, readUnit, loadJob, loadResumableJob, missingUnits, saveJob, settleFailedJournal, withTarget, type JobState } from './renderJob'

type Dir = { kind: 'directory'; files: Map<string, { kind: 'file'; name: string; move: (to: Dir, name: string) => Promise<void> }> }
const dirs = new Map<string, Dir>()
const makeDir = (): Dir => ({ kind: 'directory', files: new Map() })
const addFile = (d: Dir, name: string): void => {
    const f = { kind: 'file' as const, name, move: async (to: Dir, n: string) => { d.files.delete(name); to.files.set(n, { ...f, name: n }) } }
    d.files.set(name, f)
}
const handleOf = (d: Dir) => Object.assign(d, { entries: async function* () { for (const e of d.files) yield e } })
const root = {
    getDirectoryHandle: async (name: string, o?: { create?: boolean }) => {
        let d = dirs.get(name)
        if (!d) { if (!o?.create) throw new DOMException('nf', 'NotFoundError'); d = makeDir(); dirs.set(name, d) }
        return handleOf(d)
    },
    removeEntry: async (name: string) => { if (!dirs.delete(name)) throw new DOMException('nf', 'NotFoundError') },
}

const job = (kind: 'highlights' | 'fullMatch', signature: string): JobState => ({
    kind, signature, outputName: 'x.mp4', graphics: false, unitsDone: 3, unitCount: 9, cursor: 1, done: 1, total: 2, copied: true, report: null, video: null, audio: null, updatedAt: 0,
})

beforeEach(() => {
    store.clear(); dirs.clear()
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } })
})

describe('saved jobs per kind', () => {
    it('should keep a highlights job and a full match job side by side', async () => {
        await saveJob(job('fullMatch', 'full'))
        await saveJob(job('highlights', 'reel'))
        expect((await loadJob('fullMatch'))?.signature).toBe('full')
        expect((await loadJob('highlights'))?.signature).toBe('reel')
    })
    it('should discard only its own kind, logs included', async () => {
        await saveJob(job('fullMatch', 'full'))
        await saveJob(job('highlights', 'reel'))
        dirs.set('render-job-fullMatch', makeDir()); dirs.set('render-job-highlights', makeDir())
        await discardJob('highlights')
        expect(await loadJob('highlights')).toBeNull()
        expect((await loadJob('fullMatch'))?.signature).toBe('full')
        expect([...dirs.keys()]).toEqual(['render-job-fullMatch'])
    })
    it('should discard everything when no kind is given', async () => {
        await saveJob(job('fullMatch', 'full'))
        store.set('render-job', job('highlights', 'old'))
        dirs.set('render-job', makeDir())
        await discardJob()
        expect(store.size).toBe(0)
        expect(dirs.size).toBe(0)
    })
})

describe('the file a job saves into', () => {
    it('should keep the picked file with the job, so a resume after a reload writes into it', async () => {
        const file = { name: 'mine.mp4' } as FileSystemFileHandle
        await saveJob(withTarget(job('highlights', 'reel'), file))
        expect((await loadJob('highlights'))?.targetFile).toBe(file)
    })
    it('should take the new file (or none) when a resumed render was given another', () => {
        const picked = withTarget(job('highlights', 'reel'), { name: 'a.mp4' } as FileSystemFileHandle)
        const other = { name: 'b.mp4' } as FileSystemFileHandle
        expect(withTarget(picked, other).targetFile).toBe(other)
        expect('targetFile' in withTarget(picked, undefined)).toBe(false)
        expect(withTarget(picked, undefined).signature).toBe('reel')
    })
})

describe('migration of the single saved job', () => {
    it('should move an old job and its logs to its own kind and leave the other kind empty', async () => {
        store.set('render-job', job('fullMatch', 'old-full'))
        const legacy = makeDir(); addFile(legacy, 'u-0000.bin'); addFile(legacy, 'u-0001.bin'); dirs.set('render-job', legacy)
        expect(await loadJob('highlights')).toBeNull()
        expect(store.has('render-job')).toBe(true) // not a highlights job: untouched
        expect((await loadJob('fullMatch'))?.signature).toBe('old-full')
        expect(store.has('render-job')).toBe(false)
        expect(dirs.has('render-job')).toBe(false)
        expect([...dirs.get('render-job-fullMatch')!.files.keys()]).toEqual(['u-0000.bin', 'u-0001.bin'])
    })
    it('should drop an old job whose logs cannot be moved rather than resume from missing logs', async () => {
        store.set('render-job', job('highlights', 'old'))
        const legacy = makeDir(); legacy.files.set('u-0000.bin', { kind: 'file', name: 'u-0000.bin', move: undefined as never }); dirs.set('render-job', legacy)
        expect(await loadJob('highlights')).toBeNull()
        expect(store.has('render-job')).toBe(false)
    })
})

describe('unit logs on a full disk', () => {
    const full = () => new DOMException('state had changed since it was read from disk', 'InvalidStateError')
    const stubWith = (createWritable: () => Promise<unknown>) => {
        const d = handleOf(makeDir())
        vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => ({ ...d, getFileHandle: async () => ({ createWritable }) }) }) } })
    }
    it('should call a failed open a full disk', async () => {
        stubWith(async () => { throw full() })
        await expect(openUnit('highlights', 0)).rejects.toBeInstanceOf(DiskFullError)
    })
    it('should call a failed write or close a full disk', async () => {
        stubWith(async () => ({ write: async () => { throw full() }, close: async () => { throw new DOMException('x', 'QuotaExceededError') }, abort: async () => undefined }))
        const w = await openUnit('highlights', 0)
        await expect(w.close()).rejects.toBeInstanceOf(DiskFullError)
    })
})

describe('a saved job whose storage the browser cleared', () => {
    const withUnits = (kind: 'highlights' | 'fullMatch', ...names: string[]): void => {
        const d = makeDir(); for (const n of names) addFile(d, n); dirs.set(`render-job-${kind}`, d)
    }
    // The fake folder handle also answers getFileHandle (no create): NotFoundError for a missing unit, as OPFS does.
    beforeEach(() => {
        const base = root.getDirectoryHandle
        vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({
            ...root,
            getDirectoryHandle: async (name: string, o?: { create?: boolean }) => {
                const d = await base(name, o)
                return Object.assign(d, { getFileHandle: async (n: string) => { const f = d.files.get(n); if (!f) throw new DOMException('nf', 'NotFoundError'); return f } })
            },
        }) } })
    })

    it('should resume a job whose finished units are all there', async () => {
        await saveJob(job('highlights', 'reel'))
        withUnits('highlights', 'u-0000.bin', 'u-0001.bin', 'u-0002.bin')
        const notes: string[] = []
        expect((await loadResumableJob('highlights', (t) => notes.push(t)))?.signature).toBe('reel')
        expect(notes).toEqual([])
    })
    it('should discard a job whose folder is gone and start again, with a note and no error', async () => {
        await saveJob(job('highlights', 'reel'))
        const notes: string[] = []
        expect(await loadResumableJob('highlights', (t) => notes.push(t))).toBeNull()
        expect(await loadJob('highlights')).toBeNull()
        expect(notes).toHaveLength(1)
        expect(notes[0]).toMatch(/started again from the beginning/)
    })
    it('should discard a job whose progress points at units that are gone', async () => {
        await saveJob(job('fullMatch', 'full'))
        withUnits('fullMatch', 'u-0000.bin', 'u-0002.bin')
        const notes: string[] = []
        expect(await loadResumableJob('fullMatch', (t) => notes.push(t))).toBeNull()
        expect(await loadJob('fullMatch')).toBeNull()
        expect(dirs.has('render-job-fullMatch')).toBe(false)
        expect(notes[0]).toMatch(/1 of 3/)
    })
    it('should keep the job when the browser cannot say (a full disk fails every open)', async () => {
        await saveJob(job('highlights', 'reel'))
        vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => { throw new DOMException('state had changed', 'InvalidStateError') } }) } })
        expect(await missingUnits(job('highlights', 'reel'))).toBeNull()
        expect((await loadResumableJob('highlights'))?.signature).toBe('reel')
    })
    it('should list the missing units', async () => {
        withUnits('highlights', 'u-0001.bin')
        expect(await missingUnits(job('highlights', 'reel'))).toEqual([0, 2])
    })

    it('should say plainly that the saved parts were cleared when a unit to copy is gone', async () => {
        const read = async () => { const it = readUnit('highlights', 1); await it.next() }
        await expect(read()).rejects.toThrow(/browser cleared this render's saved parts/)
        withUnits('highlights', 'u-0000.bin')
        await expect(read()).rejects.toThrow(/browser cleared this render's saved parts/)
    })

    it('should let a full disk through as a full disk, not as cleared parts', async () => {
        const full = () => new DOMException('state had changed since it was read from disk', 'InvalidStateError')
        vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => { throw full() } }) } })
        const read = async () => { const it = readUnit('highlights', 0); await it.next() }
        await expect(read()).rejects.toBeInstanceOf(DiskFullError)
        vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => ({ getFileHandle: async () => { throw full() } }) }) } })
        await expect(read()).rejects.toBeInstanceOf(DiskFullError)
    })

    describe('after a failed render', () => {
        it('should discard a job whose final copy into the file had already deleted units (Resume could not work)', async () => {
            await saveJob({ ...job('highlights', 'reel'), unitsDone: 3, unitCount: 3 })
            withUnits('highlights', 'u-0002.bin') // units 0 and 1 were copied into the file and deleted before the write failed
            const notes: string[] = []
            expect(await settleFailedJournal('highlights', claimJournal('highlights'), false, (t) => notes.push(t))).toBe(true)
            expect(await loadJob('highlights')).toBeNull()
            expect(dirs.has('render-job-highlights')).toBe(false)
            expect(notes[0]).toMatch(/starts again from the beginning/)
        })
        it('should keep a failed job whose units are all there, so it can be resumed', async () => {
            await saveJob(job('highlights', 'reel'))
            withUnits('highlights', 'u-0000.bin', 'u-0001.bin', 'u-0002.bin')
            const notes: string[] = []
            expect(await settleFailedJournal('highlights', claimJournal('highlights'), false, (t) => notes.push(t))).toBe(false)
            expect((await loadJob('highlights'))?.signature).toBe('reel')
            expect(notes).toEqual([])
        })
        it('should forget a cancelled job', async () => {
            await saveJob(job('highlights', 'reel'))
            withUnits('highlights', 'u-0000.bin', 'u-0001.bin', 'u-0002.bin')
            await settleFailedJournal('highlights', claimJournal('highlights'), true)
            expect(await loadJob('highlights')).toBeNull()
        })
        it('should leave the journal alone once a newer run owns it', async () => {
            await saveJob(job('highlights', 'reel'))
            const old = claimJournal('highlights')
            claimJournal('highlights')
            await settleFailedJournal('highlights', old, true)
            expect((await loadJob('highlights'))?.signature).toBe('reel')
        })
    })
})
