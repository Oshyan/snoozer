import { eligibleUrl, isFileUrl, matchesSource } from '../core/model';

export async function requirePageAccess(
  urls: readonly string[],
  allowed = () => chrome.extension.isAllowedFileSchemeAccess(),
) {
  const files = urls.filter(isFileUrl);
  if (!files.length) return;
  if (files.some((url) => !eligibleUrl(url)))
    throw new Error('Snoozer supports local file addresses on this device.');
  if (!(await allowed()))
    throw new Error(
      'Enable “Allow access to file URLs” in Snoozer’s Chrome extension details to use local pages.',
    );
}

export async function openPageTab(options: chrome.tabs.CreateProperties & { url: string }) {
  await requirePageAccess([options.url]);
  return chrome.tabs.create(options);
}

export async function openPageWindow(options: chrome.windows.CreateData & { url: string }) {
  await requirePageAccess([options.url]);
  return chrome.windows.create(options);
}

export async function readTab(id: number) {
  try {
    return await chrome.tabs.get(id);
  } catch (error) {
    if (error instanceof Error && /No tab with id|Invalid tab ID/i.test(error.message))
      return undefined;
    throw error;
  }
}

export async function closeSourceTab(id: number, windowId: number, url: string) {
  await requirePageAccess([url]);
  const source = await readTab(id);
  if (!source) return { closed: Promise.resolve() };
  if (!matchesSource(source, windowId, url))
    throw new Error('The tab changed or moved. It was left open.');
  return { closed: chrome.tabs.remove(id) };
}

export async function navigateStagedTab(
  id: number,
  windowId: number,
  marker: string,
  url: string,
  observe?: () => Promise<void>,
) {
  await requirePageAccess([url]);
  await observe?.();
  // The marker can move or finish loading while Chrome answers the permission check.
  const tab = await readTab(id);
  if (!tab || tab.windowId !== windowId || tab.incognito || (tab.pendingUrl || tab.url) !== marker)
    throw new Error('The destination tab changed or moved. It was left untouched.');
  if (!matchesSource(tab, windowId, marker) || tab.status !== 'complete') return false as const;
  await chrome.tabs.update(id, { url });
}
