# Snoozer

A simple Chrome extension for snoozing tabs and windows, with repeat schedules, recovery, and imports from other snooze tools.

## Why I built this

I wanted a simple tab snoozer that did everything I needed, was well-maintained, and was built on good foundations. I tried several. None quite got there.

Some of the problems were pretty basic: a snoozed tab that never woke up, or an entire window restored as a pile of tabs in whatever window happened to be open. If I snooze a window, I want that window back. And if I put a tab out of sight until later, I need to trust that it will actually return.

So I built Snoozer. Individual tabs, whole windows, and repeat schedules, backed by unit and browser tests, recovery, and backups. Importing existing snoozes, including their repeat schedules, was a requirement from the start. Switching tools shouldn't mean rebuilding everything by hand.

## What it does

- Snooze a tab, a link, a selection of tabs, or a whole window. A snoozed window wakes in its own window, with tab order, pins, and groups preserved.
- Pick a wake time from the popup, repeat the last schedule, or create, name, and reorder your own shortcuts.
- Set a one-time date, a repeat rule in a chosen time zone, or a wake at browser startup. If Chrome was closed when a snooze came due, Snoozer checks it when Chrome returns.
- Find, edit, pause, or wake snoozes from **Scheduled tabs**. If a restore was interrupted and Snoozer can’t tell which tabs opened, **Recovery** lets you inspect what happened before retrying.

Snoozer stores its data in your Chrome profile. It has no account or telemetry. Its backup files include tab titles and URLs, so keep them somewhere private. See the [privacy policy](PRIVACY.md).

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

See the [test results and known limits](docs/TESTING.md), [feature coverage](docs/FEATURES.md), [architecture](docs/ARCHITECTURE.md), and [security review](SECURITY.md).

## License

Snoozer uses the [MIT License](LICENSE). The packaged extension uses native Chrome APIs and ships without third-party runtime libraries. Development tools retain their own licenses.
