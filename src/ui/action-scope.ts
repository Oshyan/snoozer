// A command owns its affected snoozes (or the import/backup panel) until its
// handler has displayed the result. Rows can be replaced during that interval.
const targets = new WeakMap<Element, readonly string[]>();
const pending = new Set<string>();
const disabledByAction = new WeakSet<HTMLButtonElement>();
const scopeSelector = '[data-action-scope]';

export function scopeActions(area: HTMLElement, keys: readonly string[]): void {
  targets.set(area, keys);
  area.dataset.actionScope = '';
}

function keysFor(control: Element): readonly string[] {
  const area = control.closest(scopeSelector);
  return (area && targets.get(area)) || [];
}

export function actionPending(control: Element): boolean {
  return pending.size > 0 && keysFor(control).some((key) => pending.has(key));
}

function updateButtons() {
  for (const control of document.querySelectorAll<HTMLButtonElement>(scopeSelector + ' button')) {
    if (actionPending(control)) {
      if (control.ariaDisabled !== 'true') {
        control.ariaDisabled = 'true';
        disabledByAction.add(control);
      }
    } else if (disabledByAction.delete(control)) {
      control.removeAttribute('aria-disabled');
    }
  }
}

const redraw = new MutationObserver(updateButtons);

export function beginAction(control: HTMLButtonElement): (() => void) | undefined {
  const keys = keysFor(control);
  if (!keys.length) return;
  if (!pending.size) redraw.observe(document.body, { childList: true, subtree: true });
  for (const key of keys) pending.add(key);
  updateButtons();
  return () => {
    for (const key of keys) pending.delete(key);
    if (!pending.size) redraw.disconnect();
    updateButtons();
  };
}
