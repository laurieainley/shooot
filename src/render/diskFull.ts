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
    readonly kind: FullKind
    /** The render was writing into a file the user picked. */
    readonly picked: boolean
    constructor(message: string, browserError = '', kind: FullKind = 'disk', picked = false) {
        super(message)
        this.kind = kind
        this.picked = picked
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

/**
 * The error as a DiskFullError when a file system call failed because the disk is full (the plain message is replaced by the job manager, which knows
 * the size); anything else unchanged. `picked`: the write was into a file the user picked, so the place they chose is the one that is full.
 */
export function asDiskFull(e: unknown, picked = false): unknown {
    if (e instanceof DiskFullError || !isDiskFullFromOpfs(e)) return e
    return new DiskFullError('The disk is full.', errName(e), fullKindOf(e), picked)
}

/** Runs a file write and turns a disk-full failure into a DiskFullError (`picked`: see asDiskFull). */
export async function guardDisk<T>(fn: () => Promise<T> | T, picked = false): Promise<T> {
    try { return await fn() } catch (e) { throw asDiskFull(e, picked) }
}

let seen: FullKind | null = null
/** Remembers that a cache write failed for want of room (the cache swallows its errors; an import asks afterwards). */
export function noteDiskFull(e: unknown): void { if (isDiskFullFromOpfs(e)) seen = fullKindOf(e) }
/** What kind of full was noted since the last call (null: none); clears it. */
export function takeDiskFull(): FullKind | null { const was = seen; seen = null; return was }

export const browserErrorOf = (e: unknown): string => (e instanceof DiskFullError && e.browserError ? e.browserError : errName(e))

/** "about 3 GB" / "about 400 MB", rounded up; '' when the size is not known. */
export function roughSize(bytes: number | undefined): string {
    if (!bytes || !(bytes > 0)) return ''
    if (bytes >= 1e9) return `about ${Math.ceil(bytes / 1e8) / 10} GB`
    return `about ${Math.max(10, Math.ceil(bytes / 1e7) * 10)} MB`
}

/** Which wording is true: Chrome's disk-full InvalidStateError says the disk; a quota error could be the site's share (private window, phone) or the disk. */
export type FullKind = 'disk' | 'storage'
export const fullKindOf = (e: unknown): FullKind => (e instanceof DiskFullError ? e.kind : isDomNamed(e, 'InvalidStateError') ? 'disk' : 'storage')

/**
 * What to tell the user. `needBytes`: roughly how much must be free for this export (the caller works it out; the number is left out when it is not known).
 * `kind`: 'disk' only for Chrome's disk-full error; anything else may be the site's own share, and may be a phone, so it does not say "computer".
 * `picked`: the render was writing into a place the user chose. `saveToFile`: the browser can save straight to a file (mentioned as needing less room, never as a cure);
 * a string names the button (Render and save… on a computer), true is "Save to file…".
 */
export function storageFullMessage(o: { kind?: FullKind; needBytes?: number; picked?: boolean; saveToFile?: boolean | string } = {}): string {
    const save = o.saveToFile ? ` ${o.saveToFile === true ? 'Save to file…' : o.saveToFile} needs less room than a download.` : ''
    const size = roughSize(o.needBytes).replace(/^about /, '')
    const need = size ? ` This export needs about ${size} free.` : ''
    if (o.picked) return `The place you picked to save to is full.${need} Free up some space there, or pick another place, and try again.`
    if (o.kind === 'storage') {
        return `There isn't enough storage space for this export.${need} Free up some space on this device and try again.`
            + save
            + ' If this is a private window, use a normal one: private windows get much less room.'
    }
    return `This device's disk is full, or nearly.${need} Free up some space and try again.${save}`
}
