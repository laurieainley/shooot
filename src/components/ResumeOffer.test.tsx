// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { ResumeOffer } from './ResumeOffer'
import { partsSaveStore } from '../prepare/partsSave'
import type { JobState } from '../render/renderJob'

const job = { outputName: 'match.mp4', done: 4, total: 10 } as unknown as JobState

describe('ResumeOffer', () => {
    it('should not offer Resume while prepared parts are being saved (like Render)', () => {
        render(<ResumeOffer job={job} matches filesLoaded busy={false} onResume={() => undefined} onDiscard={() => undefined} />)
        expect(screen.getByRole('button', { name: 'Resume render' })).toBeEnabled()
        act(() => { partsSaveStore.setState({ phase: 'saving' }, true) })
        expect(screen.getByRole('button', { name: 'Resume render' })).toBeDisabled()
        act(() => { partsSaveStore.setState({ phase: 'idle' }, true) })
        expect(screen.getByRole('button', { name: 'Resume render' })).toBeEnabled()
    })
    it('should name the picked file it saves into, and offer to pick again when it can no longer write there', async () => {
        const picked = { ...job, targetFile: { name: 'mine.mp4' } } as unknown as JobState
        const onRepick = vi.fn()
        const { rerender } = render(<ResumeOffer job={picked} matches filesLoaded busy={false} onResume={() => undefined} onDiscard={() => undefined} />)
        expect(screen.getByText(/saving into/i)).toHaveTextContent('Saving into mine.mp4.')
        rerender(<ResumeOffer job={picked} matches filesLoaded busy={false} repick onRepick={onRepick} onResume={() => undefined} onDiscard={() => undefined} />)
        expect(screen.queryByRole('button', { name: 'Resume render' })).toBeNull()
        expect(screen.getByText(/can’t save into/i)).toHaveTextContent('Can’t save into mine.mp4 any more (moved, deleted or not allowed). Choose where to save it to carry on.')
        screen.getByRole('button', { name: 'Choose where to save…' }).click()
        expect(onRepick).toHaveBeenCalled()
        expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled()
    })
})

