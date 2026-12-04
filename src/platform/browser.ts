import { WakeNavigations } from './wake-navigation';
import { matchesDestination, wakeGroup, type Job, type Member } from '../core/model';
import {
  openPageTab,
  openPageWindow,
  navigateStagedTab,
  closeSourceTab,
  readTab,
} from './page-access';
export async function readBrowserSession(): Promise<string | undefined> {
  const { session } = await chrome.storage.session.get('session');
  return typeof session === 'string' ? session : undefined;
}

export type Destination = { windowId: number; tabId: number };
export type NavigationState = 'delivered' | 'pending' | 'staged';
export interface Browser {
  session(): Promise<string>;
  fileAccessAllowed(): Promise<boolean>;
  tabs(windowId?: number): Promise<chrome.tabs.Tab[]>;
  tab(id: number): Promise<chrome.tabs.Tab | undefined>;
  window(id: number): Promise<chrome.windows.Window>;
  captureGroups(
    session: string,
    windowId: number,
    ids: number[],
  ): Promise<Map<number, NonNullable<Member['group']>>>;
  requestClose(id: number, windowId: number, url: string): Promise<{ closed: Promise<void> }>;
  birth?(marker: string): Promise<Destination | undefined>;
  forgetBirth?(marker: string): Promise<void>;
  workingWindow(): Promise<number | null>;
  createAnchor(
    kind: Job['kind'],
    url: string,
    workingWindowId: number | null,
    bounds?: Job['bounds'],
  ): Promise<{ windowId: number; tabId: number }>;
  createTab(windowId: number, url: string): Promise<number>;
  navigate(id: number, member: Member, marker: string, windowId: number): Promise<void | false>;
  confirmNavigation(
    id: number,
    windowId: number,
    marker: string,
    destination: string,
    justRequested: boolean,
  ): Promise<NavigationState>;
  watchPending?(ids: number[]): Promise<void>;
  find(url: string): Promise<chrome.tabs.Tab[]>;
  finish(job: Job, ids: number[]): Promise<void | { from: number | null; to: number }>;
  sound?(): Promise<void>;
  retireRecoveryNotices(active: ReadonlySet<string>): Promise<void>;
  openReviewedPage(url: string, active: boolean, windowId?: number): Promise<string | undefined>;
  notify(title: string, message: string, notificationId?: string): Promise<void>;
  alarm(when?: number): Promise<void>;
  marker(token: string): string;
}
export class ChromeBrowser implements Browser {
  private pending = new Set<number>();
  private readonly navigations: WakeNavigations;
  constructor(private readonly navigationChanged?: () => void) {
    this.navigations = new WakeNavigations((id) => {
      if (this.pending.has(id)) navigationChanged?.();
    });
  }
  private readonly changed = (id: number, change: { url?: string; status?: string }) => {
    if ((change.url || change.status === 'complete') && this.pending.has(id))
      this.navigationChanged?.();
  };
  private readonly removed = (id: number) => {
    void this.navigations.forget(id);
    if (this.pending.has(id)) this.navigationChanged?.();
  };
  async watchPending(ids: number[]) {
    if (!this.navigationChanged) return;
    const previous = this.pending;
    this.pending = new Set(ids);
    await this.navigations.retain(this.pending);
    if (!ids.length && previous.size) {
      chrome.tabs.onUpdated.removeListener(this.changed);
      chrome.tabs.onRemoved.removeListener(this.removed);
    } else if (ids.length && !previous.size) {
      chrome.tabs.onUpdated.addListener(this.changed);
      chrome.tabs.onRemoved.addListener(this.removed);
    }
    // Cover a commit between the engine's snapshot and installing the listener.
    for (const id of this.pending) {
      if (!previous.has(id))
        void this.tab(id)
          .then((tab) => {
            if (this.pending.has(id) && !tab?.pendingUrl) this.navigationChanged?.();
          })
          .catch(() => {}); // The watchdog also checks these tabs.
    }
  }
  fileAccessAllowed() {
    return chrome.extension.isAllowedFileSchemeAccess();
  }
  async session() {
    const existing = await readBrowserSession();
    if (existing) return existing;
    const session = crypto.randomUUID();
    await chrome.storage.session.set({ session });
    return session;
  }
  tabs(windowId?: number) {
    return chrome.tabs.query(windowId === undefined ? {} : { windowId });
  }
  tab = readTab;
  window(id: number) {
    return chrome.windows.get(id);
  }
  private async groupSources(session: string, windowId: number, ids: number[]) {
    const saved = ids.length
      ? await chrome.storage.session.get<Record<string, string>>(
          ids.map((id) => 'group-source:' + id),
        )
      : {};
    return new Map(
      ids.map((id) => [id, saved['group-source:' + id] ?? `${session}:${windowId}:${id}`]),
    );
  }
  async captureGroups(session: string, windowId: number, ids: number[]) {
    const [sources, groups] = await Promise.all([
      this.groupSources(session, windowId, ids),
      Promise.all(ids.map((id) => chrome.tabGroups.get(id))),
    ]);
    return new Map(
      groups.map((g) => [
        g.id,
        {
          id: sources.get(g.id)!,
          title: g.title ?? '',
          color: g.color,
          collapsed: g.collapsed,
        },
      ]),
    );
  }
  requestClose = closeSourceTab;
  // Only the first tab-created event during this call may identify its original tab.
  // Missing data, an unrelated creation or unexpected event order leaves the reply unproved.
  private async observeCreation<T>(
    marker: string,
    windowId: number | undefined,
    create: () => Promise<T>,
  ): Promise<T> {
    let expectedWindow = windowId;
    let observed = false;
    let receipt: Promise<void> | undefined;
    const onWindow = (win: chrome.windows.Window) => {
      expectedWindow ??= win.id;
    };
    const onTab = (tab: chrome.tabs.Tab) => {
      if (observed) return;
      observed = true;
      if (
        tab.windowId === expectedWindow &&
        tab.id !== undefined &&
        !tab.incognito &&
        (tab.pendingUrl || tab.url) === marker
      )
        receipt = chrome.storage.session
          .set({ ['birth:' + marker]: { windowId: tab.windowId, tabId: tab.id } })
          .catch(() => {});
    };
    if (windowId === undefined) chrome.windows.onCreated.addListener(onWindow);
    chrome.tabs.onCreated.addListener(onTab);
    try {
      return await create();
    } finally {
      if (windowId === undefined) chrome.windows.onCreated.removeListener(onWindow);
      chrome.tabs.onCreated.removeListener(onTab);
      await receipt;
    }
  }
  async birth(marker: string) {
    const key = 'birth:' + marker;
    return (await chrome.storage.session.get<Record<string, Destination>>(key))[key];
  }
  async forgetBirth(marker: string) {
    // The durable journal now has the IDs. An unreclaimed receipt expires with this session.
    await chrome.storage.session.remove('birth:' + marker).catch(() => {});
  }
  async workingWindow(): Promise<number | null> {
    const last = await chrome.windows
      .getLastFocused({ windowTypes: ['normal'] })
      .catch(() => undefined);
    if (last?.id !== undefined && !last.incognito) return last.id;
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    return windows.find((w) => !w.incognito)?.id ?? null;
  }
  async createAnchor(
    kind: Job['kind'],
    url: string,
    workingWindowId: number | null,
    bounds?: Job['bounds'],
  ) {
    if (kind === 'tab' && workingWindowId !== null) {
      try {
        return { windowId: workingWindowId, tabId: await this.createTab(workingWindowId, url) };
      } catch (error) {
        // Only a missing window proves Chrome did not create this tab.
        if (
          !(error instanceof Error) ||
          !/no window with id|invalid window id/i.test(error.message)
        )
          throw error;
      }
    }
    const created = await this.observeCreation(url, undefined, () =>
      openPageWindow({ url, type: 'normal', focused: false }),
    );
    if (created?.id === undefined || created.tabs?.[0]?.id === undefined)
      throw new Error('The destination window is unavailable.');
    // Placement is optional. The user's available displays may have changed since capture.
    if (bounds)
      await chrome.windows
        .update(created.id, {
          width: Math.max(300, bounds.width),
          height: Math.max(200, bounds.height),
          left: bounds.left,
          top: bounds.top,
        })
        .catch(() => {});
    if (bounds?.state === 'maximized')
      await chrome.windows.update(created.id, { state: 'maximized' }).catch(() => {});
    return { windowId: created.id, tabId: created.tabs[0].id };
  }
  async createTab(windowId: number, url: string) {
    const tab = await this.observeCreation(url, windowId, () =>
      openPageTab({ windowId, url, active: false }),
    );
    if (tab.id === undefined) throw new Error('Chrome did not acknowledge the new tab.');
    return tab.id;
  }
  private async waitForTab(
    id: number,
    ready: (tab: chrome.tabs.Tab) => boolean,
    snapshotAfterMs: number,
  ) {
    const result = Promise.withResolvers<boolean>();
    const check = (tab: chrome.tabs.Tab) => {
      try {
        if (ready(tab)) result.resolve(true);
      } catch (error) {
        result.reject(error);
      }
    };
    const updated = (tabId: number, _change: unknown, tab: chrome.tabs.Tab) => {
      if (tabId === id) check(tab);
    };
    const removed = (tabId: number) => {
      if (tabId === id) result.reject(new Error('The destination tab was closed.'));
    };
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(removed);
    const timer = setTimeout(() => result.resolve(false), snapshotAfterMs);
    try {
      // Subscribe before the snapshot to cover a commit between the two.
      chrome.tabs.get(id).then(check, result.reject);
      return await result.promise;
    } finally {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(removed);
    }
  }
  async confirmNavigation(
    id: number,
    windowId: number,
    marker: string,
    destination: string,
    justRequested: boolean,
  ): Promise<NavigationState> {
    await this.navigations.ready;
    const committed = (tab: chrome.tabs.Tab) => {
      if (tab.windowId !== windowId || tab.incognito)
        throw new Error('The destination tab moved to another window.');
      return (
        matchesDestination(tab.url, destination) ||
        this.navigations.get(id, marker)?.delivered === true
      );
    };
    if (justRequested && (await this.waitForTab(id, committed, 200))) return 'delivered';
    const tab = await this.tab(id);
    if (!tab) throw new Error('The destination tab was closed.');
    if (committed(tab)) return 'delivered';
    if (tab.url === marker && matchesDestination(tab.pendingUrl, destination)) {
      await this.navigations.watch(id, marker, destination, true);
      return 'pending';
    }
    if ((tab.pendingUrl || tab.url) === marker) return 'staged';
    // The tabs snapshot can update before Chrome delivers the commit event.
    if (tab.status === 'loading' && this.navigations.get(id, marker)?.following) return 'pending';
    throw new Error(
      'Chrome opened a different address. Check whether the tab shows the page you wanted.',
    );
  }
  async navigate(id: number, member: Member, marker: string, windowId: number) {
    // A second navigation can be superseded by the initial load of a new
    // background tab, even when tabs.update resolves with the destination pending.
    await this.waitForTab(
      id,
      (tab) => {
        if (tab.windowId !== windowId || tab.incognito)
          throw new Error('The destination tab moved to another window.');
        if (tab.pendingUrl && tab.pendingUrl !== marker)
          throw new Error('The destination tab changed before it was ready.');
        return tab.url === marker && tab.status === 'complete';
      },
      150,
    );
    return navigateStagedTab(id, windowId, marker, member.url, () =>
      this.navigations.watch(id, marker, member.url),
    );
  }
  async find(url: string) {
    return (await this.tabs()).filter((t) => t.url === url || t.pendingUrl === url);
  }
  async finish(job: Job, ids: number[]) {
    const windowId = job.occurrence!.windowId!;
    // Chrome appends newly pinned tabs after existing pins. Network or marker
    // readiness can vary by member, so pin in saved order in this single layout
    // pass, independently of the order navigation requests were accepted.
    let previousPin: chrome.tabs.Tab | undefined;
    for (const [i, member] of job.members.entries()) {
      if (!member.pinned) continue;
      const id = ids[i];
      let tab = await this.tab(id);
      if (!tab || tab.windowId !== windowId || tab.incognito) continue;
      if (!tab.pinned) tab = await chrome.tabs.update(id, { pinned: true });
      if (!tab || tab.windowId !== windowId) continue;
      if (previousPin?.id !== undefined && tab.index < previousPin.index) {
        // An older journal may already have applied pins. Repair only an
        // inversion of our own surviving tabs, rechecking both window IDs.
        const previous = await this.tab(previousPin.id);
        tab = await this.tab(id);
        if (!tab || tab.windowId !== windowId) continue;
        if (
          previous?.windowId === windowId &&
          previous.pinned &&
          tab.pinned &&
          tab.index < previous.index
        ) {
          const moved = await chrome.tabs.move(id, { index: previous.index });
          tab = Array.isArray(moved) ? moved[0] : moved;
        }
      }
      previousPin = tab;
    }
    const groups = new Map<string, { meta: NonNullable<Member['group']>; ids: number[] }>();
    job.members.forEach((m, i) => {
      const meta = wakeGroup(m);
      if (meta) {
        const entry = groups.get(meta.id) ?? { meta, ids: [] };
        entry.ids.push(ids[i]);
        groups.set(meta.id, entry);
      }
    });
    const focus = job.occurrence!.focus ?? 'background';
    // Only a recreated window owns its tab selection. Existing windows keep
    // theirs on background wakes, even when the saved tab used to be active.
    let activate =
      job.kind === 'tab' && focus === 'background'
        ? -1
        : job.members.findIndex((member) => member.active);
    if (focus === 'foreground' && activate < 0) activate = 0;
    for (const { meta, ids: members } of groups.values()) {
      // Grouping can move tabs. Check the destination members and the original
      // group in the same window snapshot immediately before asking Chrome.
      const tabs = await this.tabs(windowId);
      const present = new Set(tabs.map((tab) => tab.id));
      const remaining = members.filter((id) => present.has(id));
      if (!remaining.length) continue;
      const liveGroups = [...new Set(tabs.map((t) => t.groupId).filter((id) => id >= 0))];
      const nativeSource = /^[a-f0-9-]{36}:\d+:\d+$/i.test(meta.id);
      const sources = nativeSource
        ? await this.groupSources(job.occurrence!.session, windowId, liveGroups)
        : undefined;
      let groupId = liveGroups.find((id) => sources?.get(id) === meta.id);
      if (groupId !== undefined) {
        await chrome.tabs.group({
          groupId,
          tabIds: remaining as [number, ...number[]],
        });
        // Activating a tab in a collapsed group would expand the user's group.
        if (
          focus !== 'foreground' &&
          remaining.includes(ids[activate]) &&
          (await chrome.tabGroups.get(groupId)).collapsed
        )
          activate = -1;
        continue;
      }
      groupId = await chrome.tabs.group({
        tabIds: remaining as [number, ...number[]],
        createProperties: { windowId },
      });
      if (nativeSource) await chrome.storage.session.set({ ['group-source:' + groupId]: meta.id });
      await chrome.tabGroups.update(groupId, {
        title: meta.title,
        color: meta.color as chrome.tabGroups.Color,
        collapsed: meta.collapsed,
      });
    }
    if (activate >= 0 && (await this.tab(ids[activate]))?.windowId === windowId) {
      const from = focus === 'foreground' ? await this.workingWindow() : null;
      await chrome.tabs.update(ids[activate], { active: true });
      if (focus === 'foreground') {
        await chrome.windows.update(windowId, { focused: true });
        return { from, to: windowId };
      }
    }
  }
  async sound() {
    const { lastWakeSoundMinute } = await chrome.storage.local.get('lastWakeSoundMinute');
    if (lastWakeSoundMinute === Math.floor(Date.now() / 60_000)) return;
    if (!(await chrome.offscreen.hasDocument()))
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: [chrome.offscreen.Reason.AUDIO_PLAYBACK],
        justification: 'Play the enabled snooze wake sound.',
      });
    // The engine serializes wake effects. Claim the minute before playback so
    // worker interruption cannot replay it, even if the audio document expires.
    await chrome.storage.local.set({ lastWakeSoundMinute: Math.floor(Date.now() / 60_000) });
    await chrome.runtime.sendMessage({ type: 'sound' });
  }
  async openReviewedPage(url: string, active: boolean, windowId?: number) {
    try {
      await openPageTab({ url, active, windowId });
    } catch (error) {
      if (
        windowId === undefined ||
        !(error instanceof Error) ||
        !/no window with id|invalid window id/i.test(error.message)
      )
        throw error;
      await openPageTab({ url, active });
      return 'The restored window was closed. The saved page opened in a new tab.';
    }
    if (windowId !== undefined && active) {
      try {
        await chrome.windows.update(windowId, { focused: true });
      } catch {
        return 'The saved page opened in the restored window.';
      }
    }
    return undefined;
  }
  private retainedNotices?: ReadonlySet<string>;
  async retireRecoveryNotices(active: ReadonlySet<string>) {
    // Chrome keeps notifications across worker restarts. Recheck its inventory
    // on startup and when the set of unresolved decisions changes.
    const previous = this.retainedNotices;
    if (previous?.size === active.size && [...active].every((id) => previous.has(id))) return;
    this.retainedNotices = undefined;
    const existing = await chrome.notifications.getAll();
    await Promise.all(
      Object.keys(existing)
        .filter((id) => id.startsWith('recovery:') && !active.has(id))
        .map((id) => chrome.notifications.clear(id)),
    );
    this.retainedNotices = active;
  }
  async notify(title: string, message: string, notificationId?: string) {
    const options = { type: 'basic' as const, iconUrl: 'icons/128.png', title, message };
    if (notificationId) {
      if (Object.hasOwn(await chrome.notifications.getAll(), notificationId)) return;
      await chrome.notifications.create(notificationId, options);
    } else await chrome.notifications.create({ ...options, silent: true });
  }
  async alarm(when?: number) {
    const watchdog = await chrome.alarms.get('watchdog');
    if (!watchdog) await chrome.alarms.create('watchdog', { periodInMinutes: 1 });
    if (when === undefined) await chrome.alarms.clear('due');
    else await chrome.alarms.create('due', { when: Math.max(Date.now() + 1000, when) });
  }
  marker(token: string) {
    // Chrome normalizes about: URLs to lowercase when opening a tab.
    // Escape capitals as well, so imported member IDs keep their identity.
    const encoded = encodeURIComponent(token).replace(/[A-Z]|%[0-9A-F]{2}/g, (c) =>
      c.startsWith('%') ? c.toLowerCase() : '%' + c.charCodeAt(0).toString(16),
    );
    return 'about:blank#' + chrome.runtime.getURL('marker.html') + '#' + encoded;
  }
}
