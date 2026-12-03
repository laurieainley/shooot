import { describe, expect, it } from 'vitest'
import { DiskFullError } from './diskFull'
import { markProgressLost, progressLost, PROGRESS_LOST } from './lostProgress'

describe('a render whose saved progress was thrown away', () => {
    it('should mark the error itself, so what it is (a full disk) is still known', () => {
        const e = new DiskFullError('x')
        expect(markProgressLost(e)).toBe(e)
        expect(progressLost(e)).toBe(true)
        expect(e).toBeInstanceOf(DiskFullError)
        const dom = new DOMException('gone', 'NotAllowedError')
        expect(progressLost(markProgressLost(dom))).toBe(true)
        expect((markProgressLost(dom) as DOMException).name).toBe('NotAllowedError')
    })
    it('should wrap a thrown value that is not an object', () => {
        const e = markProgressLost('boom')
        expect(e).toBeInstanceOf(Error)
        expect((e as Error).message).toBe('boom')
        expect(progressLost(e)).toBe(true)
    })
    it('should not mark anything else', () => {
        expect(progressLost(new Error('x'))).toBe(false)
        expect(progressLost(null)).toBe(false)
    })
    it('should say it plainly', () => {
        expect(PROGRESS_LOST).toBe("This render's saved progress couldn't be kept, so the next render starts from the beginning.")
    })
})
