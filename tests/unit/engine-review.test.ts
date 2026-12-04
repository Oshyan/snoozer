import { describe, it, expect } from 'vitest';
import { reviewedView } from '../../src/core/view-command';
import type { Command } from '../../src/core/model';
import { Engine } from '../../src/core/engine';
import {
  matchesDestination,
  emptyState,
  type State,
  type Job,
  type Member,
} from '../../src/core/model';
import type { Store } from '../../src/platform/store';
import type { Browser, NavigationState } from '../../src/platform/browser';
class Memory implements Store {
  state = emptyState();
  writes = 0;
  fail = Infinity;
  async load() {
    return structuredClone(this.state);
  }
  async save(s: State) {
    if (++this.writes === this.fail) throw new Error('injected interruption');
    this.state = structuredClone(s);
  }
  async backups() {
    return [];
  }
  async restore() {
    return this.load();
  }
}
class BrowserFixture implements Browser {
  sessionId = 'first';
  items = new Map<number, chrome.tabs.Tab>();
  counter = 0;
  opened = 0;
  async retireRecoveryNotices() {}
  async openReviewedPage() {
    return undefined;
  }
  async fileAccessAllowed() {
    return true;
  }
  async session() {
    return this.sessionId;
  }
  async tabs() {
    return structuredClone([...this.items.values()]);
  }
  async tab(n: number) {
    return structuredClone(this.items.get(n));
  }
  async window(n: number) {
    return { id: n, type: 'normal', incognito: false } as chrome.windows.Window;
  }
  async captureGroups(session: string, windowId: number, ids: number[]) {
    return new Map(
      ids.map((id) => [
        id,
        {
          id: `${session}:${windowId}:${id}`,
          title: 'Example group',
          color: 'green' as const,
          collapsed: false,
        },
      ]),
    );
  }
  async requestClose(n: number) {
    this.items.delete(n);
    return { closed: Promise.resolve() };
  }
  add(url: string) {
    const id = ++this.counter;
    this.items.set(id, {
      id,
      url,
      windowId: 1,
      index: id,
      active: false,
      pinned: false,
    } as chrome.tabs.Tab);
    return id;
  }
  private births = new Map<string, { windowId: number; tabId: number }>();
  async birth(marker: string) {
    return this.births.get(marker);
  }
  async workingWindow() {
    return 1;
  }
  async createAnchor(_kind: Job['kind'], url: string) {
    const birth = { windowId: 1, tabId: this.add(url) };
    this.births.set(url, birth);
    return birth;
  }
  async createTab(windowId: number, url: string) {
    const tabId = this.add(url);
    this.births.set(url, { windowId, tabId });
    return tabId;
  }
  async navigate(n: number, m: Member, marker: string, windowId: number) {
    const tab = this.items.get(n);
    if (!tab || tab.windowId !== windowId || tab.url !== marker)
      throw new Error('The staged tab changed.');
    this.opened++;
    Object.assign(this.items.get(n)!, { url: m.url, pinned: m.pinned });
  }
  async find(url: string) {
    return (await this.tabs()).filter((t) => t.url === url);
  }
  async confirmNavigation(
    id: number,
    windowId: number,
    marker: string,
    destination: string,
  ): Promise<NavigationState> {
    const tab = this.items.get(id);
    if (!tab || tab.windowId !== windowId || tab.incognito)
      throw new Error('Destination unavailable');
    if (matchesDestination(tab.url, destination)) return 'delivered';
    if (tab.url === marker) return tab.pendingUrl === destination ? 'pending' : 'staged';
    throw new Error('Navigation did not commit');
  }
  async finish() {}
  async notify() {}
  async alarm() {}
  marker(token: string) {
    return 'chrome-extension://example/marker.html#' + encodeURIComponent(token);
  }
}
const now = Date.UTC(2026, 0, 15, 12);
function job(patch: Partial<Job> = {}): Job {
  return {
    id: 'job',
    revision: 0,
    title: 'Example',
    kind: 'tab',
    members: [
      { id: 'member', url: 'https://example.com/a', title: 'Example', pinned: false, active: true },
    ],
    wakeAt: now - 1000,
    createdAt: now - 10000,
    updatedAt: now - 10000,
    status: 'scheduled',
    ...patch,
  };
}
const setup = (j: Job) => {
  const store = new Memory(),
    browser = new BrowserFixture();
  store.state.jobs = [j];
  store.state.settings.notifications = false;
  return { store, browser, engine: new Engine(store, browser, () => now) };
};
describe('independent reliability review', () => {
  it('missing created marker after browser restart enters visible recovery without changing browser state', async () => {
    const { store, browser, engine } = setup(job());
    const save = store.save.bind(store);
    store.save = async (state) => {
      if (state.jobs[0]?.occurrence?.progress[0]?.phase === 'navigating')
        throw new Error('Stop before navigation intent is saved');
      await save(state);
    };
    await engine.dispatch({ type: 'reconcile' });
    expect(store.state.jobs[0].occurrence?.progress[0].phase).toBe('created');
    const memberId = store.state.jobs[0].occurrence!.progress[0].tabId!;
    browser.items.delete(memberId);
    browser.sessionId = 'second';
    store.fail = Infinity;
    const response = await new Engine(store, browser, () => now).dispatch({ type: 'reconcile' });
    expect(response.ok).toBe(true);
    expect(store.state.jobs[0].status).toBe('recovery');
    expect(browser.opened).toBe(0);
  });
  it('a matching marker and recycled browser IDs cannot authorize a new-session navigation', async () => {
    const { store, browser, engine } = setup(job());
    const save = store.save.bind(store);
    store.save = async (state) => {
      if (state.jobs[0]?.occurrence?.progress[0]?.phase === 'navigating')
        throw new Error('Stop before the navigation intent is saved');
      await save(state);
    };
    await engine.dispatch({ type: 'reconcile' });
    const before = await browser.tabs();
    expect(store.state.jobs[0].occurrence?.progress[0].phase).toBe('created');
    browser.sessionId = 'another-session';
    store.save = save;
    const restarted = new Engine(store, browser, () => now);
    await restarted.dispatch({ type: 'reconcile' });
    await restarted.dispatch({ type: 'recover', id: 'job', action: 'resume' });
    expect(store.state.jobs[0].status).toBe('recovery');
    expect(browser.opened).toBe(0);
    expect(await browser.tabs()).toEqual(before);
  });
  it('editing a scheduled job to next-startup cannot wake in the current session', async () => {
    const { store, browser, engine } = setup(job({ wakeAt: now + 86400000 }));
    expect(
      (await engine.dispatch({ type: 'edit', id: 'job', patch: { wakeOnStartup: true } })).ok,
    ).toBe(true);
    await engine.dispatch({ type: 'reconcile' });
    expect(browser.opened).toBe(0);
    expect(store.state.jobs[0].startupSession).toBe('first');
    browser.sessionId = 'second';
    await engine.dispatch({ type: 'reconcile', browserStarted: true });
    expect(browser.opened).toBe(1);
  });
  it('wake now on a paused recurring series preserves the paused schedule', async () => {
    const { store, browser, engine } = setup(
      job({
        status: 'paused',
        wakeAt: now + 86400000,
        recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
      }),
    );
    await engine.dispatch({ type: 'wake', ids: ['job'] });
    expect(browser.opened).toBe(1);
    expect(store.state.jobs[0].status).toBe('paused');
    expect(store.state.jobs[0].wakeAt).toBe(now + 86400000);
  });
});
describe('late browser effects and checkpoint interruptions', () => {
  it('every rejected persistence checkpoint preserves a recoverable occurrence without a duplicate navigation', async () => {
    const baseline = setup(job());
    await baseline.engine.dispatch({ type: 'reconcile' });
    const checkpoints = baseline.store.writes;
    expect(checkpoints).toBeGreaterThan(5);
    for (let boundary = 1; boundary <= checkpoints; boundary++) {
      const { store, browser, engine } = setup(job());
      store.fail = boundary;
      await engine.dispatch({ type: 'reconcile' });
      store.fail = Infinity;
      const response = await new Engine(store, browser, () => now).dispatch({ type: 'reconcile' });
      expect(response.ok, `checkpoint ${boundary}`).toBe(true);
      expect(browser.opened, `checkpoint ${boundary}`).toBe(1);
      expect(store.state.jobs, `checkpoint ${boundary}`).toHaveLength(0);
      expect(
        (await browser.tabs()).filter((t) => t.url?.includes('marker.html')),
        `checkpoint ${boundary}`,
      ).toHaveLength(0);
    }
  });
  it('a marker created despite API rejection resumes without a second marker', async () => {
    const { store, browser, engine } = setup(job());
    const create = browser.createTab.bind(browser);
    browser.createTab = async (window, url) => {
      await create(window, url);
      throw new Error('result acknowledgement lost');
    };
    await engine.dispatch({ type: 'reconcile' });
    expect(store.state.jobs[0].status).toBe('recovery');
    browser.createTab = create;
    await engine.dispatch({ type: 'recover', id: 'job', action: 'resume' });
    expect(browser.counter).toBe(2);
    expect(browser.opened).toBe(1);
    expect(store.state.jobs).toHaveLength(0);
  });
  it('an anchor created despite API rejection resumes into its existing destination', async () => {
    const { store, browser, engine } = setup(job({ kind: 'window' }));
    const create = browser.createAnchor.bind(browser);
    browser.createAnchor = async (kind, url) => {
      await create(kind, url);
      throw new Error('window acknowledgement lost');
    };
    await engine.dispatch({ type: 'reconcile' });
    expect(store.state.jobs[0].status).toBe('recovery');
    browser.createAnchor = create;
    await engine.dispatch({ type: 'recover', id: 'job', action: 'resume' });
    expect(browser.counter).toBe(2);
    expect(browser.opened).toBe(1);
    expect(store.state.jobs).toHaveLength(0);
  });
  it('navigation performed despite rejection is observed without navigation replay', async () => {
    const { store, browser, engine } = setup(job());
    const navigate = browser.navigate.bind(browser);
    browser.navigate = async (...args) => {
      await navigate(...args);
      throw new Error('navigation acknowledgement lost');
    };
    await engine.dispatch({ type: 'reconcile' });
    expect(store.state.jobs[0].status).toBe('recovery');
    browser.navigate = navigate;
    await engine.dispatch({ type: 'recover', id: 'job', action: 'resume' });
    expect(browser.opened).toBe(1);
    expect(store.state.jobs).toHaveLength(0);
  });
});

