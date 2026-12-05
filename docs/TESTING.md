# Testing Snoozer

Window-focus tests run in visible disposable Chrome so the desktop assigns keyboard focus to a single window. On Linux without a graphical session, use a virtual display and window manager as in CI (`xvfb-run -a sh -c 'openbox & npm run test:browser'`). The other tests continue to use their usual browser mode.

## Assessing release findings

Record the user action, what was observed, how to recover, and what the test controlled. Rate likely exposure separately from the consequence. A forced delay can reliably demonstrate a wrong-tab close without telling us how often people change their selection during that delay. A deterministic error on every applicable import is more relevant to migration users than a rare sequence of device-zone changes is to most users.

Prioritize wrong-target actions, lost schedules, silent missed wakes and failures of ordinary recovery. For narrow, reversible cases, weigh the repair against the complexity and regression risk it introduces. Mark a limitation accepted when the impact and workaround justify shipping it. This extension collects no usage telemetry. A claimed percentage of unaffected users would need separate evidence.

Prefer a test that exercises one decision across entry points or event orderings. Keep separate browser cases when they prove different external effects, such as an alarm firing, a worker stopping, or a change to a real tab. Remove examples whose guarantees another test already covers.

## File import qualification

Exercise file compatibility from the source tool’s Export button through the operating system’s Open dialog, the import preview and the saved schedules. Use invented snoozes in disposable profiles. Pasting JSON and assigning files directly are useful for parser and fault tests. Both bypass the file filter.

On a macOS desktop, set `SNOOZER_BROWSER_EXECUTABLE` to Chrome for Testing and run `SNOOZER_NATIVE_PICKER=1 SNOOZER_HEADED=1 npm run test:browser -- native-import-picker` after building. The test uses macOS Accessibility and the Open panel’s list view. The disposable profile starts the panel in a folder of invented fixtures and the test selects visible file rows there. It checks the default filter, malformed contents, source pause labels, partial import after review and the separate complete-backup form. To check an actual Snoozz export, supply its path in `SNOOZER_EXAMPLE_EXPORT`. The expected fixture contains two matching daily reminders titled “Example active” and “Example paused”, with only the latter paused at the source.

## Comparing release candidates

Run the same changed-workflow tests against the last published or qualified build and the candidate in separate disposable profiles. Use the same fixtures and expectations for both. Record newly passing cases, passing controls, and any regressions separately. After the full suite, have an independent reviewer exercise related workflows outside the original reproductions.

Run `npm run test:workflows` for the candidate. Set `SNOOZER_TEST_EXTENSION_DIR` to the absolute path of an isolated build of the previous revision and run the same command for the comparison. Both runs use fresh browser profiles. Keep that build outside any folder loaded in your everyday Chrome profile.

| Ordinary workflow                                                                                                                     | Observable result                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Choose a tab, a selection or a window through the toolbar, a context menu or a keyboard command. Continue after a draft confirmation. | The saved URLs, source tabs left open, active member and destination match the chosen scope. An intentional new selection in a detached chooser takes effect. |
| Search or edit while another view changes Scheduled tabs, History or backup records.                                                  | Matching rows and available actions reflect the update. The search, caret and draft survive. Leaving a reverted edit needs no confirmation.                   |
| Pick a day, choose a repeat pattern, edit its fields, then save.                                                                      | The selected day supplies the initial pattern. Explicit edits survive, and the first saved wake matches the preview.                                          |
| Restore grouped tabs across multiple snoozes, individually and as part of a window.                                                   | Tabs returning to the same destination rejoin their group. An unrelated group with identical appearance stays separate.                                       |
| Open previously accepted saved data, then preview and restore an export of it.                                                        | Supported schedules and unrelated jobs remain accessible. Older optional metadata survives the round trip.                                                    |

## Release candidate 0.1.45

The fixed comparison set passed 26 of 45 checks on 0.1.44 and all 45 on 0.1.45. The set concentrates on the workflows affected by this change. It includes related cases that exercise the same defect through different user actions.

An independent reviewer ran five additional workflows against both builds. One passed on 0.1.44, four on the first 0.1.45 candidate, and all five on the final candidate. The intermediate regression involved cancelling a History editor after another snooze woke. Keeping History rows current while the editor stays open resolved it.

