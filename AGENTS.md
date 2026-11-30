# Snoozer engineering

For a bug fix, identify the decision or operation that can enforce the intended behavior. Trace other paths to that point, including manual actions, retries and restoration from saved data where relevant. Test an alternate entry point and a case that should still succeed. Keep the change local when the cause is local.

When multiple workflows decide the same fact, trace every consumer, including read-only observers and resumed operations. Give the decision one owner. Test the same positive case and counterexample through the relevant entry points. For automatic wake delivery, normal wake, worker restart and Recovery use the shared browser verifier.

Use `src/platform/page-access.ts` for browser operations on saved addresses. Check current permission at the effect even when an earlier schedule check succeeded.

Read docs/ARCHITECTURE.md before changing persistence or browser effects. Runtime is deterministic and local-first. Single background writer. No personal data in tracked files, commits, fixtures or logs. Use invented example.com URLs. No existing extension code may be reused without explicit quality/license review. No UI-only writes to authoritative state. Unit tests cannot certify browser behavior. Bump package version before a build following changes; build derives manifest version from package. Use npm run check and npm run test:browser. Keep verified and unverified claims distinct. Browser tests use disposable profiles only.
