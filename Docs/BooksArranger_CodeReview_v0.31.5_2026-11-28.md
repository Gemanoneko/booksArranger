# Code Review — Books Arranger v0.31.5

## Header

```
Reviewer: Senua
Date: 2026-11-28
Release: Books Arranger v0.31.5
Commit range: c8a342ca3b96043f940dc00b9b618bd1a7dd3afb..6985a7b30617c115e544b3f7712b68c149ad5aee
Since v0.31.4 tag: e58faaaa12b694105b81437cd46144ea1ea1adc3..6985a7b30617c115e544b3f7712b68c149ad5aee
Files changed since previous reviewed source: 17 files, +704 / -38
Files changed since v0.31.4 tag: 14 files, +556 / -37
Stand-down dimensions: none
```

Release source commit: 6985a7b30617c115e544b3f7712b68c149ad5aee
Release artifact manifest SHA256: 9c5370559878b158e9d2dcf13acf640ac52bec37149aca6e4b55429302050172

## Summary

The shared-album rule distinguishes works when each book's folder, filenames and title tags agree and the author has another separately named book with that album tag. Automatic filing requires a separate numbered-series result. FantLab's mixed-series branch checks the detailed title, credited author and cycle membership before counting novels and collections in a common sequence. The finished-metadata controls accept a title and numbered series for one verified publication. They rederive the preview from current catalog receipts, then use the existing retag and verified move. Dispatch recognizes its own queued follow-up before the writer records the queue receipt, so the valid move can run without re-planning.

## Rubric

| Dimension | Status | Result |
| --- | --- | --- |
| 1. Security | Pass | The new POST controls use the existing trusted host, origin and request-token checks. No shell command, Electron privilege or credential is added. |
| 2. Correctness & Logic | Concerns | M1 covers existing-held candidates. Both earlier shared-album advisories were resolved. The queued move regression now binds dispatch to the approved target and rewritten receipt. |
| 3. Crash / Stability Safety | Pass | The approved preview, original and new hashes, target and write stage persist in the existing restart ledger. Both writers now initialize the approval gate before the inherited pass can start. |
| 4. Performance | Pass | Shared-album evidence uses the existing catalog index and bounded research client. Operator approval fails promptly while the series pass owns its approval lock. |
| 5. State & Data Safety | Pass | Retagging compares the original hash, preserves audio, chapters and unrelated tags, and commits the new catalog receipt before verified removal. The mover retains its existing ownership and collision checks. |
| 6. Input Handling | Concerns | M2 covers recovery after a pre-write collision. Preview validates the title, positive whole-number position, candidate identity and configured output root. |
| 7. Maintainability | Pass | The new control reuses the planner, write ledger, verification and mover. The operator title has distinct provenance. |
| 8. Doc/Code Drift | Pass | The changelog describes shared-album recognition and authenticated finished-book metadata correction. |
| 9. Build & Release Hygiene | Pass | Package and lockfile specify 0.31.5. The local lockfile hash matches the pinned build input. The rebuilt manifest names the final source. The packaged NameWrite and MergeService modules match the final checkout byte for byte. |

### M1 [Major] — Existing holds may skip the new recognition rule

The unchanged research policy version lets an existing `until_change` held record skip research when neither its sources nor its author rules changed. Fresh or explicitly requeued candidates use the new rule. A future migration should re-evaluate the relevant prior holds without requeueing unrelated books. See `automatic_processing.py:874`.

### M2 [Major] — A refused manual correction has no retry through the new control

If a new destination occupant causes a pre-write hold, the test proves both files stay intact. The same approval then returns that hold, and a different preview is refused because the job already has an operator plan. A later retry should require a fresh preview and proof that no write began. See `series_backfill.py:980`.

## Verification

- Six focused Windows tests passed independently on the initial candidate. The two finished-metadata cases used real FFmpeg fixtures under a private native disposition owner. The positive case exercised a restarted worker, tag and audio verification, original disposition and catalog update, with a mocked move dispatcher. The negative case occupied the approved destination after approval and verified both existing files were preserved.
- Four shared-album cases covered exact local corroboration, album alias exclusion, independent numbered-series evidence, an author-only correction, detailed author mismatch and the mixed FantLab cycle sequence.
- The initial standalone harness lacked the native disposition owner. It stopped at the proven rewritten state, retained the verified original and refused removal of a private proof log. The scoped rerun used the native support owner from the canonical desktop check design and passed.
- Source whitespace check passed with the repository's CRLF handling. Live library operations and packaged end-to-end behavior are outside this source review.

The full gate on the first candidate, `1a2b64be`, caught a regression in the inherited names writer. Its separate constructor had omitted the new locks. The first correction, `1a2b64be..b5b987a`, initializes both locks and uses the series worker's shared admission lock when attached. The lock guards the ledger check and admission without calling back into the series pass lock. Ender reran 11 targeted native regressions successfully. I reviewed the lock correction and independently matched both changed packaged modules to the final checkout.

The final move correction, `b5b987a..cfe7250`, skips recursive follow-up only for a queued base user move with no folder override. It requires the same book and job, the rewritten path, hash and size, any native identity shared by both receipts, and the exact approved target. Any actual move still passes the existing generation and native file checks. Three focused Windows tests independently passed at the final product-code pin, `cfe7250`, with the native support owner. They included the retag and stale destination cases and the dispatch probe with cancelled, different-target, changed-hash and override negative controls. Ender also exercised the HTTP route through one completed move with unchanged audio.

The existing restart policy cancels a move that had been queued but never began. A crash or quit after the writer recorded that queued receipt can leave the retagged audiobook in its previous folder. A fresh folder move can finish filing. Once the move starts, its journal still governs recovery.

The final test-only delta, `cfe7250..6985a7b`, addresses a PID publication race observed in the process-ownership gate. The child writes and closes a private sibling file, then replaces the readiness file in the same directory. The watcher still requests cancellation under the same deadline. The test still requires the paused result, a readable descendant PID and the native process-exit check. No product code changed. Ender ran 18 focused tests with native ownership. I reviewed the exact test delta and independently matched the rebuilt manifest and both changed runtime modules to the source checkout.

## Verdict

- Total Critical: 0
- Total Major: 2
- Total Minor: 0

**Verdict:** RELEASE CLEAR
