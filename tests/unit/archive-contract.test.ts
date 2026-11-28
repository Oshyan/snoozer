import { expect, it } from 'vitest';
import { fitsArchive } from '../../src/core/archive';
import { parseImport, parseNativeRestore, planImport } from '../../src/core/migration';
import { emptyState } from '../../src/core/model';

const source = {
  url: 'https://example.com/reading',
  title: 'Monthly reading',
  when: 1000,
  sleepStart: 1,
  period: { type: 'monthly', hour: 9, day: 8 },
};
const file = JSON.stringify([source]);

it('binds consent to reviewed conflicts and interpreted recurrence clocks across worker instances', async () => {
  const state = emptyState();
  state.settings.timezone = 'UTC';
  const { jobs } = await parseImport(file, 'UTC');
  const job = jobs[0];
  state.jobs = [
    {
      ...job,
      id: 'old',
      recurrence: { frequency: 'monthly', days: [9], time: '09:00', timezone: 'UTC' },
    },
  ];
  const before = await planImport(file + ' ', state);
  expect(before.conflicts).toHaveLength(1);
  state.jobs.push({ ...job, id: 'another' });
  const extra = await planImport(file + ' ', state);
  expect(extra.conflicts).toHaveLength(1);
  expect(extra.planId).not.toBe(before.planId);
  state.jobs.reverse();
  state.settings.notifications = !state.settings.notifications;
  expect((await planImport(file + ' ', structuredClone(state))).planId).toBe(extra.planId);
  state.generation = 'new-dataset';
  expect((await planImport(file + ' ', state)).planId).not.toBe(extra.planId);
  delete state.generation;
  state.settings.timezone = 'Asia/Tokyo';
  expect((await planImport(file + ' ', state)).planId).not.toBe(extra.planId);
});

it('preserves legacy source journals at the native field depth boundary through pause, trash and history', async () => {
  const state = emptyState();
  const { jobs } = await parseImport(file, 'UTC');
  let opaque: unknown = 'original';
  for (let i = 0; i < 255; i++) opaque = { level: opaque };
  jobs[0].provenance = { prior: opaque, restoredJournal: { status: 'scheduled' } };
  state.jobs = jobs;
  const first = parseNativeRestore(JSON.stringify({ format: 'snoozer', version: 1, state }));
  const [job] = first.jobs.splice(0);
  first.trash.push({ job, expiresAt: Date.now() + 60_000 });
  first.history.push({ job: structuredClone(job), action: 'deleted', at: 2000, id: 'sample' });
  const again = parseNativeRestore(JSON.stringify({ format: 'snoozer', version: 1, state: first }));
  expect(again.trash[0].job.provenance).toEqual(jobs[0].provenance);
  expect(again.history[0].job).toEqual(again.trash[0].job);
  expect(again.trash[0].job.restoreJournals).toHaveLength(1);
});

it('applies the same UTF-8 byte budget to ASCII, multilingual and unpaired surrogate characters', () => {
  for (const text of ['ASCII', 'é', '東京', '😀', '\ud800', 'a😀b']) {
    const size = new Blob([text]).size;
    expect(fitsArchive(text, size)).toBe(true);
    expect(fitsArchive(text, size - 1)).toBe(false);
  }
});
