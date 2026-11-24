import { describe, it, expect } from 'vitest';
import { Engine } from '../../src/core/engine';
import { eligibleUrl, emptyState, type State, type Job, type Member } from '../../src/core/model';
import type { Store } from '../../src/platform/store';
import type { Browser } from '../../src/platform/browser';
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
  async group() {
    return { id: 1, title: 'Group', color: 'green', collapsed: false } as chrome.tabGroups.TabGroup;
  }
  async close(n: number) {
    this.items.delete(n);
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
  async createAnchor(_kind: Job['kind'], url: string) {
    return { windowId: 1, tabId: this.add(url) };
  }
  async createTab(_window: number, url: string) {
    return this.add(url);
  }
  async navigate(n: number, m: Member) {
    this.opened++;
    Object.assign(this.items.get(n)!, { url: m.url, pinned: m.pinned });
  }
  async find(url: string) {
    return (await this.tabs()).filter((t) => t.url === url);
  }
  async confirmNavigation(id: number) {
    if (!eligibleUrl(this.items.get(id)?.url ?? '')) throw new Error('Navigation did not commit');
    return true;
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
    browser.navigate = async (id, member) => {
      await navigate(id, member);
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
      expect(
        reboundDeadline(
          { ...j, wakeAt: rebased.wakeAt, deadlineBasis: rebased.basis },
          emptyState().settings,
          to,
          clock(reference),
        ),
      ).toBeUndefined();
    });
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
  browser.confirmNavigation = async () => committed;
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
