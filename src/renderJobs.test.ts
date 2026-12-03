import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DiskFullError } from './render/diskFull'
import { markProgressLost, PROGRESS_LOST } from './render/lostProgress'
import { createRenderJobs, type RenderJobDeps } from './renderJobs'
import type { RenderRequest } from './renderJobs'
import { resetTimelines, savedTimeline } from './renderTimelines'

const req = (name = 'highlights.mp4'): RenderRequest => ({ cuts: [{ sourceIndex: 0, startSec: 0, endSec: 1 }], sources: [], outputName: name })

function setup(render: RenderJobDeps['render']) {
    const deps: RenderJobDeps = {
        render, download: vi.fn(() => true), notify: vi.fn(), now: vi.fn(() => 0),
        createUrl: vi.fn(() => 'blob:x'), revokeUrl: vi.fn(),
    }
    return { store: createRenderJobs(deps), deps }
}
const deferred = <T,>() => {
    let resolve!: (v: T) => void
    let reject!: (e: unknown) => void
    const promise = new Promise<T>((a, b) => { resolve = a; reject = b })
    return { promise, resolve, reject }
}

describe('render job wake lock', () => {
    const lockFor = () => ({ acquire: vi.fn(async () => {}), release: vi.fn(async () => {}), status: vi.fn(() => 'held') })
    const withLock = (render: RenderJobDeps['render']) => {
        const lock = lockFor()
        const deps: RenderJobDeps = { render, download: vi.fn(() => true), notify: vi.fn(), now: vi.fn(() => 0), createUrl: vi.fn(() => 'blob:x'), revokeUrl: vi.fn(), wakeLock: () => lock }
        return { store: createRenderJobs(deps), lock }
    }
    it('should hold the lock while rendering and release it when done', async () => {
        const gate = deferred<Blob>()
        const { store, lock } = withLock(async () => gate.promise)
        const p = store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
        await vi.waitFor(() => expect(lock.acquire).toHaveBeenCalled())
        expect(lock.release).not.toHaveBeenCalled()
        gate.resolve(new Blob(['x']))
        await p
        expect(lock.release).toHaveBeenCalledTimes(1)
    })
    it('should release the lock when the render fails', async () => {
        const { store, lock } = withLock(async () => { throw new Error('boom') })
        await store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
        expect(lock.release).toHaveBeenCalledTimes(1)
    })
    it('should release the lock when cancelled', async () => {
        const { store, lock } = withLock((_c, _s, o) => new Promise((_r, rej) => o.signal?.addEventListener('abort', () => rej(new DOMException('x', 'AbortError')))))
        const p = store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
        await vi.waitFor(() => expect(lock.acquire).toHaveBeenCalled())
        store.getState().cancel()
        await p
        expect(lock.release).toHaveBeenCalledTimes(1)
    })
    it('should hand the lock status to the engine', async () => {
        let status: string | undefined
        const { store } = withLock(async (_c, _s, o) => { status = o.wakeLockStatus?.(); return new Blob(['x']) })
        await store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
        expect(status).toBe('held')
    })
    it('should render when the lock cannot be taken', async () => {
        const { store, lock } = withLock(async () => new Blob(['x']))
        lock.acquire.mockRejectedValue(new Error('no'))
        await store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
        expect(store.getState().job?.phase).toBe('done')
    })
})

