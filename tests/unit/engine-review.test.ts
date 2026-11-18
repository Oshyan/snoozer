import { describe, it, expect } from 'vitest';
import { Engine } from '../../src/core/engine';
import { emptyState, type State, type Job, type Member } from '../../src/core/model';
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
    store.fail = 6;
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
    await engine.dispatch({ type: 'reconcile' });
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