describe('overlapping wake intents', () => {
  for (const order of [
    [false, true],
    [true, false],
    [true, true],
    [false, false],
  ]) {
    it('coalesces ' + order.join(' then ') + ' without losing either intent', async () => {
      const original = now + 86_400_000;
      const { store, browser, engine } = setup(
        job({
          wakeAt: original,
          recurrence: { frequency: 'daily', time: '12:00', timezone: 'UTC' },
        }),
      );
      const commands = order.map((consume, i) => ({
        type: 'wake' as const,
        ids: ['job'],
        requestId: 'wake-' + i,
        consume,
      }));
      expect((await Promise.all(commands.map((c) => engine.dispatch(c)))).every((r) => r.ok)).toBe(
        true,
      );
      const restarted = new Engine(store, browser, () => now);
      for (const c of commands) expect((await restarted.dispatch(c)).ok).toBe(true);
      expect(store.state.jobs[0].wakeAt).toBe(original + (order.includes(true) ? 86_400_000 : 0));
      expect(browser.opened).toBe(1);
      expect(store.state.history).toHaveLength(1);
    });
  }
  it('preserves pause and retires an exhausted series after upgrading an early wake', async () => {
    for (const ends of [false, true]) {
      const original = now + 86_400_000;
      const { store, browser, engine } = setup(
        job({
          status: 'paused',
          wakeAt: original,
          recurrence: {
            frequency: 'daily',
            timezone: 'UTC',
            time: '12:00',
            ...(ends ? { untilInstant: original } : {}),
          },
        }),
      );
      expect(
        (
          await Promise.all(
            [false, true, true].map((consume, i) =>
              engine.dispatch({
                type: 'wake',
                ids: ['job'],
                consume,
                requestId: 'wake-' + i,
              }),
            ),
          )
        ).every((r) => r.ok),
      ).toBe(true);
      expect(store.state.jobs.map((j) => [j.status, j.wakeAt])).toEqual(
        ends ? [] : [['paused', original + 86_400_000]],
      );
      expect(browser.opened).toBe(1);
    }
  });
});

