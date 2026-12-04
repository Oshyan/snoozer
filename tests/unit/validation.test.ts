import { describe, it, expect } from 'vitest';
import { validateState, validateJob, validateSettings } from '../../src/core/validation';
import { emptyState } from '../../src/core/model';
import type { Job } from '../../src/core/model';
const job = (): Job => ({
  id: 'job',
  revision: 0,
  title: 'Example',
  kind: 'tab',
  members: [
    { id: 'm', url: 'https://example.com/a', title: 'Example', pinned: false, active: false },
  ],
  wakeAt: 10,
  createdAt: 1,
  updatedAt: 1,
  status: 'scheduled',
});
describe('persisted state validation', () => {
  it('accepts a complete state and a zero epoch timestamp', () => {
    const s = emptyState();
    s.jobs = [{ ...job(), wakeAt: 0 }];
    expect(() => validateState(s)).not.toThrow();
  });
  it.each([null, [], { schema: 2 }, { ...emptyState(), jobs: [null] }])(
    'rejects malformed roots %j',
    (value) => expect(() => validateState(value)).toThrow(),
  );
  it('rejects duplicate jobs and member IDs', () => {
    const s = emptyState();
    s.jobs = [job(), job()];
    expect(() => validateState(s)).toThrow('Duplicate');
    const j = job();
    j.kind = 'window';
    j.members.push({ ...j.members[0] });
    expect(() => validateJob(j)).toThrow('Duplicate');
  });
  it.each([
    { wakeAt: Infinity },
    { wakeAt: NaN },
    { wakeAt: -1 },
    { members: [] },
    {
      members: [
        {
          id: 'x',
          url: 'file://server.example/share/example.html',
          title: 'Example',
          active: true,
          pinned: false,
        },
      ],
    },
    { status: 'capturing' },
  ])('rejects invalid jobs %j', (patch) =>
    expect(() => validateJob({ ...job(), ...patch })).toThrow(),
  );
  it('rejects tab jobs containing multiple members', () => {
    const j = job();
    j.members.push({ ...j.members[0], id: 'other' });
    expect(() => validateJob(j)).toThrow();
  });
  it('rejects invalid nested recurrence and groups', () => {
    expect(() =>
      validateJob({
        ...job(),
        recurrence: { frequency: 'weekly', time: '09:00', timezone: 'UTC', weekdays: [8] },
      }),
    ).toThrow();
    const j = job();
    (j.members[0] as unknown as { group: unknown }).group = {
      id: 'g',
      title: 'Group',
      color: 'dangerous',
      collapsed: false,
    };
    expect(() => validateJob(j)).toThrow();
  });
  it('rejects duplicate capture IDs and mismatched member counts', () => {
    const j = job();
    j.capture = { session: 's', sources: [] };
    expect(() => validateJob(j)).toThrow();
  });
  it('rejects progress referencing another member or navigable marker schemes', () => {
    const j = job();
    j.status = 'restoring';
    j.occurrence = {
      id: 'o',
      scheduledAt: 10,
      consume: true,
      session: 's',
      phase: 'opening',
      anchor: 'chrome-extension://example/marker.html#o:anchor',
      progress: [
        {
          memberId: 'other',
          phase: 'pending',
          marker: 'chrome-extension://example/marker.html#o:m',
        },
      ],
    };
    expect(() => validateJob(j)).toThrow('progress');
    j.occurrence.progress[0].memberId = 'm';
    expect(() => validateJob(j)).not.toThrow();
    j.occurrence.anchor = 'https://example.com/marker.html#o';
    expect(() => validateJob(j)).toThrow('journal');
  });
  it('requires browser identity for acknowledged member creation', () => {
    const j = job();
    j.occurrence = {
      id: 'o',
      scheduledAt: 10,
      consume: true,
      session: 's',
      phase: 'restoring',
      anchor: 'chrome-extension://example/marker.html#o:anchor',
      progress: [
        { memberId: 'm', phase: 'done', marker: 'chrome-extension://example/marker.html#o:m' },
      ],
    };
    expect(() => validateJob(j)).toThrow('identity');
  });
  it('rejects prototype mutation request keys', () => {
    const s = emptyState();
    s.requests = JSON.parse('{"__proto__":["x"]}');
    expect(() => validateState(s)).toThrow('ledger');
    expect(({} as { x?: unknown }).x).toBeUndefined();
  });
  it('checks history and trash just as strictly as active jobs', () => {
    const s = emptyState();
    s.history = [{ id: 'h', at: 2, action: 'woke', job: { ...job(), wakeAt: NaN } }];
    expect(() => validateState(s)).toThrow();
  });
  it('accepts old settings without grouping and rejects malformed grouping preferences', () => {
    const settings = emptyState().settings;
    expect(settings.groupMatchingSchedules).toBe(false);
    delete settings.groupMatchingSchedules;
    expect(() => validateSettings(settings)).not.toThrow();
    expect(settings.groupMatchingSchedules).toBeUndefined();
    expect(() => validateSettings({ ...settings, groupMatchingSchedules: true })).not.toThrow();
    expect(() => validateSettings({ ...settings, groupMatchingSchedules: 'true' })).toThrow();
  });
  it('rejects invalid settings rather than silently defaulting', () => {
    expect(() =>
      validateSettings({ ...emptyState().settings, wakeInBackground: 'false' }),
    ).toThrow();
    expect(() => validateSettings({ ...emptyState().settings, somedayDays: -10 })).toThrow();
    expect(() => validateSettings({ ...emptyState().settings, morning: '9am' })).toThrow();
  });
});
describe('startup schedule validation', () => {
  it('accepts one-off and repeated startup jobs', () => {
    expect(() =>
      validateJob({ ...job(), wakeOnStartup: true, startupSession: 's', startupRecurring: true }),
    ).not.toThrow();
  });
  it('rejects calendar and startup conflicts or orphaned startup recurrence', () => {
    expect(() =>
      validateJob({
        ...job(),
        wakeOnStartup: true,
        recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
      }),
    ).toThrow();
    expect(() => validateJob({ ...job(), startupRecurring: true })).toThrow();
  });
});
describe('journal identity invariants', () => {
  it('rejects capture URLs that differ from their saved member', () => {
    const j = job();
    j.capture = {
      session: 's',
      sources: [{ id: 1, url: 'https://example.com/different', closed: false }],
    };
    expect(() => validateJob(j)).toThrow('source');
  });
  it('rejects return states that cannot safely resume', () => {
    const j = job();
    j.occurrence = {
      id: 'o',
      scheduledAt: 10,
      consume: true,
      session: 's',
      phase: 'opening',
      returnStatus: 'paused',
      anchor: 'chrome-extension://example/marker.html#o:anchor',
      progress: [
        { memberId: 'm', phase: 'pending', marker: 'chrome-extension://example/marker.html#o:m' },
      ],
    };
    expect(() => validateJob(j)).not.toThrow();
    (j.occurrence as unknown as { returnStatus: unknown }).returnStatus = 'deleted';
    expect(() => validateJob(j)).toThrow('return status');
  });
  it('rejects progress arrays reordered relative to saved members', () => {
    const j = job();
    j.kind = 'window';
    j.members.push({ ...j.members[0], id: 'n' });
    j.occurrence = {
      id: 'o',
      scheduledAt: 10,
      consume: true,
      session: 's',
      phase: 'opening',
      anchor: 'chrome-extension://example/marker.html#o:anchor',
      progress: [
        { memberId: 'n', phase: 'pending', marker: 'chrome-extension://example/marker.html#o:n' },
        { memberId: 'm', phase: 'pending', marker: 'chrome-extension://example/marker.html#o:m' },
      ],
    };
    expect(() => validateJob(j)).toThrow('progress');
  });
  it('rejects a marker belonging to another occurrence', () => {
    const j = job();
    j.occurrence = {
      id: 'o',
      scheduledAt: 10,
      consume: true,
      session: 's',
      phase: 'opening',
      anchor: 'chrome-extension://example/marker.html#o:anchor',
      progress: [
        {
          memberId: 'm',
          phase: 'pending',
          marker: 'chrome-extension://example/marker.html#other:m',
        },
      ],
    };
    expect(() => validateJob(j)).toThrow('marker identity');
  });
});
describe('convenience settings and repeat-last persistence', () => {
  it('accepts old settings without optional fields and validates new ones', () => {
    const {
      tomorrowTime: _t,
      weekendTime: _w,
      nextWeekTime: _n,
      nextWeekDay: _d,
      nextWeekSameDay: _s,
      nextMonthSameDay: _m,
      somedayMaxDays: _r,
      badge: _b,
      ...old
    } = emptyState().settings;
    expect(() => validateSettings(old)).not.toThrow();
    expect(() => validateSettings({ ...old, tomorrowTime: '25:00' })).toThrow();
    expect(() => validateSettings({ ...old, badge: 'danger' })).toThrow();
    expect(() => validateSettings({ ...old, somedayMaxDays: 1 })).toThrow();
  });
  it('accepts last schedule while rejecting malformed or conflicting ones', () => {
    const state = emptyState();
    state.lastSnooze = { preset: 'tomorrow', delayMs: 1000 };
    expect(() => validateState(state)).not.toThrow();
    state.lastSnooze = { delayMs: -1 };
    expect(() => validateState(state)).toThrow();
    state.lastSnooze = { delayMs: 1000, startupRecurring: true };
    expect(() => validateState(state)).toThrow();
  });
});
it('cleanup can only reference extension-owned anchor pages', () => {
  const state = emptyState();
  state.cleanup = ['https://example.com/a'];
  expect(() => validateState(state)).toThrow('cleanup');
  state.cleanup = ['chrome-extension://example/marker.html#o:member'];
  expect(() => validateState(state)).toThrow('cleanup');
  state.cleanup = ['chrome-extension://example/marker.html#o:anchor'];
  expect(() => validateState(state)).not.toThrow();
});

