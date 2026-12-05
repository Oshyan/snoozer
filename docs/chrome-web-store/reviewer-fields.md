# Developer Dashboard fields

## Single purpose

Save tabs or windows you choose and reopen them at a one-time or recurring wake time, preserving the information needed to restore them.

## Permission justifications

**storage**. Store the startup grace deadline and Chrome group identifiers in session storage. Store the last wake-sound minute locally to avoid replaying the chime for simultaneous wakes. Keep a random identifier in Chrome’s session storage so recovery can tell a worker restart from a new browser session before reusing tab or window IDs. The context-menu chooser briefly uses session storage to identify the selected tab and window. While tabs are being restored, session storage holds their browser IDs, their original requested addresses and whether Chrome confirmed those requests. This allows a redirect to finish across a service worker restart. Saved snoozes are held in IndexedDB.

**tabs**. Read the titles and addresses of the tabs you select, including the members of a selected window. During an interrupted wake, inspect open tabs for Snoozer’s own restore markers so the extension can identify work already completed.

**webNavigation**. Confirm that Chrome committed the saved page or followed its redirect in the specific tab Snoozer is waking. This lets sign-in redirects complete while keeping an unrelated navigation available for review.

**alarms**. Schedule the next wake and periodically check for due or interrupted snoozes when the background worker resumes.

**notifications**. When notifications are enabled, announce completed wakes and link directly to Recovery the first time an interrupted snooze needs attention. A failed shortcut or context-menu capture can also display an error notification.

**contextMenus**. Add snooze commands to Chrome’s page, tab, and link menus so you can schedule a tab, link, or window where you are working.

**tabGroups**. Read a snoozed group’s name, color, and collapsed state, then reapply those properties when rebuilding the group in the restored window.

**offscreen**. Create an offscreen audio document to play a short, locally generated chime when tabs wake and the user has enabled sound.

**Host permissions.** None requested. Snoozer has no host permissions or content scripts. Local-file snoozes use Chrome’s user-controlled file-access setting.

## Remote code

No. All executable code is packaged with the extension. Imported JSON is parsed as data. The wake chime is generated on the device.

## Data usage

Disclose Web history for saved URLs, page titles, and wake history, and Website content for the page titles used as labels. The extension reads tab metadata and does not scrape page bodies. Imported files may contain extra fields retained locally for recovery. Snoozer has no analytics, advertising, external data recipients, or account system. Opening a saved web address makes an ordinary browser request to that destination.

The proposed publisher declarations cover these practices. Snooze data is used only for scheduling, restoration, import, and recovery. It is not sold, transferred to data brokers, used for advertising, or used to determine creditworthiness or lending eligibility. Review the dashboard declarations before attesting.

## Reviewer test instructions

No sign-in or test account is needed. Open the popup and hover or keyboard-focus Next week. Verify that the mini-calendar highlights the date on the shortcut. Click a future day and check the prefilled wake date, then close the popup to discard the draft. In a separate Chrome window, open two example pages, pin one, and choose Whole window in Snoozer. Pick Tomorrow. Open Scheduled tabs, find the Window entry, and choose Wake now. Check that the two pages reopen in a separate window in their saved order with the first tab pinned. To inspect recurrence, open Custom date or recurring snooze, enable Repeat this snooze, and choose selected weekdays. Scheduled wakes open in the background by default. Turn that option off in Settings to bring returning pages forward. After a full browser restart, automatic wakes wait two minutes while Chrome restores its own session. Wake now works immediately.

## Privacy policy URL

[Public Snoozer privacy policy](https://gist.github.com/Oshyan/e85146049bd819a6813fe41916abdde2).
