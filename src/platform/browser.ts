import { eligibleUrl, matchesDestination, type Job, type Member } from '../core/model';
export interface Browser {
  session(): Promise<string>;
  fileAccessAllowed(): Promise<boolean>;
  tabs(windowId?: number): Promise<chrome.tabs.Tab[]>;
  tab(id: number): Promise<chrome.tabs.Tab | undefined>;
  window(id: number): Promise<chrome.windows.Window>;
  group(id: number): Promise<chrome.tabGroups.TabGroup>;
  close(id: number): Promise<void>;
  createAnchor(
    kind: Job['kind'],
    url: string,
    bounds?: Job['bounds'],
  ): Promise<{ windowId: number; tabId: number }>;
  createTab(windowId: number, url: string): Promise<number>;
  navigate(id: number, member: Member, marker: string): Promise<void>;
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
  notify(title: string, message: string): Promise<void>;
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
    const existing = await chrome.storage.session.get('session');
    if (typeof existing.session === 'string') return existing.session;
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
  group(id: number) {
    return chrome.tabGroups.get(id);
  }
  close(id: number) {
    return chrome.tabs.remove(id);
  }
  async createAnchor(kind: Job['kind'], url: string, bounds?: Job['bounds']) {
    if (kind === 'tab') {
      const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
      const target =
        windows.find((w) => w.focused && !w.incognito) ?? windows.find((w) => !w.incognito);
      if (target?.id !== undefined) {
        const tab = await chrome.tabs.create({ windowId: target.id, url, active: false });
        return { windowId: target.id, tabId: tab.id! };
      }
    }
    const created = await chrome.windows.create({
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
    });
    if (created?.id === undefined || created.tabs?.[0]?.id === undefined)
      throw new Error('Chrome did not acknowledge the destination window.');
    return { windowId: created.id, tabId: created.tabs[0].id };
  }
  async createTab(windowId: number, url: string) {
    const tab = await chrome.tabs.create({ windowId, url, active: false });
    if (tab.id === undefined) throw new Error('Chrome did not acknowledge the new tab.');
    return tab.id;
  }
  private async waitForTab(
    id: number,
    ready: (tab: chrome.tabs.Tab) => boolean,
    failure: string,
    snapshotAfterMs?: number,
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
    const timer = setTimeout(
      () =>
        snapshotAfterMs === undefined ? result.reject(new Error(failure)) : result.resolve(false),
      snapshotAfterMs ?? 15000,
    );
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
          'The tab reached a different address while loading. Review it before completing this wake.',
        );
      }
      return false;
    };
    if (justRequested && (await this.waitForTab(id, (tab) => committed(tab, true), '', 200)))
      return true;
    const tab = await this.tab(id);
    if (!tab) throw new Error('The destination tab was closed.');
    if (committed(tab, false)) return true;
    if (tab.url === marker && matchesDestination(tab.pendingUrl, destination)) return false;
    throw new Error(
      'Chrome has no confirmed or pending destination. Check the tab before resuming.',
    );
  }
  async navigate(id: number, member: Member, marker: string) {
    if (new URL(member.url).protocol === 'file:' && !(await this.fileAccessAllowed()))
      throw new Error(
        'Enable “Allow access to file URLs” in Snoozer’s Chrome extension details, then resume recovery.',
      );
    // A second navigation can be superseded by the initial load of a new
    // background tab, even when tabs.update resolves with the destination pending.
    await this.waitForTab(
      id,
      (tab) => {
        if (tab.pendingUrl && tab.pendingUrl !== marker)
          throw new Error('The destination tab changed before it was ready.');
        return tab.url === marker && tab.status === 'complete';
      },
      'Chrome has not finished preparing the destination tab.',
    );
    await chrome.tabs.update(id, { url: member.url, pinned: member.pinned });
  }
  async find(url: string) {
    return (await this.tabs()).filter((t) => t.url === url || t.pendingUrl === url);
  }
  async finish(job: Job, ids: number[]) {
    const windowId = job.occurrence!.windowId!;
    const present = new Set((await this.tabs(windowId)).map((tab) => tab.id));
    const groups = new Map<string, { meta: NonNullable<Member['group']>; ids: number[] }>();
    job.members.forEach((m, i) => {
      if (m.group && !m.pinned && present.has(ids[i])) {
        const entry = groups.get(m.group.id) ?? { meta: m.group, ids: [] };
        entry.ids.push(ids[i]);
        groups.set(m.group.id, entry);
      }
    });
    for (const { meta, ids: members } of groups.values()) {
      const groupId = await chrome.tabs.group({
        tabIds: members as [number, ...number[]],
        createProperties: { windowId },
      });
      await chrome.tabGroups.update(groupId, {
        title: meta.title,
        color: meta.color as chrome.tabGroups.Color,
        collapsed: meta.collapsed,
      });
    }
    const active = job.members.findIndex((m) => m.active);
    if (active >= 0 && present.has(ids[active]))
      await chrome.tabs.update(ids[active], { active: true });
  }
  async sound() {
    if (!(await chrome.offscreen.hasDocument()))
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: [chrome.offscreen.Reason.AUDIO_PLAYBACK],
        justification: 'Play the enabled snooze wake sound.',
      });
    await chrome.runtime.sendMessage({ type: 'sound' });
  }
  async notify(title: string, message: string) {
    await chrome.notifications.create({ type: 'basic', iconUrl: 'icons/128.png', title, message });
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
