# Security

## December 4, 2026 · Version 0.1.63

OpenAI Daybreak completed a repository-wide static security scan of commit `32e7aeb`. It reviewed permissions, browser operations, imports and backups, local storage, recovery, and the release build configuration. It reported one low-severity finding with high confidence.

**Full backup restores could exhaust memory (CWE-400, low).** Version 0.1.63 limited individual fields but allowed an arbitrarily large streamed backup. Version 0.1.64 caps complete backups at 32 MiB and checks their JSON structure and combined record count before replacing local data. These checks also apply when writing a complete backup. Oversized files from earlier versions exceed the new restore limit.

The December scan was offline. Generated bundles, installed dependencies, downloaded browsers, and prior test artifacts were outside its scope. It did not refresh dependency advisories.

## November 18, 2026 · Version 0.1.10

Snoozer received a full repository security scan with **OpenAI Daybreak Blue on November 18, 2026**. The scan reviewed the version 0.1.10 source and working tree and reported **one low-priority finding**.

### Finding and remediation

**Crafted legacy import can delay scheduled work (CWE-400, low).** Previewing a specially constructed Snooooze export repeatedly scanned and sorted a growing tab group, delaying commands in the background queue. Exploitation required the user to select or paste the file and explicitly preview it. The report identified temporary local availability impact, not code execution or persistent data loss.

Addressed in **0.1.11**: group positions use constant-time map lookups, each accepted group is sorted once, and adding a 5,001st member rejects the entire preview before further assembly. No partial window is imported. The same parser protects both preview and import; valid member order, source metadata, and duplicate-position quarantine are preserved.

Regression coverage exercises both legacy formats at the 5,000-member boundary, oversized inputs, duplicate positions, and queued reconciliation in an isolated browser profile. Verification details are in [TESTING.md](docs/TESTING.md).

## Scope and limits

The original scan was an offline static source review, not a live-profile penetration test or security certification. Generated bundles, installed dependencies, downloaded browsers, and test artifacts were excluded. Dependency advisories were not refreshed during that scan. The remediation received focused tests and a separate code review. The December scan covered the later 0.1.63 source.

Snoozer stores tab data locally and has no runtime account, analytics, or network service. Import files remain untrusted input. Passing scans and tests do not establish the absence of other vulnerabilities.
