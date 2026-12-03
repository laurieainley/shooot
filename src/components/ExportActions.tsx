import type { OutputQuality } from '../utils/outputQuality'
import { QUALITY_LABEL } from '../utils/outputQuality'
import { renderAndDownloadLabel, renderAndSaveLabel, renderButtonLabel, saveToFileHint } from '../utils/renderSummary'
import { SaveToFileNote } from './SaveToFileNote'

interface ExportActionsProps {
    noun: 'highlights' | 'full match'
    /** The quality the Render (download) button renders. */
    effective: OutputQuality
    /** The quality the save button renders; null without the save picker (Safari, Firefox): Render only, as ever. */
    saveQuality: OutputQuality | null
    /** A computer with Chrome / Edge: Render and save… is the main button and the download the quiet one. */
    saveFirst: boolean
    /** The save is written straight into the file and can't resume: too big for the browser's storage, or a render that is never resumable (Original highlights). */
    direct: boolean
    disabled: boolean
    busy: boolean
    /** An unfinished render is offered (Resume render): that is the one lime button, so Render and save… steps back to the quiet style. */
    resumeOffered?: boolean
    /** Said under the main button: the next export ignores the prepared parts. */
    baseline: boolean
    /** The size and time line for a quality. */
    summary: (q: OutputQuality) => string
    onRender: () => void
    onSave: () => void
}

/**
 * The Export panel's render buttons. On a computer with the save picker, Render and save… (pick the file, then render into it) is the
 * main button and Render (download) the quiet one; on touch screens Render stays first with Save to file… under it; without the picker,
 * Render alone.
 */
export function ExportActions({ noun, effective, saveQuality, saveFirst, direct, disabled, busy, resumeOffered = false, baseline, summary, onRender, onSave }: ExportActionsProps) {
    const baselineNote = baseline && <p className="export-hint m-0">The next export ignores the prepared parts (for the timing comparison).</p>
    if (saveQuality && saveFirst) {
        return (
            <>
                <button type="button" onClick={onSave} disabled={disabled || busy} className={`${resumeOffered ? 'btn-quiet export-alt' : 'btn-primary'} w-full justify-center`}>{renderAndSaveLabel(saveQuality)}</button>
                {baselineNote}
                <p className="export-hint render-estimate m-0">{summary(saveQuality)}</p>
                <p className="export-hint m-0">{saveToFileHint(direct)}</p>
                {direct && saveQuality !== 'original' && <SaveToFileNote />}
                <button type="button" onClick={onRender} disabled={disabled} className="btn-quiet export-alt w-full justify-center">{renderAndDownloadLabel(effective)}</button>
            </>
        )
    }
    return (
        <>
            <button type="button" onClick={onRender} disabled={disabled} className="btn-primary w-full justify-center">{renderButtonLabel(noun, effective)}</button>
            {baselineNote}
            <p className="export-hint render-estimate m-0">{summary(effective)}</p>
            {saveQuality && (
                <>
                    <button type="button" onClick={onSave} disabled={disabled || busy} className="btn-quiet export-alt w-full justify-center">Save to file… ({QUALITY_LABEL[saveQuality]})</button>
                    <p className="export-hint m-0">{saveToFileHint(direct)}</p>
                    {direct && saveQuality !== 'original' && <SaveToFileNote />}
                </>
            )}
        </>
    )
}