The complete qualification passed formatting, type checking, the build, 293 unit tests and 236 disposable browser tests. Browser tests ran in Chrome for Testing 159.0.8154.6 with retries disabled. Keyboard and context-menu tests invoke the extension's registered handlers. Chrome performs the tab selection, capture, closure and restoration.

## Release candidate 0.1.39

Formatting, type checking, the build, 290 unit tests and 199 disposable Chrome tests passed with zero browser retries. On 0.1.38, five regression checks failed and both window-membership controls passed. All seven passed on 0.1.39, along with a check for a file-permission change after partial delivery. Those eight checks also passed separately in Playwright’s bundled browser.

The tests observe which snooze a bulk action changes, which tab a fresh Recovery confirmation can act on, which pages actually open after granting file access, and which reminders fire after restoring a deletion as paused. The date editor distinguishes an empty hourly minute from an explicit zero. The large-backup test waits for the dashboard to reload before inspecting the restored data. Its corrected assertion passed in five successive disposable profiles.

See the [known issues](KNOWN_ISSUES.md) for deferred behaviors and workarounds.

## Release candidate 0.1.38

Formatting, type checking, the production build, 290 unit tests and 192 disposable Chrome tests passed. Browser retries were disabled. Two narrower browser cases were folded into tests that also check the identity of submitted tabs and the behavior of imported schedules.

A separate timed run let Chrome reach a previously consumed hour after a device time zone round trip. An independent one-time reminder opened at that instant. The floating and fixed-zone controls each retained one destination and one History entry. The Recovery test also stopped the service worker between a sibling entering Recovery and the late delivery of another member.

## Release candidate 0.1.37

Formatting, type checking and the production build passed. All 284 unit tests and all 189 browser tests passed. The full browser run used Chrome for Testing 158.0.8127.36, disposable profiles, two workers and zero retries.

The capture tests choose Stay in a real unsaved-changes prompt while an unrelated alarm is due. The dashboard must respond, the reminder must open and a worker restart must leave the source open. A delayed close can settle only its own capture. A second request for a selection containing a claimed tab must preserve the whole selection. Distinct tabs with identical URLs can be snoozed independently.

Destination tests duplicate or move a blank tab after Chrome creates it and before the worker records its ID. Both automatic recovery and explicit retry must preserve a user-created copy. Separate tests interrupt a navigation checkpoint and reject a sibling navigation, then inspect the stored outcome for every issued tab.

Scheduler regressions follow generated and explicit wakes through edits, imports, activation, dispatch and older saved formats. They cover absolute and civil cutoffs and a midnight clock change. An IndexedDB upgrade fixture uses an old zone offset for one recurring job and includes History, Trash and an unrelated snooze. After a worker restart it checks Chrome’s actual due alarm and round-trips the complete export. Two-dashboard tests change a linked clock and a grouping preference while an import draft is open. Archive tests reject duplicate selectable identities before replacing current data.

For future recovery changes, exercise the same operation through automatic reconciliation and the user-facing retry. Check the unrelated windows and jobs while the original operation is still pending. Then interrupt the worker and check which physical tabs changed, what their journal records say and whether a recurring occurrence was consumed. An eventual correct tab count alone can miss a stalled alarm or a change to an unrelated tab.

## Release candidate 0.1.36

All 264 unit tests and all 172 browser tests passed. The browser suite ran with retries disabled in disposable profiles using Chrome for Testing 158.0.8127.36. Formatting, type checking and the production build passed.

The capture matrix stops the worker before closing a window, after each of two source tabs closes, after its closure is recorded, and after the schedule commits. The wake matrix exercises 14 points for both one-time and recurring windows. It checks unrelated window IDs, duplicate URLs, tab order, pinned tabs, groups, one history entry and the next recurring wake. Separate cases move an unacknowledged placeholder, close a delivered sibling, and restart Chrome after all pages have opened.

Recovery UI tests check individual page outcomes and the actual actions for an interrupted capture. The popup and Chrome’s registered notification callback must open Recovery. Additional tests interrupt the first alert before and after Chrome accepts it and after the receipt commits.

Storage tests abort checkpoints before the first close, between closes and after the last close with 4 MiB of retained import metadata. They also replay a History form after losing its reply and reject stale backup consent inside the replacement transaction. The emergency export test reads back eight 65 MiB records and checks their JSON structure and contents. Both normal and emergency exports stream to disk. Browser automation substitutes a real file handle in the disposable profile for the operating system’s Save As selection. Stopping the worker mid-transfer must preserve a previously saved destination file.

