// Chrome's save-file picker (desktop Chrome / Edge): the export can be written straight into a file the user picks.

type SavePickerWindow = { showSaveFilePicker?: (o: object) => Promise<FileSystemFileHandle> }
type Permission = 'granted' | 'denied' | 'prompt'
type PermissionHandle = {
    queryPermission?: (d: { mode: 'readwrite' }) => Promise<Permission>
    requestPermission?: (d: { mode: 'readwrite' }) => Promise<Permission>
}

export const hasSavePicker = (): boolean => typeof (globalThis as SavePickerWindow).showSaveFilePicker === 'function'

/** The app's touch-screen test (components/useMediaQuery COARSE_QUERY). */
const COARSE = '(pointer: coarse)'

/**
 * Saving into a picked file is the main export action: the picker exists and this is a computer with a mouse, not a touch screen
 * (phones, tablets, Android Chrome keep Render + "Save to file…"; Safari and Firefox have no picker).
 */
export function saveFirst(): boolean {
    if (!hasSavePicker()) return false
    const mm = (globalThis as { matchMedia?: (q: string) => { matches: boolean } }).matchMedia
    return !(typeof mm === 'function' && mm(COARSE).matches)
}

/** What the button that saves into a picked file is called here. */
export const saveActionName = (): string => (saveFirst() ? 'Render and save…' : 'Save to file…')

/** Asks where to save the MP4. Call it inside the click (before any await). Null when the user cancels the picker. */
export async function pickSaveFile(suggestedName: string): Promise<FileSystemFileHandle | null> {
    try {
        return await (globalThis as SavePickerWindow).showSaveFilePicker!({ suggestedName, types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }] })
    } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') return null
        throw e
    }
}

/**
 * Whether the render may still write into a file picked in an earlier session (the handle was kept with the saved job). Call it from
 * the click: after a reload the permission is back to "prompt" and asking needs the user's gesture. False when refused, or when the
 * file was moved or deleted.
 */
export async function canWriteTo(handle: FileSystemFileHandle): Promise<boolean> {
    const h = handle as FileSystemFileHandle & PermissionHandle
    const mode = { mode: 'readwrite' as const }
    try {
        let state: Permission = h.queryPermission ? await h.queryPermission(mode) : 'granted'
        if (state === 'prompt' && h.requestPermission) state = await h.requestPermission(mode)
        if (state !== 'granted') return false
        await handle.getFile() // moved or deleted: NotFoundError
        return true
    } catch {
        return false
    }
}
