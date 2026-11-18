# Snoozer

A local-first Chrome extension for snoozing tabs, selected tabs, links and ordered windows, with recurring schedules and explicit recovery. See [the architecture and implementation plan](docs/ARCHITECTURE.md), [feature coverage](docs/FEATURES.md), and [verification evidence and limits](docs/TESTING.md).

## Capabilities

- One-time and recurring snoozes, from hourly through yearly, selected weekdays/month dates, custom day intervals, and browser-startup triggers.
- Entire windows wake separately with ordered tabs, pinned state, native groups and window bounds.
- Named or floating-local timezones, clear DST/month-end rules, per-preset defaults, repeat-last, shortcuts and context actions.
- Search, edit, reschedule, pause, early wake, batch actions, durable delete/undo and re-snooze from history.
- Paused migration from Tab Snooze Continued, Snooooze, Delayo and Snoozz; full native export/restore and explicit overlap review.
- Transactional save-before-close, per-operation recovery journals, last-good and rotating snapshots, and preserved corrupt data.
- Compact native interface with light/dark themes. No framework, runtime package dependencies, remote fonts, telemetry or account.

## Try the development build

Build with the commands below, open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select `dist/`. Use a separate browser profile for initial evaluation. Migration previews do not activate schedules; disable the source scheduler before activating imported jobs.

This is a tested development build, not an assertion of perfect recovery from every possible crash. Ambiguous outcomes remain visible for a recovery decision. Unsupported/internal/private pages stay open; their imported records remain in quarantine. Full OS sleep/wake, low-disk behavior and longer-term use still need qualification.

## Development

Use current Node LTS. Run `npm ci`, `npm run check`, `npx playwright install chromium`, then `npm run test:browser`. Load `dist/` as an unpacked extension in a disposable Chrome profile. The manifest version is generated from package.json. Increment it before building changed code.

No account, external scheduler, analytics or remote fonts are required. Existing snooze extensions are behavioral references only; no source reuse has been approved.