## Release candidate 0.1.35

Formatting, type checking, the production build and all 261 unit tests passed. All 133 browser tests passed in one run with retries disabled, using disposable profiles in Chrome for Testing 158.0.8127.36.

Two-dashboard tests replace a backup while an editor is open, resolve one recurring wake while an earlier confirmation is open, and change import conflicts or repeat clocks after preview. The tests check which tabs Chrome opened or closed and which occurrence reached history.

Window recovery tests delay the first of two pinned members, restart the worker, and compare every restored tab's order and pin state. A separate case closes a delivered tab while another still has its blank placeholder. The sibling must finish in its original window and the recurring job must record one wake. Capture, navigation and cleanup tests also move tabs between windows or duplicate a placeholder before Snoozer acts.

The dashboard backup tests round-trip over 30 MiB of synthetic History and Trash data and verify both copies after a worker restart. Oversized files and excessive record counts are rejected through the restore form for both archive formats. The tests compare the current data and rollback snapshot list before and after rejection.

## Release candidate 0.1.34

Formatting, type checking, the production build, all 233 unit tests, and all 109 browser tests passed. Browser verification used disposable Chrome for Testing profiles.

The release regressions cover context-menu and keyboard targeting, stale import previews, and a backup with 4 MiB of original import data restored, reopened, and exported with its original data. The targeting tests deliver Chrome’s event arguments to the registered handlers in a disposable build and verify the resulting tabs and windows.

Dashboard tests cover two editors consuming the same displayed occurrence, conflicting Settings saves that affect a linked wake, and activating, deleting, and undoing 1,001 matching schedules across a worker restart. The monthly import regression renames a snooze after its first wake and checks the next date and time against a different simulated device zone.

## Release 0.1.33

The release passed 230 unit tests and 99 disposable-profile tests in Chrome for Testing 158.0.8127.36. The browser regressions cover a stale dashboard edit after an occurrence is consumed, hourly device-zone travel, a moved whole-window restore placeholder, a 17 MiB archive restored through the file picker, and concurrent wake commands followed by a worker restart.

The backup tests round-trip 15,000 schedules through both JSON and IndexedDB snapshots and repeat a one-job export and restore 50 times. An independent native-Chrome comparison matched all 5,760 calendar cases and three hourly daylight-saving transition checks.

## Bulk Wake now recovery

The bulk-wake browser tests stop the worker after the full selection commits, after the first destination is saved, and between completed jobs. The destination test waits for Chrome's own alarm to restart processing. Each case checks duplicate URLs across independent tabs and a pinned window, one history entry per job, early recurring deadlines, paused status, and replay of the original request.

## Running checks

Run `npm ci`, then `npm run typecheck` and `npm test`. Bump the package version before building changed code with `npm run build`. Install the browser with `npx playwright install chromium`, then run `npm run test:browser`.

Browser tests load the actual packaged `dist` extension in a fresh temporary persistent profile for each case. Profiles are closed and removed after each case. They never load the normal user profile, real exports, credentials, browsing data, or live schedules. Fixtures use invented example.com URLs and local HTML files created inside each disposable profile. Response interception supplies synthetic HTML where the browser exposes the navigation to the harness. The Chrome history regression starts its own loopback server for deterministic page titles and visits. A separate test-only extension reads Chrome’s history and Recently Closed lists and reopens the result. Snoozer ships without either permission.

`SNOOZER_BROWSER_EXECUTABLE` optionally selects an independently installed Chrome for Testing executable. This is useful for qualifying the current stable release independently of the milestone bundled with Playwright. Keep local executable paths in the shell or an ignored local file. Each browser test attaches the actual user agent to its results.

## Slow sites and worker restarts

On November 24, 2026, Snoozer 0.1.29 passed the recurring-window regression in disposable Chrome for Testing 158.0.8127.36. A loopback server held the first response headers for at least 17 seconds. A real alarm started the wake, the second page opened, and the test stopped and restarted the worker while the first request was pending. Each destination received one request and gained one Chrome history visit. Recently Closed stayed the same during the wake. The window kept its original restored tab IDs, an unrelated copy of the same URL stayed open, and the series recorded one occurrence and the expected next scheduled time.

