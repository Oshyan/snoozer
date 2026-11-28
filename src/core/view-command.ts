import type { Command, Job, ReviewedView, State } from './model';

// Missing generation denotes the original dataset, including stores created before this field.
// null is reserved for a recovery screen that could not load a readable primary at all.
export function datasetGeneration(state?: Pick<State, 'generation'>): string | null {
  return state ? (state.generation ?? '') : null;
}

export function snapshotToken(entry: {
  at: number;
  state: Pick<State, 'generation' | 'revision'>;
}): string {
  return JSON.stringify([entry.at, entry.state.revision, datasetGeneration(entry.state)]);
}

export function jobVersion(job: Pick<Job, 'revision' | 'status' | 'occurrence'>): string {
  return JSON.stringify([job.revision, job.status, job.occurrence?.id]);
}

export function recoveryVersion(job: Job): string {
  return JSON.stringify([
    jobVersion(job),
    job.capture?.sources.map((source) =>
      source.closed ? 'closed' : (source.closeAttempt ?? 'open'),
    ),
    job.occurrence?.progress.map((member) => member.phase),
  ]);
}

function subjects(command: Command): readonly string[] {
  switch (command.type) {
    case 'wake':
    case 'activate':
    case 'pause':
    case 'delete':
    case 'undo':
      return command.ids;
    case 'edit':
    case 'open-recovery-page':
    case 'recover':
      return [command.id];
    default:
      return [];
  }
}

function replacesDataset(command: Command): boolean {
  return (
    command.type === 'restore-archive' ||
    command.type === 'restore-archive-file' ||
    command.type === 'restore-backup'
  );
}

export function reviewedView(state: State | undefined, command: Command): ReviewedView {
  const generation = datasetGeneration(state);
  if (state && replacesDataset(command)) return { generation, revision: state.revision };
  const ids = subjects(command);
  if (!ids.length || !state) return { generation };
  const jobs = command.type === 'undo' ? state.trash.map((entry) => entry.job) : state.jobs;
  const selected = new Set(ids);
  return {
    generation,
    jobs: jobs
      .filter((job) => selected.has(job.id))
      .map((job) => [
        job.id,
        command.type === 'recover' || command.type === 'open-recovery-page'
          ? recoveryVersion(job)
          : jobVersion(job),
      ]),
  };
}

export class StaleViewError extends Error {}

export function assertReviewedView(
  state: State | undefined,
  command: Command,
  overlappingWakes?: ReadonlyMap<string, string>,
): void {
  const reviewed = command.reviewed;
  if (!reviewed) return;
  if (reviewed.generation !== datasetGeneration(state))
    throw new StaleViewError(
      'The saved data was replaced. Reopen this view and review this action again.',
    );
  if (state && replacesDataset(command) && reviewed.revision !== state.revision)
    throw new StaleViewError(
      'Your saved data changed. Reopen the backup view and review it before replacing everything.',
    );
  const ids = subjects(command);
  if (!ids.length) return;
  const current = new Map(reviewedView(state, command).jobs);
  const expected = new Map(reviewed.jobs);
  if (
    expected.size !== ids.length ||
    ids.some((id) => {
      const version = expected.get(id);
      return (
        version === undefined ||
        (current.get(id) !== version && overlappingWakes?.get(id) !== version)
      );
    })
  )
    throw new StaleViewError(
      command.type === 'edit'
        ? 'This snooze changed while you were editing it. Cancel and reopen Edit to review the current schedule.'
        : command.type === 'recover' || (command.type === 'wake' && command.consume)
          ? 'The displayed occurrence has changed. Reopen the editor to review the current occurrence.'
          : 'Your selection changed. Refresh and review the snoozes before trying again.',
    );
}
