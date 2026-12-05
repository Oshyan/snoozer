# Snooze-specific feature coverage

Snoozer combines the snooze-specific capabilities observed in Snooooze, Delayo, Snoozz Local and Tab Snooze Continued. It is an independent implementation. No source code from those extensions was copied. General task lists, donation flows, analytics dashboards and broad tab management are outside scope.

| Capability                                       | Implementation                                                                                                                                                                                                  |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Individual, highlighted, window and link snoozes | Background capture with saved intent before closure; links schedule without opening or closing source pages. Selected tabs can be independent jobs or one window bundle.                                        |
| Separate ordered windows                         | One destination per occurrence, stable member order and duplicate URLs preserved. One-member windows remain separate.                                                                                           |
| Recurrence                                       | Hourly, daily, selected weekdays/weekly, multiple monthly dates, yearly, anchored day intervals, morning/evening-bound defaults and every-browser-startup.                                                      |
| Scheduling                                       | Later today, tonight, tomorrow, weekend, next week, next month, someday range, arbitrary date/time and next-browser-startup. Independent preset times, weekday/ordinal policies, repeat-last.                   |
| Calendar policy                                  | Named or floating timezone; spring gaps move forward, folds select earlier time, monthly/leap-day dates clamp. One catch-up after downtime. End dates and imported exact cutoff instants are enforced.          |
| Pending management                               | Search/filter, edit titles/URLs/templates, reschedule, pause/activate, early wake, consume-next, batch actions and durable delete/undo.                                                                         |
| History                                          | Bounded history and one-time re-snooze copies. Turning history off does not disable recovery cleanup.                                                                                                           |
| Window fidelity                                  | Pinned members, native group labels/colors/collapse, active member, position and dimensions. Chrome may adjust bounds to available display geometry.                                                            |
| Fast actions                                     | Popup shortcut, dashboard shortcut, configurable quick-snooze/repeat-last shortcuts and page/link/window context actions.                                                                                       |
| Feedback                                         | Local notifications batched per processed command, optional wake sound once per clock minute, configurable badge. Recovery attention takes precedence over ordinary badge counts.                               |
| Data portability                                 | Native full export/restore; additive paused imports from all four references; raw source metadata and unsupported records retained; exact replay is idempotent and changed-file overlap is reviewed explicitly. |
| Recovery                                         | Strict IndexedDB transactions; current, previous and spaced snapshots; capture/restore/cleanup journals; conservative cross-session reconciliation; raw corruption export.                                      |
| Privacy and efficiency                           | No runtime network service, account or analytics; native DOM/CSS, strict TypeScript and native Temporal; no third-party runtime JavaScript library.                                                             |
| Security review                                  | OpenAI Daybreak completed a repository-wide static security scan of 0.1.63 on December 4, 2026. See the [scope and findings](../SECURITY.md).                                                                   |

## Snoozing selected tabs together

Select multiple tabs in Chrome, open Snoozer, choose **Selected tabs**, and enable **Wake selected tabs together in a new window** before choosing a time. This saves one bundle, shown as a **Window** entry even when **Group matching schedules** is off. It restores those tabs together in a separate window. **Auto-grouped** entries only combine independent snoozes in the display; their saved records and wake destinations remain separate.

## Deliberate boundaries

- Capture supports stable HTTP(S) pages and local file URLs. Network file shares are excluded. No host permissions or content scripts are added. Local files require Chrome’s “Allow access to file URLs” setting for Snoozer; denied access leaves capture sources open or retains saved jobs in Recovery. Local files must remain at their saved path; restoring a tab does not verify that the file still exists. Private, internal, unsupported and actively navigating pages remain open. Unsupported import records are retained for review.
- The extension cannot wake pages while Chrome is closed. Startup reconciliation handles missed schedules when Chrome returns.
- Unknown legacy window membership, timezone, browser groups or source IDs cannot be reconstructed. Imports do not infer original window membership from equal timestamps or URLs. An optional display preference groups independent tabs with matching wake times and repeat schedules into expandable list entries, without changing their saved records or wake destinations.
- Future recurrence follows Snoozer's disclosed calendar policy, which may differ from accidental date-overflow behavior in source extensions. The first exported wake instant is retained.
- Request replay protection is bounded by the retained request ledger. Recovery records are not discarded simply to satisfy the visible history limit.
- Neither browser APIs nor IndexedDB offer a transaction covering both storage and tab creation. The product preserves ambiguity for explicit review instead of claiming unconditional exactly-once restoration.

## Dependency assessment

The packaged extension contains no third-party runtime dependencies. The production dependency audit reports no advisories. The current development toolchain reports a high-severity picomatch regular-expression denial-of-service advisory through Vitest/Vite tooling. It is not bundled into the extension. The registry's current picomatch release remains in the advisory range; no forced downgrade or unverified replacement was applied. Reassess the advisory when updating the toolchain. Tests run without a listening development server.
