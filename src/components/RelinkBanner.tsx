import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useAppState } from '../state'
import { filePicker, loadHandles, reopenHandles, type StoredHandle } from '../files/handleStore'
import { acceptAttr } from '../utils/fileAccept'
import { notePicked, openMediaPicker } from './pickerStatus'
import { addPickedFiles } from './addFiles'
import { OpeningStatus } from './OpeningStatus'
import { useOpenMatch } from './openMatch'
import { usePrepare } from '../prepare/wire'
import { preparedPercent } from '../prepare/prepared'
import { reconcilePrepared } from '../render/unitCache'

function pickLine(names: string[]): string {
    const shown = names.slice(0, 3).join(', ')
    return names.length > 3 ? `Pick ${shown} and ${names.length - 3} more` : `Pick ${shown}`
}

/**
 * After a reload the videos are gone but the events are not. Desktop Chrome / Edge: the remembered file handles reopen
 * them in one click (one permission prompt). Elsewhere: the normal picker, and events find their files by name.
 */
export function RelinkBanner() {
    const files = useAppState((s) => s.files)
    const events = useAppState((s) => s.events)
    const openFiles = useOpenMatch((s) => s.files)
    const matchId = useOpenMatch((s) => s.id)
    usePrepare((s) => s.shares) // re-read the remembered share as the preparer reports progress
    const [handles, setHandles] = useState<StoredHandle[]>([])
    const [message, setMessage] = useState<string | null>(null)
    const inputRef = useRef<HTMLInputElement | null>(null)

    const waiting = files.length === 0 ? events : events.filter((e) => e.unlinked)
    const missingKeys = [...new Set(waiting.map((e) => e.sourceFileKey).filter((k): k is string => !!k))]
    const show = waiting.length > 0 || (files.length === 0 && openFiles.length > 0)
    // The browser may have cleared the site's storage (a full disk) while the remembered share stayed: checked before it is shown.
    // Which match's check has answered (another match, or the banner shown again, is checked again before its share shows).
    const [checked, setChecked] = useState<{ id: string | null } | null>(null)
    useEffect(() => {
        if (!show) return
        let live = true
        setChecked(null)
        const id = matchId
        void reconcilePrepared().finally(() => { if (live) setChecked({ id }) })
        return () => { live = false }
    }, [show, matchId])
    useEffect(() => {
        if (!show) return
        let live = true
        void loadHandles().then((h) => { if (live) setHandles(h) })
        return () => { live = false }
    }, [show])

    if (!show) return null
    const oneClick = !!filePicker() && handles.length > 0

    const relink = async (): Promise<void> => {
        if (oneClick) {
            const { files: reopened, failed } = await reopenHandles(handles)
            if (reopened.length > 0) {
                const err = await addPickedFiles(reopened)
                setMessage(err ?? (failed.length ? `Could not open: ${failed.join(', ')}` : null))
                if (failed.length === 0) return
            }
        }
        setMessage('Pick the same videos: events find their files by name.')
        if (inputRef.current) openMediaPicker(inputRef.current)
    }
    const onPick = async (evt: ChangeEvent<HTMLInputElement>): Promise<void> => {
        const picked = Array.from(evt.target.files ?? [])
        notePicked(picked)
        evt.target.value = ''
        if (picked.length > 0) setMessage(await addPickedFiles(picked))
    }

    const n = waiting.length
    const prepared = checked && checked.id === matchId ? preparedPercent(matchId) : 0
    return (
        <div className="relink-banner" role="region" aria-label="Relink files">
            <p className="m-0">
                <b>{n === 0 ? 'This match needs its videos' : `${n} ${n === 1 ? 'event needs its video' : 'events need their videos'}`}</b>
                {missingKeys.length > 0 && files.length > 0 && <span className="text-muted"> · {missingKeys.join(', ')}</span>}
                <span className="block text-muted">{oneClick ? 'Reopen the match’s files in one click.' : files.length === 0 && openFiles.length > 0 ? pickLine(openFiles.map((f) => f.name)) : 'Browsers forget picked files on reload.'}</span>
                {prepared > 0 && <span className="block text-muted">{prepared}% is already prepared — pick the files again to carry on.</span>}
            </p>
            <button type="button" className="btn-primary" onClick={() => void relink()}>Relink files</button>
            <input ref={inputRef} type="file" multiple accept={acceptAttr()} aria-label="Videos to relink" className="hidden" onChange={(e) => void onPick(e)} />
            <OpeningStatus />
            {message && <p role="status" className="relink-banner__msg">{message}</p>}
        </div>
    )
}
