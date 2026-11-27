import {
  eligibleUrl,
  isFileUrl,
  matchesDestination,
  matchesSource,
  wakeGroup,
  type Job,
  type Member,
} from '../core/model';
export async function readBrowserSession(): Promise<string | undefined> {
  const { session } = await chrome.storage.session.get('session');
  return typeof session === 'string' ? session : undefined;
}

export type Destination = { windowId: number; tabId: number };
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
  createAnchor(
    kind: Job['kind'],
    url: string,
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
  ): Promise<boolean>;
  watchPending?(ids: number[]): void;
  find(url: string): Promise<chrome.tabs.Tab[]>;
  finish(job: Job, ids: number[]): Promise<void>;
  sound?(): Promise<void>;
  notify(title: string, message: string, notificationId?: string): Promise<void>;
  alarm(when?: number): Promise<void>;
  marker(token: string): string;
}
export class ChromeBrowser implements Browser {
  private pending = new Set<number>();
  constructor(private readonly navigationChanged?: () => void) {}
  private readonly changed = (id: number, change: { url?: string; status?: string }) => {
    if ((change.url || change.status === 'complete') && this.pending.has(id))
      this.navigationChanged?.();
  };
  private readonly removed = (id: number) => {
    if (this.pending.has(id)) this.navigationChanged?.();
  };
  watchPending(ids: number[]) {
    if (!this.navigationChanged) return;
    const previous = this.pending;
    this.pending = new Set(ids);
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
  async tab(id: number) {
    try {
      return await chrome.tabs.get(id);
    } catch (error) {
      if (error instanceof Error && /No tab with id|Invalid tab ID/i.test(error.message))
        return undefined;
      throw error;
    }
  }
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
  async requestClose(id: number, windowId: number, url: string) {
    const tab = await this.tab(id);
    if (!tab) return { closed: Promise.resolve() };
    if (!matchesSource(tab, windowId, url))
      throw new Error('The tab changed or moved. It was left open.');
    return { closed: chrome.tabs.remove(id) };
  }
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
  async createAnchor(kind: Job['kind'], url: string, bounds?: Job['bounds']) {
    if (kind === 'tab') {
      const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
      const target =
        windows.find((w) => w.focused && !w.incognito) ?? windows.find((w) => !w.incognito);
      if (target?.id !== undefined)
        return { windowId: target.id, tabId: await this.createTab(target.id, url) };
    }
    const created = await this.observeCreation(url, undefined, () =>
      chrome.windows.create({
        url,
        type: 'normal',
        focused: false,
        ...(bounds
          ? {
              width: Math.max(300, bounds.width),
              height: Math.max(200, bounds.height),
              left: bounds.left,
              top: bounds.top,
            }
          : {}),
      }),
    );
    if (created?.id === undefined || created.tabs?.[0]?.id === undefined)
      throw new Error('The destination window is unavailable.');
    // Chrome rejects a maximized initial state with an unfocused window on some platforms.
    // Once Chrome acknowledges creation, layout is best effort and must never retry creation.
    if (bounds?.state === 'maximized')
      await chrome.windows.update(created.id, { state: 'maximized' }).catch(() => {});
    return { windowId: created.id, tabId: created.tabs[0].id };
  }
  async createTab(windowId: number, url: string) {
    const tab = await this.observeCreation(url, windowId, () =>
      chrome.tabs.create({ windowId, url, active: false }),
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
  ) {
    const committed = (tab: chrome.tabs.Tab, immediate: boolean) => {
      if (tab.windowId !== windowId)
        throw new Error('The destination tab moved to another window.');
      if (matchesDestination(tab.url, destination)) return true;
      if (tab.url && eligibleUrl(tab.url)) {
        if (immediate) return true; // An immediate redirect during the original request.
        throw new Error(
          'Chrome opened a different address. Check whether the tab shows the page you wanted.',
        );
      }
      return false;
    };
    if (justRequested && (await this.waitForTab(id, (tab) => committed(tab, true), 200)))
      return true;
    const tab = await this.tab(id);
    if (!tab) throw new Error('The destination tab was closed.');
    if (committed(tab, false)) return true;
    if (tab.url === marker && matchesDestination(tab.pendingUrl, destination)) return false;
    throw new Error(
      'Chrome has no confirmed or pending destination. Check the tab before resuming.',
    );
  }
  async navigate(id: number, member: Member, marker: string, windowId: number) {
    if (isFileUrl(member.url) && !(await this.fileAccessAllowed()))
      throw new Error(
        'Enable “Allow access to file URLs” in Snoozer’s Chrome extension details, then review which pages still need to open in Recovery.',
      );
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
    // Readiness may have been reported by a queued Chrome event.
    const tab = await this.tab(id);
    if (
      !tab ||
      tab.windowId !== windowId ||
      tab.incognito ||
      (tab.pendingUrl || tab.url) !== marker
    )
      throw new Error('The destination tab changed or moved. It was left untouched.');
    // Still loading our own marker: no navigation was issued. The worker can
    // let other members progress and resume on a Chrome event or the watchdog.
    if (!matchesSource(tab, windowId, marker) || tab.status !== 'complete') return false as const;
    await chrome.tabs.update(id, { url: member.url });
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
    let activate = job.members.findIndex((member) => member.active);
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
        if (remaining.includes(ids[activate]) && (await chrome.tabGroups.get(groupId)).collapsed)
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
    if (activate >= 0 && (await this.tab(ids[activate]))?.windowId === windowId)
      await chrome.tabs.update(ids[activate], { active: true });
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
