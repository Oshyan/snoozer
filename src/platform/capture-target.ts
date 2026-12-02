import type { CaptureTarget, SelectedTab } from '../core/model';

type TabSelection = { tabs: SelectedTab[]; activeTabId?: number };
export type DisplacedSelection = TabSelection & { editorId: number };
export interface CaptureBinding {
  windowId: number;
  tabId?: number;
  url?: string;
  title?: string;
  displaced?: DisplacedSelection;
}

export async function highlightedTabs(windowId: number): Promise<TabSelection> {
  const highlighted = (await chrome.tabs.query({ windowId, highlighted: true })).sort(
    (a, b) => a.index - b.index,
  );
  return {
    tabs: highlighted.flatMap((tab) =>
      tab.id === undefined ? [] : [{ id: tab.id, url: tab.url, pendingUrl: tab.pendingUrl }],
    ),
    activeTabId: highlighted.find((tab) => tab.active)?.id,
  };
}

export async function selectionForCapture(binding: CaptureBinding): Promise<TabSelection> {
  const current = await highlightedTabs(binding.windowId);
  const review = binding.displaced;
  return review && current.tabs.length === 1 && current.tabs[0].id === review.editorId
    ? review
    : current;
}

export async function captureTarget(
  binding: CaptureBinding,
  scope: CaptureTarget['scope'],
): Promise<CaptureTarget> {
  const target: CaptureTarget = { windowId: binding.windowId, scope };
  if (scope === 'tab') {
    if (binding.tabId === undefined || typeof binding.url !== 'string')
      throw new Error('The selected page is unavailable. Open Snoozer on the page you want.');
    target.tabId = binding.tabId;
    target.expectedUrl = binding.url;
  }
  if (scope === 'selected' || binding.displaced) {
    const selection = await selectionForCapture(binding);
    if (scope === 'selected') target.selectedTabs = selection.tabs;
    if (scope === 'selected' || selection === binding.displaced)
      target.activeTabId = selection.activeTabId;
  }
  return target;
}
