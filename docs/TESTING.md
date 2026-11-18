# Testing Snoozer

## Running checks

Run `npm ci`, then `npm run typecheck` and `npm test`. Bump the package version before building changed code with `npm run build`. Install the browser with `npx playwright install chromium`, then run `npm run test:browser`.

Browser tests load the actual packaged `dist` extension in a fresh temporary persistent profile for each case. Profiles are closed and removed after each case. They never load the normal user profile, real exports, credentials, browsing data, or live schedules. Fixtures use only invented example.com URLs. Response interception supplies synthetic HTML where the browser exposes the navigation to the harness. No local web server is needed.

`SNOOZER_BROWSER_EXECUTABLE` optionally selects an independently installed Chrome for Testing executable. This is useful for qualifying the current stable release independently of the milestone bundled with Playwright. Keep local executable paths in the shell or an ignored local file. Each browser test attaches the actual user agent to its results.

## Verified browser baseline

Build 0.1.5 passed all 32 browser tests against stable Chrome for Testing 158.0.8127.36. The run completed in 33.7 seconds. Native Temporal was present in that browser. This result covers the named automated scenarios below, not the remaining qualification dimensions. The browser bundled with Playwright is independently versioned; CI must report its own result.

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
