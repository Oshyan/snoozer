# Testing Snoozer

## Running checks

Run `npm ci`, then `npm run typecheck` and `npm test`. Bump the package version before building changed code with `npm run build`. Install the browser with `npx playwright install chromium`, then run `npm run test:browser`.

Browser tests load the actual packaged `dist` extension in a fresh temporary persistent profile for each case. Profiles are closed and removed after each case. They never load the normal user profile, real exports, credentials, browsing data, or live schedules. Fixtures use invented example.com URLs and local HTML files created inside each disposable profile. Response interception supplies synthetic HTML where the browser exposes the navigation to the harness. No local web server is needed.

`SNOOZER_BROWSER_EXECUTABLE` optionally selects an independently installed Chrome for Testing executable. This is useful for qualifying the current stable release independently of the milestone bundled with Playwright. Keep local executable paths in the shell or an ignored local file. Each browser test attaches the actual user agent to its results.

## Verified browser baseline

Build 0.1.5 passed all 32 browser tests against stable Chrome for Testing 158.0.8127.36. The run completed in 33.7 seconds. Native Temporal was present in that browser. This result covers the named automated scenarios below, not the remaining qualification dimensions. The browser bundled with Playwright is independently versioned; CI must report its own result.

## Local-file migration qualification

Build 0.1.6 passed typecheck, all 161 unit tests, and 11 focused browser cases on stable Chrome for Testing 158.0.8127.36: the seven interface tests, three local-file tests, and the existing inert/replayed migration test. Local-file cases verify actual file content after capture/restoration, paused legacy import and exact replay with recurring restoration, and denied file access preserving capture sources and saved recovery records. No new manifest permissions or content scripts were added.

Chrome’s “Allow access to file URLs” setting is required for local-file navigation. The permission-denied test changes that setting through Chrome’s extension details in a disposable profile, with Developer mode enabled so unpacked-extension reload remains available. Browser worker-stop and failure-injection cases were not rerun for this focused change; the prior baseline above records their earlier coverage. Local file existence and later deletion cannot be guaranteed; Chrome may show its own missing-file page.

## Compact list and named time zones

Build 0.1.7 passed typecheck and all 164 unit tests. All nine interface browser cases passed on stable Chrome for Testing 158.0.8127.36, with the new filter case rerun after correcting its recurring test fixture. The added coverage checks compact single-tab rows, separate-window labels and member order, named time zones with date-correct daylight-saving offsets, and an unchanged list position during search, filtering, selection and empty results at three viewport widths in both themes. The interaction test also verifies saved jobs remain unchanged.

Light and dark screenshots were visually reviewed. This UI-focused run did not rerun service-worker interruption or fault-injection qualification.

## Display-only schedule grouping

Build 0.1.9 passed typecheck, all 182 unit tests, and all 12 focused interface/grouping browser cases on stable Chrome for Testing 158.0.8127.36. The grouping cases verify optional import previews, unchanged individual job records and repeat schedules, replay protection, group/individual selection, unchanged wake destinations without duplicate tabs, and pagination of a 101-tab display group. Existing windows remain independent. Expanded groups, loaded child pages, and selection survive background refreshes; a regression caught during live inspection was reproduced before the fix. Light and dark group screenshots were visually reviewed.

The installed update was inspected and its before/after exports compared: saved schedules and history were unchanged; the display preference was the only settings change. Private exports remain outside the repository. This focused run did not perform the separately tracked live service-worker interruption test.

## Compact grouping controls and selected-tab bundles

Build 0.1.10 passed typecheck, all 182 unit tests, and 13 focused browser cases on stable Chrome for Testing 158.0.8127.36. The new popup case highlights two nonadjacent tabs, saves them as one window bundle, toggles display grouping without changing saved jobs, and restores the bundle once in order in a separate window while preserving the unselected source tab. Independent matching schedules display an Auto-grouped badge; actual bundles retain their Window badge with grouping off or on.

Toolbar alignment and overflow were checked at desktop and narrow widths. Light and dark screenshots were visually reviewed. The installed update was verified, and its before/after exports contained identical stored state. This focused run did not perform the separately tracked live service-worker interruption test.

## Bounded legacy import assembly

Build 0.1.11 passed typecheck, all 186 unit tests, and seven focused browser cases on stable Chrome for Testing 158.0.8127.36. The new V1/V2 regression cases reproduced 4,999 sorts for one 5,000-member group on the prior implementation and verify a single sort after remediation. Tests also cover ordered raw provenance, duplicate-position quarantine, and whole-preview rejection of oversized groups before sorting.

In disposable browser profiles, the 5,000-member preview completed with queued reconciliation in 32 ms; a 20,000-record oversized group was rejected with queued reconciliation in 28 ms. Both stayed below the test's five-second regression ceiling and left saved schedules, import ledgers, and quarantine unchanged. These observations are fixture-specific, not universal latency guarantees. Existing import/replay, display grouping, and window metadata cases also passed. A separate read-only code review found no concrete bypass or regression. See [SECURITY.md](../SECURITY.md) for scan scope and limitations. The installed update was verified and before/after exports contained identical stored state.

## Browser coverage

- Persisted capture, source closure, duplicate request idempotency, individual wake.
- Three independent windows with 36 ordered members, one-member window isolation, repeated URLs.
- Sixty simultaneously due recurring jobs and overlapping reconciliation triggers.
- Early wake preserving the next recurrence.
- Inert import preview, paused import, exact replay, intentional duplicate rows, unknown source metadata.
- Changed-export overlap requires explicit additional-copy confirmation; exact-file replay remains idempotent after confirmation.
- Edit, pause, deletion and durable undo across genuine worker termination.
- Full browser relaunch in the same disposable profile, then one due restoration.
- Injected IndexedDB transaction rejection before capture, verifying no source closure.
- Malformed primary storage preservation without automatic empty reset.
- Native export round trip and full archive restoration of settings/history with paused schedules.
- One-time and recurring startup snoozes distinguish a browser restart from worker reactivation.
- Link snoozing preserves existing tabs and deduplicates request retries.
- Actual popup capture, recurrence removal without timestamp drift, inert import preview, literal-text rendering, narrow layout and light/dark themes.
- Pinned tabs, native group metadata, and feasible window placement/dimensions.
- Worker termination after real destination creation, member creation, and member navigation before acknowledgement; resume the same browser objects.
- Notification failure isolated from completion; missing alarm reconstruction.
- Completion committed immediately before worker death: pending marker cleanup survives even with history disabled.
- Unsaved import and settings drafts survive unrelated background updates.

Worker tests call the real Chrome DevTools Protocol worker-stop command. Fault tests temporarily replace browser globals inside the isolated extension worker, without shipping a privileged testing interface. This proves specific boundaries, not every possible operating-system or browser crash.

## Remaining qualification dimensions

A passing suite is evidence for its named cases, not blanket certification. Additional coverage should explicitly include full OS sleep/wake, process kill at every member-navigation checkpoint, denied tab-group/pinning operations, low-disk behavior, extension update/rollback, large historical export files, and real interaction with assistive technologies. Never describe an authored but unexecuted case as passing.

Capture and restoration should be inspected in a disposable headed profile before moving actual schedules. Validate an export before cutover and keep the old extension disabled when activating migrated jobs. Do not run two schedulers against the same migrated records.
