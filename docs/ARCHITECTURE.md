# Snoozer architecture and implementation plan

Status: implemented development baseline; qualification results and limits are in TESTING.md. The initial specification is preserved in the first repository commit. Target: current stable desktop Chrome, Manifest V3, with a Chrome 150 minimum API floor. Local-first, no account, telemetry, remote code, or runtime network dependencies. Scope is snoozing, not general tab management.

## Product contract

- Snooze current tab, highlighted tabs, or entire eligible normal window. A window is one ordered job and always wakes into a new separate window, including one-member windows. Selected tabs may be stored as independent jobs or an explicit new-window bundle.
- Presets: later today, tonight, tomorrow, weekend, next week, next month, someday; editable defaults and arbitrary date/time. Someday is a deliberate future date, never an invisible indefinite queue.
- Hourly, daily, selected weekdays/weekly, multiple monthly dates, yearly, day-interval and browser-startup recurrence. Stable series IDs, named timezone (or explicit floating-local option), original civil time, month-end clamp, leap-day clamp, compatible DST disambiguation. One catch-up after downtime, then next future occurrence. Wake now preserves a future scheduled recurrence by default; an already-due occurrence is consumed once. Consume-next is also available explicitly. Paused series stay paused after early wake.
- Browse, search, filter, edit title/URL/template, reschedule, pause/resume recurrence, early wake, delete/undo, history and re-snooze. Batch actions apply to complete jobs. Pending and failed jobs remain visible.
- Preserve pinned tabs, native tab-group names/colors, window bounds and active member when supported. Chrome requires pinned tabs first; original Chrome order already follows that rule. Recovery must retain member identities even for duplicate URLs.
- Shortcut and context-menu capture, visual notifications and optional sound. No general bookmark, task-list, or tab-organizer features.
- Full export/import, rotating local backups, explicit recovery preview, lossless legacy migration, unknown-field quarantine. No automatic activation of imported overdue jobs.

Display grouping is an optional presentation preference shared by import previews and the scheduled list. Compatible individual tabs with exactly matching wake instants and repeat schedules can appear under one expandable count. Saved jobs, identities, import ledgers, recurrence, and restore destinations remain independent. Actual snoozed windows retain their own membership and separate-window behavior.

## Implementation and performance

Strict TypeScript compiled by esbuild to ESM; native DOM/CSS, no framework/router. Browser/storage I/O dominates. Rust/Wasm would add startup and bridge cost without a demonstrated workload benefit. Pure modules for recurrence, validation, migration, state machine. Native IndexedDB transactions store the authoritative versioned state, previous committed snapshot on every transaction, five spaced recovery snapshots, and corruption quarantine. A bounded recent history avoids unbounded growth. Local export is the independent recovery artifact.

Single background mutation queue; UI is a command client and never writes authoritative storage. Read requests may use the same queue for a consistent snapshot. A next-due alarm plus a periodic watchdog is reconstructed on activation; alarms are hints and never authority. Listener registration is synchronous. No per-tab polling timers or keepalive loops. Bounded job draining yields to subsequent alarms between batches. Native Temporal in Chrome handles timezone arithmetic. The polyfill is a development-only dependency for Node tests and type definitions; the build substitutes the native global and ships no third-party runtime library.

## Persisted records

Job: stable ID, revision, title, kind (tab/window), ordered members, next wake epoch ms, recurrence, status, timestamps, optional source provenance/window bounds, and current occurrence.
Member: stable ID, URL/title, pinned/active, original order, optional group metadata.
Occurrence: stable ID, scheduled instant, whether it consumes a scheduled occurrence, phase, session ID, destination ID, anchor marker, and per-member marker/browser ID/acknowledgement. Browser IDs are valid only in the corresponding browser session.
Root: schema version, revision, jobs, history, trash, settings, import/request ledgers, last schedule, pending marker cleanup and quarantined records. Cleanup survives independently of the visible history limit. Unknown import records are retained verbatim. Imports have deterministic batch IDs and record identities; intentional duplicates within a file remain distinct.

## Reliability invariants

1. Validate and commit capture intent before any original tab closes. Persist source identity and each closure result. Failure before commit closes nothing.
2. One queue controls capture, alarms, manual wake, edit, delete, import, and recovery. Capture, link and manual-wake requests support replay protection within a bounded durable ledger; one transaction saves all selected manual-wake claims, their original statuses, and their consumption decisions. A queued occurrence can start after a restart. Once destination creation has been requested, recovery requires evidence of its outcome. Concurrent automatic/manual triggers also share a completion guard.
3. Persist browser-operation intent before each create/navigate. Stage each destination at a namespaced blank URL carrying its recovery identity. Persist its Chrome tab ID before navigating to the saved URL. The ordinary-wake browser tests check that Chrome records the destination and omits the blank marker. Wait for the staged tab to finish its local load before issuing navigation. Observe each accepted request while dispatching the remaining window members. Journal progress through the single writer. A request still pending at the expected URL stays in progress across worker stops. Only the corresponding tabs trigger navigation checks, with the alarm as a fallback. An immediate eligible landing can be a redirect. A different address after the initial observation window needs review because the Tabs API cannot distinguish a late redirect from a user navigating elsewhere.
4. The first staged tab identifies the destination window and becomes its first restored page. Successful wakes create one tab per member and close zero tabs. Older journals with a separate extension-page anchor retain their original cleanup behavior.
5. A failed persistence acknowledgement halts processing. Reload durable state before any subsequent work. Completed browser effects must never be undone by resetting to an old due record.
6. On restart, reconcile marker identity and same-session IDs. Missing or ambiguous effects enter explicit recovery. Never infer identity from URL alone. Across browser sessions, old IDs are not trusted.
7. Advance recurrence and commit history atomically. Alarm/notification failures cannot reverse completion. Early wake does not end a series.
8. Corruption is preserved before repair. Never silently replace invalid primary state with an empty state. Previous snapshots are offered for explicit recovery because automatic rollback can resurrect completed occurrences.
9. No exactly-once claim across arbitrary crashes: browser effects and IndexedDB cannot participate in one transaction. Uncertain outcomes remain recoverable and require an explicit choice.
10. Restrict capture to HTTP(S) pages and local file URLs without a network host; excluded pages remain open with a count/reason. No host permissions or content scripts are added. Local file capture checks Chrome’s file-access setting before committing or closing sources; restoration checks again and retains the occurrence in Recovery if access is denied. Incognito capture is rejected. Import unsupported URLs into quarantine without losing their source record.