describe('floating hourly deadline after travel', () => {
  const saved = Date.parse('2027-01-06T15:15:00Z');
  const rule = {
    frequency: 'hourly' as const,
    time: '00:15',
    timezone: 'local',
  };
  const cases = [
    ['America/New_York', 'America/Los_Angeles', '14:16', '15:15'],
    ['America/Los_Angeles', 'America/New_York', '14:16', '15:15'],
    ['America/New_York', 'Asia/Kolkata', '14:20', '14:45'],
    ['America/New_York', 'Asia/Kathmandu', '14:40', '15:30'],
    ['America/New_York', 'Asia/Kolkata', '16:20', '15:15'],
    ['America/New_York', 'Asia/Kolkata', '08:00', '14:45'],
  ] as const;
  for (const [from, to, reference, expected] of cases) {
    it(from + ' to ' + to + ' at ' + reference, async () => {
      const { reboundDeadline } = await import('../../src/core/recurrence');
      const clock = (time: string) => Date.parse('2027-01-06T' + time + ':00Z');
      const basis = {
        zone: from,
        time: from === 'America/New_York' ? '10:15' : '07:15',
        date: '2027-01-06',
      };
      const j = job({ wakeAt: saved, deadlineBasis: basis, recurrence: rule });
      const rebased = reboundDeadline(j, emptyState().settings, to, clock(reference))!;
      expect(rebased.wakeAt).toBe(clock(expected));
      const away = { ...j, wakeAt: rebased.wakeAt, deadlineBasis: rebased.basis };
      expect(reboundDeadline(away, emptyState().settings, to, clock(reference))).toBeUndefined();
      expect(reboundDeadline(away, emptyState().settings, from, clock(reference))?.wakeAt).toBe(
        saved,
      );
    });
  }
});

