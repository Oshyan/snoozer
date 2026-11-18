import { Engine } from './core/engine';
import type { Command } from './core/model';
import { presetTime } from './core/recurrence';
import { Database } from './platform/store';
import { ChromeBrowser } from './platform/browser';
import { Temporal } from '@js-temporal/polyfill';
const engine = new Engine(new Database(), new ChromeBrowser());
let broadcastRevision = -1;
const signal = async () => {
  const r = await engine.dispatch({ type: 'state' });
  let badge = '';
  if (r.ok && r.state) {
    const s = r.state,
      mode = s.settings.badge ?? 'hidden';
    if (mode === 'total') badge = String(s.jobs.length || '');
    else if (mode === 'today') {
      const zone =
        s.settings.timezone === 'local'
          ? Intl.DateTimeFormat().resolvedOptions().timeZone
          : s.settings.timezone;
      const today = Temporal.Now.zonedDateTimeISO(zone).startOfDay();
      const tomorrow = today.add({ days: 1 });
      const count = s.jobs.filter(
        (j) =>
          j.status === 'scheduled' &&
          !j.wakeOnStartup &&
          j.wakeAt >= today.epochMilliseconds &&
          j.wakeAt < tomorrow.epochMilliseconds,
      ).length;
      badge = count ? String(count) : '';
    }
  }
  await chrome.action.setBadgeText({
    text: !r.ok || r.state?.jobs.some((j) => j.status === 'recovery') ? '!' : badge,
  });
  await chrome.action.setBadgeBackgroundColor({ color: '#a23e32' });
  if (r.ok && r.state && r.state.revision !== broadcastRevision) {
    broadcastRevision = r.state.revision;
    void chrome.runtime.sendMessage({ type: 'state-changed' }).catch(() => {});
  }
};
const reconcile = () => void engine.dispatch({ type: 'reconcile' }).then(signal);
chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) {
    respond({ ok: false, error: 'Untrusted command source' });
    return false;
  }
  if (['sound', 'state-changed'].includes((message as { type?: string })?.type ?? '')) return false;
  void engine.dispatch(message as Command).then((result) => {
    respond(result);
    if (!['state', 'preview-import', 'export', 'backups'].includes((message as Command)?.type))
      void signal();
  });
  return true;
});
async function quickSnooze(
  scope: 'tab' | 'window',
  tab?: chrome.tabs.Tab,
  link?: string,
  repeat = false,
) {
  const state = await engine.dispatch({ type: 'state' });
  if (!state.ok || !state.state) return;
  const wakeAt = presetTime('tomorrow', state.state.settings),
    requestId = crypto.randomUUID();
  if (link) await engine.dispatch({ type: 'schedule-link', url: link, wakeAt, requestId });
  else {
    const target = tab ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    if (target?.id !== undefined) {
      const result = repeat
        ? await engine.dispatch({
            type: 'repeat-last',
            scope,
            tabId: target.id,
            windowId: target.windowId,
            requestId,
          })
        : await engine.dispatch({
            type: 'capture',
            request: {
              scope,
              tabId: target.id,
              windowId: target.windowId,
              wakeAt,
              requestId,
              preset: 'tomorrow',
            },
          });
      if (!result.ok)
        try {
          await chrome.notifications.create({
            type: 'basic',
            iconUrl: 'icons/128.png',
            title: 'Snoozer needs your attention',
            message: result.error,
          });
        } catch {}
    }
  }
  await signal();
}
chrome.alarms.onAlarm.addListener(reconcile);
chrome.runtime.onStartup.addListener(reconcile);
chrome.runtime.onInstalled.addListener(() => {
  void chrome.contextMenus.removeAll().then(() => {
    chrome.contextMenus.create({
      id: 'snooze',
      title: 'Snoozer',
      contexts: ['page', 'tab', 'link'],
    });
    chrome.contextMenus.create({
      id: 'choose',
      parentId: 'snooze',
      title: 'Choose a snooze schedule…',
      contexts: ['page', 'tab'],
    });
    chrome.contextMenus.create({
      id: 'tomorrow-tab',
      parentId: 'snooze',
      title: 'Snooze this tab until tomorrow',
      contexts: ['page', 'tab'],
    });
    chrome.contextMenus.create({
      id: 'tomorrow-window',
      parentId: 'snooze',
      title: 'Snooze this window until tomorrow',
      contexts: ['page', 'tab'],
    });
    chrome.contextMenus.create({
      id: 'repeat-last',
      parentId: 'snooze',
      title: 'Repeat last snooze schedule',
      contexts: ['page', 'tab'],
    });
    chrome.contextMenus.create({
      id: 'tomorrow-link',
      parentId: 'snooze',
      title: 'Snooze this link until tomorrow',
      contexts: ['link'],
    });
  });
  reconcile();
});
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'tomorrow-tab') void quickSnooze('tab', tab);
  else if (info.menuItemId === 'tomorrow-window') void quickSnooze('window', tab);
  else if (info.menuItemId === 'tomorrow-link') void quickSnooze('tab', tab, info.linkUrl);
  else if (info.menuItemId === 'repeat-last') void quickSnooze('tab', tab, undefined, true);
  else void chrome.action.openPopup();
});
chrome.commands.onCommand.addListener((command) => {
  if (command === 'open-dashboard')
    void chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
  else if (command === 'snooze-tab-tomorrow') void quickSnooze('tab');
  else if (command === 'snooze-window-tomorrow') void quickSnooze('window');
  else if (command === 'repeat-last') void quickSnooze('tab', undefined, undefined, true);
  else void chrome.action.openPopup();
});
chrome.notifications.onClicked.addListener(
  () => void chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') }),
);
reconcile();