### Scheduled instants and civil time

A floating recurrence or one linked to a morning or evening default records the civil date, effective clock time and resolved zone of its generated next wake. Reconciliation and settings changes rebind that occurrence before deciding whether it is due. Explicit first instants stay fixed. On upgrade, a matching prior completion can identify an already generated deadline; ambiguous legacy deadlines keep their saved instant. In-flight restores retain their occurrence identity.

Browser-startup triggers use a generation persisted on Chrome’s profile startup event. Worker and extension session IDs serve separately to identify in-flight browser effects. Re-enabling or updating the extension during a browser session does not consume a startup snooze.

## Migration

Support native Snoozer exports first and adapters for Tab Snooze Continued, Snooooze V1/V2, Delayo arrays, and Snoozz records where their schemas can be identified safely. Source detection must never guess silently. The legacy bare array includes when/sleepStart in milliseconds, decimal recurrence hours, zero-based monthly days and yearly month/day indexes. Preserve first scheduled instant and raw record. Missing window identity, timezone, group, geometry or stable IDs are not invented. The Continued adapter receives individual tab records even for multi-tab captures: the source saves no window or batch ID. Matching wake times (or capture timestamps) are not sufficient to reconstruct window membership, so these records remain independent snoozes with their exact schedules preserved.

Dry-run shows accepted/quarantined records, recurring rules, conflicts and inactive jobs. Exact-file digest plus record index makes replay idempotent; canonical schedule/template comparison flags overlaps from changed exports. Additional copies require an explicit choice and are never automatically merged by URL. Preserve duplicates. Import transaction adds jobs paused; explicit activation enables due work. Full export contains quarantine/provenance, settings, and history. Separate native archive restoration replaces the state only after explicit review, retaining a previous snapshot and pausing actionable jobs. Do not store actual user exports in this repository.

## Implementation sequence and gates

1. Foundations: model/validation, IndexedDB current/previous/quarantine, command validation, recurrence with table-driven calendar tests, minimal MV3 build and CI.
2. Reliability vertical slice: save-before-close, marker restoration, ordered windows, recurrence finalization, recovery UI. Inject failures before and after every meaningful persistence/browser boundary.
3. Complete snooze UI: capture presets, selection/window scopes, custom recurrence/timezone, pending/history/recovery, edit/reschedule/pause/delete/undo, settings/shortcuts/notifications.
4. Migration and backups: adapters, dry-run and inactive import, deterministic ledger, full export, corruption restoration and manual reconciliation.
5. Browser qualification: isolated Chromium profile and packaged extension. Test real tab/window actions, worker stop/start, browser relaunch, duplicate alarm/manual overlap, multiple windows, invalid URLs, import/export, accessibility, themes and narrow popup.
6. Release: reproducible zip, pinned lockfile, strict typecheck/unit/browser gate, documented verification limits. Never install into a real browsing profile or activate migrated user schedules during automated tests.

## Acceptance matrix

- 60 simultaneous recurring jobs: one open each and 60 future schedules.
- Three independent 12-member windows: exactly three destinations, exact order, no extra markers, duplicates preserved.
- Failed initial save: zero closes. Interrupted capture: every member remains open, durably captured, or explicitly unresolved.
- Alarm/manual/startup overlap: no double occurrence. Replayed request ID: same result.
- Worker termination after window or member creation: reconcile marker without creating another destination/member.
- Navigation acknowledged but final save lost: observe same-session tab or mark uncertain, never blindly replay.
- Quota/rejected writes, rejected alarms, failed notifications: no silent data loss or automatic duplicate.
- Restart with changed browser IDs: no stale-ID deletion or navigation.
- DST gap/fold, month ends, leap days, timezone changes, end dates: explicit deterministic results.
- Identical import twice: no extra jobs; duplicate rows inside one file stay distinct; unknown data survives export.
- Malformed primary: quarantine and recovery, no empty reset. Invalid member does not erase unrelated jobs.
- Delete undo survives worker restart; history can re-snooze without altering existing recurrence.

## Reuse policy

Existing extensions are behavior references. Actual code reuse requires documented review for correctness, performance, efficiency, structure, tests and license. No source from the evaluated extensions was copied into this baseline. Synthetic fixtures only in source, commits and CI artifacts.
