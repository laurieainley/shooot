import { EncodedAudioPacketSource, EncodedPacket, Output, type AudioCodec, type VideoCodec } from 'mediabunny'
import { makeTarget } from './sourceInput'
import { abortable } from './abortable'
import { readUnit, removeUnit, type JobKind } from './renderJob'
import { joinedUnitSample } from './encoderJoin'
import { OutputTargetError } from './diskFull'

/** The picked file went away part way through the copy: moved, deleted, or its permission withdrawn. */
export const PICKED_FILE_LOST = "Couldn't finish writing to the file you picked — it was moved, deleted or access was taken away. Pick a place and render again."
const named = (e: unknown, names: string[]): boolean => e instanceof Error && names.includes(e.name)
/** NotAllowedError / NotFoundError from the picked file (as thrown, or as the cause of a wrapping error). */
const pickedFileGone = (e: unknown): boolean => named(e, ['NotAllowedError', 'NotFoundError']) || (e instanceof Error && named(e.cause, ['NotAllowedError', 'NotFoundError']))

/** Parameter sets per unit to put in-band on its key frames (H.264 units from different encoders, see encoderJoin). */
export type UnitInband = { params: (Uint8Array[] | null)[]; lengthSize: number }

/** Writes the saved units of a journaled render into the MP4, deleting each log once it is copied. */
export async function muxUnits(kind: JobKind, name: string, unitCount: number, videoCodec: VideoCodec, audioCodec: AudioCodec | null, video: VideoDecoderConfig, audio: AudioDecoderConfig | null, signal?: AbortSignal, into?: FileSystemFileHandle, inband?: UnitInband, note?: (text: string) => void): Promise<File | Blob> {
    const { target, format, videoSource, result, discard } = await makeTarget(name, into, note)
    const output = new Output({ format, target })
    const vOut = videoSource(videoCodec)
    output.addVideoTrack(vOut)
    const aOut = audio && audioCodec ? new EncodedAudioPacketSource(audioCodec) : null
    if (aOut) output.addAudioTrack(aOut)
    try {
        await output.start()
        let vFirst = true
        let aFirst = true
        for (let u = 0; u < unitCount; u++) {
            if (signal?.aborted) throw new DOMException('Render cancelled', 'AbortError')
            for await (const r of readUnit(kind, u)) {
                const data = r.track === 0 ? joinedUnitSample(r.data, r.key, inband, u) : r.data
                const p = new EncodedPacket(data, r.key ? 'key' : 'delta', r.timestamp, r.duration)
                if (r.track === 0) { await abortable(vOut.add(p, vFirst ? { decoderConfig: video } : undefined), signal); vFirst = false }
                else if (aOut) { await abortable(aOut.add(p, aFirst ? { decoderConfig: audio! } : undefined), signal); aFirst = false }
            }
            await removeUnit(kind, u)
        }
        await abortable(output.finalize(), signal)
        return await abortable(result(), signal)
    } catch (e) {
        await output.cancel().catch(() => undefined)
        await discard()
        // The units come from browser storage (a missing one says so itself): a lost file here is the picked one.
        if (into && pickedFileGone(e)) throw Object.assign(new OutputTargetError(PICKED_FILE_LOST), { cause: e })
        throw e
    }
}

