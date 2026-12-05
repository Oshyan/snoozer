# Snoozer

A simple Chrome extension for snoozing tabs and windows, with repeat schedules, recovery, and imports from other snooze tools.

## Why I built this

I’ve used tab snoozers for years. After switching extensions a few times, I had a pretty good idea of how I wanted one to work.

Some of the problems were pretty basic: a snoozed tab that never woke up, or an entire window restored as a pile of tabs in whatever window happened to be open. If I snooze a window, I want that window back. And if I put a tab out of sight until later, I need to trust that it will actually return.

So I built Snoozer. Individual tabs, whole windows, and repeat schedules, backed by unit and browser tests, recovery, and backups. Importing existing snoozes, including their repeat schedules, was a requirement from the start. Switching tools shouldn't mean rebuilding everything by hand.

My favorite part is the little calendar in the popup. I can point at “Next week” and see exactly which day it means, or just click the day I want. I plan to maintain Snoozer as long as I use it.

If you’re looking for a tab snoozer, I’ve put together a [comparison of the options](https://github.com/Oshyan/snoozer/wiki/Comparing-Chrome-tab-snoozers), including which ones are free, which have public source, and what happens when a whole window wakes.

## What I Wanted in a Tab Snoozer

- **Quick-pick mini-calendar.** Hover or focus a shortcut to see its wake day. Click a date to set the time.
- **Visual snooze distance.** Color and bar length show at a glance whether a tab returns in hours, days, or months.
- **Exact button previews.** See the wake time on the button, with the weekday and date for later days.
- **Custom quick shortcuts.** Name your own delays, weekday picks, and recurring schedules. Choose their icons and order.
- **Background wakes.** Keep typing when scheduled tabs or windows return. Turn off background wakes in Settings to switch to each snooze as it opens.
- **Whole-window restore.** Get the window back in its own window, with tab order, pins, active tab, and Chrome groups preserved.
- **Flexible multi-tab snoozing.** Wake selected tabs independently or bring them back together in one window.
- **Reliable local wake times.** Daily snoozes set to device time follow you across time zones without the duplicate wakes we found in two popular snooze extensions.
- **Recovery after interruption.** Snoozer saves before closing tabs, resumes known progress, and flags uncertain restores before opening another copy.
- **Security review.** OpenAI Daybreak scanned the full 0.1.63 source repository. See the [scope and findings](SECURITY.md), which were addressed prior to publishing this repo.
- **Migration with repeat schedules.** Preview imports from four other snoozers and activate supported schedules when ready.
- **Two ways to wake early.** Open a recurring tab for an extra visit or explicitly use up its next occurrence.
- **Display-only grouping.** Collapse matching schedules into one row while the tabs continue to wake independently.

## Additional Features

- Snooze a link without opening it first.
- Repeat the last schedule from the toolbar or keyboard.
- Repeat hourly, daily, weekly, monthly, yearly, or every N days.
- Select multiple weekdays or multiple dates in a month.
- Follow device time or keep a recurring snooze in a named time zone.
- Wake tabs at the next browser startup or every startup. Automatic wakes give Chrome two minutes to restore your session. **Wake now** is available immediately.
- Catch up a missed recurring snooze once when Chrome returns.
- Search by title or URL, and wake, pause, activate, or delete snoozes in batches.
- Undo recent deletions, re-snooze from history, or restore a backup.
- Snooze local files with Chrome’s file-access permission.
- Choose light, dark, or system appearance, with optional wake notifications and one chime per minute when tabs wake.
- Keep snoozes in the Chrome profile with no account or telemetry.

Backup files include tab titles and URLs, so keep them somewhere private. See the [privacy policy](PRIVACY.md).

## How do I undo a whole-window snooze?

Open **Scheduled tabs** and choose **Wake now** on the window. Snoozer closes its tabs individually so it can preserve progress if a page asks about unsaved changes. Chrome’s **Reopen closed tab** can reopen one of those pages while the saved window is still scheduled.

## Why does Snoozer briefly open a blank tab?

Opening a saved URL directly works well for an uninterrupted wake. Now say you already have an article open, and a snoozed window contains two more copies. If Chrome opens one and then stops Snoozer’s background worker, the address alone can’t tell Snoozer whether it already created that copy.

Snoozer gives each new tab a unique temporary address, records the tab ID Chrome assigns it, and opens the saved page in that same tab. If the worker stops between those steps, Snoozer can pick up where it left off. For a repeating window, it also saves which tabs have opened and advances the schedule once the occurrence is complete.

The tradeoff is an extra navigation per tab. One slow site can keep its wake pending while the other pages are already usable. A sign-in redirect counts as a successful wake when Chrome confirms it came from the saved page’s navigation. If Chrome restarts mid-restore, or a pending tab lands elsewhere and Snoozer can’t tell why, **Recovery** lets you review what opened before deciding whether to retry.

## Install from source

Use desktop Chrome 150 or later and Node.js 26 with npm. Download or clone the repository, then run these commands from its folder.

```sh
npm ci
npm run check
```

The first command installs the locked development tools. The second checks the TypeScript, runs the unit tests, and builds the extension into `dist/`. In `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**, and select that folder. Pin Snoozer to the toolbar for quick access.

To update an unpacked installation, build in the same location and click **Reload** on Snoozer’s extension card. To snooze local files, enable **Allow access to file URLs** in Snoozer’s Chrome extension details.

## Bring your existing snoozes

Open **Scheduled tabs → Import & backups** and preview your export. Snoozer recognizes its own backups and supported exports from Tab Snooze Continued, Delayo, Snooooze, and Snoozz Local. The preview shows which schedules it can recreate and which records need review. Imported jobs start paused. Check their wake times and repeat rules, then disable the old scheduler before activating them.

Some older formats omit window membership. If several imported tabs share a wake time and repeat rule, you can group them in the list. To have tabs actually wake together in one window, choose **Selected tabs → Wake selected tabs together in a new window** when snoozing them.

## Development

After building, run the browser tests in disposable Chromium profiles.

```sh
npx playwright install chromium
npm run test:browser
```

See the [known issues](docs/KNOWN_ISSUES.md), [test results](docs/TESTING.md), [feature coverage](docs/FEATURES.md), [architecture](docs/ARCHITECTURE.md), and [security review](SECURITY.md).

## License

Snoozer uses the [MIT License](LICENSE). The packaged extension uses native Chrome APIs and ships without third-party runtime libraries. Development tools retain their own licenses.
