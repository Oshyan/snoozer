import { describe, it, expect, vi } from 'vitest';
import { nextOccurrence } from '../../src/core/recurrence';
import { importOverlap, parseImport } from '../../src/core/migration';
import { emptyState } from '../../src/core/model';
const legacy = (patch = {}) => ({
  title: 'Example',
  url: 'https://example.com/a',
  favicon: 'data:placeholder',
  type: 'tomorrow',
  when: 1767610800000,
  sleepStart: 1767500000000,
  ...patch,
});
const parse = (value: unknown) => parseImport(JSON.stringify(value), 'UTC');
describe('lossless migration', () => {
  it('preserves first instant and source metadata, never activates on import', async () => {
    const source = legacy({ futureField: { note: 'invented' } });
    const p = await parse([source]);
    expect(p.format).toBe('Tab Snooze Continued');
    expect(p.jobs[0]).toMatchObject({
      wakeAt: source.when,
      createdAt: source.sleepStart,
      status: 'paused',
      provenance: { raw: source },
    });
  });
  it('has repeatable batch and record IDs while preserving duplicate rows', async () => {
    const data = [legacy(), legacy()];
    const a = await parse(data),
      b = await parse(data);
    expect(a.batchId).toBe(b.batchId);
    expect(a.jobs.map((x) => x.id)).toEqual(b.jobs.map((x) => x.id));
    expect(a.jobs).toHaveLength(2);
    expect(a.jobs[0].id).not.toBe(a.jobs[1].id);
  });
  it.each([
    [
      { type: 'daily', hour: 9.5 },
      { frequency: 'daily', time: '09:30' },
    ],
    [
      { type: 'weekly', hour: 8.25, days: [0, 3] },
      { frequency: 'weekly', time: '08:15', weekdays: [0, 3] },
    ],
    [
      { type: 'monthly', hour: 9, day: 0 },
      { frequency: 'monthly', day: 1 },
    ],
    [
      { type: 'yearly', hour: 9, date: [1, 28] },
      { frequency: 'yearly', month: 2, day: 29 },
    ],
  ])('converts legacy recurrence %j', async (period, expected) => {
    const p = await parse([legacy({ period, type: 'periodically' })]);
    expect(p.quarantine).toHaveLength(0);
    expect(p.jobs[0].recurrence).toMatchObject(expected);
  });
  it('quarantines unsupported recurrence without converting it to one-time', async () => {
    const source = legacy({ period: { type: 'moon', hour: 9 }, type: 'periodically' });
    const p = await parse([source]);
    expect(p.jobs).toHaveLength(0);
    expect(p.quarantine[0].raw).toEqual(source);
  });
  it('quarantines missing recurring rule and subminute precision', async () => {
    const p = await parse([
      legacy({ type: 'periodically' }),
      legacy({ period: { type: 'daily', hour: 9.123 } }),
    ]);
    expect(p.jobs).toHaveLength(0);
    expect(p.quarantine).toHaveLength(2);
  });
  it('isolates null, invalid dates and restricted URLs from valid siblings', async () => {
    const p = await parse([
      null,
      legacy({ url: 'javascript:alert(1)' }),
      legacy({ when: 'tomorrow' }),
      legacy(),
    ]);
    expect(p.jobs).toHaveLength(1);
    expect(p.quarantine).toHaveLength(3);
  });
  it('does not infer window grouping from equal timestamps', async () => {
    const p = await parse([legacy(), legacy({ url: 'https://example.com/b' })]);
    expect(p.jobs).toHaveLength(2);
    expect(p.jobs.every((x) => x.kind === 'tab')).toBe(true);
  });
  it('imports Delayo recurring weekdays and exact absolute cutoffs', async () => {
    const source = {
      id: 'a',
      url: 'https://example.com/a',
      title: 'Example',
      createdAt: 1,
      wakeTime: 2,
      isRecurring: true,
      recurrencePattern: { type: 'weekdays', time: '10:30' },
    };
    const p = await parse([source]);
    expect(p.jobs[0].recurrence).toMatchObject({ frequency: 'weekly', weekdays: [1, 2, 3, 4, 5] });
    const q = await parse([
      { ...source, recurrencePattern: { ...source.recurrencePattern, endDate: 3 } },
    ]);
    expect(q.jobs).toHaveLength(1);
    expect(q.jobs[0].recurrence?.untilInstant).toBe(3);
  });
  it('imports Snooooze persistent groups with sorted indexes', async () => {
    const p = await parse({
      version: 2,
      items: {
        a: { url: 'https://example.com/a', popTime: 10, creationTime: 1, groupId: 'g', index: 1 },
        b: { url: 'https://example.com/b', popTime: 10, creationTime: 1, groupId: 'g', index: 0 },
      },
      schedule: { 10: ['a', 'b'] },
    });
    expect(p.jobs).toHaveLength(1);
    expect(p.jobs[0].kind).toBe('window');
    expect(p.jobs[0].members.map((m) => m.url)).toEqual([
      'https://example.com/b',
      'https://example.com/a',
    ]);
  });
  it('keeps separate Snooooze group occurrences at different times', async () => {
    const p = await parse({
      items: {
        a: { url: 'https://example.com/a', popTime: 10, groupId: 'g', index: 0 },
        b: { url: 'https://example.com/b', popTime: 20, groupId: 'g', index: 0 },
      },
      schedule: {},
    });
    expect(p.jobs).toHaveLength(2);
  });
  it('imports timestamp-keyed V1', async () => {
    const p = await parse({
      tabCount: 1,
      '12345': [{ url: 'https://example.com/a', title: 'Example' }],
    });
    expect(p.jobs[0].wakeAt).toBe(12345);
  });
  it('preserves Snoozz ordered window and pinned state', async () => {
    const p = await parse([
      {
        wakeUpTime: 10,
        timeCreated: 1,
        tabs: [{ url: 'https://example.com/a', pinned: true }, { url: 'https://example.com/b' }],
      },
    ]);
    expect(p.jobs[0].kind).toBe('window');
    expect(p.jobs[0].members[0].pinned).toBe(true);
  });
  it('native import strips live journals but preserves them as provenance', async () => {
    const job = (await parse([legacy()])).jobs[0];
    job.kind = 'window';
    job.bounds = { left: 10, top: 20, width: 800, height: 600, state: 'normal' };
    job.capture = { session: 'old', sources: [{ id: 42, url: job.members[0].url, closed: true }] };
    const state = emptyState();
    state.jobs = [job];
    state.quarantine = [{ source: 'old', raw: { secretShape: 'invented' }, reason: 'review' }];
    const p = await parse({ format: 'snoozer', version: 1, state });
    expect(p.jobs[0].bounds).toEqual(job.bounds);
    expect(p.jobs[0].capture).toBeUndefined();
    expect(p.jobs[0].status).toBe('paused');
    expect(p.jobs[0].provenance).toMatchObject({ raw: { capture: job.capture } });
    expect(JSON.stringify(p.quarantine)).toContain('secretShape');
  });
  it('rejects unknown or future envelopes', async () => {
    await expect(parse({ format: 'snoozer', version: 2, state: { jobs: [] } })).rejects.toThrow();
    await expect(parse({ other: true })).rejects.toThrow();
  });
  it('bounds nesting and file size before processing', async () => {
    let value: unknown = {};
    for (let i = 0; i < 35; i++) value = { nested: value };
    await expect(parse(value)).rejects.toThrow('deeply');
    await expect(parseImport(' '.repeat(16 * 1024 * 1024 + 1), 'UTC')).rejects.toThrow('16 MiB');
  });
});
describe('additional source snooze features', () => {
  it('imports hourly and multiple monthly Snoozz rules', async () => {
    const base = { url: 'https://example.com/a', wakeUpTime: 10, timeCreated: 1 };
    const p = await parse([
      { ...base, repeat: { type: 'hourly', time: [0, 30] } },
      { ...base, repeat: { type: 'custom', time: [9, 0], monthly: [5, 20] } },
    ]);
    expect(p.jobs).toHaveLength(2);
    expect(p.jobs[0].recurrence).toMatchObject({ frequency: 'hourly', time: '00:30' });
    expect(p.jobs[1].recurrence).toMatchObject({ frequency: 'monthly', days: [5, 20] });
  });
  it('preserves one-off and recurring browser-startup intent', async () => {
    const base = { url: 'https://example.com/a', wakeUpTime: 10, timeCreated: 1, startUp: true };
    const p = await parse([base, { ...base, repeat: { type: 'startup', time: [9, 0] } }]);
    expect(p.jobs).toHaveLength(2);
    expect(p.jobs[0].wakeOnStartup).toBe(true);
    expect(p.jobs[0].startupRecurring).toBeUndefined();
    expect(p.jobs[1].startupRecurring).toBe(true);
    expect(p.jobs.every((j) => j.status === 'paused' && !j.recurrence)).toBe(true);
  });
});
describe('explicit full native backup restore', () => {
  it('restores settings, history, trash, ledgers and unknown metadata while pausing jobs', async () => {
    const { parseNativeRestore } = await import('../../src/core/migration');
    const job = (await parse([legacy()])).jobs[0];
    job.status = 'scheduled';
    const state = emptyState();
    state.jobs = [job];
    state.settings.morning = '06:15';
    state.settings.theme = 'dark';
    state.imports = ['source-batch'];
    state.requests = { 'past-capture': [job.id] };
    state.history = [{ id: 'history', at: 10, action: 'woke', job: structuredClone(job) }];
    state.trash = [
      { job: { ...structuredClone(job), id: 'trash' }, expiresAt: Date.now() + 60_000 },
    ];
    state.quarantine = [{ source: 'old', raw: { extra: 'retained' }, reason: 'review' }];
    const restored = parseNativeRestore(
      JSON.stringify({
        format: 'snoozer',
        version: 1,
        state: { ...state, futureMetadata: { value: 'kept' } },
      }),
    );
    expect(restored.settings).toEqual(state.settings);
    expect(restored.history).toEqual(state.history);
    expect(restored.imports).toEqual(state.imports);
    expect(restored.quarantine).toEqual(state.quarantine);
    expect(restored.requests).toEqual({});
    expect(restored.jobs[0]).toMatchObject({ id: job.id, status: 'paused' });
    expect(restored.trash[0].job.status).toBe('paused');
    expect(restored).toMatchObject({ futureMetadata: { value: 'kept' } });
  });
  it('archives interrupted browser journals without reactivating them', async () => {
    const { parseNativeRestore } = await import('../../src/core/migration');
    const job = (await parse([legacy()])).jobs[0];
    job.status = 'capturing';
    job.capture = { session: 'old', sources: [{ id: 42, url: job.members[0].url, closed: false }] };
    job.provenance = { extra: 'source' };
    const state = emptyState();
    state.jobs = [job];
    const result = parseNativeRestore(JSON.stringify({ format: 'snoozer', version: 1, state }));
    expect(result.jobs[0].capture).toBeUndefined();
    expect(result.jobs[0].provenance).toEqual({ extra: 'source' });
    expect(result.jobs[0].restoreJournals).toMatchObject([
      { status: 'capturing', capture: job.capture },
    ]);
  });
  it('rejects malformed complete backup instead of partially replacing data', async () => {
    const { parseNativeRestore } = await import('../../src/core/migration');
    expect(() =>
      parseNativeRestore(
        JSON.stringify({
          format: 'snoozer',
          version: 1,
          state: { ...emptyState(), settings: { morning: 'bad' } },
        }),
      ),
    ).toThrow();
    expect(() => parseNativeRestore(JSON.stringify([legacy()]))).toThrow();
  });
});
describe('settings-relative legacy recurrence', () => {
  it('maps morning and evening rules while warning about unavailable old defaults', async () => {
    const p = await parse([
      {
        url: 'https://example.com/a',
        wakeUpTime: 10,
        timeCreated: 1,
        repeat: { type: 'daily_morning' },
      },
      {
        url: 'https://example.com/b',
        wakeUpTime: 20,
        timeCreated: 1,
        repeat: { type: 'daily_evening', time: [1, 2] },
      },
    ]);
    expect(p.jobs).toHaveLength(2);
    expect(p.quarantine).toHaveLength(0);
    expect(p.jobs[0].recurrence).toMatchObject({
      frequency: 'daily',
      timeSource: 'morning',
      time: '09:00',
    });
    expect(p.jobs[1].recurrence).toMatchObject({ timeSource: 'evening', time: '19:00' });
    expect(p.jobs.map((j) => j.wakeAt)).toEqual([10, 20]);
    expect(p.warnings.some((w) => w.includes('morning setting'))).toBe(true);
  });
});
it('full backup restore archives cleanup intents rather than acting on old browser markers', async () => {
  const { parseNativeRestore } = await import('../../src/core/migration');
  const state = emptyState();
  state.cleanup = [
    'chrome-extension://example/marker.html#old:anchor',
    { occurrenceId: 'old', memberId: 'unfinished' },
  ];
  const restored = parseNativeRestore(JSON.stringify({ format: 'snoozer', version: 1, state }));
  expect(restored.cleanup).toEqual([]);
  expect(restored.quarantine.at(-1)).toMatchObject({ raw: state.cleanup });
});
describe('changed-export conflict detection', () => {
  it('finds unchanged records despite file whitespace, JSON key order and generated IDs', async () => {
    const source = legacy({ period: { type: 'weekly', hour: 9, days: [1, 3] } });
    const a = await parseImport(JSON.stringify([source]), 'UTC');
    const reordered = {
      period: { days: [3, 1], hour: 9, type: 'weekly' },
      sleepStart: source.sleepStart,
      when: source.when,
      type: source.type,
      favicon: source.favicon,
      url: source.url,
      title: source.title,
    };
    const b = await parseImport(JSON.stringify([reordered], null, 2), 'UTC');
    expect(a.batchId).not.toBe(b.batchId);
    expect(a.jobs[0].id).not.toBe(b.jobs[0].id);
    const before = JSON.stringify([a, b]);
    expect(importOverlap(b.jobs, a.jobs).conflicts).toEqual([
      { incomingId: b.jobs[0].id, existingId: a.jobs[0].id, title: b.jobs[0].title },
    ]);
    expect(JSON.stringify([a, b])).toBe(before);
  });
  it('does not flag the same URL at a different scheduled time', async () => {
    const a = await parse([legacy()]),
      b = await parse([legacy({ when: 1767610900000 })]);
    expect(importOverlap(b.jobs, a.jobs).conflicts).toEqual([]);
  });
  it('preserves intentional duplicate rows and flags only overlap with existing jobs', async () => {
    const a = await parse([legacy(), legacy()]);
    expect(a.jobs).toHaveLength(2);
    expect(importOverlap(a.jobs, []).conflicts).toEqual([]);
    const existing = {
      ...structuredClone(a.jobs[0]),
      id: 'existing',
      status: 'scheduled' as const,
    };
    const conflicts = importOverlap(a.jobs, [existing]).conflicts;
    expect(conflicts).toHaveLength(2);
    expect(conflicts.map((c) => c.incomingId)).toEqual(a.jobs.map((j) => j.id));
    expect(conflicts.every((c) => c.existingId === 'existing')).toBe(true);
    expect(a.jobs).toHaveLength(2);
  });
  it('distinguishes recurrence, pinning, startup semantics and ordered window members', async () => {
    const a = (await parse([legacy()])).jobs[0];
    const recurring = {
      ...structuredClone(a),
      recurrence: { frequency: 'daily' as const, time: '09:00', timezone: 'UTC' },
    };
    expect(importOverlap([recurring], [a]).conflicts).toEqual([]);
    const pinned = structuredClone(a);
    pinned.members[0].pinned = true;
    expect(importOverlap([pinned], [a]).conflicts).toEqual([]);
    expect(importOverlap([{ ...a, wakeOnStartup: true }], [a]).conflicts).toEqual([]);
    const window = { ...structuredClone(a), kind: 'window' as const };
    window.members.push({ ...window.members[0], id: 'second', url: 'https://example.com/b' });
    const reversed = { ...structuredClone(window), members: [...window.members].reverse() };
    expect(importOverlap([reversed], [window]).conflicts).toEqual([]);
  });
  it('bounds reports to one representative match per incoming record', async () => {
    const a = (await parse([legacy()])).jobs[0];
    const many = Array.from({ length: 100 }, (_, i) => ({
      ...structuredClone(a),
      id: 'existing-' + i,
    }));
    expect(importOverlap([{ ...a, id: 'new' }], many).conflicts).toEqual([
      { incomingId: 'new', existingId: 'existing-0', title: a.title },
    ]);
  });
});

