import { commandPort, serveCommand } from './platform/command-port';
import { Engine } from './core/engine';
import { ARCHIVE_FILE_LIMIT, type Response, type Command } from './core/model';
import { presetTime, calendarDayBounds } from './core/recurrence';
import { Database } from './platform/store';
import { ChromeBrowser } from './platform/browser';
import { updateToolbarTooltip } from './ui/command-tooltip';
const engine = new Engine(new Database(), new ChromeBrowser(() => scheduleNavigationCheck()));
let broadcastRevision = -1;
const signal = async () => {
  const r = await engine.dispatch({ type: 'state' });
  let badge = '';
  if (r.ok && r.state) {
    const s = r.state,
      mode = s.settings.badge ?? 'hidden';
    if (mode === 'total') badge = String(s.jobs.length || '');
    else if (mode === 'today') {
      const [today, tomorrow] = calendarDayBounds(Date.now(), s.settings.timezone);
      const count = s.jobs.filter(
        (j) =>
          j.status === 'scheduled' && !j.wakeOnStartup && j.wakeAt >= today && j.wakeAt < tomorrow,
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
// Coalesce tab events while the single writer is already checking destinations.
let navigationCheckQueued = false;
let navigationChangedAgain = false;
function scheduleNavigationCheck() {
  if (navigationCheckQueued) {
    navigationChangedAgain = true;
    return;
  }
  navigationCheckQueued = true;
  void engine
    .dispatch({ type: 'reconcile' })
    .then(signal)
    .finally(() => {
      navigationCheckQueued = false;
      if (navigationChangedAgain) {
        navigationChangedAgain = false;
        scheduleNavigationCheck();
      }
    });
}
async function dispatchMessage(command: Command): Promise<Response> {
  if (command?.type !== 'restore-archive-file') return engine.dispatch(command);
  // Only dereference a dashboard-created Blob in this extension's own origin.
  if (
    typeof command.token !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(command.token)
  )
    return { ok: false, error: 'Choose the backup file again.' };
  try {
    const response = await fetch('blob:' + chrome.runtime.getURL(command.token));
    const blob = await response.blob();
    if (!response.ok || blob.size > ARCHIVE_FILE_LIMIT)
      throw new Error('Choose a Snoozer archive of at most 256 MiB.');
    const result = await engine.dispatch({
      type: 'restore-archive',
      text: await blob.text(),
    });
    return result.ok ? { ok: true } : result;
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function handleCommand(command: Command) {
  const result = await dispatchMessage(command);
  if (!['state', 'preview-import', 'export', 'backups'].includes(command?.type)) void signal();
  return result;
}
chrome.runtime.onConnect.addListener((port) => {
  if (
    port.name !== commandPort ||
    port.sender?.id !== chrome.runtime.id ||
    !port.sender.url?.startsWith(chrome.runtime.getURL(''))
  ) {
    port.disconnect();
    return;
  }
  serveCommand(port, handleCommand);
});
chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) {
    respond({ ok: false, error: 'Untrusted command source' });
    return false;
  }
  if (['sound', 'state-changed'].includes((message as { type?: string })?.type ?? '')) return false;
  void handleCommand(message as Command).then(respond);
  return true;
});
async function quickSnooze(
  scope: 'tab' | 'window',
  tab?: chrome.tabs.Tab,
  link?: string,
  repeat = false,
) {
  // Snapshot the invocation before a queued journal read can outlast a focus change.
  const target = tab ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  const state = await engine.dispatch({ type: 'state' });
  if (!state.ok || !state.state) return;
  const wakeAt = presetTime('tomorrow', state.state.settings),
    requestId = crypto.randomUUID();
  if (link) await engine.dispatch({ type: 'schedule-link', url: link, wakeAt, requestId });
  else {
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
chrome.runtime.onStartup.addListener(
  () => void engine.dispatch({ type: 'reconcile', browserStarted: true }).then(signal),
);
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
async function openChooser(tab: chrome.tabs.Tab) {
  const key = 'chooser-' + crypto.randomUUID();
  await chrome.storage.session.set({ [key]: { tabId: tab.id, windowId: tab.windowId } });
  try {
    await chrome.windows.create({
      type: 'popup',
      url: chrome.runtime.getURL('popup.html?chooser=' + key),
      width: 610,
      height: 630,
    });
  } catch (error) {
    await chrome.storage.session.remove(key);
    throw error;
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (tab?.id === undefined) return;
  if (info.menuItemId === 'tomorrow-tab') void quickSnooze('tab', tab);
  else if (info.menuItemId === 'tomorrow-window') void quickSnooze('window', tab);
  else if (info.menuItemId === 'tomorrow-link') void quickSnooze('tab', tab, info.linkUrl);
  else if (info.menuItemId === 'repeat-last') void quickSnooze('tab', tab, undefined, true);
  else if (info.menuItemId === 'choose') void openChooser(tab);
});
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'open-dashboard')
    void chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
  else if (command === 'snooze-tab-tomorrow') void quickSnooze('tab', tab);
  else if (command === 'snooze-window-tomorrow') void quickSnooze('window', tab);
  else if (command === 'repeat-last') void quickSnooze('tab', tab, undefined, true);
  else void chrome.action.openPopup();
});
chrome.notifications.onClicked.addListener(
  () => void chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') }),
);
void chrome.commands.getAll().then(updateToolbarTooltip);
reconcile();