describe('render job manager', () => {
    let gate: ReturnType<typeof deferred<Blob>>
    beforeEach(() => { gate = deferred<Blob>() })

    it('should run a job, report progress, then auto-download its file once', async () => {
        const { store, deps } = setup(async (_c, _s, o) => { o.onProgress({ cutIndex: 0, cutCount: 2, fraction: 0.42 }); return gate.promise })
        const done = store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
        await vi.waitFor(() => expect(store.getState().job?.fraction).toBe(0.42))
        expect(store.getState().job?.phase).toBe('running')
        gate.resolve(new Blob(['x']))
        await done
        const job = store.getState().job!
        expect(job.phase).toBe('done')
        expect(job.result?.file.name).toBe('highlights.mp4')
        expect(deps.download).toHaveBeenCalledTimes(1)
        expect(job.result?.downloaded).toBe(true)
    })

    it('should keep the report of a render without graphics (replay crops that could not be made)', async () => {
        const skipped = [{ label: 'Replay zoom: Goal 0:00:20', reason: 'this browser cannot encode video' }]
        const { store } = setup(async (_c, _s, o) => { o.onGraphics?.({ applied: [], skipped }); return new Blob(['x']) })
        await store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
        expect(store.getState().job?.report?.skipped).toEqual(skipped)
    })

    it('should allow only one render at a time', async () => {
        const { store } = setup(async () => gate.promise)
        void store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
        await vi.waitFor(() => expect(store.getState().job?.phase).toBe('running'))
        const second = await store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req('full-match.mp4'))
        expect(second).toBe('busy')
        expect(store.getState().job?.kind).toBe('highlights')
        expect(store.getState().conflict).toBe(true)
    })

    it('should cancel through the abort signal and go back to idle without output', async () => {
        const { store, deps } = setup((_c, _s, o) => new Promise((_, reject) => {
            o.signal!.addEventListener('abort', () => reject(new DOMException('Render cancelled', 'AbortError')))
        }))
        const done = store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req('full-match.mp4'))
        await vi.waitFor(() => expect(store.getState().job?.phase).toBe('running'))
        store.getState().cancel()
        await done
        expect(store.getState().job).toBeNull()
        expect(deps.download).not.toHaveBeenCalled()
    })

    it('should keep a failure with its message', async () => {
        const { store } = setup(async () => { throw new Error('disk full') })
        await store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
        expect(store.getState().job).toMatchObject({ phase: 'failed', error: 'disk full' })
        expect(store.getState().running()).toBe(false)
    })

    it('should start the next render after the last one finished, dropping the old result', async () => {
        const { store, deps } = setup(async () => new Blob(['x']))
        await store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
        await store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req('full-match.mp4'))
        expect(store.getState().job?.result?.file.name).toBe('full-match.mp4')
        expect(deps.revokeUrl).toHaveBeenCalled()
    })

    describe('mixed frame sizes notice', () => {
        it('should hold the render on the notice until it is confirmed', async () => {
            let answer: boolean | null = null
            const { store } = setup(async (_c, _s, o) => { answer = await o.confirmMixedSizes!('B.MP4 is 3840×2160'); return gate.promise })
            const done = store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
            await vi.waitFor(() => expect(store.getState().job?.notice).toBe('B.MP4 is 3840×2160'))
            expect(answer).toBeNull()
            store.getState().answerNotice(true)
            await vi.waitFor(() => expect(answer).toBe(true))
            expect(store.getState().job?.notice).toBeNull()
            gate.resolve(new Blob(['x']))
            await done
            expect(store.getState().job?.phase).toBe('done')
        })

        it('should cancel the render when the notice is declined', async () => {
            const { store } = setup(async (_c, _s, o) => {
                if (!(await o.confirmMixedSizes!('notice'))) throw new DOMException('Render cancelled', 'AbortError')
                return gate.promise
            })
            const done = store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
            await vi.waitFor(() => expect(store.getState().job?.notice).toBe('notice'))
            store.getState().answerNotice(false)
            await done
            expect(store.getState().job).toBeNull()
        })

        it('should decline a pending notice when the render is cancelled', async () => {
            let answer: boolean | null = null
            const { store } = setup(async (_c, _s, o) => { answer = await o.confirmMixedSizes!('notice'); throw new DOMException('Render cancelled', 'AbortError') })
            const done = store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
            await vi.waitFor(() => expect(store.getState().job?.notice).toBe('notice'))
            store.getState().cancel()
            await done
            expect(answer).toBe(false)
        })
    })
})

describe('render job timeline', () => {
    it('should keep where the cuts landed under the request signature when the render finishes', async () => {
        resetTimelines()
        const timeline = [{ outStartSec: 4, sourceStartSec: 89, outDurationSec: 22 }]
        const { store } = setup(async (_c, _s, o) => { o.onTimeline?.(timeline); return new Blob(['x']) })
        await store.getState().start({ kind: 'highlights', quality: 'full' }, async () => ({ ...req(), signature: 'sig-1' }))
        expect(savedTimeline('highlights')).toEqual({ signature: 'sig-1', timeline })
        expect(savedTimeline('fullMatch')).toBeNull()
    })
    it('should not keep a timeline of a failed render', async () => {
        resetTimelines()
        const { store } = setup(async (_c, _s, o) => { o.onTimeline?.([]); throw new Error('boom') })
        await store.getState().start({ kind: 'highlights', quality: 'full' }, async () => ({ ...req(), signature: 'sig-2' }))
        expect(savedTimeline('highlights')).toBeNull()
    })
})

