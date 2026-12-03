// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useAppState } from '../state'
import type { MatchEvent, VideoSourceFile } from '../types'

const store = { handles: [] as { name: string }[], supported: true }
const reopenHandles = vi.fn(async (hs: { name: string }[]) => ({ files: hs.map((h) => new File(['x'], h.name)), failed: [] as string[] }))
vi.mock('../files/handleStore', () => ({
    filePicker: () => (store.supported ? vi.fn() : null),
    loadHandles: vi.fn(async () => store.handles),
    reopenHandles: (hs: { name: string }[]) => reopenHandles(hs),
}))
const addPickedFiles = vi.fn<(f: File[]) => Promise<string | null>>(async () => null)
vi.mock('./addFiles', () => ({ addPickedFiles: (f: File[]) => addPickedFiles(f) }))

import { openMatchStore } from './openMatch'
import { RelinkBanner } from './RelinkBanner'
import { rememberPrepared } from '../prepare/prepared'

const ev = (id: string, key: string, extra: Partial<MatchEvent> = {}): MatchEvent => ({ id, type: 'goal', matchTimeSec: 10, sourceFileIndex: 0, sourceFileKey: key, ...extra })
const vf = (name: string): VideoSourceFile => ({ id: name, name, url: '', file: new File([''], name), durationSec: 90, kind: 'full' })

