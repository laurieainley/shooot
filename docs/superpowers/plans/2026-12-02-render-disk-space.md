# Renders that fit the disk — implementation plan

> For agentic workers: use superpowers:subagent-driven-development. One task per implementer, in order; each reviewed before the next.

**Goal:** a render needs about its own size in free disk space, says plainly when the disk is full, and on desktop Chrome/Edge saves straight to a file the user picks, without losing resume or phone-prepared parts.

**Why (2026-12-02, user's Mac, Chrome 158):** a 3 GB Original highlights render failed twice. Cause (reproduced by a subagent on a filled disk image; report in the session scratchpad `opfs-invalidstate-report.md`): the Mac's disk was full (2.2 GB free of 466 GB). Chrome then fails OPFS `getFileHandle`/`createWritable` with `InvalidStateError: An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.` (Blink maps `base::File::FILE_ERROR_FAILED` to it; for OPFS that is the per-origin index DB failing to write) for every name, or `QuotaExceededError`; freeing space clears it at once. When the disk fills mid-write, Chrome deletes the site's whole OPFS (seen every time, even with `persist()`), so `estimate()` shows ~0 used afterwards. Today a render needs ~3× its size free: OPFS output, a full copy made by `withSampleEntries` (`src/render/sourceInput.ts`, `createWritable({keepExistingData:true})` copies the whole file to a swap file to rewrite the moov; added 2026-11-11), and the download.

**Already live (2026-12-02):** `makeTarget` never silently buffers in memory (memory only when OPFS is absent), names the browser error, retries once (quota → clear unit cache; other → fresh OPFS name after 400 ms); `OutputTargetError` skips the no-graphics re-render; diagnostics note `Output target: …`.

## Global constraints

- Output bytes of every render unchanged by Task 1 (same file as today's two-step path, byte for byte), for OPFS, picked file and memory targets.
- No analytics or third-party requests. Never port 5174. Test media ≤ 30 s, generated, in the scratchpad; delete media > 5 MB after.
- Implementers: own worktree under `.claude/worktrees/`, `docs/superpowers/agents/common-rules.md`, never stage `.superpowers/`, no bare `git stash`, don't edit AGENTS.md/CLAUDE.md/DECISIONS.md, don't merge or push.
- Copy: UK English, sentence case, brand voice (`brand/shooot/BRAND.md`), "Save to file…" naming kept where it already appears.
- Full suite, `npx tsc -b`, eslint (baseline 11 problems on main) green.

## Task 1: Write the right moov first time (no rewrite copy)

**Files:** `src/render/sampleEntries.ts`, `src/render/sourceInput.ts` (`makeTarget`, `withSampleEntries`), callers that add video packets (`mediabunnyEngine.ts`, `transcodeEngine.ts`, `muxUnits.ts`) only as needed; tests.

**Design:** `splitSampleEntries` today reads the finished file: every top-level box header, the moov, and the first 8 KB of every video key frame (to read in-band parameter sets). Instead:
- The parameter-set signature of each video key frame is recorded **as it is added** (the engine has the packet bytes in hand), so nothing is read back from disk.
- The moov is changed **on its way to disk**: the target's sink holds the writes mediabunny makes at finalize (moov at the end with `fastStart: false`, plus header patches) in memory, builds the split moov from them and the recorded signatures, and writes the result. The moov is a few MB at most.
- Refactor `splitSampleEntries` so its decision and moov building take the recorded key-frame sets instead of a `ByteSource` read of mdat; keep the file-reading form only if something else still needs it (bench), sharing the core.
- `withSampleEntries` and the memory target's re-split go away (or become no-ops); no second `createWritable` on the output.
- Works for OPFS, picked file (Save to file…) and memory targets alike.

**Tests (first):** for generated spliced inputs (HEVC Original + graphics with differing parameter sets; H.264 mixed encoders with in-band sets; single-set file → unchanged moov): new path's bytes === old two-step path's bytes. No `createWritable({keepExistingData:true})` call on the output (spy). Moov larger than the original moov (more entries) handled.

**Measure:** in Playwright Chrome, time `createWritable({keepExistingData:true})` + close on a 1 GB and 3 GB OPFS file (generated zeros, deleted after) and report GB/s, so the saving can be told to the user. Put the numbers in the report.

Commit `perf(render): build the Apple sample entries as the file is written, no rewrite copy`.

## Task 2: Say "disk full" plainly

**Files:** `src/render/storage.ts` (`isStorageFull`, `storageFullMessage`), `src/render/sourceInput.ts`, `renderJob.ts`, `unitCache.ts`, `prepare/*` where OPFS writes are opened or written; tests.

- Treat `InvalidStateError` from OPFS open/write/close **and** `QuotaExceededError` as storage full (`isDiskFull`-style helper; keep `isStorageFull` callers working). Errors thrown mid-write by the target's stream (not only at open) count too.
- On it: clear the unit cache once and retry (as today for quota); drop the fresh-name retry for this error (fresh names fail too) but keep it for other errors.
- Message: "Your computer's disk is full, or nearly. Free up about X GB and try again." X = a rough need for this render (output size estimate if the caller knows it, else omit the number). Don't say "Reload this tab" for disk-full. Mention Save to file… only where it exists (picker available) and only as using less space, not as a cure.
- Copy diagnostics: note `Disk full (browser error: …)`.

Commit `fix(render): call a full disk a full disk`.

## Task 3: Save to file as the default on desktop Chrome/Edge

**Files:** `src/components/RenderHighlights.tsx`, `FullMatchExport.tsx`, `OutputQualityField.tsx`, `SaveToFileNote.tsx`, `src/renderJobs.ts`, engines as needed; tests.

- Where `showSaveFilePicker` exists and the device isn't touch-first, the primary button picks the file first and renders into it ("Render and save…" or similar, brand voice); the regular download becomes the secondary action. Elsewhere unchanged.
- The render into a picked file keeps the **journaled** path (units in OPFS, written into the picked file at the end, each unit deleted as copied — `muxUnits(…, into)` already takes the handle), so resume and imported (phone) parts work. Check both engines (stream copy `mediabunnyEngine.ts`, re-encode `transcodeEngine.ts`); remove the "parts from another device aren't used when saving straight to a file" limit if the journaled path now serves it (update `SaveToFileNote`).
- Resume after reload: store the `FileSystemFileHandle` with the job (IndexedDB can hold it); on resume, `queryPermission`/`requestPermission` (needs the user's click), else ask to pick again.
- The finished file isn't downloaded again; the result says where it was saved.

Commit `feat(export): save straight to a file by default on desktop Chrome and Edge`.

## Task 4: Survive Chrome wiping the site's storage

**Files:** `src/render/renderJob.ts`, `renderJobs.ts`, `unitCache.ts`, `prepare/*`; tests.

- A resumable job whose folder or unit files are gone (`NotFoundError`), or whose IndexedDB progress points at missing units: discard the job and start again from the beginning, with a diagnostics note, never an error. Same for the unit cache manifest pointing at missing files, and the prepared % shown by `RelinkBanner`/`prepared.ts`.

Commit `fix(render): start again cleanly when the browser has cleared the site's storage`.