describe('popup shortcut preferences', () => {
  it('accepts legacy settings, an empty list, and a custom order', () => {
    const settings = emptyState().settings;
    for (const popupShortcuts of [undefined, [], ['someday', 'next-month', 'later']]) {
      expect(() => validateSettings({ ...settings, popupShortcuts })).not.toThrow();
    }
  });

  it('rejects unknown, repeated, missing, and non-string IDs', () => {
    for (const popupShortcuts of [
      null,
      'later',
      ['next-year'],
      ['later', 'later'],
      new Array(1),
      [1],
    ]) {
      expect(() => validateSettings({ ...emptyState().settings, popupShortcuts })).toThrow(
        'Invalid popup shortcuts',
      );
    }
  });
});

it('scopes selectable identities to their collection, preserving repeated series snapshots', () => {
  const state = emptyState();
  const recurring = job();
  state.history = ['first', 'second'].map((id) => ({
    id,
    job: structuredClone(recurring),
    action: 'woke',
    at: 10,
  }));
  state.trash = [{ expiresAt: 100, job: recurring }];
  expect(() => validateState(state)).not.toThrow();

  state.trash.push({ expiresAt: 200, job: { ...recurring, title: 'A different template' } });
  expect(() => validateState(state)).toThrow('Duplicate deleted job IDs');
  state.trash.pop();
  state.history[1].id = state.history[0].id;
  expect(() => validateState(state)).toThrow('Duplicate history entry IDs');
});