describe('local file migration', () => {
  it('preserves a paused local file schedule and its source data', async () => {
    const source = legacy({ url: 'file:///tmp/snoozer-example%20page.html#section' });
    const p = await parse([source]);
    expect(p.quarantine).toHaveLength(0);
    expect(p.jobs).toHaveLength(1);
    expect(p.jobs[0]).toMatchObject({
      status: 'paused',
      wakeAt: source.when,
      members: [{ url: source.url }],
      provenance: { raw: source },
    });
  });

  it.each([
    'file://server.example/share/example.html',
    'file:////server.example/share/example.html',
    'file:///%2Fserver.example/share/example.html',
    'file:///%5C%5Cserver.example/share/example.html',
    'file:///tmp/%00example.html',
    'file:///tmp/%invalid.html',
    'chrome://settings',
    'javascript:alert(1)',
    'data:text/html,example',
  ])('retains unsupported URL %s for review without activating it', async (url) => {
    const source = legacy({ url });
    const p = await parse([source]);
    expect(p.jobs).toHaveLength(0);
    expect(p.quarantine).toHaveLength(1);
    expect(p.quarantine[0].raw).toEqual(source);
  });
});

describe('bounded legacy window assembly', () => {
  const records = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      url: `https://example.com/group/${i}`,
      groupId: 'example-group',
      index: count - i - 1,
    }));
  it.each(['V1', 'V2'])('assembles a full-size %s group in order with one sort', async (format) => {
    const rows = records(5000);
    const value =
      format === 'V1'
        ? { '12345': rows }
        : {
            items: Object.fromEntries(rows.map((row, i) => [i, { ...row, popTime: 12345 }])),
            schedule: {},
          };
    const sort = vi.spyOn(Array.prototype, 'sort');
    let preview;
    try {
      preview = await parse(value);
      const groupSorts = sort.mock.contexts.filter(
        (items) =>
          Array.isArray(items) &&
          items.length > 1 &&
          items[0]?.member &&
          typeof items[0]?.index === 'number',
      );
      expect(groupSorts).toHaveLength(1);
    } finally {
      sort.mockRestore();
    }
    expect(preview.jobs).toHaveLength(1);
    expect(preview.jobs[0].members).toHaveLength(5000);
    expect(preview.jobs[0].members[0].url).toBe('https://example.com/group/4999');
    expect(preview.jobs[0].members[4999].url).toBe('https://example.com/group/0');
    expect(
      (preview.jobs[0].provenance as { entries: { index: number; raw: unknown }[] }).entries[0],
    ).toMatchObject({ index: 0, raw: rows[4999] });
  });
  it('rejects an oversized window before sorting or assembling a partial result', async () => {
    const rows = records(20000);
    const sort = vi.spyOn(Array.prototype, 'sort');
    try {
      await expect(parse({ '12345': rows })).rejects.toThrow('Window group exceeds 5000 tabs.');
      expect(
        sort.mock.contexts.filter((items) => Array.isArray(items) && items[0]?.member),
      ).toHaveLength(0);
    } finally {
      sort.mockRestore();
    }
  });
  it('retains duplicate positions in quarantine without losing valid group members', async () => {
    const rows = records(2);
    const duplicate = { ...rows[0], url: 'https://example.com/duplicate' };
    const preview = await parse({ '12345': [rows[0], duplicate, rows[1]] });
    expect(preview.jobs[0].members.map((m) => m.url)).toEqual([rows[1].url, rows[0].url]);
    expect(preview.quarantine).toEqual([
      {
        source: 'Record 2',
        raw: duplicate,
        reason: 'Window group contains duplicate tab positions.',
      },
    ]);
  });
});

