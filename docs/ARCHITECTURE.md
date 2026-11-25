# Snoozer architecture and implementation plan

Status: implemented development baseline; qualification results and limits are in TESTING.md. The initial specification is preserved in the first repository commit. Target: current stable desktop Chrome, Manifest V3, with a Chrome 150 minimum API floor. Local-first, no account, telemetry, remote code, or runtime network dependencies. Scope is snoozing, not general tab management.

## Product contract

- Snooze current tab, highlighted tabs, or entire eligible normal window. A window is one ordered job and always wakes into a new separate window, including one-member windows. Selected tabs may be stored as independent jobs or an explicit new-window bundle.
- Presets: later today, tonight, tomorrow, weekend, next week, next month, someday; editable defaults and arbitrary date/time. Someday is a deliberate future date, never an invisible indefinite queue.
- Hourly, daily, selected weekdays/weekly, multiple monthly dates, yearly, day-interval and browser-startup recurrence. Stable series IDs, named timezone (or explicit floating-local option), original civil time, month-end clamp, leap-day clamp, compatible DST disambiguation. One catch-up after downtime, then next future occurrence. Wake now preserves a future scheduled recurrence by default; an already-due occurrence is consumed once. Consume-next is also available explicitly. Paused series stay paused after early wake.
- Browse, search, filter, edit title/URL/template, reschedule, pause/resume recurrence, early wake, delete/undo, history and re-snooze. Batch actions apply to complete jobs. Pending and failed jobs remain visible.
- Preserve pinned tabs, native tab-group names/colors, window bounds and active member when supported. Chrome requires pinned tabs first; original Chrome order already follows that rule. An individual tab rejoins its surviving group when the capture session, destination window and native group ID match. Its current group settings take precedence. If the original group disappears, independent snoozes from it share a replacement identified by the original capture identity and the live Chrome group in their destination window. Older records with only a numeric group ID recreate their saved layout. Recovery must retain member identities even for duplicate URLs.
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

1. Validate and commit capture intent before any original tab closes. Bind chooser commands to the displayed tab, window and committed URL. Persist the source window, session and each closure result. A pending navigation, moved source or unverified legacy window leaves the open tab available for recovery. Failure before commit closes nothing.
2. A single writer commits state transitions. A live source tab belongs to one unfinished capture per browser session. The writer records each close attempt before asking Chrome and releases the queue while the reply is pending. The reply can advance only its own attempt in the same dataset. A late closure can be observed through the tab removal event or watchdog. Reconciliation can finish a fully acknowledged capture after a browser restart. Capture, link, history rescheduling and manual-wake requests support replay protection within a bounded durable ledger; one transaction saves all selected manual-wake claims, their original statuses, and their consumption decisions. A queued occurrence can start after a restart. Once destination creation has been requested, recovery requires evidence of its outcome. Concurrent automatic/manual triggers also share a completion guard.
3. Persist browser-operation intent before each create/navigate. Stage each destination at a namespaced blank URL carrying its recovery identity. Persist its Chrome tab ID before navigating to the saved URL. The ordinary-wake browser tests check that Chrome records the destination and omits the blank marker. Wait for the staged tab to finish its local load before issuing navigation. Observe each accepted request while dispatching the remaining window members. Journal progress through the single writer. A request still pending at the expected URL stays in progress across worker stops. Only the corresponding tabs trigger navigation checks, with the alarm as a fallback. An immediate eligible landing can be a redirect. A different address after the initial observation window needs review because the Tabs API cannot distinguish a late redirect from a user navigating elsewhere.
4. The creation reply or corroborating Chrome creation event identifies the original tab and window in the current browser session. Adopting an interrupted creation requires a matching placeholder and these original IDs. While a sibling is in Recovery, Snoozer continues to record exact destination URLs observed on the original tabs in the same window and browser session. New evidence invalidates any open recovery confirmation. Recording it never opens a tab. Once each member has its own tab ID, a delivered sibling can close without blocking the rest. Successful wakes create one tab per member and close zero tabs. Older extension-page anchors are eligible for cleanup when their original tab and window can be identified.
5. A failed persistence acknowledgement halts processing. Reload durable state before any subsequent work. Completed browser effects must never be undone by resetting to an old due record.
6. On restart, reconcile marker identity and same-session IDs. Missing or ambiguous effects enter explicit recovery. Check the expected window and address again at the Chrome close or navigation call. Chrome has no atomic check-and-act API. Marker cleanup requires the original same-session tab and window IDs. Historical marker-only cleanup records expire without changing any tab. Never infer recovery identity from a website URL alone. Across browser sessions, old IDs are not trusted.
7. Advance recurrence and commit history atomically. Once the journal commits, return the outcome of the command, including its captured IDs. Alarm repair and placeholder cleanup run afterward and can add a retry warning. Badge updates are independent of dashboard change notifications. Early wake does not end a series.
8. Corruption is preserved before repair. Never silently replace invalid primary state with an empty state. A temporary read failure offers a retry. Replacement checks the reviewed generation and revision in the writing transaction. The emergency download streams the raw primary and snapshots from a single read transaction. Previous snapshots are offered for explicit recovery because automatic rollback can resurrect completed occurrences.
9. No exactly-once claim across arbitrary crashes: browser effects and IndexedDB cannot participate in one transaction. Uncertain outcomes remain recoverable and require an explicit choice.
10. Restrict capture to HTTP(S) pages and local file URLs without a network host; excluded pages remain open with a count/reason. No host permissions or content scripts are added. Local file capture checks Chrome’s file-access setting before committing or closing sources; restoration checks again and retains the occurrence in Recovery if access is denied. Incognito capture is rejected. Import unsupported URLs into quarantine without losing their source record.