describe('RelinkBanner', () => {
    beforeEach(() => {
        store.handles = []
        store.supported = true
        reopenHandles.mockClear()
        addPickedFiles.mockClear()
        useAppState.setState({ files: [], events: [ev('a', '010001'), ev('b', '020001'), ev('k', '010001', { type: 'kick_off' })] })
    })

    it('should stay hidden when every event has its video', () => {
        useAppState.setState({ events: [] })
        const { container } = render(<RelinkBanner />)
        expect(container).toBeEmptyDOMElement()
    })

    it('should reopen remembered files in one click where the browser keeps file handles', async () => {
        store.handles = [{ name: 'GX010001.MP4' }, { name: 'GX020001.MP4' }]
        render(<RelinkBanner />)
        expect(await screen.findByText(/3 events need their videos/i)).toBeInTheDocument()
        expect(screen.getByText(/one click/i)).toBeInTheDocument()
        await userEvent.click(screen.getByRole('button', { name: 'Relink files' }))
        expect(reopenHandles).toHaveBeenCalled()
        await waitFor(() => expect(addPickedFiles).toHaveBeenCalledWith([expect.objectContaining({ name: 'GX010001.MP4' }), expect.objectContaining({ name: 'GX020001.MP4' })]))
    })

    it('should open the normal picker elsewhere, matching files by name', async () => {
        store.supported = false
        const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => undefined)
        render(<RelinkBanner />)
        await userEvent.click(await screen.findByRole('button', { name: 'Relink files' }))
        expect(click).toHaveBeenCalled()
        expect(reopenHandles).not.toHaveBeenCalled()
        expect(screen.getByText(/pick the same videos/i)).toBeInTheDocument()
        click.mockRestore()
        const input = screen.getByLabelText('Videos to relink') as HTMLInputElement
        await userEvent.upload(input, [new File(['x'], 'GX010001.MP4'), new File(['x'], 'GX020001.MP4')])
        expect(addPickedFiles).toHaveBeenCalled()
    })

    it('should count only events whose file is missing when some videos are loaded', async () => {
        useAppState.setState({ files: [vf('GX010001.MP4')], events: [ev('a', '010001'), ev('b', '020001', { unlinked: true })] })
        render(<RelinkBanner />)
        expect(await screen.findByText(/1 event needs its video/i)).toBeInTheDocument()
        expect(screen.getByText(/020001/)).toBeInTheDocument()
    })

    it('should name the videos a reopened match needs when it has no events', async () => {
        store.supported = false
        useAppState.setState({ files: [], events: [] })
        const meta = (name: string) => ({ name, size: 1, key: name })
        openMatchStore.setState({ id: 'm-1', files: [meta('a.mp4'), meta('b.mp4')] })
        render(<RelinkBanner />)
        expect(await screen.findByText('This match needs its videos')).toBeInTheDocument()
        expect(screen.getByText('Pick a.mp4, b.mp4')).toBeInTheDocument()
        openMatchStore.setState({ id: null, files: [] })
    })

    it('should shorten a long list of videos to the first three', async () => {
        store.supported = false
        useAppState.setState({ files: [], events: [] })
        openMatchStore.setState({ id: 'm-1', files: ['a', 'b', 'c', 'd', 'e'].map((n) => ({ name: `${n}.mp4`, size: 1, key: n })) })
        render(<RelinkBanner />)
        expect(await screen.findByText('Pick a.mp4, b.mp4, c.mp4 and 2 more')).toBeInTheDocument()
        openMatchStore.setState({ id: null, files: [] })
    })

    it('should say how much is already prepared when some of the match was prepared before the reload', async () => {
        store.supported = false
        openMatchStore.setState({ id: 'm-1', files: [] })
        rememberPrepared('m-1', 'fullMatch', 's', '4k', 62)
        render(<RelinkBanner />)
        expect(await screen.findByText('62% is already prepared — pick the files again to carry on.')).toBeInTheDocument()
        localStorage.clear()
        openMatchStore.setState({ id: null, files: [] })
    })

    it('should not claim prepared parts the browser has cleared from its storage', async () => {
        store.supported = false
        openMatchStore.setState({ id: 'm-1', files: [] })
        rememberPrepared('m-1', 'fullMatch', 's', '4k', 62)
        const root = { getDirectoryHandle: async () => { throw new DOMException('gone', 'NotFoundError') } }
        const storage = Object.getOwnPropertyDescriptor(navigator, 'storage')
        Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: async () => root } })
        try {
            render(<RelinkBanner />)
            expect(await screen.findByText(/3 events need their videos/i)).toBeInTheDocument()
            await waitFor(() => expect(localStorage.getItem('shooot-prepared:m-1')).toBeNull())
            expect(screen.queryByText(/already prepared/)).not.toBeInTheDocument()
        } finally {
            if (storage) Object.defineProperty(navigator, 'storage', storage); else delete (navigator as { storage?: unknown }).storage
            localStorage.clear()
            openMatchStore.setState({ id: null, files: [] })
        }
    })

    it('should check again for another match before showing its share, and show it once checked', async () => {
        store.supported = false
        openMatchStore.setState({ id: 'm-1', files: [] })
        rememberPrepared('m-1', 'fullMatch', 's', '4k', 62)
        rememberPrepared('m-2', 'fullMatch', 't', '4k', 40)
        // The browser cannot say (a full disk): the shares stand, but only once the check has answered.
        const answers: (() => void)[] = []
        const root = { getDirectoryHandle: async () => { throw new DOMException('state had changed', 'InvalidStateError') } }
        const storage = Object.getOwnPropertyDescriptor(navigator, 'storage')
        Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: () => new Promise((r) => { answers.push(() => r(root)) }) } })
        try {
            render(<RelinkBanner />)
            await waitFor(() => expect(answers).toHaveLength(1))
            expect(screen.queryByText(/already prepared/)).not.toBeInTheDocument()
            act(() => answers[0]())
            expect(await screen.findByText(/62% is already prepared/)).toBeInTheDocument()
            act(() => openMatchStore.setState({ id: 'm-2', files: [] }))
            await waitFor(() => expect(answers).toHaveLength(2))
            expect(screen.queryByText(/already prepared/)).not.toBeInTheDocument()
            act(() => answers[1]())
            expect(await screen.findByText(/40% is already prepared/)).toBeInTheDocument()
        } finally {
            if (storage) Object.defineProperty(navigator, 'storage', storage); else delete (navigator as { storage?: unknown }).storage
            localStorage.clear()
            openMatchStore.setState({ id: null, files: [] })
        }
    })

    it('should not mention prepared parts when there are none', async () => {
        store.supported = false
        openMatchStore.setState({ id: 'm-1', files: [] })
        render(<RelinkBanner />)
        expect(await screen.findByText(/3 events need their videos/i)).toBeInTheDocument()
        expect(screen.queryByText(/already prepared/)).not.toBeInTheDocument()
        openMatchStore.setState({ id: null, files: [] })
    })
})
