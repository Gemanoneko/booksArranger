# Books Arranger 0.31.6 QA report

Release source commit: 5a3e9a5e72d9bb3dd00d15eafe70dbcd1f3ad003
Release artifact manifest SHA256: 069067974fdcbbd9b1784bf6026ad37f62f179805a2b61da441197cbdf6f8016

**Verdict:** GO

## Package identity

I independently checked the clean candidate, manifest and three release assets. The Windows build is eb02c0aa-aa02-46cc-a4b5-86b262d27018. The installer is 211,321,918 bytes with SHA-256 7e843b71f41fb2769fec93fae229be9f4142e225d4bbe18a984507303713f260. The blockmap SHA-256 is 4fbd2a7ae5f9174ac1728e27636eda301426104eb8fcb9b038863a2f92bc67c7 and latest.yml SHA-256 is 1d46ca49b799fd5ef8d31d05e81d11bcd1e444c4b6cca648c42de2eb5d880c98. The manifest product digest is df0053c40610742ed9891d74e6bbbf980fd3ea73be33a5f4e7b23747aec2bd51 and its payload and installer-equivalence checks passed. I matched the size and SHA-256 of 12 unpacked payload files, including the executable, app.asar, affected backend modules, embedded Python, FFmpeg and FFprobe. Package and lockfile versions are 0.31.6. The raw lockfile SHA-256 is 15223c5f81394e5d20f1151e9e3d52239e79b082ce540c956e88d713721ab155. The tested executable reported ProductVersion 0.31.6.0 and the private packaged backend returned 0.31.6.

## Canonical entry receipt

Ender ran the formal check once over the candidate suite. I independently read and matched its receipt from the actual corrected run log. The earlier bootstrap stopped before any tests and used a missing runtime fallback path.

> Entry-check receipt v2: books-arranger v0.31.6 @ 5a3e9a5e72d9bb3dd00d15eafe70dbcd1f3ad003 (dirty: N) [source:592678fb1c940ed4a3dc9c9429c797c349e5067db2df9b0ba845160e5f825aca; harness:7b34178fe20f31183a7ab8d3ce24ea6e3afe87895768a2d0616aacde1fa9526c; runtime:04bbdff48c616fc762b6ee63ed9e99ad7b861ebfe12844b6743c7fe6b96762f5; checker:39b828fff18ddc748a1a798fe5bcf359a256b72a53a37774cadcb3bbc2fbf73b] — pre-qa n/a, post-build n/a, check-electron n/a, check pass, test:smoke n/a; personal-folders clean

Canonical check log is I:/AI Projects/Worktrees/Books Arranger/q0316/logs/ender-entry-corrected.log with SHA-256 fa177a19cacad40b98520cc1a1487087a040e4c62cda3f68b3d79b35004c904b. The pinned context SHA-256 is 46c01471988b224922d19c8a642a7f27b46abb57257d5421187d276764ecbb8f. The owned check child exited 0 naturally in 619.378 seconds and reached native zero. The suite passed 3,349 Python and 285 Node checks. The personal-folder audit was clean.

## Packaged regressions

| Changed behavior | Observation |
|---|---|
| Interrupted temporary cleanup | The background sweep cleared the late interruption after the last tracked copy was gone, and normal source-folder checks completed. A replaced file was preserved through repeated maintenance passes with a replacement reason. Absent files with mismatched recorded bytes stayed on hold. |
| Legacy folder-cleanup receipt | The relocated and verified fixture publication cleared the stale hold when recorded paths were absent. The historical receipt remained intact and subsequent maintenance did not reopen it. A present folder and a changed publication binding each stayed held. The fixture routed destructive operations to assertions, so the successful reconciliation established zero dispositions. |
| Explicit chapter-image Repair | The normal repair admission created the exact approved repair job. The packaged FFmpeg and backend pipeline preserved whole media bytes, packet count and timing, decoded AAC, chapters and all image bytes. The only track change was the fixed image sample count. Overlapping samples, padded, concatenated or incomplete images, and a codec mismatch were refused. |

All 10 scoped fixture tests passed on the bundled Python in 6.265 seconds. The harness verified that every tested production module imported from the hashed package. The private Job Object retained 32 process handles and reached native zero, with normal exit and no forced closure. The fixture evidence SHA-256 is a0c55473d811bb687da8eab6361158c3dfb919e3c76759b4da3aeefdd529d9f3.

## Packaged smoke and version pixels

The unpacked installer-equivalent Windows executable ran with an isolated installation configuration, loopback port, catalog, library roots and Electron profile on I:. The private window was initially hidden. An observed no-activation show placed the exact owned window behind other windows. Close hid that same window, and the original packaged backend still responded. Tray Quit ended the shell and engine in 1.713 seconds with exit code 0 and the private listener closed. The native owner retained 22 members and measured zero remaining. The foreground PID was unchanged across 132 observations. No mouse or keyboard input was used. The smoke evidence SHA-256 is b7c101f3013a0437533bfba543eefd215722f19f76335deb5da0d1e56abd63d3.

The native window capture did not show painted client pixels. I opened the actual packaged backend's loopback UI in the Studio's owned headless browser and visually inspected the complete 1280 × 860 render. It showed Ready and the version badge v0.31.6. Jane confirmed the pixels independently. Render SHA-256 is 7e44bd3c99107415fc96e13a1873b200e357aac0fdc45c45849640854aa79e7e. The browser lease proved closure before the harness encountered a collision writing a duplicate evidence filename. The screenshot and separate package closure record, SHA-256 6db766b45462bcd2497223266b972942837b8734028036735a91f92b083e27ff, were saved. The render's package stayed out of foreground across 180 polls, then Quit closed it and its private listener normally.

The initial show-inactive attempt became foreground on this host despite the no-activation request. The monitor detected it and ordinary Quit closed the candidate. Zero descendants remained. The successful smoke used the supported hidden launch and explicit no-activation window observation. A preliminary hidden setup also supplied four fixture library keys and was refused. Correcting the fixture to the three documented keys resolved the admission. These preliminary runs were excluded from the positive smoke.

I used synthetic media and private catalogs exclusively. The user's installed app, actual books, catalog and NAS were untouched. The actual Dragondrums file's codec and eligibility remain unverified.

Pattern alerts: none.

QA used only its approved I: task folder and private ports. Native and browser owners closed. A separate scope scan found no remaining QA package or browser process. No known QA disposable files remain on C:. The release task retains the report, capture and 58,520,430 bytes of QA fixture and profile files on I: until its approved scoped retirement after delivery verification.


