import { readExportText } from './core/archive';
import { readStreamedArchive, archiveParts, recoveryParts } from './core/archive-stream';
import { archivePort, recoveryPort, serveArchive } from './platform/archive-port';
import { commandPort, serveCommand } from './platform/command-port';
import { Engine } from './core/engine';
import {
  ARCHIVE_FILE_LIMIT,
  ARCHIVE_LIMIT_MESSAGE,
  needsRecovery,
  type Response,
  type Command,
} from './core/model';
import { presetTime, calendarDayBounds } from './core/recurrence';
import { Database } from './platform/store';
import { ChromeBrowser } from './platform/browser';
import { captureTarget, highlightedTabs, type DisplacedSelection } from './platform/capture-target';
import { updateToolbarTooltip } from './ui/command-tooltip';
const database = new Database();
// A cold worker can receive a due alarm before Chrome dispatches onStartup.
// Establish the hold before serving any event. Session storage survives worker sleep.
const startupDeadline = Date.now() + 2 * 60_000;
const graceKey = 'automaticWakesAfter';
let wakeAfter = chrome.storage.session.get(graceKey).then(async (saved) => {
  if (typeof saved[graceKey] === 'number') return saved[graceKey] as number;
  await chrome.storage.session.set({ [graceKey]: startupDeadline });
  return startupDeadline;
});
function setWakeAfter(value: number) {
  wakeAfter = wakeAfter.then(async (previous) => {
    if (previous !== value) await chrome.storage.session.set({ [graceKey]: value });
    return value;
  });
}
const engine = new Engine(
  database,
  new ChromeBrowser(() => scheduleNavigationCheck()),
  Date.now,
  () => wakeAfter,
);
let broadcastRevision = -1;
let broadcastGeneration: string | undefined;
const signal = async () => {
  const r = await engine.dispatch({ type: 'state' });
  let badge = '';
  if (r.ok && r.state) {
    const s = r.state,
      mode = s.settings.badge;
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
  if (
    r.ok &&
    r.state &&
    (r.state.revision !== broadcastRevision || r.state.generation !== broadcastGeneration)
  ) {
    broadcastGeneration = r.state.generation;
    broadcastRevision = r.state.revision;
    void chrome.runtime
      .sendMessage({
        type: 'state-changed',
        generation: broadcastGeneration,
        revision: broadcastRevision,
      })
      .catch(() => {});
  }
  // A cosmetic Chrome API failure must not suppress journal change notifications.
  try {
    await chrome.action.setBadgeText({
      text: !r.ok || r.state?.jobs.some(needsRecovery) ? '!' : badge,
    });
    await chrome.action.setBadgeBackgroundColor({ color: '#a23e32' });
  } catch {}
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
    if (!response.ok || !response.body) throw new Error('Choose the backup file again.');
    let source: { text: string } | { archiveState: unknown };
    if (command.streamed) {
      source = { archiveState: await readStreamedArchive(response.body) };
    } else {
      const blob = await response.blob();
      if (blob.size > ARCHIVE_FILE_LIMIT) throw new Error(ARCHIVE_LIMIT_MESSAGE);
      source = { text: await readExportText(blob) };
    }
    const result = await engine.dispatch({
      type: 'restore-archive',
      ...source,
      reviewed: command.reviewed,
    });
    return result.ok ? { ok: true, warning: result.warning } : result;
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
    (port.name !== commandPort && port.name !== archivePort && port.name !== recoveryPort) ||
    port.sender?.id !== chrome.runtime.id ||
    !port.sender.url?.startsWith(chrome.runtime.getURL(''))
  ) {
    port.disconnect();
    return;
  }
  if (port.name === recoveryPort) {
    serveArchive(port, () => database.raw(), recoveryParts);
  } else if (port.name === archivePort) {
    serveArchive(
      port,
      async () => {
        const result = await engine.dispatch({ type: 'state' });
        if (!result.ok) throw new Error(result.error);
        if (!result.state) throw new Error('Snoozer could not read its saved state.');
        return result.state;
      },
      archiveParts,
    );
  } else serveCommand(port, handleCommand);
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
// Browser commands have no form of their own. Review any pending input in
// its owning document before dispatching the command against the original tab.
async function allowBrowserAction(
  windowId?: number,
): Promise<false | { displaced?: DisplacedSelection }> {
  let draft;
  try {
    draft = await chrome.runtime.sendMessage({ type: 'find-draft' });
  } catch (error) {
    return error instanceof Error && error.message.includes('Receiving end does not exist')
      ? {}
      : false;
  }
  if (!draft?.documentKey) return {};
  // The review may activate an editor tab and clear Chrome's highlights.
  const selection = windowId === undefined ? undefined : await highlightedTabs(windowId);
  const answer = await chrome.runtime
    .sendMessage({ type: 'review-draft', documentKey: draft.documentKey })
    .catch(() => false);
  if (answer?.allowed !== true) return false;
  if (
    windowId !== undefined &&
    answer.windowId === windowId &&
    typeof answer.tabId === 'number' &&
    selection?.tabs.length &&
    (selection.tabs.length !== 1 || selection.tabs[0].id !== answer.tabId)
  )
    return { displaced: { editorId: answer.tabId, ...selection } };
  return {};
}
async function quickSnooze(
  scope: 'tab' | 'window',
  tab?: chrome.tabs.Tab,
  link?: string,
  repeat = false,
) {
  // Snapshot the invocation before a queued journal read can outlast a focus change.
  const target = tab ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  const review = await allowBrowserAction(link ? undefined : target?.windowId);
  if (!review) return;
  const state = await engine.dispatch({ type: 'state' });
  let result = state;
  if (state.ok && state.state) {
    const wakeAt = presetTime('tomorrow', state.state.settings);
    const requestId = crypto.randomUUID();
    if (link) {
      result = await engine.dispatch({
        type: 'schedule-link',
        url: link,
        wakeAt,
        preset: 'tomorrow',
        requestId,
      });
    } else if (
      target &&
      (scope === 'window' || (target.id !== undefined && typeof target.url === 'string'))
    ) {
      const source = {
        ...(await captureTarget(
          { windowId: target.windowId, tabId: target.id, url: target.url, ...review },
          scope,
        )),
        requestId,
      };
      result = await engine.dispatch(
        repeat
          ? { type: 'repeat-last', ...source }
          : { type: 'capture', request: { ...source, wakeAt, preset: 'tomorrow' } },
      );
    } else {
      result = {
        ok: false,
        error: 'The selected page is unavailable. Open Snoozer on the page you want.',
      };
    }
  }
  const message = result.ok ? result.warning : result.error;
  if (message) {
    await chrome.notifications
      .create({
        type: 'basic',
        iconUrl: 'icons/128.png',
        title: 'Snoozer needs your attention',
        message,
      })
      .catch(() => {});
  }
  await signal();
}
chrome.tabGroups.onRemoved.addListener((group) => {
  void chrome.storage.session.remove('group-source:' + group.id);
});
chrome.alarms.onAlarm.addListener(reconcile);
let profileStarting = false;
chrome.runtime.onStartup.addListener(() => {
  profileStarting = true;
  setWakeAfter(startupDeadline);
  void engine.dispatch({ type: 'reconcile', browserStarted: true }).then(signal);
});
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install' || (reason === 'update' && !profileStarting)) setWakeAfter(0);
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
  const review = await allowBrowserAction(tab.windowId);
  if (!review) return;
  const key = 'chooser-' + crypto.randomUUID();
  await chrome.storage.session.set({
    [key]: { tabId: tab.id, windowId: tab.windowId, url: tab.url, title: tab.title, ...review },
  });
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
  else if (info.menuItemId === 'tomorrow-link' && info.linkUrl)
    void quickSnooze('tab', tab, info.linkUrl);
  else if (info.menuItemId === 'repeat-last') void quickSnooze('tab', tab, undefined, true);
  else if (info.menuItemId === 'choose') void openChooser(tab);
});
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'open-dashboard') void openDashboard('dashboard.html');
  else if (command === 'snooze-tab-tomorrow') void quickSnooze('tab', tab);
  else if (command === 'snooze-window-tomorrow') void quickSnooze('window', tab);
  else if (command === 'repeat-last') void quickSnooze('tab', tab, undefined, true);
  else void chrome.action.openPopup();
});
async function openDashboard(page: string) {
  if (await allowBrowserAction()) await chrome.tabs.create({ url: chrome.runtime.getURL(page) });
}
chrome.notifications.onClicked.addListener(
  (id) =>
    void openDashboard(id.startsWith('recovery:') ? 'dashboard.html#recovery' : 'dashboard.html'),
);
void chrome.commands.getAll().then(updateToolbarTooltip);
reconcile();