describe('learned render rates', () => {
    const run = async (steps: { fraction: number; estimateSec?: number }[], output?: '4k') => {
        const data: Record<string, string> = {}
        vi.stubGlobal('localStorage', { getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => { data[k] = v } })
        let t = 0
        const deps: RenderJobDeps = {
            render: async (_c, _s, o) => { for (const s of steps) { t += 100_000; o.onProgress({ cutIndex: 0, cutCount: 1, ...s }) } return new Blob(['x']) },
            download: vi.fn(() => true), notify: vi.fn(), now: () => t, createUrl: () => 'blob:x', revokeUrl: vi.fn(),
        }
        const store = createRenderJobs(deps)
        await store.getState().start({ kind: 'highlights', quality: 'full', ...(output ? { output } : {}) }, async () => req())
        return { job: store.getState().job!, rates: data['shooot.renderRates.v1'] ? JSON.parse(data['shooot.renderRates.v1']) : null }
    }
    it('should keep the output and the engine estimate on the job and record wall time against the estimate', async () => {
        const { job, rates } = await run([{ fraction: 0, estimateSec: 100 }, { fraction: 0.01 }, { fraction: 0.9 }], '4k')
        expect(job.output).toBe('4k')
        expect(job.estimateSec).toBe(100)
        // The clock moves 100 s per report: the estimate report starts the engine's clock, two more reports follow = 200 s for 100 s modelled.
        expect(rates['4k'].ratio).toBeCloseTo(2)
    })
    it('should default the job to Original', async () => {
        const { job } = await run([{ fraction: 0, estimateSec: 100 }, { fraction: 0.01 }])
        expect(job.output).toBe('original')
    })
    it('should not learn from a render that resumed a saved one', async () => {
        const { rates } = await run([{ fraction: 0, estimateSec: 100 }, { fraction: 0.6 }, { fraction: 0.9 }])
        expect(rates).toBeNull()
    })
})

describe('render job saved straight to a file', () => {
    const handle = { name: 'match.mp4' } as FileSystemFileHandle
    const saved = (): RenderRequest => ({ ...req('full.mp4'), targetFile: handle })

    it('should not download or make an object URL, and say where it was saved', async () => {
        const { store, deps } = setup(async () => new File(['x'], 'match.mp4'))
        await store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => saved())
        const job = store.getState().job!
        expect(job.phase).toBe('done')
        expect(job.result?.savedTo).toBe('match.mp4')
        expect(job.result?.file.name).toBe('match.mp4')
        expect(deps.download).not.toHaveBeenCalled()
        expect(deps.createUrl).not.toHaveBeenCalled()
        expect(deps.notify).toHaveBeenCalledTimes(1)
        store.getState().downloadAgain()
        expect(deps.download).not.toHaveBeenCalled()
    })
    it('should hand the engine the file and no resumable / reuse', async () => {
        let opts: Parameters<RenderJobDeps['render']>[2] | undefined
        const { store } = setup(async (_c, _s, o) => { opts = o; return new File(['x'], 'match.mp4') })
        await store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => saved())
        expect(opts?.experiments?.targetFile).toBe(handle)
        expect(opts?.resumable).toBeUndefined()
        expect(opts?.reuse).toBeUndefined()
    })
    it('should not revoke a URL it never made when the next render starts', async () => {
        const { store, deps } = setup(async () => new File(['x'], 'match.mp4'))
        await store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => saved())
        await store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => saved())
        expect(deps.revokeUrl).not.toHaveBeenCalled()
    })
})

