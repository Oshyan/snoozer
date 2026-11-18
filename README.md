# Snoozer

A simple Chrome extension for snoozing tabs and windows, with repeat schedules, recovery, and imports from other snooze tools.

## Why I built this

I wanted a simple tab snoozer that did everything I needed, was well-maintained, and was built on good foundations. I tried several. None quite got there.

Some of the problems were pretty basic: a snoozed tab that never woke up, or an entire window restored as a pile of tabs in whatever window happened to be open. If I snooze a window, I want that window back. And if I put a tab out of sight until later, I need to trust that it will actually return.

So I built Snoozer. Individual tabs, whole windows, and repeat schedules, backed by unit and browser tests, recovery, and backups. Importing existing snoozes, including their repeat schedules, was a requirement from the start. Switching tools shouldn't mean rebuilding everything by hand.

## What it does

- Snooze individual tabs, selected tabs, links, or whole windows.
- Repeat on hourly, daily, weekly, monthly, yearly, custom, or browser-startup schedules.
- Restore windows separately, preserving tab order, pinned tabs, and groups.
- Import from other snooze extensions, preview the result, and activate when ready.
- Keep data locally, with backups and explicit recovery when something goes wrong.

Compact interface, light and dark themes. No account, telemetry, or runtime package dependencies.

## Try it

To build from source, install Node.js with npm, then run these commands in the repository folder:

```sh
npm ci
npm run check
```

`npm ci` installs the exact development dependencies in the lockfile. `npm run check` checks TypeScript, runs the unit tests, and builds the extension into `dist/`. These are build steps, not something you need to run to use an already-built copy.

In `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select `dist/`.

Imports start paused. Disable the old snooze extension before activating imported schedules to avoid duplicate wake-ups. Local-file snoozes require Chrome's **Allow access to file URLs** setting.

This is still a development build. See [tested behavior and remaining limits](docs/TESTING.md), [full feature coverage](docs/FEATURES.md), and [architecture](docs/ARCHITECTURE.md).

For browser tests, run `npx playwright install chromium`, then `npm run test:browser`. Tests use disposable browser profiles.
