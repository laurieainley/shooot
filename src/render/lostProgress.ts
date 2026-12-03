// A journaled render that failed after its saved progress had to be thrown away (the final copy into the file had already deleted the parts it
// copied): the error itself is marked, so what it was (a full disk, a lost file) is still known, and the UI adds one sentence to the message.
// No imports: the engines and the job manager both use it.

/** Said after the reason the render failed. */
export const PROGRESS_LOST = 'This render\'s saved progress couldn\'t be kept, so the next render starts from the beginning.'

const LOST = Symbol.for('shooot.progressLost')

/** Marks the error (the same object; a thrown value that is not an object becomes an Error). */
export function markProgressLost(e: unknown): unknown {
    const err = e !== null && (typeof e === 'object' || typeof e === 'function') ? e : new Error(String(e))
    try { Object.defineProperty(err, LOST, { value: true, configurable: true }) } catch { /* frozen: no sentence */ }
    return err
}

export const progressLost = (e: unknown): boolean => e !== null && typeof e === 'object' && (e as Record<symbol, unknown>)[LOST] === true
