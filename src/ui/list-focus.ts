// A dashboard refresh can replace every row. Restore focus by job and action,
// then by list position if that job disappeared under the current filter.
export function preserveListFocus(root: HTMLElement, render: () => void): void {
  const active = document.activeElement;
  if (
    !(active instanceof HTMLElement) ||
    !active.matches(
      '.job-actions button, .job > input, .selection-toolbar button, .selection-toolbar input',
    )
  ) {
    render();
    return;
  }
  const rows = () => Array.from(root.querySelectorAll<HTMLElement>('.job[data-job-id]'));
  const row = active.closest<HTMLElement>('.job');
  const index = row ? rows().indexOf(row) : -1;
  const key = (el: HTMLElement) => el.dataset.focusKey ?? el.textContent;
  const action = active instanceof HTMLButtonElement ? key(active) : undefined;
  render();
  if (active.isConnected || document.activeElement !== document.body) return;
  const current = rows();
  const sameRow = row && current.find((item) => item.dataset.jobId === row.dataset.jobId);
  const scope = row ? sameRow : root.querySelector('.bulk-actions:not(.inactive)');
  const sameAction =
    action && scope
      ? Array.from(scope.querySelectorAll('button')).find((b) => key(b) === action)
      : undefined;
  const nearest = sameRow || current[Math.min(index, current.length - 1)];
  const target =
    sameAction ??
    nearest?.querySelector<HTMLElement>('input, button') ??
    root.querySelector<HTMLElement>('.selection-toolbar input:enabled') ??
    root.querySelector<HTMLElement>('input[type=search]');
  target?.focus();
}
