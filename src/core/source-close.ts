import { matchesSource, isFileUrl, type Job } from './model';
import type { Browser } from '../platform/browser';

// This deadline controls when to show Recovery. Only Chrome can confirm closure.
export async function observeSourceClose(close: Promise<void>): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      close.then(
        () => undefined,
        (error: unknown) =>
          'Could not close an original tab: ' +
          (error instanceof Error ? error.message : String(error)),
      ),
      new Promise<string>((resolve) => {
        timer = setTimeout(
          () =>
            resolve(
              'Chrome has not confirmed closing the original tab. Check for a page asking whether to leave. You can keep it open and pause this snooze in Recovery.',
            ),
          2000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type Capture = NonNullable<Job['capture']>;
type Source = Capture['sources'][number];

export function sourceClaims(jobs: Job[], session: string) {
  const owners = new Map<number, string>();
  const conflicts = new Set<string>();
  for (const job of jobs) {
    if (job.capture?.session !== session) continue;
    for (const source of job.capture.sources) {
      if (source.closed) continue;
      const owner = owners.get(source.id);
      if (owner !== undefined) {
        conflicts.add(owner);
        conflicts.add(job.id);
      } else owners.set(source.id, job.id);
    }
  }
  return { owners, conflicts };
}

export async function inspectSource(
  browser: Browser,
  capture: Capture,
  source: Source,
  observing: boolean,
  explicitResume: boolean,
): Promise<'closed' | 'wait' | 'close' | { review: string }> {
  if (observing && !source.closeAttempt) return 'wait';
  if (capture.session !== (await browser.session()))
    return observing
      ? 'wait'
      : {
          review:
            'Capture was interrupted by a browser restart. Source tabs may still be open. Review before retrying.',
        };
  const tab = await browser.tab(source.id);
  if (!tab) return 'closed';
  if (observing) return 'wait';
  if (source.closeAttempt && !explicitResume)
    return {
      review:
        'The original tab is still open after an interrupted close. Check it before trying again.',
    };
  if (capture.windowId === undefined || !matchesSource(tab, capture.windowId, source.url))
    return {
      review:
        'A source tab changed or its original window could not be verified. It was left open.',
    };
  if (isFileUrl(source.url) && !(await browser.fileAccessAllowed()))
    return {
      review:
        'File URL access was disabled. The original local file tab was left open. Check the original tabs in Recovery before changing file access.',
    };
  return 'close';
}
