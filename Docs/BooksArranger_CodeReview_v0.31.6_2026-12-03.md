# Code Review — Books Arranger v0.31.6

## Header

```
Reviewer: Senua
Date: 2026-12-03
Release: Books Arranger v0.31.6
Commit range: 6985a7b30617c115e544b3f7712b68c149ad5aee..5a3e9a5e72d9bb3dd00d15eafe70dbcd1f3ad003
Files changed since previous reviewed source and v0.31.5 tag: 22 files, +844 / -73
Stand-down dimensions: none
```

Release source commit: 5a3e9a5e72d9bb3dd00d15eafe70dbcd1f3ad003
Release artifact manifest SHA256: 069067974fdcbbd9b1784bf6026ad37f62f179805a2b61da441197cbdf6f8016

## Summary

The interrupted temporary-cleanup path checks published output and removal receipts before recording completion. Historical folder cleanup proves the original source ancestry, verifies the bound audiobook, and records observed absence. Explicit M4B repair can correct a zero sample count for one referenced chapter-image track when independent media extents and timing agree.

## Rubric

| Dimension | Status | Result |
|---|---|---|
| 1. Security | Pass | The candidate adds no shell command, Electron permission, or credential path. The repair retains the existing owned probe and decoder processes. |
| 2. Correctness & Logic | Concerns | The interrupted staging map can collapse conflicting receipt paths on Windows. See M1. |
| 3. Crash / Stability Safety | Pass | Incomplete reconciliation leaves an attention row. The folder job and sweep outcome commit together. |
| 4. Performance | Concerns | The final historical folder proof holds the catalog writer during source filesystem reads. See M2. |
| 5. State & Data Safety | Pass | Both reconciliation paths record absence without executing disposal. Subsequent ordinary source-folder cleanup retains its independent deletion checks. The approved M4B count is validated and applied on a private candidate while the source stays read-only. |
| 6. Input Handling | Pass | The repair requires one fixed-size zero-count chapter-image track, matching chunk and timing counts, bounded image reads, exact image envelopes, and non-overlapping track payloads. Other shapes are refused. |
| 7. Maintainability | Pass | Repair admission remains explicit. The automatic joined-part allowlist retains its previous repair kinds. |
| 8. Doc/Code Drift | Pass | The changelog describes the two absence checks and the bounded chapter-image repair. |
| 9. Build & Release Hygiene | Pass | Package, lockfile, shell and backend specify 0.31.6. The lockfile digest matches the build pin. The installer, blockmap, update YAML and seven changed backend files match the artifact manifest. |

### M1 [Major] — Conflicting staging receipt paths can collapse

`storage_cleanup.py:675` and `:679` key receipt dictionaries by normalized Windows paths. SQLite can store case variants as distinct text keys. If those rows disagree, reconciliation can consider only one for the terminal-state and byte checks. The path still must be absent and this branch has no disposal. Reject aliased rows before building the staging receipt maps, as the historical folder branch already does.

### M2 [Major] — Catalog writer stays open during the historical folder proof

`storage_cleanup.py:1167` starts a publication-guarded writer or a local `BEGIN IMMEDIATE` before the second pass of directory opens, per-path `lstat` and root enumeration at `:1174`. An unresponsive share can hold up independent catalog writes even after the user queues foreground work. Keep the native handles required for the proof and shorten the database writer scope where possible.

## Verification

- Read the full candidate delta from the prior reviewed source and followed the new branches into the publication guard, file disposition boundary, repair approval, byte verification, and audio and chapter validation.
- Verified the clean candidate commit and the raw package lockfile digest. The prior release acceptance document contributes an existing blank-line warning outside the 0.31.6 product changes.
- Reviewed the fixture cases for interrupted cleanup, relocated source-folder receipt proof, chapter-image boundaries, and the complete AAC verification path. An in-memory SQLite and Windows path probe confirmed M1. Two case-distinct receipt rows collapsed into one path, discarding the nonterminal proof.

- Independently hashed build eb02c0aa-aa02-46cc-a4b5-86b262d27018 and its three release assets. The 211,321,918-byte installer SHA-256 is 7e843b71f41fb2769fec93fae229be9f4142e225d4bbe18a984507303713f260. The manifest binds the exact source, product digest df0053c40610742ed9891d74e6bbbf980fd3ea73be33a5f4e7b23747aec2bd51, and installer-to-payload equivalence.
- Independently matched the seven changed backend modules to the manifest and working tree. Package behavior and process-exit smoke are covered by the independent QA pass.
- The review used source, fixture code and read-only packaged artifacts. The report is the only file written. No review output was written to C:.

## Verdict

- Total Critical: 0
- Total Major: 2
- Total Minor: 0

**Verdict:** RELEASE CLEAR