it('realigns a revised pre-upgrade hourly wake without regaining an unknown consumed hour', async () => {
  const { reboundDeadline } = await import('../../src/core/recurrence');
  const saved = now + 45 * 60000;
  const j = job({
    wakeAt: saved,
    revision: 2,
    recurrence: { frequency: 'hourly', time: '00:15', timezone: 'local' },
    deadlineBasis: { zone: 'Asia/Kolkata', date: '2026-01-15', time: '18:15' },
  });
  // This 12:45Z wake could already be the result of travel after consuming 12:15Z.
  expect(reboundDeadline(j, emptyState().settings, 'UTC', now)?.wakeAt).toBe(now + 75 * 60000);
});

it('retains the consumed instant even when an explicit first wake is off the hourly grid', async () => {
  const first = now + 50 * 60000;
  const { engine, store } = setup(
    job({
      wakeAt: first,
      recurrence: { frequency: 'hourly', time: '00:15', timezone: 'local' },
    }),
  );
  store.state.settings.historyLimit = 0;
  const oldZone = process.env.TZ;
  try {
    process.env.TZ = 'UTC';
    expect(await engine.dispatch({ type: 'wake', ids: ['job'], consume: true })).toMatchObject({
      ok: true,
    });
    expect(store.state.history).toEqual([]);
    expect(store.state.jobs[0].wakeAt).toBe(now + 75 * 60000);
    process.env.TZ = 'Asia/Kolkata';
    expect(await engine.dispatch({ type: 'reconcile' })).toMatchObject({ ok: true });
    // Local :15 occurs at 12:45Z and 13:45Z. 12:45Z predates the consumed 12:50Z.
    expect(store.state.jobs[0].wakeAt).toBe(now + 105 * 60000);
  } finally {
    if (oldZone === undefined) delete process.env.TZ;
    else process.env.TZ = oldZone;
  }
});

it('persists an explicit advance while an earlier wake is still loading', async () => {
  const original = now + 86_400_000;
  const { store, browser, engine } = setup(
    job({
      wakeAt: original,
      recurrence: { frequency: 'daily', time: '12:00', timezone: 'UTC' },
    }),
  );
  let committed = false;
  const inspect = browser.confirmNavigation.bind(browser);
  browser.confirmNavigation = async (...args) => {
    const result = await inspect(...args);
    return result === 'delivered' && !committed ? 'pending' : result;
  };
  const ordinary = { type: 'wake' as const, ids: ['job'], requestId: 'extra' };
  expect((await engine.dispatch(ordinary)).ok).toBe(true);
  expect(store.state.jobs[0].occurrence?.consume).toBe(false);
  const explicit = { ...ordinary, consume: true, requestId: 'consume' };
  const restarted = new Engine(store, browser, () => now);
  expect((await restarted.dispatch(explicit)).ok).toBe(true);
  expect(store.state.jobs[0].occurrence?.consume).toBe(true);
  committed = true;
  const resumed = new Engine(store, browser, () => now);
  expect((await resumed.dispatch({ type: 'reconcile' })).ok).toBe(true);
  for (const command of [ordinary, explicit])
    expect((await resumed.dispatch(command)).ok).toBe(true);
  expect(store.state.jobs[0].wakeAt).toBe(original + 86_400_000);
  expect(store.state.history).toHaveLength(1);
  expect(browser.opened).toBe(1);
});

it('keeps the entire latest bulk wake replayable when pruning more than 1000 receipts', async () => {
  const { engine, store, browser } = setup(
    job({
      id: 'first',
      status: 'paused',
      recurrence: { frequency: 'daily', timezone: 'UTC', time: '09:00' },
    }),
  );
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode('first')),
  );
  const firstKey =
    'wake:large:' + Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  store.state.requests['old'] = ['retired'];
  store.state.requests[firstKey] = ['first'];
  for (let i = 0; i < 1000; i++) store.state.requests['wake:large:' + i] = ['sample-' + i];
  store.state.jobs.push(job({ id: 'to-delete' }));
  expect((await engine.dispatch({ type: 'delete', ids: ['to-delete'] })).ok).toBe(true);
  expect(store.state.requests.old).toBeUndefined();
  expect(store.state.requests[firstKey]).toEqual(['first']);
  expect(
    (
      await new Engine(store, browser, () => now).dispatch({
        type: 'wake',
        ids: ['first'],
        requestId: 'large',
      })
    ).ok,
  ).toBe(true);
  expect(browser.opened).toBe(0);
});

