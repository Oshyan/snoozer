# Known issues

These behaviors were reproduced during the 0.1.38 review and deferred for 0.1.39.

| When it happens                                                                            | Effect                                                                                                                  | Workaround                                                                                |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A Snooooze V1 export groups tabs under timestamp keys and a tab is rejected during import. | Quarantine retains the rejected row and reason. Its enclosing timestamp can be absent from a subsequent Snoozer export. | Keep the original export to recover the date of a rejected tab.                           |
| A native backup includes a fractional “Later today” delay such as 0.5 hours.               | The Settings form can block saving unrelated changes because it requires whole hours.                                   | Set the field to a whole hour before saving. Use a custom shortcut for a 30-minute delay. |