The suite also closes a delivered tab while its sibling loads, replaces a pending navigation, and exercises immediate and delayed redirects. The same cold-worker cases run while restoring normally and while a sibling is in Recovery. They release a redirect with the worker asleep and also replace the original navigation with a different redirect. Only the original request can confirm a changed destination. The ordinary history cases explicitly close and reopen a restored tab and window using Chrome’s session API, then verify the original URLs and titles. Only the test observer has history and sessions access.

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

## Service worker recovery qualification ([issue #1](https://github.com/Oshyan/snoozer/issues/1))

The qualification exercises the packaged extension in headless Chrome for Testing with the DevTools service worker stop command. Each case creates and removes a temporary profile. Observations come from actual Chrome windows, tabs, groups and alarms, plus Snoozer’s persisted schedules and wake history.

| Worker stop                                                              | Expected recovery                                                                                      |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| While the window is snoozed                                              | Keep the schedule and members intact until the wake is due.                                            |
| After saving the intent to restore, before creating the destination      | Show Recovery. After confirming no destination exists, an explicit fresh restoration opens one window. |
| After Chrome creates the destination, before Snoozer records its ID      | Resume in the existing destination window.                                                             |
| Between restoring the first and second members                           | Keep the first tab and open the remaining members in order.                                            |
| After Chrome navigates the second member, before Snoozer records success | Recognize the existing tab by its recorded identity and continue.                                      |
| After saving completion, before removing the destination placeholder     | Remove the placeholder and preserve the completed wake.                                                |

The matrix runs every row for both one-time and daily recurring windows. Its four-tab fixture includes two identical URLs, one pinned tab, a collapsed named group and an active ungrouped tab. A separate control window includes the same URL. The assertions check exact windows, tab counts and order, pinning, active tab, group membership and metadata. A second worker stop and two queued reconciliation requests must leave the browser inventory, history and next scheduled occurrence identical.

Two additional checks exercise behaviors that a window count alone can miss.

- **Ambiguous destinations.** Duplicating a destination marker leaves the job visible in the Recovery dashboard. Continuing while both markers exist must preserve the job and tabs. Removing only the extra marker and continuing must finish once. Separate cases remove a destination or member marker and explicitly request a fresh restoration. Old placeholders must disappear, leaving one restored window and the original recurring schedule.
- **Real recurring alarms.** Chrome delivers two consecutive due alarms for the same single-tab series. The first wake has an explicit deadline shortly before its hourly rule’s next minute boundary. The test stops the worker before each alarm and observes the new tab before sending another extension message. Each alarm must add one distinct tab and history entry. After the second, the same series must have one future wake exactly one hour later. Neither the clock nor the due times are changed between wakes.

On 0.1.17, a fresh restoration after an interruption could leave a recurring series paused or skip its upcoming wake. A missing marker could also leave an extra window containing only an abandoned placeholder. The fix carries the original scheduling decision into the replacement operation and records exactly which unused placeholders may be closed. A tab whose navigation has started can temporarily still report its old placeholder URL.

**Observed on November 21, 2026, with Snoozer 0.1.20 and Chrome for Testing 158.0.8127.36.** All 12 matrix combinations produced the expected outcome above on two consecutive passes (24/24). Each completed with exactly one new window, all four members in order, preserved pin and group properties, one wake-history entry and zero leftover placeholders. The two before-destination cases required the explicit retry described above. Every recurring window retained a single active series at the expected next time. All three ambiguity cases passed five times apiece (15/15). The real-alarm test observed two distinct tab IDs and two matching occurrence IDs across the two alarm deliveries, the expected following deadline, and no change after repeated reconciliation. Control tabs and windows retained their identities throughout.

Scope covers a service worker stopping within the same browser session. An explicit request for a fresh copy after some pages have already opened can create additional copies by design. The dashboard asks the user to inspect the open windows before making that choice.

## Remaining qualification dimensions

A passing suite is evidence for its named cases, not blanket certification. Additional coverage should explicitly include full OS sleep/wake, process kill at every member-navigation checkpoint, denied tab-group/pinning operations, low-disk behavior, extension update/rollback, large historical export files, and real interaction with assistive technologies. Never describe an authored but unexecuted case as passing.

Capture and restoration should be inspected in a disposable headed profile before moving actual schedules. Validate an export before cutover and keep the old extension disabled when activating migrated jobs. Do not run two schedulers against the same migrated records.