it('keeps a linked monthly deadline when the editor submits its updated default clock', async () => {
  const { engine, store } = setup(
    job({
      recurrence: {
        frequency: 'monthly',
        day: 15,
        time: '09:00',
        timeSource: 'morning',
        timezone: 'local',
      },
      deadlineBasis: { date: '2026-02-15', time: '07:00', zone: 'UTC' },
      wakeAt: Date.UTC(2026, 1, 15, 7),
    }),
  );
  store.state.settings.morning = '07:00';
  const basis = store.state.jobs[0].deadlineBasis;
  const result = await engine.dispatch({
    type: 'edit',
    id: 'job',
    patch: {
      title: 'Updated',
      recurrence: {
        frequency: 'monthly',
        days: [15],
        time: '07:00',
        timeSource: 'morning',
        timezone: 'local',
      },
    },
  });
  expect(result.ok).toBe(true);
  expect(store.state.jobs[0].deadlineBasis).toEqual(basis);
});

describe('committed commands and maintenance', () => {
  for (const operation of ['restore-archive', 'restore-backup'] as const) {
    it(
      operation + ' reports the restored state when alarm maintenance temporarily fails',
      async () => {
        const { store, browser, engine } = setup(job({ status: 'paused' }));
        const archive = { format: 'snoozer', version: 1, state: store.state };
        let attempts = 0;
        browser.alarm = async () => {
          if (++attempts === 1) throw new Error('Alarm unavailable');
        };
        const response = await engine.dispatch(
          operation === 'restore-archive'
            ? { type: operation, text: JSON.stringify(archive) }
            : { type: operation, index: 0 },
        );
        expect(response).toMatchObject({
          ok: true,
          warning: expect.stringContaining('Alarm unavailable'),
          state: { jobs: [{ id: 'job' }] },
        });
        const retry = await engine.dispatch({ type: 'reconcile' });
        expect(retry.ok).toBe(true);
        expect(retry).not.toHaveProperty('warning');
        expect(attempts).toBe(2);
      },
    );
  }
  it('preserves capture results when the alarm fails after the source closes', async () => {
    const { browser, engine } = setup(job({ status: 'paused' }));
    const tabId = browser.add('https://example.com/capture');
    browser.alarm = async () => {
      throw new Error('Alarm unavailable');
    };
    const response = await engine.dispatch({
      type: 'capture',
      request: {
        scope: 'tab',
        tabId,
        windowId: 1,
        wakeAt: now + 86400000,
        requestId: 'example-capture',
      },
    });
    expect(response).toMatchObject({
      ok: true,
      warning: expect.any(String),
      data: { ids: [expect.any(String)], excluded: 0 },
    });
    expect(browser.items.has(tabId)).toBe(false);
  });
  it('an unavailable cleanup inventory does not block due work or erase the cleanup receipt', async () => {
    const { store, browser, engine } = setup(job());
    const marker = browser.marker('old:anchor');
    const tabId = browser.add(marker);
    const receipt = { marker, session: browser.sessionId, windowId: 1, tabId };
    store.state.cleanup = [receipt];
    const originalTab = browser.tab.bind(browser);
    browser.tab = async (id) => {
      if (id === tabId) throw new Error('Tab inventory unavailable');
      return originalTab(id);
    };
    const response = await engine.dispatch({ type: 'reconcile' });
    expect(response).toMatchObject({ ok: true, warning: expect.stringContaining('cleanup') });
    expect(store.state.history.map((h) => h.action)).toEqual(['woke']);
    expect(store.state.cleanup).toContainEqual(receipt);
    browser.tab = originalTab;
    expect((await engine.dispatch({ type: 'reconcile' })).ok).toBe(true);
    expect(store.state.cleanup).toEqual([]);
    expect(browser.opened).toBe(1);
  });
});

