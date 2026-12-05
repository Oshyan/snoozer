# Snoozer privacy policy

Snoozer saves the information it needs to reopen tabs and windows when you ask. It keeps this information in the Chrome profile where you use the extension. Snoozer sends no telemetry. The developer collects no usage statistics, browsing activity, or snooze data. Snoozer has no account, analytics, advertising, or developer-operated server.

## What Snoozer reads and saves

When you open the popup, Snoozer reads tab information to show which page or selection you are scheduling. When you snooze a tab, link, or window, it saves the page address and title, the wake time, and any repeat rule and time zone. For windows and tab bundles it can also save tab order, pins, the active tab, group names and colors, and window size and position. If you enable Chrome’s file URL access, a saved address can include a local file path.

During a wake, Snoozer observes top-level navigation in the tabs it is restoring to recognize redirects, including sign-in pages. These observations are temporary and stay on your device.

Snoozer checks open tabs during recovery so it can recognize pages it has already reopened. It keeps temporary browser identifiers, local recovery records, settings, and a history of completed wakes according to your settings. It does not read page bodies, form entries, passwords, or Chrome’s browsing-history database.

## Where the information goes

Schedules and recovery snapshots are stored in the extension’s local database. A temporary identifier in Chrome’s session storage helps distinguish a browser restart from a background worker restart. When you choose a schedule from the context menu, the chooser reads the selected tab and window IDs from session storage and clears that entry. Snoozer does not sync these records across devices. When a web tab wakes, Chrome visits the saved address and the destination website receives the usual browser request.

Imports are processed on your device. Snoozer can retain original records from a file you import, including fields it could not interpret. An export writes a readable JSON file to the location you choose. It can contain page addresses, titles, schedules, history, settings, and imported records. Anyone with access to that file can read it.

## Your controls

Open **Scheduled tabs** to review, edit, or delete snoozes. **Settings** lets you adjust wake-history retention. Deleted or older records can remain in undo history or local recovery snapshots. Removing Snoozer from the profile removes its extension storage. Separately saved exports remain wherever you saved them and can be deleted there.

## Verify this in the source

The [source for version 0.1.63](https://github.com/Oshyan/snoozer/tree/32e7aeb0831674b6e59f5389e943f93206837188) includes the extension’s permissions in `scripts/build.mjs`, the navigation observer in `src/platform/wake-navigation.ts`, and local database writes in `src/platform/store.ts`. Anyone can check these paths once the repository is public.
