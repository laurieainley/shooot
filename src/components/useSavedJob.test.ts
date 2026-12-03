import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobState } from '../render/renderJob'

const saved = { job: null as JobState | null, gone: [] as number[] | null }
vi.mock('../render/renderJob', () => ({
    loadJob: vi.fn(async () => saved.job),
    missingUnits: vi.fn(async () => saved.gone),
    discardJob: vi.fn(async () => undefined),
}))
import { offeredJob } from './useSavedJob'

const job: JobState = { kind: 'highlights', signature: 's', outputName: 'x.mp4', graphics: false, unitsDone: 3, unitCount: 9, cursor: 1, done: 1, total: 2, copied: true, report: null, video: null, audio: null, updatedAt: 0 }

beforeEach(() => { saved.job = job; saved.gone = [] })

describe('the Resume offer', () => {
    it('should offer a saved job whose parts are all there', async () => {
        expect(await offeredJob('highlights')).toBe(job)
    })
    it('should not offer a job whose parts the browser cleared (the render starts again from the beginning)', async () => {
        saved.gone = [0, 1, 2]
        expect(await offeredJob('highlights')).toBeNull()
    })
    it('should still offer it when the browser cannot say (the render checks again)', async () => {
        saved.gone = null
        expect(await offeredJob('highlights')).toBe(job)
    })
    it('should not offer a job of another kind or with nothing done', async () => {
        expect(await offeredJob('fullMatch')).toBeNull()
        saved.job = { ...job, unitsDone: 0 }
        expect(await offeredJob('highlights')).toBeNull()
    })
})