describe('reviewed dashboard commands', () => {
  it('rejects every old mutation after archive replacement even when IDs and revisions match', async () => {
    const { engine, store, browser } = setup(job({ status: 'paused' }));
    const view = await store.load();
    const archive = JSON.stringify({ format: 'snoozer', version: 1, state: view });
    const restored = await engine.dispatch({ type: 'restore-archive', text: archive });
    expect(restored.ok).toBe(true);
    const after = await store.load();
    expect(after.generation).toBeTruthy();
    const commands: Command[] = [
      { type: 'wake', ids: ['job'] },
      { type: 'pause', ids: ['job'], paused: false },
      { type: 'activate', ids: ['job'] },
      { type: 'delete', ids: ['job'] },
      { type: 'undo', ids: ['job'] },
      { type: 'edit', id: 'job', patch: { title: 'Another title' } },
      { type: 'recover', id: 'job', action: 'complete' },
      { type: 'resnooze', id: 'entry', wakeAt: now + 86400000 },
      { type: 'import', text: '[]' },
      { type: 'settings', patch: { theme: 'dark' } },
      { type: 'restore-archive', text: archive },
      { type: 'restore-backup', index: 0 },
    ];
    for (const command of commands) {
      const response = await engine.dispatch({ ...command, reviewed: reviewedView(view, command) });
      expect(response, command.type).toMatchObject({ ok: false, staleView: true });
    }
    expect(await store.load()).toEqual(after);
    expect(browser.opened).toBe(0);
    const repair: Command = { type: 'restore-archive', text: archive };
    expect(
      await engine.dispatch({ ...repair, reviewed: reviewedView(undefined, repair) }),
    ).toMatchObject({ ok: false, staleView: true });
  });

  it('rejects a changed member before any bulk effect, while unrelated edits remain valid', async () => {
    const { engine, store, browser } = setup(job({ status: 'paused' }));
    store.state.jobs.push(job({ id: 'other', status: 'paused' }));
    const before = await store.load();
    await engine.dispatch({ type: 'edit', id: 'other', patch: { title: 'Another title' } });
    for (const command of [
      { type: 'wake', ids: ['job', 'other'] },
      { type: 'pause', ids: ['job', 'other'], paused: false },
      { type: 'activate', ids: ['job', 'other'] },
      { type: 'delete', ids: ['job', 'other'] },
    ] satisfies Command[]) {
      expect(
        await engine.dispatch({ ...command, reviewed: reviewedView(before, command) }),
      ).toMatchObject({ ok: false, staleView: true });
    }
    expect(browser.opened).toBe(0);
    const remove: Command = { type: 'delete', ids: ['job'] };
    const undo: Command = { type: 'undo', ids: ['job'] };
    expect((await engine.dispatch({ ...remove, reviewed: reviewedView(before, remove) })).ok).toBe(
      true,
    );
    const trash = await store.load();
    expect((await engine.dispatch({ ...undo, reviewed: reviewedView(trash, undo) })).ok).toBe(true);
    expect(
      await engine.dispatch({ ...remove, reviewed: reviewedView(before, remove) }),
    ).toMatchObject({ ok: false, staleView: true });
    await engine.dispatch(remove);
    expect(await engine.dispatch({ ...undo, reviewed: reviewedView(trash, undo) })).toMatchObject({
      ok: false,
      staleView: true,
    });
  });

  it('requires renewed consent for a new failure even when resuming the same capture', async () => {
    const capture = {
      session: 'prior-session',
      sources: [{ id: 99, url: 'https://example.com/a', closed: false }],
    };
    const { engine, store, browser } = setup(job({ status: 'recovery', capture }));
    const view = await store.load();
    const resume: Command = { type: 'recover', id: 'job', action: 'resume' };
    expect((await engine.dispatch({ ...resume, reviewed: reviewedView(view, resume) })).ok).toBe(
      true,
    );
    expect(store.state.jobs[0].status).toBe('recovery');
    for (const action of ['resume', 'retry', 'complete'] as const) {
      const choice: Command = { type: 'recover', id: 'job', action };
      expect(
        await engine.dispatch({ ...choice, reviewed: reviewedView(view, choice) }),
      ).toMatchObject({ ok: false, staleView: true });
    }
    expect(store.state.jobs[0].capture).toMatchObject(capture!);
    expect(browser.opened).toBe(0);
  });
});

it('full replacement requires the entire reviewed revision even on the same dataset', async () => {
  const { store, engine } = setup(job({ status: 'paused' }));
  const view = await store.load();
  const text = JSON.stringify({ format: 'snoozer', version: 1, state: view });
  await engine.dispatch({
    type: 'schedule-link',
    url: 'https://example.com/new',
    wakeAt: now + 60000,
    requestId: 'new-link',
  });
  const after = await store.load();
  for (const command of [
    { type: 'restore-backup', index: 0 },
    { type: 'restore-archive', text },
  ] satisfies Command[]) {
    expect(
      await engine.dispatch({ ...command, reviewed: reviewedView(view, command) }),
    ).toMatchObject({ ok: false, staleView: true });
  }
  expect(after.jobs).toHaveLength(2);
  expect(await store.load()).toEqual(after);
});

