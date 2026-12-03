import { afterEach, describe, it, expect, vi } from 'vitest'
import { clearOldOutputs, isStorageFull, storageFullMessage, storageRoom } from './storage'

const fakeRoot = (names: [string, 'file' | 'directory'][]) => {
    const left = new Map(names)
    return {
        left,
        root: {
            entries: async function* () { for (const [n, kind] of [...left]) yield [n, { kind }] },
            removeEntry: async (n: string) => { left.delete(n) },
        },
    }
}

afterEach(() => vi.unstubAllGlobals())

describe('render storage', () => {
    it('should recognise the quota error by name or message', () => {
        expect(isStorageFull(new DOMException('x', 'QuotaExceededError'))).toBe(true)
        expect(isStorageFull(new Error('The operation failed because it would cause the application to exceed its storage quota.'))).toBe(true)
        expect(isStorageFull(new Error('decoder failed'))).toBe(false)
        // Chrome's full-disk error from OPFS; a closed decoder's InvalidStateError is not a full disk
        expect(isStorageFull(new DOMException('An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.', 'InvalidStateError'))).toBe(true)
        expect(isStorageFull(new DOMException('Cannot call decode() on a closed codec', 'InvalidStateError'))).toBe(false)
    })

    it('should delete earlier renders but keep the given file and saved-progress folders', async () => {
        const { root, left } = fakeRoot([['Matchday 1 - A 1-0 B.mp4', 'file'], ['full-match.mp4', 'file'], ['keep.mp4', 'file'], ['render-job', 'directory']])
        vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } })
        expect(await clearOldOutputs('keep.mp4')).toBe(2)
        expect([...left.keys()]).toEqual(['keep.mp4', 'render-job'])
    })

    it('should say "disk" only for the disk-full error, and name the place when it was picked', () => {
        expect(storageFullMessage()).toBe('This device\'s disk is full, or nearly. Free up some space and try again.')
        expect(storageFullMessage({ needBytes: 2.41e9 })).toMatch(/This export needs about 2\.5 GB free\. Free up some space and try again\./)
        expect(storageFullMessage({ saveToFile: true })).toMatch(/Save to file… needs less room/)
        expect(storageFullMessage({ saveToFile: 'Render and save…' })).toMatch(/ Render and save… needs less room than a download\.$/)
        expect(storageFullMessage({ needBytes: 2e9 })).not.toMatch(/Save to file|Reload/)
        const quota = storageFullMessage({ kind: 'storage', needBytes: 2e9,  })
        expect(quota).toMatch(/^There isn't enough storage space for this export\. This export needs about 2 GB free\./)
        expect(quota).toMatch(/on this device/)
        expect(quota).toMatch(/If this is a private window, use a normal one: private windows get much less room\./)
        expect(quota).not.toMatch(/computer/)
        expect(storageFullMessage({ needBytes: 2e9 })).not.toMatch(/private window/i)
        expect(storageFullMessage({ picked: true, needBytes: 1e9 })).toMatch(/^The place you picked to save to is full\..*pick another place/)
    })
})

describe('storage room and the unit cache', () => {
    it('should count the saved parts of earlier exports as room (a render evicts them before it would run short)', async () => {
        const file = (size: number) => ({ kind: 'file', getFile: async () => ({ size }) })
        const cacheDir = { kind: 'directory', entries: async function* () { yield ['a.bin', file(300)]; yield ['a.json', file(10)] }, getDirectoryHandle: async () => cacheDir }
        const root = { entries: async function* () { yield ['old.mp4', file(100)] }, getDirectoryHandle: async (n: string) => { if (n === 'unit-cache') return cacheDir; throw new Error('none') } }
        vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 1000, usage: 500 }), getDirectory: async () => root } })
        const room = await storageRoom()
        expect(room).toEqual({ quota: 1000, free: 500 + 100 + 310, cache: 310 })
    })

    it('should not lose room when prepared parts from another device are loaded (they sit in the cache, counted as room like the rest)', async () => {
        const file = (size: number) => ({ kind: 'file', getFile: async () => ({ size }) })
        const room = async (cacheFiles: [string, number][], usage: number) => {
            const cacheDir = { kind: 'directory', entries: async function* () { for (const [n, b] of cacheFiles) yield [n, file(b)] }, getDirectoryHandle: async () => cacheDir }
            const root = { entries: async function* () { yield ['unit-cache', cacheDir] }, getDirectoryHandle: async (n: string) => { if (n === 'unit-cache') return cacheDir; throw new Error('none') } }
            vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 10_000, usage }), getDirectory: async () => root } })
            return (await storageRoom())!.free
        }
        const before = await room([['local.bin', 300]], 1000)
        const after = await room([['local.bin', 300], ['imported.bin', 2000], ['manifest.json', 10]], 3010)
        expect(after).toBe(before)
    })

    it('should not believe a reported usage far above what the site stores (WebKit miscounting)', async () => {
        const file = (size: number) => ({ kind: 'file', getFile: async () => ({ size }) })
        const job = { kind: 'directory', entries: async function* () { yield ['u1.bin', file(2e9)] } }
        const root = { entries: async function* () { yield ['out.mp4', file(1e9)]; yield ['render-job-fullMatch', job] }, getDirectoryHandle: async () => { throw new Error('none') } }
        vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 154e9, usage: 129e9 }), getDirectory: async () => root } })
        // The site holds 3 GB (1 GB finished render, deleted before the next render, + 2 GB saved progress), not 129 GB.
        expect(await storageRoom()).toEqual({ quota: 154e9, free: 154e9 - 3e9 + 1e9 })
    })

    it('should believe a usage close to what the site stores', async () => {
        const file = (size: number) => ({ kind: 'file', getFile: async () => ({ size }) })
        const root = { entries: async function* () { yield ['out.mp4', file(5e9)] }, getDirectoryHandle: async () => { throw new Error('none') } }
        vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 20e9, usage: 5.5e9 }), getDirectory: async () => root } })
        expect(await storageRoom()).toEqual({ quota: 20e9, free: 20e9 - 5.5e9 + 5e9 })
    })
})
