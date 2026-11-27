# Known issues

## Importing from Snoozz

- **Private reminders.** Snoozer runs only in regular Chrome windows. Original Snoozz can export reminders marked private. Snoozer 0.1.47 imports them paused, but activating one or choosing **Wake now** opens the page in a regular window, where it can enter browsing history. To keep a page private, exclude its reminder from the file before importing.
- **Every browser startup.** Snoozz Local can export a recurring startup reminder with a placeholder date that Snoozer 0.1.47 cannot read. The preview sets the record aside for review. Recreate the reminder using Snoozer’s **Every browser startup** trigger. One-time startup reminders from the same export import normally.

## Previously documented limitations

| When it happens                                                                            | Effect                                                                                                                  | Workaround                                                                                |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A Snooooze V1 export groups tabs under timestamp keys and a tab is rejected during import. | Quarantine retains the rejected row and reason. Its enclosing timestamp can be absent from a subsequent Snoozer export. | Keep the original export to recover the date of a rejected tab.                           |
| A native backup includes a fractional “Later today” delay such as 0.5 hours.               | The Settings form can block saving unrelated changes because it requires whole hours.                                   | Set the field to a whole hour before saving. Use a custom shortcut for a 30-minute delay. |
