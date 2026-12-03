import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./unitCache', () => ({ evictSavedParts: vi.fn(async () => 0), unitCacheBytes: async () => 0 }))
vi.mock('./renderJob', () => ({
    readUnit: async function* () { yield { track: 0, key: true, timestamp: 0, duration: 1 / 30, data: new Uint8Array([0, 0, 0, 1, 0x65, 0x88]) } },
    removeUnit: vi.fn(async () => undefined),
}))
import { muxUnits } from './muxUnits'
import { DiskFullError } from './diskFull'
import { PICKED_FILE_LOST } from './muxUnits'

afterEach(() => { vi.unstubAllGlobals() })

describe('muxUnits into a picked file', () => {
    it('should say the picked place is full when its final write runs out of room (a resumable save)', async () => {
        const root = { entries: async function* () { /* empty */ }, removeEntry: async () => undefined, getFileHandle: async () => { throw new Error('not used') } }
        vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } })
        const full = () => new DOMException('An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.', 'InvalidStateError')
        const writable = { write: async () => { throw full() }, close: async () => { throw full() }, abort: async () => undefined, truncate: async () => undefined }
        const picked = { name: 'mine.mp4', createWritable: async () => writable, getFile: async () => new File([], 'mine.mp4') } as unknown as FileSystemFileHandle
        const video: VideoDecoderConfig = { codec: 'avc1.42001f', codedWidth: 64, codedHeight: 64, description: new Uint8Array([1, 0x42, 0, 0x1f, 0xff, 0xe0, 0x00]) }
        const e = await muxUnits('fullMatch', 'match.mp4', 1, 'avc', null, video, null, undefined, picked).catch((x) => x)
        expect(e).toBeInstanceOf(DiskFullError)
        expect(e.picked).toBe(true)
    })
    for (const name of ['NotAllowedError', 'NotFoundError']) {
        it(`should say plainly that the picked file went away when its write fails with ${name}`, async () => {
            const root = { entries: async function* () { /* empty */ }, removeEntry: async () => undefined, getFileHandle: async () => { throw new Error('not used') } }
            vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } })
            const gone = () => new DOMException('The request is not allowed', name)
            const writable = { write: async () => { throw gone() }, close: async () => { throw gone() }, abort: async () => undefined, truncate: async () => undefined }
            const picked = { name: 'mine.mp4', createWritable: async () => writable, getFile: async () => new File([], 'mine.mp4') } as unknown as FileSystemFileHandle
            const video: VideoDecoderConfig = { codec: 'avc1.42001f', codedWidth: 64, codedHeight: 64, description: new Uint8Array([1, 0x42, 0, 0x1f, 0xff, 0xe0, 0x00]) }
            const e = await muxUnits('fullMatch', 'match.mp4', 1, 'avc', null, video, null, undefined, picked).catch((x) => x)
            expect(e).toBeInstanceOf(Error)
            expect(e.message).toBe(PICKED_FILE_LOST)
            expect(PICKED_FILE_LOST).toBe("Couldn't finish writing to the file you picked — it was moved, deleted or access was taken away. Pick a place and render again.")
        })
    }
})
