// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { canWriteTo, saveActionName, saveFirst } from './savePicker'
import { setMedia } from '../test/pointer'

type Perm = 'granted' | 'denied' | 'prompt'
const handle = (o: { query?: Perm; request?: Perm; gone?: boolean } = {}) => {
    const h = {
        name: 'mine.mp4',
        queryPermission: vi.fn(async () => o.query ?? 'granted'),
        requestPermission: vi.fn(async () => o.request ?? 'granted'),
        getFile: vi.fn(async () => { if (o.gone) throw new DOMException('gone', 'NotFoundError'); return new File([], 'mine.mp4') }),
    }
    return h as typeof h & FileSystemFileHandle
}

describe('canWriteTo', () => {
    it('should say yes for a file it may still write, without asking again', async () => {
        const h = handle()
        expect(await canWriteTo(h)).toBe(true)
        expect(h.requestPermission).not.toHaveBeenCalled()
    })
    it('should ask (inside the click) when the permission lapsed, and go with the answer', async () => {
        const yes = handle({ query: 'prompt', request: 'granted' })
        expect(await canWriteTo(yes)).toBe(true)
        expect(yes.requestPermission).toHaveBeenCalledWith({ mode: 'readwrite' })
        expect(await canWriteTo(handle({ query: 'prompt', request: 'denied' }))).toBe(false)
        expect(await canWriteTo(handle({ query: 'denied' }))).toBe(false)
    })
    it('should say no when the file was moved or deleted', async () => {
        expect(await canWriteTo(handle({ gone: true }))).toBe(false)
    })
    it('should say no when asking throws', async () => {
        const h = handle()
        h.queryPermission.mockRejectedValue(new DOMException('x', 'SecurityError'))
        expect(await canWriteTo(h)).toBe(false)
    })
})

describe('saveFirst', () => {
    afterEach(() => { delete (globalThis as { showSaveFilePicker?: unknown }).showSaveFilePicker })
    it('should save to a picked file first only with the picker and a mouse (not on touch screens)', () => {
        setMedia({ desktop: true })
        expect(saveFirst()).toBe(false)
        expect(saveActionName()).toBe('Save to file…')
        ;(globalThis as { showSaveFilePicker?: unknown }).showSaveFilePicker = () => undefined
        expect(saveFirst()).toBe(true)
        expect(saveActionName()).toBe('Render and save…')
        setMedia({ coarse: true })
        expect(saveFirst()).toBe(false)
        expect(saveActionName()).toBe('Save to file…')
    })
})
