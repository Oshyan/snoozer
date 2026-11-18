import type { Job, Member } from '../core/model';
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
  navigate(id: number, member: Member): Promise<void>;
  find(url: string): Promise<chrome.tabs.Tab[]>;
  finish(job: Job, ids: number[]): Promise<void>;
  sound?(): Promise<void>;
  notify(title: string, message: string): Promise<void>;
  alarm(when?: number): Promise<void>;
  marker(token: string): string;
}
export class ChromeBrowser implements Browser {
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
  async navigate(id: number, member: Member) {
    if (new URL(member.url).protocol === 'file:' && !(await this.fileAccessAllowed()))
      throw new Error(
        'Enable “Allow access to file URLs” in Snoozer’s Chrome extension details, then resume recovery.',
      );
    await chrome.tabs.update(id, { url: member.url, pinned: member.pinned });
  }
  async find(url: string) {
    return (await this.tabs()).filter((t) => t.url === url || t.pendingUrl === url);
  }
  async finish(job: Job, ids: number[]) {
    const groups = new Map<string, { meta: NonNullable<Member['group']>; ids: number[] }>();
    job.members.forEach((m, i) => {
      if (m.group && !m.pinned) {
        const entry = groups.get(m.group.id) ?? { meta: m.group, ids: [] };
        entry.ids.push(ids[i]);
        groups.set(m.group.id, entry);
      }
    });
    for (const { meta, ids: members } of groups.values()) {
      const groupId = await chrome.tabs.group({
        tabIds: members as [number, ...number[]],
        createProperties: { windowId: (await chrome.tabs.get(members[0])).windowId },
      });
      await chrome.tabGroups.update(groupId, {
        title: meta.title,
        color: meta.color as chrome.tabGroups.Color,
        collapsed: meta.collapsed,
      });
    }
    const active = job.members.findIndex((m) => m.active);
    if (active >= 0) await chrome.tabs.update(ids[active], { active: true });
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
    return chrome.runtime.getURL('marker.html') + '#' + encodeURIComponent(token);
  }
}