describe('a cancelled render that never stops', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })
    /** An engine that ignores the abort: it settles only when `release` is called, with whatever `late` says. */
    const wedged = () => {
        const gate = deferred<Blob>()
        const runs: number[] = []
        const render: RenderJobDeps['render'] = (_c, _s, o) => {
            runs.push(runs.length)
            if (runs.length === 1) return gate.promise
            o.onProgress({ cutIndex: 0, cutCount: 1, fraction: 0.5 })
            return Promise.resolve(new Blob(['second']))
        }
        return { gate, render, runs }
    }

    it('should let the next export start once the stop time-out has passed', async () => {
        const w = wedged()
        const { store } = setup(w.render)
        void store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req('a.mp4'))
        await vi.waitFor(() => expect(w.runs.length).toBe(1))
        store.getState().cancel()
        expect(store.getState().stopping).toBe(true)
        const next = store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req('b.mp4'))
        await vi.advanceTimersByTimeAsync(0)
        expect(store.getState().queued).toBe(true)
        await vi.advanceTimersByTimeAsync(8_000)
        await next
        expect(store.getState().stopping).toBe(false)
        expect(store.getState().queued).toBe(false)
        expect(store.getState().job?.phase).toBe('done')
        expect(store.getState().job?.result?.file.name).toBe('b.mp4')
    })
    it('should not wait at all when the old render stops by itself', async () => {
        const gate = deferred<Blob>()
        let n = 0
        const { store } = setup((_c, _s, o) => (++n === 1 ? new Promise((_r, rej) => o.signal?.addEventListener('abort', () => rej(new DOMException('x', 'AbortError')))) : gate.promise))
        void store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req())
        await vi.waitFor(() => expect(n).toBe(1))
        store.getState().cancel()
        const next = store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req())
        await vi.advanceTimersByTimeAsync(0)
        expect(store.getState().job?.phase).toBe('running')
        gate.resolve(new Blob(['x']))
        await next
    })
    it('should ignore everything the abandoned run reports after it wakes up', async () => {
        const w = wedged()
        const { store, deps } = setup(w.render)
        void store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req('a.mp4'))
        await vi.waitFor(() => expect(w.runs.length).toBe(1))
        store.getState().cancel()
        const next = store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req('b.mp4'))
        await vi.advanceTimersByTimeAsync(8_000)
        await next
        const before = store.getState().job
        w.gate.resolve(new Blob(['late'])) // the old run finishes after all
        await vi.advanceTimersByTimeAsync(10)
        expect(store.getState().job).toBe(before)
        expect(deps.download).toHaveBeenCalledTimes(1) // only the second render's file
    })
    it('should say in the next export diagnostics that the previous one took too long to stop', async () => {
        const w = wedged()
        const reports: unknown[] = []
        const render: RenderJobDeps['render'] = async (c, s, o) => {
            const out = await w.render(c, s, o)
            if (w.runs.length === 2) o.onDiagnostics?.({ version: 1, kind: 'fullMatch', outputName: 'b.mp4', startedAt: 1, finishedAt: 2, outcome: 'done', notes: ['engine note'] } as never)
            return out
        }
        const { store } = setup(render)
        void store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req('a.mp4'))
        await vi.waitFor(() => expect(w.runs.length).toBe(1))
        store.getState().cancel()
        const next = store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req('b.mp4'))
        await vi.advanceTimersByTimeAsync(8_000)
        await next
        reports.push(store.getState().job?.diagnostics?.notes)
        expect(reports[0]).toEqual(['engine note', 'The previous export took too long to stop (it was given up on)'])
    })
    it('should keep a second start out while one is already waiting', async () => {
        const w = wedged()
        const { store } = setup(w.render)
        void store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req())
        await vi.waitFor(() => expect(w.runs.length).toBe(1))
        store.getState().cancel()
        void store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req())
        await vi.advanceTimersByTimeAsync(0)
        await expect(store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())).resolves.toBe('busy')
        await vi.advanceTimersByTimeAsync(8_000)
    })
})

describe('a render that fails before the engine reports', () => {
    it('should still end as Failed with the reason and a diagnostics report', async () => {
        const { store } = setup(async () => new Blob(['x']))
        await store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => { throw new Error('NotAllowedError: the file cannot be written') })
        const job = store.getState().job!
        expect(job.phase).toBe('failed')
        expect(job.error).toContain('NotAllowedError')
        expect(job.diagnostics?.outcome).toBe('failed')
        expect(job.diagnostics?.error?.message).toContain('NotAllowedError')
    })
    it('should keep the engine report when the engine gave one', async () => {
        const engineReport = { version: 1, kind: 'fullMatch', outputName: 'x', startedAt: 1, finishedAt: 2, outcome: 'failed', notes: [] } as never
        const { store } = setup(async (_c, _s, o) => { o.onDiagnostics?.(engineReport); throw new Error('boom') })
        await store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req())
        expect(store.getState().job?.diagnostics).toBe(engineReport)
    })
})

