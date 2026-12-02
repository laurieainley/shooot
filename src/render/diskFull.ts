// Telling a full disk apart from other storage trouble. No imports: the unit cache, the engines and the UI all use it.
//
// On a full disk Chrome fails OPFS `getFileHandle` / `createWritable` / writes with `InvalidStateError` ("An operation that depends on state
// cached in an interface object was made but the state had changed since it was read from disk") or `QuotaExceededError`, for every name; a
// reload or a fresh name does not help, freeing disk space clears it at once.

const errName = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e))

/** The output could not be written (browser storage, a picked file, or memory): not a graphics problem, so rendering again without graphics cannot help. */
export class OutputTargetError extends Error {
    constructor(message: string) { super(message); this.name = 'OutputTargetError' }
}

/** A render, an import or a save could not write because the disk (or the site's share of it) is full. */
export class DiskFullError extends OutputTargetError {
    /** What the browser said ("InvalidStateError: …"), for the diagnostics. */
    readonly browserError: string
    constructor(message: string, browserError = '') {
        super(message)
        this.name = 'DiskFullError'
        this.browserError = browserError
    }
}

const isDomNamed = (e: unknown, name: string): boolean => (typeof DOMException !== 'undefined' && e instanceof DOMException && e.name === name) || (e instanceof Error && e.name === name)

/** Whether an error from anywhere says the storage is full: a quota error, Chrome's disk-full InvalidStateError (by its message: decoders throw InvalidStateError too), or one of ours. */
export function isStorageFull(e: unknown): boolean {
    if (e instanceof DiskFullError) return true
    if (isDomNamed(e, 'QuotaExceededError')) return true
    const msg = e instanceof Error ? e.message : String(e)
    if (isDomNamed(e, 'InvalidStateError') && /state had changed since it was read from disk/i.test(msg)) return true
    return /exceed its storage quota|QuotaExceeded|quota exceeded/i.test(msg)
}

/**
 * For an error from an OPFS call (open, write, close), where any InvalidStateError means the disk: true for it and everything `isStorageFull` knows.
 * (An InvalidStateError from a file system call has no other cause we know of; elsewhere it can be a closed decoder, so this is not used there.)
 */
export const isDiskFullFromOpfs = (e: unknown): boolean => isStorageFull(e) || isDomNamed(e, 'InvalidStateError')

/** The error as a DiskFullError when an OPFS call failed because the disk is full (the plain message is replaced by the job manager, which knows the size); anything else unchanged. */
export function asDiskFull(e: unknown): unknown {
    if (e instanceof DiskFullError || !isDiskFullFromOpfs(e)) return e
    return new DiskFullError('The disk is full.', errName(e))
}

/** Runs an OPFS write and turns a disk-full failure into a DiskFullError. */
export async function guardDisk<T>(fn: () => Promise<T> | T): Promise<T> {
    try { return await fn() } catch (e) { throw asDiskFull(e) }
}

let seen = false
/** Remembers that a cache write failed for want of disk (the cache swallows its errors; an import asks afterwards). */
export function noteDiskFull(e: unknown): void { if (isDiskFullFromOpfs(e)) seen = true }
/** Whether a disk-full failure was noted since the last call; clears it. */
export function takeDiskFull(): boolean { const was = seen; seen = false; return was }

export const browserErrorOf = (e: unknown): string => (e instanceof DiskFullError && e.browserError ? e.browserError : errName(e))

/** "about 3 GB" / "about 400 MB", rounded up; '' when the size is not known. */
export function roughSize(bytes: number | undefined): string {
    if (!bytes || !(bytes > 0)) return ''
    if (bytes >= 1e9) return `about ${Math.ceil(bytes / 1e8) / 10} GB`
    return `about ${Math.max(10, Math.ceil(bytes / 1e7) * 10)} MB`
}

/**
 * What to tell the user. `needBytes`: a rough size of the render, when the caller knows it (the number is left out otherwise).
 * `saveToFile`: the browser can save straight to a file (mention it as needing less room, never as a cure). `cleared`: the saved parts of earlier exports were just deleted to make room.
 */
export function storageFullMessage(cleared = false, o: { needBytes?: number; saveToFile?: boolean } = {}): string {
    const size = roughSize(o.needBytes)
    return `Your computer's disk is full, or nearly. Free up ${size || 'some space'} and try again.`
        + (o.saveToFile ? ' Save to file… needs less room than a download.' : '')
        + (cleared ? ' The saved parts of earlier exports were cleared, so trying again may work.' : '')
}