### Commands issued from an open view

Each form owns its unfinished edits for the lifetime of its document. An unrelated user action asks before discarding edited forms in any open Snoozer window. Keeping the edits cancels the action. Closing the editor drops its input. Background wakes run independently and the worker still validates commands against the saved data a user reviewed.

A dashboard control carries the dataset generation and the versions of the jobs it displayed. A review of a recovery attempt also identifies the occurrence or capture decision. Full replacement compares the entire dataset revision and assigns a new local generation. Restoring a backup with familiar IDs and revisions therefore invalidates old controls. Unrelated job changes leave targeted edits usable. The wake command recognizes a prior receipt or a verified overlap with the same occurrence. Opening an old confirmation later cannot consume another wake.

A persistent chooser binds the displayed page and schedule and accepts one capture. For selected tabs it snapshots the highlighted tab IDs and addresses on submission. The worker validates the whole submitted selection against the original window before saving a capture. Whole window binds to the window ID. It includes eligible tabs present when the worker reads the window, including arrivals since the click. After that read, the saved member list is fixed. A startup shortcut stays usable as the clock advances because its wake trigger is a browser startup.

A restore member whose blank placeholder is still loading stays in the journal. Its siblings may navigate while it waits. Chrome events and the watchdog resume the pending member by its own identity, even if the user has since closed a delivered sibling. A persistently unready placeholder enters Recovery with its original identity. Once Chrome accepts the destinations, Snoozer applies pins in saved order so faster members cannot reorder the window.

Deleting a snooze from Recovery retires the interrupted attempt and moves its schedule to Trash in one write. Undo restores it paused. Completed pages and uncertain navigations stay open. Ordinary bulk controls operate only on scheduled or paused jobs.

### Scheduled instants and civil time

A floating recurrence or one linked to a morning or evening default records the civil date, effective clock time and resolved zone of its generated next wake. Reconciliation and settings changes rebind that occurrence before deciding whether it is due. Explicit first instants stay fixed. End-date edits preserve eligible generated wakes. Activation and automatic delivery enforce the saved cutoff. A saved nominal date can qualify a wake across a midnight clock change only when it resolves to the saved instant. A stored named-zone deadline can reflect older clock rules. Reading a dataset preserves plausible historical records. Before arming a generated wake, reconcile its civil time with the current rules. Extending eligibility across a civil-date cutoff requires proof that the current schedule actually generates that instant. On upgrade, a matching prior completion can identify an already generated deadline; ambiguous legacy deadlines keep their saved instant. In-flight restores retain their occurrence identity. When a floating hourly occurrence is consumed, its next deadline carries the lower time bound used to generate it, including across zone changes and with History disabled. Calendar recurrences advance from the consumed local date in the applicable zone.

Browser-startup triggers use a generation persisted on Chrome’s profile startup event. Worker and extension session IDs serve separately to identify in-flight browser effects. Re-enabling or updating the extension during a browser session does not consume a startup snooze.

## Migration

Support native Snoozer exports first and adapters for Tab Snooze Continued, Snooooze V1/V2, Delayo arrays, and Snoozz records where their schemas can be identified safely. Source detection must never guess silently. The legacy bare array includes when/sleepStart in milliseconds, decimal recurrence hours, zero-based monthly days and yearly month/day indexes. Preserve first scheduled instant and raw record. Missing window identity, timezone, group, geometry or stable IDs are not invented. The Continued adapter receives individual tab records even for multi-tab captures: the source saves no window or batch ID. Matching wake times (or capture timestamps) are not sufficient to reconstruct window membership, so these records remain independent snoozes with their exact schedules preserved.

Dry-run shows accepted/quarantined records, recurring rules, conflicts and inactive jobs. Exact-file digest plus record index makes replay idempotent; canonical schedule/template comparison flags overlaps from changed exports. Additional copies require an explicit choice and are never automatically merged by URL. Preserve duplicates. Import transaction adds jobs paused; explicit activation enables due work. Full export contains quarantine/provenance, settings, and history. Separate native archive restoration replaces the state only after explicit review, retaining a previous snapshot and pausing actionable jobs. Do not store actual user exports in this repository.

The import approval identifies the interpreted repeat clocks and the exact matching records. The preview displays the clocks returned by that plan. The worker recomputes the plan before applying it. The grouping preference is written only when the user changes it, with the reviewed value checked before writing. A change that affects the approval requires another preview. Editing, grouping, and import matching share the recurrence comparison.

Complete dashboard exports use version 1 JSON. The worker sends one bounded part at a time from a single snapshot. Newlines mark the records, so the file picker can restore large backups without assembling their entire text. Earlier unframed exports remain readable up to 500 MiB. A single escaped JSON value in a streamed backup can occupy up to 500 MiB of UTF-8. Interrupted restore journals are stored separately from original source metadata. The worker validates the complete file before replacing data. Restore needs enough memory and IndexedDB space for the validated state and its recovery snapshot.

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