describe('render job timing log hook', () => {
    it('should tell onFinish how a render ended: done with the engine stats and notes, failed with the reason, cancelled', async () => {
        const stats = { frames: 1, units: 2, unitsTotal: 2, reusedSec: 5, encodedSec: 5 }
        const done = vi.fn()
        const { store } = setup(async (_c, _s, o) => { o.onStats?.(stats as never); o.onDiagnostics?.({ notes: ['Unit cache: 1 of 2 parts can be reused'] } as never); return new Blob(['x']) })
        await store.getState().start({ kind: 'fullMatch', quality: 'full', output: '4k' }, async () => ({ ...req(), onFinish: done }))
        expect(done).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'done', stats, notes: ['Unit cache: 1 of 2 parts can be reused'] }))

        const failed = vi.fn()
        const f = setup(async () => { throw new Error('boom') })
        await f.store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => ({ ...req(), onFinish: failed }))
        expect(failed).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failed', error: 'boom' }))

        const cancelled = vi.fn()
        const c = setup((_c, _s, o) => new Promise((_r, rej) => o.signal?.addEventListener('abort', () => rej(new DOMException('x', 'AbortError')))))
        const p = c.store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => ({ ...req(), onFinish: cancelled }))
        await vi.waitFor(() => expect(c.store.getState().running()).toBe(true))
        await new Promise((r) => setTimeout(r, 0))
        c.store.getState().cancel()
        await p
        expect(cancelled).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'cancelled' }))
    })
    it('should switch the unit cache off for a render without prepared parts, and keep a target file', async () => {
        let opts: Parameters<RenderJobDeps['render']>[2] | undefined
        const { store } = setup(async (_c, _s, o) => { opts = o; return new Blob(['x']) })
        const targetFile = {} as FileSystemFileHandle
        await store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => ({ ...req(), withoutPrepared: true, targetFile }))
        expect(opts?.experiments).toEqual({ targetFile, unitCache: false })
        await store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => req())
        expect(opts?.experiments).toBeUndefined()
    })
    it('should not let a log hook that throws break the render', async () => {
        const { store } = setup(async () => new Blob(['x']))
        await store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => ({ ...req(), onFinish: () => { throw new Error('log') } }))
        expect(store.getState().job?.phase).toBe('done')
    })
})


