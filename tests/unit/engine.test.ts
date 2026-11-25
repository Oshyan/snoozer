import { describe, it, expect } from 'vitest';
import { Engine } from '../../src/core/engine';
import {
  eligibleUrl,
  emptyState,
  type ImportPreview,
  type State,
  type Job,
  type Member,
} from '../../src/core/model';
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
    if (++this.writes === this.fail) throw new Error('injected storage failure');
    this.state = structuredClone(s);
  }
  async backups() {
    return [];
  }
  async restore() {
    return this.load();
  }
}
class FakeBrowser implements Browser {
  sessionId = 'session-one';
  allowFiles = true;
  items = new Map<number, chrome.tabs.Tab>();
  counter = 10;
  windows = 0;
  opens = 0;
  closed: number[] = [];
  alarmAt?: number;
  notifyFails = false;
  createFail = false;
  closeFails = false;
  afterCreate?: () => void;
  async fileAccessAllowed() {
    return this.allowFiles;
  }
  async session() {
    return this.sessionId;
  }
  async tabs(windowId?: number) {
    return structuredClone(
      [...this.items.values()].filter((t) => windowId === undefined || t.windowId === windowId),
    );
  }
  async tab(n: number) {
    return structuredClone(this.items.get(n));
  }
  async window(n: number) {
    return {
      id: n,
      type: 'normal',
      incognito: false,
      width: 1000,
      height: 800,
    } as chrome.windows.Window;
  }
  async group() {
    return {
      id: 1,
      title: 'Example group',
      color: 'green',
      collapsed: false,
    } as chrome.tabGroups.TabGroup;
  }
  async close(n: number) {
    if (this.closeFails) throw new Error('close failed');
    this.closed.push(n);
    this.items.delete(n);
  }
  add(url: string, windowId = 1) {
    const id = ++this.counter;
    this.items.set(id, {
      id,
      url,
      windowId,
      index: this.items.size,
      active: false,
      pinned: false,
      highlighted: true,
      incognito: false,
    } as chrome.tabs.Tab);
    return id;
  }
  private births = new Map<string, { windowId: number; tabId: number }>();
  async windowBirth(marker: string) {
    return this.births.get(marker);
  }
  async createAnchor(kind: Job['kind'], url: string) {
    if (this.createFail) throw new Error('create rejected');
    const windowId = kind === 'window' ? 100 + ++this.windows : 1;
    const tabId = this.add(url, windowId);
    this.births.set(url, { tabId, windowId });
    this.afterCreate?.();
    return { windowId, tabId };
  }
  async createTab(windowId: number, url: string) {
    const n = this.add(url, windowId);
    this.afterCreate?.();
    return n;
  }
  async navigate(n: number, m: Member) {
    this.opens++;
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
  async notify() {
    if (this.notifyFails) throw new Error('notify failed');
  }
  async alarm(when?: number) {
    this.alarmAt = when;
  }
  marker(token: string) {
    return 'chrome-extension://example/marker.html#' + encodeURIComponent(token);
  }
}
const now = Date.UTC(2026, 0, 15, 12);
function job(n = 0, patch: Partial<Job> = {}): Job {
  return {
    id: 'job' + n,
    revision: 0,
    title: 'Example',
    kind: 'tab',
    members: [
      {
        id: 'member' + n,
        url: 'https://example.com/' + n,
        title: 'Example',
        pinned: false,
        active: true,
      },
    ],
    wakeAt: now - 1000,
    createdAt: now - 10000,
    updatedAt: now - 10000,
    status: 'scheduled',
    ...patch,
  };
}
function setup(jobs: Job[] = []) {
  const store = new Memory(),
    browser = new FakeBrowser();
  store.state.jobs = jobs;
  store.state.settings.notifications = false;
  const engine = new Engine(store, browser, () => now);
  return { store, browser, engine };
}
const capture = (tabId: number, scope: 'tab' | 'window' = 'tab') => ({
  type: 'capture' as const,
  request: { scope, windowId: 1, tabId, wakeAt: now + 10000, requestId: 'capture-one' },
});
describe('durable engine invariants', () => {
  it('twenty pending sites leave capacity for newly due jobs and idle checks do not write state', async () => {
    const { store, browser, engine } = setup(Array.from({ length: 21 }, (_, i) => job(i)));
    browser.confirmNavigation = async (id) =>
      browser.items.get(id)?.url === 'https://example.com/20';
    await engine.dispatch({ type: 'reconcile' });
    expect(store.state.jobs.filter((j) => j.status === 'restoring')).toHaveLength(20);
    await engine.dispatch({ type: 'reconcile' });
    expect(store.state.history.map((h) => h.job.id)).toEqual(['job20']);
    const writes = store.writes;
    await engine.dispatch({ type: 'reconcile' });
    expect(store.writes).toBe(writes);
    expect(browser.opens).toBe(21);
  });
  it('requires explicit overlap review for changed exports while exact replay stays inert', async () => {
    const { engine, store } = setup();
    const text = JSON.stringify([
      {
        url: 'https://example.com/import',
        title: 'Example',
        when: now + 60000,
        sleepStart: now - 1000,
        type: 'custom',
      },
    ]);
    expect((await engine.dispatch({ type: 'import', text })).ok).toBe(true);
    const changed = text + ' ';
    expect((await engine.dispatch({ type: 'import', text: changed })).ok).toBe(false);
    expect(store.state.jobs).toHaveLength(1);
    const preview = await engine.dispatch({ type: 'preview-import', text: changed });
    expect(preview.ok && (preview.data as { conflicts: unknown[] }).conflicts).toHaveLength(1);
    expect(
      (await engine.dispatch({ type: 'import', text: changed, allowDuplicates: true })).ok,
    ).toBe(false);
    expect(
      (
        await engine.dispatch({
          type: 'import',
          text: changed,
          allowDuplicates: true,
          planId: preview.ok ? (preview.data as ImportPreview).planId : '',
        })
      ).ok,
    ).toBe(true);
    await engine.dispatch({ type: 'import', text: changed });
    expect(store.state.jobs).toHaveLength(2);
  });
  it.each(['scheduled', 'paused'] as const)(
    'retrying an interrupted early wake keeps the %s series and its due time',
    async (status) => {
      const wakeAt = now + 3_600_000;
      const series = job(1, {
        status,
        wakeAt,
        recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
      });
      const { engine, store, browser } = setup([series]);
      browser.createFail = true;
      await engine.dispatch({ type: 'wake', ids: [series.id] });
      expect(store.state.jobs[0]).toMatchObject({
        status: 'recovery',
        occurrence: { consume: false, returnStatus: status },
      });
      browser.createFail = false;
      expect((await engine.dispatch({ type: 'recover', id: series.id, action: 'retry' })).ok).toBe(
        true,
      );
      expect(store.state.jobs).toHaveLength(1);
      expect(store.state.jobs[0]).toMatchObject({ id: series.id, status, wakeAt });
      expect(store.state.history).toHaveLength(1);
      expect(browser.opens).toBe(1);
    },
  );
  it('keeps the original recovery record if the replacement intent cannot be saved', async () => {
    const series = job();
    const { engine, store, browser } = setup([series]);
    browser.createFail = true;
    await engine.dispatch({ type: 'reconcile' });
    const original = structuredClone(store.state.jobs[0]);
    expect(original.status).toBe('recovery');
    browser.createFail = false;
    // Reject the replacement intent itself, regardless of any other writes.
    const save = store.save.bind(store);
    store.save = async (state) => {
      if (state.jobs[0]?.status === 'restoring') throw new Error('replacement write failed');
      await save(state);
    };
    expect((await engine.dispatch({ type: 'recover', id: series.id, action: 'retry' })).ok).toBe(
      false,
    );
    expect(store.state.jobs[0]).toEqual(original);
    expect(browser.items.size).toBe(0);
  });
  it('never closes a tab if the initial save rejects', async () => {
    const { store, browser, engine } = setup();
    const tab = browser.add('https://example.com/one');
    store.fail = 1;
    expect((await engine.dispatch(capture(tab))).ok).toBe(false);
    expect(browser.closed).toHaveLength(0);
    expect(store.state.jobs).toHaveLength(0);
  });
  it('leaves all selected tabs open when local file access is denied', async () => {
    const { store, browser, engine } = setup();
    browser.allowFiles = false;
    const tab = browser.add('file:///tmp/snoozer-example.html');
    browser.add('https://example.com/selected');
    const command = capture(tab);
    command.request.scope = 'window';
    const result = await engine.dispatch(command);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('Allow access to file URLs'),
    });
    expect(browser.closed).toHaveLength(0);
    expect(browser.items.size).toBe(2);
    expect(store.state.jobs).toHaveLength(0);
  });
  it('persists before every close and capture replay is idempotent', async () => {
    const { store, browser, engine } = setup();
    const tab = browser.add('https://example.com/one');
    const close = browser.close.bind(browser);
    browser.close = async (n) => {
      expect(store.state.jobs[0].capture?.sources[0].url).toBe('https://example.com/one');
      await close(n);
    };
    expect((await engine.dispatch(capture(tab))).ok).toBe(true);
    await engine.dispatch(capture(tab));
    expect(store.state.jobs).toHaveLength(1);
    expect(browser.closed).toEqual([tab]);
  });
  it('rejects inherited request IDs rather than skipping capture', async () => {
    const { store, browser, engine } = setup();
    const tab = browser.add('https://example.com/one');
    const c = capture(tab);
    c.request.requestId = 'toString';
    expect((await engine.dispatch(c)).ok).toBe(true);
    expect(store.state.jobs).toHaveLength(1);
  });
  it('retains capture intent when close fails', async () => {
    const { store, browser, engine } = setup();
    const tab = browser.add('https://example.com/one');
    browser.closeFails = true;
    await engine.dispatch(capture(tab));
    expect(store.state.jobs[0].status).toBe('recovery');
    expect(browser.items.has(tab)).toBe(true);
  });
  it('resumes capture after closure acknowledgement was not persisted', async () => {
    const { store, browser, engine } = setup();
    const tab = browser.add('https://example.com/one');
    store.fail = 2;
    await engine.dispatch(capture(tab));
    expect(store.state.jobs[0].status).toBe('capturing');
    expect(browser.items.has(tab)).toBe(false);
    await new Engine(store, browser, () => now).dispatch({ type: 'reconcile' });
    expect(store.state.jobs[0].status).toBe('scheduled');
    expect(browser.closed).toEqual([tab]);
  });
  it('does not close stale source IDs after a browser restart', async () => {
    const { store, browser, engine } = setup();
    const tab = browser.add('https://example.com/one');
    store.fail = 2;
    await engine.dispatch(capture(tab));
    browser.sessionId = 'session-two';
    browser.items.set(tab, {
      id: tab,
      url: 'https://example.com/unrelated',
      windowId: 1,
    } as chrome.tabs.Tab);
    await new Engine(store, browser, () => now).dispatch({ type: 'reconcile' });
    expect(store.state.jobs[0].status).toBe('recovery');
    expect(browser.items.has(tab)).toBe(true);
  });
  it('restores a job once under overlapping wake and reconciliation', async () => {
    const { store, browser, engine } = setup([job()]);
    await Promise.all([
      engine.dispatch({ type: 'reconcile' }),
      engine.dispatch({ type: 'wake', ids: ['job0'] }),
    ]);
    expect(browser.opens).toBe(1);
    expect(store.state.jobs).toHaveLength(0);
  });
  it('coalesces manual wake queued behind automatic recurring wake', async () => {
    const { store, browser, engine } = setup([
      job(0, { recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' } }),
    ]);
    await Promise.all([
      engine.dispatch({ type: 'reconcile' }),
      engine.dispatch({ type: 'wake', ids: ['job0'] }),
    ]);
    expect(browser.opens).toBe(1);
    expect(store.state.jobs[0].wakeAt).toBeGreaterThan(now);
  });
  it('manual wake of due recurrence consumes the due occurrence', async () => {
    const { store, browser, engine } = setup([
      job(0, { recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' } }),
    ]);
    await Promise.all([
      engine.dispatch({ type: 'wake', ids: ['job0'] }),
      engine.dispatch({ type: 'reconcile' }),
    ]);
    expect(browser.opens).toBe(1);
    expect(store.state.jobs[0].wakeAt).toBeGreaterThan(now);
  });
  it('early recurring wake keeps the next occurrence', async () => {
    const due = now + 999999;
    const { store, browser, engine } = setup([
      job(0, { wakeAt: due, recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' } }),
    ]);
    await engine.dispatch({ type: 'wake', ids: ['job0'] });
    expect(browser.opens).toBe(1);
    expect(store.state.jobs[0].wakeAt).toBe(due);
  });
  it('notifications cannot reverse completion', async () => {
    const { store, browser, engine } = setup([job()]);
    store.state.settings.notifications = true;
    browser.notifyFails = true;
    await engine.dispatch({ type: 'reconcile' });
    await engine.dispatch({ type: 'reconcile' });
    expect(browser.opens).toBe(1);
    expect(store.state.jobs).toHaveLength(0);
  });
  it('alarm rejection cannot reverse completion', async () => {
    const { store, browser, engine } = setup([job()]);
    browser.alarm = async () => {
      throw new Error('alarms failed');
    };
    expect((await engine.dispatch({ type: 'reconcile' })).ok).toBe(true);
    expect(store.state.jobs).toHaveLength(0);
    expect(browser.opens).toBe(1);
  });
  it('resumes an acknowledged marker window after lost persistence', async () => {
    const { store, browser, engine } = setup([job(0, { kind: 'window' })]);
    store.fail = 2;
    expect((await engine.dispatch({ type: 'reconcile' })).ok).toBe(false);
    expect(browser.windows).toBe(1);
    await new Engine(store, browser, () => now).dispatch({ type: 'reconcile' });
    expect(browser.windows).toBe(1);
    expect(browser.opens).toBe(1);
    expect(store.state.jobs).toHaveLength(0);
  });
  it('uncertain creation never causes automatic replay', async () => {
    const { store, browser, engine } = setup([job()]);
    browser.createFail = true;
    await engine.dispatch({ type: 'reconcile' });
    browser.createFail = false;
    await engine.dispatch({ type: 'reconcile' });
    expect(store.state.jobs[0].status).toBe('recovery');
    expect(browser.opens).toBe(0);
  });
  it('recovery after navigation commit failure recognizes same-session output', async () => {
    const { store, browser, engine } = setup([job()]);
    const navigate = browser.navigate.bind(browser);
    browser.navigate = async (n, m) => {
      await navigate(n, m);
      store.fail = store.writes + 1;
    };
    await engine.dispatch({ type: 'reconcile' });
    expect(browser.opens).toBe(1);
    store.fail = Infinity;
    await new Engine(store, browser, () => now).dispatch({ type: 'reconcile' });
    expect(browser.opens).toBe(1);
    expect(store.state.jobs).toHaveLength(0);
  });
  it('cross-session uncertainty preserves opened records instead of replaying', async () => {
    const { store, browser, engine } = setup([job()]);
    const navigate = browser.navigate.bind(browser);
    browser.navigate = async (n, m) => {
      await navigate(n, m);
      store.fail = store.writes + 1;
    };
    await engine.dispatch({ type: 'reconcile' });
    browser.sessionId = 'other-session';
    store.fail = Infinity;
    await new Engine(store, browser, () => now).dispatch({ type: 'reconcile' });
    expect(browser.opens).toBe(1);
    expect(store.state.jobs[0].status).toBe('recovery');
  });
  it('manual completion preserves a navigating tab that still shows its old marker', async () => {
    const { store, browser, engine } = setup([job()]);
    const saved = store.state.jobs[0];
    const anchor = browser.marker('operation:anchor');
    const marker = browser.marker('operation:' + saved.members[0].id);
    const anchorId = browser.add(anchor);
    const navigatingId = browser.add(marker);
    saved.status = 'recovery';
    saved.occurrence = {
      id: 'operation',
      scheduledAt: saved.wakeAt,
      consume: true,
      session: browser.sessionId,
      phase: 'restoring',
      anchor,
      anchorId,
      windowId: 1,
      progress: [
        { memberId: saved.members[0].id, phase: 'navigating', marker, tabId: navigatingId },
      ],
    };
    expect((await engine.dispatch({ type: 'recover', id: saved.id, action: 'complete' })).ok).toBe(
      true,
    );
    expect(browser.closed).toEqual([anchorId]);
    expect(browser.items.has(navigatingId)).toBe(true);
    expect(store.state.cleanup).toEqual([]);
  });
  it('retiring an occurrence cleans only its own placeholders', async () => {
    const { store, browser, engine } = setup();
    const anchor = browser.marker('retired:anchor');
    store.state.cleanup = [
      anchor,
      { occurrenceId: 'retired', memberId: 'member' },
      { occurrenceId: 'retired', memberId: 'navigating' },
    ];
    const oldAnchor = browser.add(anchor);
    const oldMember = browser.add(browser.marker('retired:member'));
    const otherOccurrence = browser.add(browser.marker('retired-another:member'));
    const foreign = browser.add('chrome-extension://other/marker.html#retired%3Amember');
    const acknowledged = browser.add(browser.marker('retired:done'));
    const leaving = browser.add(browser.marker('retired:navigating'));
    browser.items.get(leaving)!.pendingUrl = 'https://example.com/new-page';
    expect((await engine.dispatch({ type: 'reconcile' })).ok).toBe(true);
    expect(browser.closed).toEqual([oldAnchor, oldMember]);
    expect([...browser.items.keys()]).toEqual([otherOccurrence, foreign, acknowledged, leaving]);
    expect(store.state.cleanup).toEqual([]);
  });
  it('cleans committed anchor markers on later activation', async () => {
    const { store, browser, engine } = setup([job()]);
    const close = browser.close.bind(browser);
    browser.close = async () => {
      throw new Error('cleanup interruption');
    };
    await engine.dispatch({ type: 'reconcile' });
    expect(store.state.jobs).toHaveLength(0);
    expect((await browser.tabs()).some((t) => t.url?.includes('marker.html'))).toBe(true);
    browser.close = close;
    await engine.dispatch({ type: 'reconcile' });
    expect((await browser.tabs()).some((t) => t.url?.includes('marker.html'))).toBe(false);
  });
  it('restores windows without merging, preserving duplicate members', async () => {
    const one = job(0, { kind: 'window' });
    one.members.push({ ...one.members[0], id: 'another' });
    const { store, browser, engine } = setup([one, job(1, { kind: 'window' })]);
    await engine.dispatch({ type: 'reconcile' });
    expect(browser.windows).toBe(2);
    expect(browser.opens).toBe(3);
    expect(store.state.jobs).toHaveLength(0);
    expect((await browser.tabs()).some((t) => t.url?.includes('marker.html'))).toBe(false);
  });
  it('processes sixty due recurring jobs without replay', async () => {
    const { store, browser, engine } = setup(
      Array.from({ length: 60 }, (_, i) =>
        job(i, { recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' } }),
      ),
    );
    await Promise.all([1, 2, 3, 4].map(() => engine.dispatch({ type: 'reconcile' })));
    expect(browser.opens).toBe(60);
    expect(store.state.jobs).toHaveLength(60);
    expect(store.state.jobs.every((j) => j.wakeAt > now)).toBe(true);
  });
  it('delete/undo preserves data and requires explicit reactivation', async () => {
    const { store, engine } = setup([job()]);
    await engine.dispatch({ type: 'delete', ids: ['job0'] });
    await engine.dispatch({ type: 'undo', ids: ['job0'] });
    expect(store.state.jobs[0].status).toBe('paused');
  });
  it('invalid edits and settings never reach durable state', async () => {
    const { store, engine } = setup([job()]);
    expect((await engine.dispatch({ type: 'edit', id: 'job0', patch: { wakeAt: NaN } })).ok).toBe(
      false,
    );
    expect(store.writes).toBe(0);
    expect((await engine.dispatch({ type: 'settings', patch: { historyLimit: -1 } })).ok).toBe(
      false,
    );
    expect(store.writes).toBe(0);
  });
  it('startup snoozes do not wake on worker activation and repeat only across sessions', async () => {
    const { store, browser, engine } = setup([
      job(0, { wakeOnStartup: true, startupRecurring: true, startupSession: 'session-one' }),
    ]);
    await engine.dispatch({ type: 'reconcile' });
    expect(browser.opens).toBe(0);
    browser.sessionId = 'extension-reloaded';
    await engine.dispatch({ type: 'reconcile' });
    expect(browser.opens).toBe(0);
    browser.sessionId = 'session-two';
    await engine.dispatch({ type: 'reconcile', browserStarted: true });
    expect(browser.opens).toBe(1);
    expect(store.state.jobs[0].startupSession).toBe('session-two');
    await engine.dispatch({ type: 'reconcile' });
    expect(browser.opens).toBe(1);
    browser.sessionId = 'session-three';
    await engine.dispatch({ type: 'reconcile', browserStarted: true });
    expect(browser.opens).toBe(2);
  });
  it('leaves excluded URLs untouched during window capture', async () => {
    const { store, browser, engine } = setup();
    browser.add('chrome://settings');
    const tab = browser.add('https://example.com/one');
    await engine.dispatch(capture(tab, 'window'));
    expect(store.state.jobs[0].members).toHaveLength(1);
    expect((await browser.tabs())[0].url).toBe('chrome://settings');
  });
});
describe('durable command identities and repeat-last schedules', () => {
  it('replaying a manual wake request after engine restart does not reopen a recurring occurrence', async () => {
    const { store, browser, engine } = setup([
      job(0, {
        wakeAt: now + 86400000,
        recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
      }),
    ]);
    const command = { type: 'wake' as const, ids: ['job0'], requestId: 'wake-once' };
    expect((await engine.dispatch(command)).ok).toBe(true);
    expect((await new Engine(store, browser, () => now).dispatch(command)).ok).toBe(true);
    expect(browser.opens).toBe(1);
    expect(store.state.jobs).toHaveLength(1);
    expect(store.state.jobs[0].wakeAt).toBe(now + 86400000);
  });
  it('distinct deliberate early-wake request IDs remain independent actions', async () => {
    const { store, browser, engine } = setup([
      job(0, {
        wakeAt: now + 86400000,
        recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
      }),
    ]);
    expect(
      (await engine.dispatch({ type: 'wake', ids: ['job0'], requestId: 'first-open' })).ok,
    ).toBe(true);
    expect(
      (
        await new Engine(store, browser, () => now).dispatch({
          type: 'wake',
          ids: ['job0'],
          requestId: 'second-open',
        })
      ).ok,
    ).toBe(true);
    expect(browser.opens).toBe(2);
    expect(store.state.jobs[0].wakeAt).toBe(now + 86400000);
  });
  it('a request whose initial claim never committed can be retried once', async () => {
    const { store, browser, engine } = setup([
      job(0, {
        wakeAt: now + 86400000,
        recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
      }),
    ]);
    const command = { type: 'wake' as const, ids: ['job0'], requestId: 'retry-uncommitted' };
    store.fail = 1;
    expect((await engine.dispatch(command)).ok).toBe(false);
    expect(browser.opens).toBe(0);
    expect(Object.keys(store.state.requests)).toHaveLength(0);
    store.fail = Infinity;
    const fresh = new Engine(store, browser, () => now);
    expect((await fresh.dispatch(command)).ok).toBe(true);
    expect((await fresh.dispatch(command)).ok).toBe(true);
    expect(browser.opens).toBe(1);
  });
  it('repeat-last recomputes tomorrow from the new clock and capture replay stays idempotent', async () => {
    const { store, browser } = setup();
    store.state.settings.timezone = 'UTC';
    store.state.settings.tomorrowTime = '09:00';
    let clock = now;
    const engine = new Engine(store, browser, () => clock);
    const first = browser.add('https://example.com/first');
    expect(
      (
        await engine.dispatch({
          type: 'capture',
          request: {
            scope: 'tab',
            windowId: 1,
            tabId: first,
            wakeAt: Date.UTC(2026, 0, 16, 9),
            preset: 'tomorrow',
            requestId: 'first-capture',
          },
        })
      ).ok,
    ).toBe(true);
    clock = Date.UTC(2026, 0, 20, 12);
    const second = browser.add('https://example.com/second');
    const command = {
      type: 'repeat-last' as const,
      scope: 'tab' as const,
      windowId: 1,
      tabId: second,
      requestId: 'repeat-capture',
    };
    expect((await engine.dispatch(command)).ok).toBe(true);
    clock += 3600000;
    expect((await new Engine(store, browser, () => clock).dispatch(command)).ok).toBe(true);
    expect(store.state.jobs).toHaveLength(2);
    expect(store.state.jobs[1].wakeAt).toBe(Date.UTC(2026, 0, 21, 9));
    expect(browser.closed).toEqual([first, second]);
  });
  it('cleanup remains durable when history retention is disabled', async () => {
    const { store, browser, engine } = setup([job()]);
    store.state.settings.historyLimit = 0;
    browser.closeFails = true;
    expect((await engine.dispatch({ type: 'reconcile' })).ok).toBe(true);
    expect(store.state.history).toHaveLength(0);
    expect(store.state.jobs).toHaveLength(0);
    expect(store.state.cleanup).toHaveLength(1);
    browser.closeFails = false;
    expect((await new Engine(store, browser, () => now).dispatch({ type: 'reconcile' })).ok).toBe(
      true,
    );
    expect(store.state.cleanup).toEqual([]);
    expect((await browser.tabs()).some((t) => t.url?.includes('marker.html'))).toBe(false);
    expect(browser.opens).toBe(1);
  });
});

it('repeats the saved custom clock rule after its shortcut was removed, and rejects stale edits', async () => {
  const store = new Memory();
  const browser = new FakeBrowser();
  let clock = Date.parse('2030-01-01T08:00:00Z');
  const engine = new Engine(store, browser, () => clock);
  const schedule = { kind: 'days-at', days: 0, time: '10:00' } as const;
  const shortcut = { id: 'custom-clock', name: 'At ten', schedule } as const;
  expect(
    (
      await engine.dispatch({
        type: 'settings',
        patch: { timezone: 'UTC', customShortcuts: [shortcut], popupShortcuts: ['custom-clock'] },
      })
    ).ok,
  ).toBe(true);
  const request = capture(browser.add('https://example.com/first')).request;
  expect(
    (
      await engine.dispatch({
        type: 'capture',
        request: {
          ...request,
          wakeAt: Date.parse('2030-01-01T10:00:00Z'),
          customSchedule: schedule,
        },
      })
    ).ok,
  ).toBe(true);
  const expectedShortcuts = { customShortcuts: [shortcut], popupShortcuts: [shortcut.id] };
  expect(
    (
      await engine.dispatch({
        type: 'settings',
        expectedShortcuts,
        patch: { customShortcuts: [], popupShortcuts: [] },
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await engine.dispatch({
        type: 'settings',
        expectedShortcuts,
        patch: { customShortcuts: [shortcut], popupShortcuts: ['custom-clock'] },
      })
    ).ok,
  ).toBe(false);
  clock = Date.parse('2030-01-03T11:00:00Z');
  expect(
    (
      await engine.dispatch({
        type: 'repeat-last',
        scope: 'tab',
        windowId: 1,
        tabId: browser.add('https://example.com/second'),
        requestId: 'repeat-custom',
      })
    ).ok,
  ).toBe(true);
  expect(store.state.jobs.at(-1)?.wakeAt).toBe(Date.parse('2030-01-04T10:00:00Z'));
  expect(store.state.lastSnooze?.customSchedule).toEqual(schedule);
});

it.each([
  ['America/New_York', 'America/Los_Angeles', '14:00', '17:00'],
  ['America/Los_Angeles', 'America/New_York', '17:00', '14:00'],
])(
  'a pending device-time wake follows travel %s to %s exactly once',
  async (from, to, oldHour, newHour) => {
    const original = process.env.TZ;
    try {
      process.env.TZ = from;
      let now = Date.parse(`2030-01-09T${oldHour}Z`);
      const { store, browser } = setup([
        job(1, {
          wakeAt: now,
          recurrence: { frequency: 'daily', time: '09:00', timezone: 'local' },
        }),
      ]);
      const first = new Engine(store, browser, () => now);
      await first.dispatch({ type: 'reconcile' });
      expect(browser.opens).toBe(1);
      process.env.TZ = to;
      const restarted = new Engine(store, browser, () => now);
      now = Date.parse('2030-01-10T12:00Z');
      await restarted.dispatch({ type: 'reconcile' });
      expect(store.state.jobs[0].wakeAt).toBe(Date.parse(`2030-01-10T${newHour}Z`));
      for (const clock of ['14:00', '17:00']) {
        now = Date.parse(`2030-01-10T${clock}Z`);
        await restarted.dispatch({ type: 'reconcile' });
      }
      expect(browser.opens).toBe(2);
      expect(store.state.jobs[0].wakeAt).toBe(Date.parse(`2030-01-11T${newHour}Z`));
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  },
);
it.each(['08:00', '10:00'])(
  'linked morning changes the next occurrence once to %s',
  async (time) => {
    let now = Date.parse('2030-01-09T09:00Z');
    const fixed = Date.parse('2030-02-01T09:00Z');
    const rule = {
      frequency: 'daily',
      time: '09:00',
      timeSource: 'morning',
      timezone: 'UTC',
    } as const;
    const { store, browser } = setup([
      job(1, { wakeAt: now, recurrence: rule }),
      job(2, { wakeAt: fixed, recurrence: rule }),
    ]);
    const engine = new Engine(store, browser, () => now);
    await engine.dispatch({ type: 'reconcile' });
    now = Date.parse('2030-01-10T07:00Z');
    await engine.dispatch({ type: 'settings', patch: { morning: time } });
    expect(browser.alarmAt).toBe(Date.parse(`2030-01-10T${time}Z`));
    const restarted = new Engine(store, browser, () => now);
    for (const hour of ['08:00', '09:00', '10:00']) {
      now = Date.parse(`2030-01-10T${hour}Z`);
      await restarted.dispatch({ type: 'reconcile' });
    }
    expect(browser.opens).toBe(2);
    expect(store.state.jobs[1].wakeAt).toBe(fixed);
  },
);

it('allows title changes on overdue records, rejects new past dates and dates beyond inclusive ends', async () => {
  const due = Date.parse('2030-04-02T09:00Z'),
    old = job(1, {
      wakeAt: due,
      status: 'paused',
      recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC', until: '2030-04-02' },
    });
  const { store, browser } = setup([old]);
  const engine = new Engine(store, browser, () => due + 60000);
  expect(
    (await engine.dispatch({ type: 'edit', id: old.id, patch: { title: 'New title' } })).ok,
  ).toBe(true);
  for (const at of [due - 60000, Date.parse('2030-04-03T00:00Z')])
    expect((await engine.dispatch({ type: 'edit', id: old.id, patch: { wakeAt: at } })).ok).toBe(
      false,
    );
  expect(
    (
      await engine.dispatch({
        type: 'edit',
        id: old.id,
        patch: { wakeAt: Date.parse('2030-04-02T23:59Z') },
      })
    ).ok,
  ).toBe(true);
});

describe('bulk manual wake acceptance and replay', () => {
  const rule = { frequency: 'daily' as const, time: '09:00', timezone: 'UTC' };
  const later = now + 86_400_000;
  const batch = { type: 'wake' as const, ids: ['job0', 'job1', 'job2'], requestId: 'batch' };
  const sample = () =>
    setup([
      job(0, { status: 'paused' }),
      job(1, { wakeAt: later, recurrence: rule }),
      job(2, { status: 'paused', wakeAt: later, recurrence: rule }),
    ]);

  it('rejects an ineligible selection atomically and allows retry after a failed acceptance write', async () => {
    const { store, browser, engine } = sample();
    const before = structuredClone(store.state.jobs);
    expect((await engine.dispatch({ ...batch, consume: 'false' as unknown as boolean })).ok).toBe(
      false,
    );
    expect(store.state.jobs).toEqual(before);
    expect(store.state.requests).toEqual({});
    store.state.jobs[2].status = 'recovery';
    expect((await engine.dispatch(batch)).ok).toBe(false);
    expect(store.state.requests).toEqual({});
    expect(store.state.jobs.slice(0, 2)).toEqual(before.slice(0, 2));
    store.state.jobs[2].status = 'paused';
    store.fail = store.writes + 1;
    expect((await engine.dispatch(batch)).ok).toBe(false);
    expect(store.state.requests).toEqual({});
    expect(store.state.jobs).toEqual(before);
    expect(browser.counter).toBe(10);
    store.fail = Infinity;
    expect((await engine.dispatch(batch)).ok).toBe(true);
    expect(browser.opens).toBe(3);
  });

  it.each([false, true])(
    'recovers a committed selection with lost acknowledgement (consume = %s)',
    async (consume) => {
      const { store, browser, engine } = sample();
      const save = store.save.bind(store);
      store.save = async (s) => {
        await save(s);
        if (s.jobs.every((j) => j.occurrence?.phase === 'queued'))
          throw new Error('lost acknowledgement');
      };
      const command = { ...batch, consume };
      expect((await engine.dispatch(command)).ok).toBe(false);
      expect(browser.opens).toBe(0);
      expect(store.state.jobs.map((j) => j.occurrence?.consume)).toEqual([
        consume,
        consume,
        consume,
      ]);
      expect(Object.keys(store.state.requests)).toHaveLength(3);
      store.save = save;
      browser.sessionId = 'next-browser-session';
      const restarted = new Engine(store, browser, () => now);
      expect((await restarted.dispatch(command)).ok).toBe(true);
      expect((await restarted.dispatch({ type: 'reconcile' })).ok).toBe(true);
      expect(store.state.jobs.map((j) => j.status)).toEqual(['scheduled', 'paused']);
      for (const j of store.state.jobs) {
        if (consume) expect(j.wakeAt).toBeGreaterThan(later);
        else expect(j.wakeAt).toBe(later);
        expect(j.occurrence).toBeUndefined();
      }
      await restarted.dispatch(command);
      expect(browser.opens).toBe(3);
      expect(store.state.history).toHaveLength(3);
    },
  );

  it('freezes each consumption decision at acceptance even if another deadline passes during recovery', async () => {
    const { store, browser, engine } = sample();
    store.state.jobs[0].status = 'scheduled';
    store.state.jobs[0].recurrence = rule;
    store.state.jobs[1].wakeAt = now + 1000;
    store.state.jobs[2].wakeAt = now - 1;
    store.state.settings.historyLimit = 0;
    const save = store.save.bind(store);
    store.save = async (s) => {
      await save(s);
      if (s.jobs.every((j) => j.occurrence?.phase === 'queued')) throw new Error('interrupted');
    };
    await engine.dispatch(batch);
    expect(store.state.jobs.map((j) => j.occurrence?.consume)).toEqual([true, false, false]);
    store.save = save;
    const fresh = new Engine(store, browser, () => now + 2000);
    await fresh.dispatch({ type: 'reconcile' });
    const [due, crossed, paused] = store.state.jobs;
    expect(due.wakeAt).toBeGreaterThan(now + 2000);
    expect(crossed.wakeAt).toBe(now + 1000);
    expect(paused).toMatchObject({ status: 'paused', wakeAt: now - 1 });
    expect(browser.opens).toBe(3);
    // A real scheduled occurrence fell due in the meantime. Only it can still fire.
    await fresh.dispatch({ type: 'reconcile' });
    await fresh.dispatch(batch);
    expect(browser.opens).toBe(4);
    expect(store.state.jobs[1].wakeAt).toBeGreaterThan(now + 2000);
    expect(store.state.history).toEqual([]);
  });
  it('leaves an ambiguous destination in Recovery while completing the rest of a committed batch', async () => {
    const { store, browser, engine } = sample();
    const save = store.save.bind(store);
    store.save = async (s) => {
      await save(s);
      if (s.jobs[0]?.occurrence?.phase === 'opening')
        throw new Error('stopped at the creation boundary');
    };
    await engine.dispatch(batch);
    expect(browser.opens).toBe(0);
    store.save = save;
    const restarted = new Engine(store, browser, () => now);
    expect((await restarted.dispatch({ type: 'reconcile' })).ok).toBe(true);
    expect(store.state.jobs.map((j) => j.status)).toEqual(['recovery', 'scheduled', 'paused']);
    expect(browser.opens).toBe(2);
    await restarted.dispatch(batch);
    expect(browser.opens).toBe(2);
    expect((await restarted.dispatch({ type: 'recover', id: 'job0', action: 'retry' })).ok).toBe(
      true,
    );
    expect(browser.opens).toBe(3);
    expect(new Set(store.state.history.map((h) => h.job.id)).size).toBe(3);
  });

  it('remembers a due recurring job already satisfied by an overlapping alarm when the batch is replayed', async () => {
    const { store, browser, engine } = sample();
    store.state.jobs[1].wakeAt = now - 1;
    const [alarm, manual] = await Promise.all([
      engine.dispatch({ type: 'reconcile' }),
      engine.dispatch(batch),
    ]);
    expect(alarm.ok && manual.ok).toBe(true);
    expect(browser.opens).toBe(3);
    const advanced = store.state.jobs[0].wakeAt;
    expect(advanced).toBeGreaterThan(now);
    await new Engine(store, browser, () => now).dispatch(batch);
    expect(browser.opens).toBe(3);
    expect(store.state.jobs[0].wakeAt).toBe(advanced);
  });
});

describe('browser intent ownership', () => {
  it('preserves a moving source and a legacy capture with no recorded window', async () => {
    for (const windowId of [1, undefined]) {
      const { store, browser, engine } = setup([job()]);
      const saved = store.state.jobs[0];
      const url = saved.members[0].url;
      const tabId = browser.add(url, windowId === undefined ? 1 : 2);
      saved.status = 'capturing';
      saved.capture = {
        session: browser.sessionId,
        windowId,
        sources: [{ id: tabId, url, closed: false }],
      };
      expect((await engine.dispatch({ type: 'reconcile' })).ok).toBe(true);
      expect(store.state.jobs[0].status).toBe('recovery');
      expect(browser.closed).toEqual([]);
    }
  });
  it('only retires the identified marker and preserves ambiguous older marker copies', async () => {
    const { store, browser, engine } = setup();
    const marker = browser.marker('retired:anchor');
    const original = browser.add(marker);
    const copy = browser.add(marker, 2);
    store.state.cleanup = [{ marker, session: browser.sessionId, tabId: original, windowId: 1 }];
    await engine.dispatch({ type: 'reconcile' });
    expect(browser.closed).toEqual([original]);
    const secondCopy = browser.add(marker, 2);
    store.state.cleanup = [marker];
    await engine.dispatch({ type: 'reconcile' });
    expect(browser.items.has(copy) && browser.items.has(secondCopy)).toBe(true);
    expect(store.state.cleanup).toEqual([]);
  });
  it('preserves the full repeat delay even if the displayed preview is older', async () => {
    const { store, browser, engine } = setup();
    const previous = { delayMs: 60000 };
    const tabId = browser.add('https://example.com/repeat');
    expect(
      (
        await engine.dispatch({
          type: 'repeat-last',
          scope: 'tab',
          tabId,
          windowId: 1,
          requestId: 'snapshot',
          displayed: { schedule: previous, wakeAt: now + 12000 },
        })
      ).ok,
    ).toBe(true);
    expect(store.state.jobs[0].wakeAt).toBe(now + 12000);
    expect(store.state.lastSnooze).toEqual(previous);
  });
});
