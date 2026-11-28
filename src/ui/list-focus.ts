// Rows may be replaced while their editor is open. Remember the action and
// record identity, with the nearest row as a fallback if the record goes away.
function listFocusTarget(root: HTMLElement) {
  const active = document.activeElement;
  if (
    !(active instanceof HTMLElement) ||
    !active.matches(
      '.job-actions button, .job > input, .job[data-history-id] > button, .selection-toolbar button, .selection-toolbar input',
    )
  )
    return;
  const rows = () =>
    Array.from(root.querySelectorAll<HTMLElement>('.job[data-job-id], .job[data-history-id]'));
  const row = active.closest<HTMLElement>('.job');
  const index = row ? rows().indexOf(row) : -1;
  const key = (el: HTMLElement) => el.dataset.focusKey ?? el.textContent;
  const action = active instanceof HTMLButtonElement ? key(active) : undefined;
  const section = location.hash;
  return () => {
    if (document.activeElement !== document.body) return;
    if (active.isConnected) return active.focus();
    const current = rows();
    const sameRow =
      row &&
      current.find(
        (item) =>
          item.dataset.jobId === row.dataset.jobId &&
          item.dataset.historyId === row.dataset.historyId,
      );
    const scope = row ? sameRow : root.querySelector('.bulk-actions:not(.inactive)');
    const sameAction =
      action && scope
        ? Array.from(scope.querySelectorAll('button')).find((b) => key(b) === action)
        : undefined;
    // A deliberate change of section already has its own navigation destination.
    const navigation = root.querySelector<HTMLElement>('[aria-current="page"]');
    if (section !== location.hash) return;
    const nearest = sameRow || current[Math.min(index, current.length - 1)];
    const target =
      sameAction ??
      nearest?.querySelector<HTMLElement>('input, button') ??
      root.querySelector<HTMLElement>('.selection-toolbar input:enabled') ??
      root.querySelector<HTMLElement>('input[type=search]') ??
      navigation;
    target?.focus();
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