describe('a full disk', () => {
    const chrome = () => new DOMException('An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.', 'InvalidStateError')
    const run = async (e: unknown, r: Partial<RenderRequest> = {}) => {
        const { store } = setup(async () => { throw e })
        await store.getState().start({ kind: 'highlights', quality: 'full' }, async () => ({ ...req(), ...r }))
        return store.getState().job!
    }
    afterEach(() => { delete (globalThis as { showSaveFilePicker?: unknown }).showSaveFilePicker })
    it('should say what the export needs free (2.2x a download, 1.1x a picked file), never "reload"', async () => {
        const job = await run(chrome(), { bytes: 2.41e9 })
        expect(job.error).toMatch(/^This device's disk is full, or nearly\. This export needs about 5\.4 GB free\./)
        expect(job.error).not.toMatch(/reload/i)
        const picked = await run(new DiskFullError('x', 'e', 'disk', true), { bytes: 2.41e9, targetFile: {} as FileSystemFileHandle })
        expect(picked.error).toMatch(/^The place you picked to save to is full\. This export needs about 2\.7 GB free\./)
    })
    it('should not blame the picked place when a resumable render into it filled the disk with its saved parts', async () => {
        ;(globalThis as { showSaveFilePicker?: unknown }).showSaveFilePicker = () => undefined
        const resumable = { signature: 's', kind: 'highlights' as const }
        const job = await run(new DiskFullError('x', 'e', 'disk', false), { bytes: 2.41e9, targetFile: {} as FileSystemFileHandle, resumable })
        expect(job.error).toBe('This device\'s disk is full, or nearly. This export needs about 2.7 GB free. Free up some space and try again.')
        const into = await run(new DiskFullError('x', 'e', 'disk', true), { bytes: 2.41e9, targetFile: {} as FileSystemFileHandle, resumable })
        expect(into.error).toMatch(/^The place you picked to save to is full\./)
    })
    it('should leave the size out when it is not known, and mention Save to file only where it exists and has a button', async () => {
        expect((await run(chrome())).error).toBe('This device\'s disk is full, or nearly. Free up some space and try again.')
        ;(globalThis as { showSaveFilePicker?: unknown }).showSaveFilePicker = () => undefined
        // On a computer the save button is the main one, Render and save…; on a touch screen it is still Save to file…
        expect((await run(chrome())).error).toMatch(/Render and save… needs less room/)
        vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(pointer: coarse)' }))
        expect((await run(chrome())).error).toMatch(/Save to file… needs less room/)
        vi.unstubAllGlobals()
        const picked = await run(chrome(), { targetFile: {} as FileSystemFileHandle })
        expect(picked.error).not.toMatch(/Save to file|Render and save/)
        const { store } = setup(async () => { throw chrome() })
        await store.getState().start({ kind: 'clip', quality: 'full' }, async () => req())
        expect(store.getState().job!.error).not.toMatch(/Save to file|Render and save/)
    })
    it('should word a quota error for any device, with the private window as an if (and not for the disk-full error)', async () => {
        const quota = () => new DOMException('over', 'QuotaExceededError')
        const q = (await run(quota(), { bytes: 1e9 })).error!
        expect(q).toMatch(/^There isn't enough storage space for this export\. This export needs about 2\.2 GB free\./)
        expect(q).not.toMatch(/computer/)
        expect(q).toMatch(/If this is a private window, use a normal one: private windows get much less room\./)
        expect((await run(chrome())).error).not.toMatch(/private window/i)
    })
    it('should note the browser error in the diagnostics (a failure the engine did not report)', async () => {
        const job = await run(chrome())
        expect(job.diagnostics?.notes.join('\n')).toMatch(/Disk full \(browser error: InvalidStateError: .*read from disk/)
    })
    it('should note it in the engine\'s own report too', async () => {
        const report = { version: 1, kind: 'highlights', outputName: 'x', startedAt: 1, finishedAt: 2, outcome: 'failed', notes: ['Output target: OPFS file'] } as never
        const { store } = setup(async (_c, _s, o) => { o.onDiagnostics?.(report); throw chrome() })
        await store.getState().start({ kind: 'highlights', quality: 'full' }, async () => req())
        expect(store.getState().job!.diagnostics?.notes.join('\n')).toMatch(/Disk full \(browser error: InvalidStateError/)
    })
})

describe('a failed render whose saved progress was thrown away', () => {
    const run = async (e: unknown, r: Partial<RenderRequest> = {}) => {
        const { store } = setup(async () => { throw e })
        await store.getState().start({ kind: 'fullMatch', quality: 'full' }, async () => ({ ...req(), ...r }))
        return store.getState().job!
    }
    it('should say so after the reason, so a missing Resume is no surprise', async () => {
        const job = await run(markProgressLost(new Error("Couldn't write the file.")))
        expect(job.error).toBe(`Couldn't write the file. ${PROGRESS_LOST}`)
    })
    it('should keep the full-disk message (and its diagnostics note) and add the sentence', async () => {
        const job = await run(markProgressLost(new DiskFullError('x', 'InvalidStateError: e', 'disk', true)), { bytes: 2.41e9, targetFile: {} as FileSystemFileHandle, resumable: { signature: 's', kind: 'fullMatch' } })
        expect(job.error).toMatch(/^The place you picked to save to is full\./)
        expect(job.error!.endsWith(` ${PROGRESS_LOST}`)).toBe(true)
        expect(job.diagnostics?.notes.join('\n')).toMatch(/Disk full \(browser error: InvalidStateError: e\)/)
    })
    it('should say nothing of the kind when the progress was kept', async () => {
        expect((await run(new Error('boom'))).error).toBe('boom')
    })
})