it('a displayed Repeat last startup trigger outlives its original synthetic instant', async () => {
  const { browser, engine, store } = setup(job({ status: 'paused' }));
  const url = 'https://example.com/startup';
  const tabId = browser.add(url);
  const result = await engine.dispatch({
    type: 'repeat-last',
    scope: 'tab',
    tabId,
    windowId: 1,
    expectedUrl: url,
    requestId: 'startup-repeat',
    displayed: {
      schedule: { wakeOnStartup: true, startupRecurring: true, delayMs: 60000 },
      wakeAt: now - 60000,
    },
  });
  expect(result.ok).toBe(true);
  const repeated = store.state.jobs.find((j) => j.members[0].url === url)!;
  expect(repeated).toMatchObject({
    wakeOnStartup: true,
    startupRecurring: true,
    status: 'scheduled',
    startupSession: browser.sessionId,
  });
  expect(repeated.wakeAt).toBeGreaterThan(now);
  expect(browser.items.has(tabId)).toBe(false);
});

it('acknowledges a previously committed wake on the same dataset when its reply was lost', async () => {
  const { store, browser, engine } = setup(job({ status: 'paused' }));
  const view = await store.load();
  const wake: Command = { type: 'wake', ids: ['job'], requestId: 'one-user-click' };
  const sent = { ...wake, reviewed: reviewedView(view, wake) };
  expect((await engine.dispatch(sent)).ok).toBe(true);
  expect(store.state.jobs).toHaveLength(0);
  expect(browser.opened).toBe(1);
  const restarted = new Engine(store, browser, () => now);
  expect((await restarted.dispatch(sent)).ok).toBe(true);
  expect(browser.opened).toBe(1);
  expect(store.state.history).toHaveLength(1);
  expect(await restarted.dispatch({ ...sent, requestId: 'different-user-click' })).toMatchObject({
    ok: false,
    staleView: true,
  });
});

it('a persistently unready marker enters review with its original attempt and can resume once', async () => {
  const { store, browser } = setup(job());
  let clock = now;
  const engine = new Engine(store, browser, () => clock);
  const navigate = browser.navigate.bind(browser);
  const blocked = Object.assign(browser, { navigate: async (): Promise<void | false> => false });
  await engine.dispatch({ type: 'reconcile' });
  const occurrence = store.state.jobs[0].occurrence!.id;
  expect(store.state.jobs[0].occurrence!.progress[0]).toMatchObject({
    phase: 'created',
    preparingSince: now,
  });
  clock += 121_000;
  await engine.dispatch({ type: 'reconcile' });
  expect(store.state.jobs[0]).toMatchObject({ status: 'recovery', occurrence: { id: occurrence } });
  expect(store.state.history).toEqual([]);
  Object.assign(blocked, { navigate });
  await engine.dispatch({ type: 'recover', id: 'job', action: 'resume' });
  await engine.dispatch({ type: 'reconcile' });
  expect(browser.opened).toBe(1);
  expect(store.state.history.map((h) => h.id)).toEqual([occurrence]);
});

it('overlapping reviewed early and consume wakes share the original job, while a later stale click is refused', async () => {
  const series = job({
    wakeAt: now + 86400000,
    recurrence: { frequency: 'daily', time: '12:00', timezone: 'UTC' },
  });
  const { store, browser, engine } = setup(series);
  const view = await store.load();
  const early: Command = { type: 'wake', ids: ['job'], requestId: 'early' };
  const consume: Command = {
    type: 'wake',
    ids: ['job'],
    consume: true,
    expectedWakeAt: series.wakeAt,
    requestId: 'consume',
  };
  const results = await Promise.all(
    [early, consume].map((c) => engine.dispatch({ ...c, reviewed: reviewedView(view, c) })),
  );
  expect(results.every((r) => r.ok)).toBe(true);
  expect(store.state.jobs[0].wakeAt).toBe(series.wakeAt + 86400000);
  expect(browser.opened).toBe(1);
  expect(store.state.history).toHaveLength(1);
  expect(
    await engine.dispatch({ ...consume, requestId: 'late', reviewed: reviewedView(view, consume) }),
  ).toMatchObject({ ok: false, staleView: true });
  expect(browser.opened).toBe(1);
  expect(store.state.jobs[0].wakeAt).toBe(series.wakeAt + 86400000);
});

it('keeps a receipt for a one-time member already opened by an overlapping automatic wake', async () => {
  const { engine, browser, store } = setup(job());
  const view = await store.load();
  const manual: Command = { type: 'wake', ids: ['job'], requestId: 'overlapping-click' };
  const reviewed = { ...manual, reviewed: reviewedView(view, manual) };
  const results = await Promise.all([
    engine.dispatch({ type: 'reconcile' }),
    engine.dispatch(reviewed),
  ]);
  expect(results.every((r) => r.ok)).toBe(true);
  expect(store.state.jobs).toHaveLength(0);
  expect((await new Engine(store, browser, () => now).dispatch(reviewed)).ok).toBe(true);
  expect(browser.opened).toBe(1);
});

