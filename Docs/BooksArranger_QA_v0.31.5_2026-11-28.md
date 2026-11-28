# Books Arranger 0.31.5 QA report

Release source commit: 6985a7b30617c115e544b3f7712b68c149ad5aee
Release artifact manifest SHA256: 9c5370559878b158e9d2dcf13acf640ac52bec37149aca6e4b55429302050172

**Verdict:** GO

## Package identity

- Tested Windows build `dce639a6-f9ec-4c42-9397-0892b119801a` on 2026-11-28. Independently computed installer SHA-256 `20109661f646d7b9f2f73afc07a1c68403c837dbe34257e0d192f855df9e7bff`. The artifact entry, Ender's handoff and the file agree.
- Independently hashed the manifest. It names the exact source and version above, sets both payload verification and installer equivalence, and reports product digest `c8beb176bf2269a769fbacc16d3021069b32e9c7b4524e98f33165c790c69fd0`.
- Verified size and SHA-256 for 11 unpacked payload paths against the manifest. The executable, app.asar, the seven affected backend modules, Python and FFmpeg all matched. Package version and both lockfile versions are 0.31.5. The raw package-lock SHA-256 matches the guarded pack input pin. The tested shell reported product version 0.31.5.0. The private backend health endpoint reported 0.31.5.
Ender ran the canonical entry once for this candidate. I read the receipt below from his log and independently compared it byte for byte with his handoff. Declared check passed, and the personal-folders audit was clean.

> Entry-check receipt v2: books-arranger v0.31.5 @ 6985a7b30617c115e544b3f7712b68c149ad5aee (dirty: N) [source:dcd269791d0824a647d03c5e060cce90dc0772cca990adec7b56211aa44cf302; harness:14b2490a58b370334dba81fe6f62a453787c3a20c0c6fce9fbfb0843478a64be; runtime:04bbdff48c616fc762b6ee63ed9e99ad7b861ebfe12844b6743c7fe6b96762f5; checker:39b828fff18ddc748a1a798fe5bcf359a256b72a53a37774cadcb3bbc2fbf73b] — pre-qa n/a, post-build n/a, check-electron n/a, check pass, test:smoke n/a; personal-folders clean

Entry log `I:/AI Projects/Worktrees/Books Arranger/q0315d/logs/ender-entry.log`, SHA-256 `a7b871027076163ccb4783db8d9997d576bbe18da12271b72c524f566f894f99`.
Context `I:/AI Projects/Worktrees/Books Arranger/q0315d/context/context.json`, SHA-256 `a343f7594d467aaa8be7098cf594d29e839b2be936b80fe85c233d26770375bc`.
The entry ran 3,328 Python and 285 Node checks with zero errors or failures. Child elapsed time was 774.278 seconds. The parent postflight exited code 0 with natural owned closure.

## Packaged behavior

| Check | Observed |
|---|---|
| Distinct titles in an album and mixed series numbering | Four pinned shared-album regressions ran with the packaged Python and backend. Distinct work titles stayed separate, and the mocked catalog's mixed novel and standalone collections resolved positions 1, 2 and 3. Conflicting local evidence did not override the album tag. An unsupported cycle member type, a mismatched author credit and an unverified numbered series stayed held. |
| Private finished-audiobook correction through HTTP | The packaged backend published a real two-chapter fixture with a cover. The unauthenticated preview returned HTTP 403. A wrong digest returned HTTP 409, and the published file remained in place. The exact approval rewrote the title and series metadata and the real move queue filed the audiobook in the computed series folder. Replaying the same request reported the completed result and kept the destination bytes identical. |
| Audio, cover and chapters | Before and after the verified rewrite and move, the decoded PCM SHA-256 was `eb83bf3d9a4d81ad0d64d0c61dcee056fe53a97dab0c560a11cdf104ff2e0328` and the extracted cover SHA-256 was `6b1048f8a6d40bac0b2954c18fefa40c4ea7a96120fc2e54b7317c0e43c2bbec`. Both chapter names and boundaries were identical at 0.000–0.400 and 0.400–0.800 seconds. The final title was `The Harbor Chronicle`, the grouping was `The Tidebound Cases`, and the track number was 2. The previous audiobook path was gone and the new file's SHA-256 was `1fca07874d74cf1b5a14e9888fff16363274afab8d23dc31f63c60b7a219d638`. |
| Destination taken after approval | Created a conflicting file after the app accepted the exact approval. The app held the correction because it could not prove the destination empty. Both the previously published audiobook and the conflicting file retained their original SHA-256 hashes. |

| Earliest dispatch of the operator-approved move | Held the first queue response long enough to allow the action thread to dispatch before the writer recorded its follow-up. One successful HTTP Apply produced exactly one queue request. The private move journal recorded generation 1 complete, with zero cancelled or superseded moves. The audio, cover, chapters and final file hash also matched the ordinary successful fixture. The prior build's positive control queued a second move and superseded the first under this interleaving. |
| Adjacent finished-name regressions | The packaged runtime passed three scoped rule-driven title and author checks, plus the pinned regression for exact, cancelled and mismatched queued moves. The regression fixture's longer initial harness path reached the app's 240-character destination check. A shorter physical directory inside the same approved QA folder gave the intended rerun and passed. |

The Git delta from the preceding candidate changes only the PID-publication fixture in tests/test_safety_boundaries.py. All 280 non-bytecode payload hashes match the preceding build. The actual rewrite, collision, forced dispatch race and native smoke above ran again on this accepted artifact. The eight scoped tests described above ran on the preceding build against the same shipped code.

The catalog responses were fixtures and the publish, rewrite and move used real local media and files. The public catalog responses were simulated through the pinned tests. This QA did not exercise the user's live NAS, actual media, installed app, or current catalog.

## Packaged window and exit

The unpacked packaged executable ran under an isolated installation configuration on I:, with a private profile, database, libraries and loopback port. The actual window appeared at 1280 × 860 pixels with the existing foreground window in place. The same foreground window was observed before and after the completed run and the candidate never became foreground at a poll.

The package's Close command hid the window and the same private engine kept responding. The package's tray Quit command then closed the shell and engine in 1.998 seconds, the shell returned code 0, the private port stopped accepting requests, and an exact executable-path scan found zero packaged processes. A preliminary start stopped at an error in the QA harness's HTTP helper and was cleaned by the package's normal Quit command. That start was not counted as a completed smoke.

Pattern alerts: none.

All QA fixture scopes, caches, logs, profiles and subprocess temporary paths used the approved I: task folder. Private listeners and processes exited. No known QA disposable files remain on C:.





