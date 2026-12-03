import { useEffect, useState } from 'react'
import { importedParts } from '../render/unitCache'
import { usePartsLoaded } from '../prepare/partsLoad'

/**
 * Under the save button when the file is too big for the browser's storage: it is then written as it goes, with one encoder, so parts loaded
 * from another device are not used (a save built in browser storage first, like a download, uses them).
 */
export function SaveToFileNote() {
    const [device, setDevice] = useState<string | null>(null)
    // Re-read when a parts file is loaded while the Export panel is open.
    const loads = usePartsLoaded()
    useEffect(() => {
        let live = true
        void importedParts().then((p) => { if (live) setDevice(p?.device ?? null) })
        return () => { live = false }
    }, [loads])
    return device ? <p className="export-hint m-0">Prepared parts from {device} aren’t used for a file too big for this browser’s storage (it’s written straight into the file).</p> : null
}