it('imports only waiting Snoozz records and skips absent monthly dates', async () => {
  const row = {
    url: 'https://example.com/monthly',
    title: 'Example',
    wakeUpTime: Date.parse('2027-02-15T09:00Z'),
    timeCreated: Date.parse('2027-01-01T00:00Z'),
    repeat: { type: 'monthly', monthly: [15, 31], time: [9, 0] },
  };
  const preview = await parseImport(
    JSON.stringify([row, { ...row, opened: row.wakeUpTime }, { ...row, deleted: true }]),
    'UTC',
  );
  expect(preview.jobs).toHaveLength(1);
  expect(preview.quarantine).toHaveLength(2);
  expect(nextOccurrence(preview.jobs[0].recurrence!, row.wakeUpTime)).toBe(
    Date.parse('2027-03-15T09:00Z'),
  );
});

it('repeated full restore keeps source metadata and journal depth stable', async () => {
  const { parseNativeRestore } = await import('../../src/core/migration');
  const state = emptyState();
  const [job] = (await parse([legacy()])).jobs;
  state.jobs = [job];
  const file = (state: ReturnType<typeof emptyState>) =>
    JSON.stringify({ format: 'snoozer', version: 1, state });
  const first = parseNativeRestore(file(state));
  let current = first;
  for (let i = 0; i < 50; i++) current = parseNativeRestore(file(current));
  expect(current.generation).not.toBe(first.generation);
  expect({ ...current, generation: first.generation }).toEqual(first);
  // A genuine new recovery journal survives subsequent full restores too.
  current.jobs[0].status = 'capturing';
  current.jobs[0].capture = {
    session: 'new',
    sources: [{ id: 7, url: job.members[0].url, closed: false }],
  };
  const next = parseNativeRestore(file(current));
  expect(next.jobs[0].provenance).toEqual(job.provenance);
  expect(next.jobs[0].restoreJournals).toMatchObject([
    { status: 'paused' },
    { status: 'capturing', capture: current.jobs[0].capture },
  ]);
  expect(next.jobs[0].statusBeforeRestore).toBe('capturing');
  const again = parseNativeRestore(file(next));
  expect(again.jobs[0].statusBeforeRestore).toBe('paused');
  expect(again.jobs[0].restoreJournals).toEqual(next.jobs[0].restoreJournals);
});

it('rejects unrelated JSON before offering an import', async () => {
  for (const contents of [[{ unrelated: true }], { '123': 'not a list' }])
    await expect(parse(contents)).rejects.toThrow('Unrecognized export format');
});

it('limits large timestamp buckets before expanding their rows', async () => {
  await expect(parse({ '123': Array(50001).fill(null) })).rejects.toThrow('too many records');
});
