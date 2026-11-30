import { expect, it } from 'vitest';
import { serveCommand } from '../../src/platform/command-port';
import type { Command } from '../../src/core/model';

it('returns the full response in acknowledged parts without splitting a Unicode character', async () => {
  const parts: string[] = [];
  let done = false;
  let receive!: (message: Command | 'next') => Promise<void>;
  const port = {
    onDisconnect: { addListener: () => {} },
    onMessage: {
      addListener: (handler: typeof receive) => {
        receive = handler;
      },
    },
    postMessage: ({ text, done: finished }: { text: string; done: boolean }) => {
      // Model Chrome passing a JS string through a UTF-8 encoding boundary.
      parts.push(new TextDecoder().decode(new TextEncoder().encode(text)));
      done = finished;
    },
  };
  const prefix = '{"ok":true,"data":"';
  const data = 'x'.repeat(1024 * 1024 - prefix.length - 1) + '🌙';
  serveCommand(port as unknown as chrome.runtime.Port, async () => ({ ok: true, data }));
  await receive({ type: 'export' });
  expect(done).toBe(false);
  expect(parts).toHaveLength(1);
  await receive('next');
  expect(done).toBe(true);
  expect(JSON.parse(parts.join('')).data === data).toBe(true);
});

it('keeps original evidence in exports while projecting jobs, trash and history for the dashboard', async () => {
  const { emptyState } = await import('../../src/core/model');
  const state = emptyState();
  const job = {
    id: 'example',
    revision: 0,
    title: '2 snoozed tabs',
    kind: 'window' as const,
    members: [
      { id: 'one', title: '', url: 'https://example.com/notes', pinned: false, active: false },
      {
        id: 'two',
        title: 'Reading list',
        url: 'https://example.com/list',
        pinned: false,
        active: true,
      },
    ],
    status: 'paused' as const,
    wakeAt: 1,
    createdAt: 1,
    updatedAt: 1,
    provenance: { original: 'synthetic saved metadata' },
    restoreJournals: [{ status: 'scheduled' }],
  };
  state.jobs = [job];
  state.trash = [{ job, expiresAt: 2 }];
  state.history = [{ job, id: 'entry', action: 'deleted', at: 1 }];
  state.quarantine = [{ reason: 'Example', source: 'Example', raw: job.provenance }];
  const exchange = async (command: Command) => {
    let receive!: (message: Command) => Promise<void>;
    let text = '';
    serveCommand(
      {
        onDisconnect: { addListener: () => {} },
        onMessage: {
          addListener: (handler: typeof receive) => {
            receive = handler;
          },
        },
        postMessage: (part: { text: string }) => {
          text += part.text;
        },
      } as unknown as chrome.runtime.Port,
      async () => (command.type === 'export' ? { ok: true, data: { state } } : { ok: true, state }),
    );
    await receive(command);
    return JSON.parse(text);
  };
  const view = (await exchange({ type: 'state' })).state;
  for (const row of [view.jobs[0], view.trash[0].job, view.history[0].job]) {
    expect(row.id).toBe(job.id);
    expect(row.title).toBe('Reading list · example.com/notes');
    expect(row).not.toHaveProperty('provenance');
    expect(row).not.toHaveProperty('restoreJournals');
  }
  expect(view.quarantine[0].raw).toBeNull();
  expect((await exchange({ type: 'export' })).data.state).toEqual(state);
  expect(job.title).toBe('2 snoozed tabs');
  job.title = 'My reading window';
  expect((await exchange({ type: 'state' })).state.jobs[0].title).toBe(job.title);
  expect(state.jobs[0].provenance).toEqual({ original: 'synthetic saved metadata' });
});
