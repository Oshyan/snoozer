const controlSelector = 'a[href], button, input, select, textarea, summary';
const rowSelector = '[data-job-id], [data-history-id], [data-group-key]';

function available(control: HTMLElement) {
  return !control.matches(':disabled') && control.checkVisibility({ visibilityProperty: true });
}

export function focusFirstControl(area?: Element | null) {
  if (!area) return;
  const controls = area.matches(controlSelector)
    ? [area as HTMLElement]
    : Array.from(area.querySelectorAll<HTMLElement>(controlSelector));
  controls.find(available)?.focus();
}

function rowKey(row: HTMLElement) {
  return row.dataset.jobId ?? row.dataset.historyId ?? row.dataset.groupKey;
}

function controlKey(el: HTMLElement) {
  if (el.dataset.focusKey) return el.dataset.focusKey;
  if (el instanceof HTMLAnchorElement) return el.href;
  if (el instanceof HTMLInputElement) return el.type;
  if (el.tagName === 'SUMMARY') return 'summary';
  return el.textContent;
}

// Capture a logical position while the old DOM still exists. Use semantic control
// identity first, then the nearest visible row when the action removed its subject.
function listFocusTarget(root: HTMLElement) {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !active.matches(controlSelector)) return;
  const row = active.closest<HTMLElement>(rowSelector);
  const region = [
    '.selection-toolbar',
    '.header',
    'nav',
    '.history-pages',
    '.trash-actions',
    '.settings-grid',
  ].find((selector) => active.closest(selector));
  if (!row && !region) return;
  const rows = () => Array.from(root.querySelectorAll<HTMLElement>(rowSelector)).filter(available);
  const index = row ? rows().indexOf(row) : -1;
  const section = location.hash;
  const key = controlKey(active);
  const peers = (scope: Element) =>
    Array.from(scope.querySelectorAll<HTMLElement>(controlSelector)).filter(
      (el) =>
        el.tagName === active.tagName &&
        controlKey(el) === key &&
        (!row || el.closest(rowSelector) === scope) &&
        available(el),
    );
  const ordinal = peers(row ?? active.closest(region!)!).indexOf(active);
  return () => {
    if (document.activeElement !== document.body || location.hash !== section) return;
    if (active.isConnected && available(active)) return active.focus();
    const current = rows();
    const same = row && current.find((item) => rowKey(item) === rowKey(row));
    const scope = same ?? (region ? root.querySelector(region) : undefined);
    const match = scope && peers(scope)[Math.max(ordinal, 0)];
    if (match) return match.focus();
    const nearest = same ?? (row && current[Math.min(index, current.length - 1)]);
    if (nearest) return focusFirstControl(nearest);
    const fallback =
      root.querySelector<HTMLElement>('.selection-toolbar input:enabled') ??
      root.querySelector<HTMLElement>('input[type=search]') ??
      root.querySelector<HTMLElement>('[aria-current="page"]');
    fallback?.focus();
  };
}

export function preserveListFocus(root: HTMLElement, render: () => void): void {
  const restore = listFocusTarget(root);
  render();
  restore?.();
}

export function returnFocusOnEditorClose(root: HTMLElement, editor: HTMLElement) {
  const restore = listFocusTarget(root);
  if (!restore) return;
  const observer = new MutationObserver(() => {
    if (editor.isConnected) return;
    observer.disconnect();
    restore();
  });
  observer.observe(root, { childList: true, subtree: true });
}