it('cross-session cleanup retires known old identities and leaves a sole surviving marker copy open', async () => {
  const { store, browser, engine } = setup(job({ status: 'paused' }));
  const marker = browser.marker('operation:anchor');
  const original = browser.add(marker);
  const copy = browser.add(marker);
  store.state.cleanup = [
    { marker, session: browser.sessionId, windowId: 1, tabId: original },
    { marker, session: browser.sessionId, windowId: 1 },
  ];
  await (
    await browser.requestClose(original)
  ).closed;
  browser.sessionId = 'different-session';
  expect((await engine.dispatch({ type: 'reconcile' })).ok).toBe(true);
  expect(browser.items.get(copy)?.url).toBe(marker);
  expect(store.state.cleanup).toEqual([]);
});

it('observes an already-delivered navigating sibling after a different member loses its placeholder', async () => {
  const j = job({ kind: 'window' });
  j.members.push({ ...j.members[0], id: 'second', url: 'https://example.com/second' });
  const { engine, store, browser } = setup(j);
  const originalNavigate = browser.navigate.bind(browser);
  Object.assign(browser, {
    navigate: async (id: number, m: Member, marker: string, windowId: number) => {
      if (m.id === j.members[0].id) return false;
      return originalNavigate(id, m, marker, windowId);
    },
  });
  const save = store.save.bind(store);
  store.save = async (s) => {
    if (s.jobs[0]?.occurrence?.progress[1]?.phase === 'loading')
      throw new Error('lost post-dispatch checkpoint');
    return save(s);
  };
  expect((await engine.dispatch({ type: 'reconcile' })).ok).toBe(false);
  const [first, second] = store.state.jobs[0].occurrence!.progress;
  expect(first.phase).toBe('created');
  expect(second.phase).toBe('navigating');
  expect(browser.items.get(second.tabId!)?.url).toBe(j.members[1].url);
  store.save = save;
  browser.navigate = originalNavigate;
  browser.items.get(first.tabId!)!.url = 'https://example.com/user-changed';
  const restarted = new Engine(store, browser, () => now);
  expect((await restarted.dispatch({ type: 'reconcile' })).ok).toBe(true);
  expect(store.state.jobs[0].status).toBe('recovery');
  expect(browser.opened).toBe(1);
  expect(browser.items.get(first.tabId!)?.url).toBe('https://example.com/user-changed');
  expect(store.state.jobs[0].occurrence!.progress[1].phase).toBe('done');
});

it.each([false, true])(
  'records manual Recovery delivery across a worker restart (lost acknowledgement: %s)',
  async (interrupted) => {
    const { store, browser, engine } = setup(
      job({
        status: 'recovery',
        occurrence: {
          id: 'once',
          scheduledAt: now,
          consume: true,
          session: 'first',
          phase: 'queued',
          anchor: 'chrome-extension://example/marker.html#once%3Aanchor',
          progress: [
            {
              memberId: 'member',
              phase: 'pending',
              marker: 'chrome-extension://example/marker.html#once%3Amember',
            },
          ],
        },
      }),
    );
    let manuallyOpened = 0;
    browser.openReviewedPage = async () => {
      manuallyOpened++;
      return undefined;
    };
    const save = store.save.bind(store);
    store.save = async (state) => {
      if (interrupted && state.jobs[0]?.occurrence?.progress[0].phase === 'manual-opened')
        throw new Error('Stopped before recording acknowledgement');
      await save(state);
    };
    const open: Command = {
      type: 'open-recovery-page',
      id: 'job',
      memberId: 'member',
      active: true,
    };
    const opened = await engine.dispatch({
      ...open,
      reviewed: reviewedView(await store.load(), open),
    });
    expect(opened.ok, JSON.stringify(opened)).toBe(!interrupted);
    store.save = save;
    const restarted = new Engine(store, browser, () => now);
    expect(
      (await restarted.dispatch({ ...open, reviewed: reviewedView(await store.load(), open) })).ok,
    ).toBe(false);
    const finish: Command = { type: 'recover', id: 'job', action: 'resume' };
    await restarted.dispatch({ ...finish, reviewed: reviewedView(await store.load(), finish) });
    if (interrupted) {
      expect(store.state.jobs[0]).toMatchObject({
        status: 'recovery',
        error: expect.stringContaining('Check your open tabs'),
      });
      const complete: Command = { ...finish, action: 'complete' };
      expect(
        (
          await restarted.dispatch({
            ...complete,
            reviewed: reviewedView(await store.load(), complete),
          })
        ).ok,
      ).toBe(true);
    }
    expect(store.state.jobs).toHaveLength(0);
    expect(store.state.history.map((h) => h.id)).toEqual(['once']);
    expect(manuallyOpened).toBe(1);
    expect(browser.counter).toBe(0);
  },
);
