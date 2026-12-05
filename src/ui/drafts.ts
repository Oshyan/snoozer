import { actionPending } from './action-scope';
import { openPageTab } from '../platform/page-access';

// Each open extension document owns its unsaved input. Closing it releases the draft.
const documentKey = crypto.randomUUID();
interface Draft {
  documentKey: string;
  area: HTMLElement;
  name: string;
  revision: number;
  discard(): void;
}
const dirty = new Set<Draft>();
const owners = new WeakMap<Element, Draft>();
type DraftWindow = Window & { snoozerDrafts?: () => Draft[] };

function localDrafts() {
  for (const draft of dirty) if (!draft.area.isConnected) dirty.delete(draft);
  return [...dirty];
}
(window as DraftWindow).snoozerDrafts = localDrafts;
export const hasDraft = (name?: string) =>
  localDrafts().some((draft) => !name || draft.name === name);

// Hidden schedule fields retain choices across modes. Include those and incomplete native input.
export function formChanged(area: HTMLElement) {
  const values = () =>
    JSON.stringify(
      Array.from(
        area.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
          'input,select,textarea',
        ),
        (field) => {
          if (field instanceof HTMLInputElement) {
            if (field.type === 'checkbox' || field.type === 'radio') return field.checked;
            if (field.validity.badInput) return { incomplete: true };
          }
          return field.value;
        },
      ),
    );
  const original = values();
  return () => values() !== original;
}

export function trackDraft(
  area: HTMLElement,
  name: string,
  discard: () => void,
  changed = formChanged(area),
) {
  const clear = () => dirty.delete(draft);
  const draft: Draft = {
    documentKey,
    area,
    name,
    revision: 0,
    discard: () => {
      clear();
      discard();
    },
  };
  const change = () => {
    draft.revision++;
    if (changed()) dirty.add(draft);
    else clear();
  };
  const related = (element: Element) => owners.set(element, draft);
  related(area);
  area.addEventListener('input', change);
  area.addEventListener('change', change);
  return { clear, change, related };
}

function ownerOf(element: Element | null): Draft | undefined {
  for (let el = element; el; el = el.parentElement) {
    if (el.hasAttribute('data-independent-action')) return;
    const owner = owners.get(el);
    if (owner) return owner;
  }
}

function conflicts(owner?: Draft) {
  return (chrome.extension.getViews() as DraftWindow[]).flatMap((view) =>
    (view.snoozerDrafts?.() ?? []).filter((draft) => draft !== owner),
  );
}

let prompt: HTMLDialogElement | undefined;
// Return synchronously on the common path so file pickers keep their user activation.
export function beforeDraftAction(
  target: Element | null,
  proceed: () => void,
  cancel?: () => void,
) {
  const owner = ownerOf(target);
  const pending = conflicts(owner);
  if (!pending.length) {
    proceed();
    return;
  }
  if (prompt) {
    cancel?.();
    return;
  }
  const reviewed = new Map(pending.map((d) => [d, d.revision]));
  const dialog = document.createElement('dialog');
  prompt = dialog;
  dialog.className = 'recovery-confirm';
  dialog.setAttribute('aria-labelledby', 'discard-draft-heading');
  const heading = document.createElement('h2');
  heading.id = 'discard-draft-heading';
  heading.textContent = 'Discard unsaved changes?';
  const detail = document.createElement('p');
  detail.id = 'discard-draft-detail';
  dialog.setAttribute('aria-describedby', detail.id);
  detail.textContent =
    'Continuing will discard your changes in ' +
    pending
      .map((d) => d.name + (d.area.ownerDocument === document ? '' : ' in another Snoozer window'))
      .join(', ') +
    '.';
  const keep = document.createElement('button');
  keep.textContent = 'Keep editing';
  keep.autofocus = true;
  const discard = document.createElement('button');
  discard.textContent = 'Discard and continue';
  const row = document.createElement('div');
  row.className = 'row';
  row.append(keep, discard);
  dialog.append(heading, detail, row);
  const close = () => {
    dialog.close();
    dialog.remove();
    prompt = undefined;
  };
  keep.onclick = () => {
    close();
    cancel?.();
  };
  dialog.oncancel = (event) => {
    event.preventDefault();
    keep.click();
  };
  discard.onclick = () => {
    close();
    if (target && !target.isConnected) {
      cancel?.();
      return;
    }
    const current = conflicts(owner);
    if (current.some((d) => reviewed.get(d) !== d.revision)) {
      beforeDraftAction(target, proceed, cancel);
      return;
    }
    for (const draft of current) draft.discard();
    proceed();
  };
  document.body.append(dialog);
  dialog.showModal();
}

// Page buttons opt into link gestures. Ordinary buttons only accept primary activation.
const pageOpenActions = new WeakMap<HTMLElement, (active: boolean) => void>();
export function bindPageOpen(button: HTMLButtonElement, open: (active: boolean) => void) {
  pageOpenActions.set(button, open);
}

export function installDraftGuard() {
  // Back/forward cache can keep a discarded document's heap and form controls alive.
  window.addEventListener('pagehide', () => dirty.clear());
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === 'find-draft') {
      respond({ documentKey: conflicts()[0]?.documentKey });
    } else if (message?.type === 'review-draft' && message.documentKey === documentKey) {
      void (async () => {
        const tab = await chrome.tabs.getCurrent();
        if (tab?.id !== undefined) {
          await chrome.tabs.update(tab.id, { active: true });
          await chrome.windows.update(tab.windowId, { focused: true });
        }
        beforeDraftAction(
          null,
          () => respond({ allowed: true, tabId: tab?.id, windowId: tab?.windowId }),
          () => respond(false),
        );
      })().catch(() => respond(false));
      return true;
    }
  });
  const controls = 'button, a[href], input, select, textarea, label, summary';
  for (const type of ['click', 'auxclick', 'submit']) {
    document.addEventListener(
      type,
      (event) => {
        const target = event.target;
        if (!(target instanceof Element) || prompt?.contains(target)) return;
        const control =
          type === 'submit' && target instanceof HTMLFormElement
            ? target
            : target.closest<HTMLElement>(controls);
        if (!control || control.matches('nav [aria-current="page"], :disabled')) return;
        // A second action must not open a discard prompt for a draft being saved.
        if ((control instanceof HTMLButtonElement || type === 'submit') && actionPending(control)) {
          event.preventDefault();
          event.stopImmediatePropagation();
          return;
        }
        const open = pageOpenActions.get(control);
        const link = control instanceof HTMLAnchorElement;
        if (type === 'auxclick' && ((event as MouseEvent).button !== 1 || (!open && !link))) return;
        if (open && event instanceof MouseEvent) {
          event.preventDefault();
          const active = event.button !== 1 && !event.ctrlKey && !event.metaKey;
          beforeDraftAction(control, () => open(active));
          return;
        }
        if (!conflicts(ownerOf(control)).length) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        beforeDraftAction(control, () => {
          if (event instanceof SubmitEvent && control instanceof HTMLFormElement) {
            control.requestSubmit(event.submitter);
          } else if (event instanceof MouseEvent) {
            if (
              link &&
              (type === 'auxclick' || ((event.metaKey || event.ctrlKey) && !event.shiftKey))
            ) {
              void openPageTab({ url: control.href, active: false });
              return;
            }
            control.focus();
            control.dispatchEvent(new MouseEvent(type, event));
          }
        });
      },
      true,
    );
  }
  // Native pickers, keyboard edits and pastes can change a field without a button click.
  // Keep the native result as a whole. Resolving a draft must never reconstruct keystrokes.
  type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  const asField = (target: EventTarget | null): Field | undefined =>
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
      ? target
      : undefined;
  const readField = (field: Field): (() => void) => {
    if (field instanceof HTMLInputElement) {
      if (field.type === 'file') {
        const files = field.files;
        return () => {
          field.files = files;
        };
      }
      if (field.type === 'checkbox' || field.type === 'radio') {
        const checked = field.checked;
        return () => {
          field.checked = checked;
        };
      }
    }
    const value = field.value;
    return () => {
      field.value = value;
    };
  };
  const previous = new WeakMap<Field, () => void>();
  let reviewingField = false;
  for (const type of ['focusin', 'pointerdown', 'keydown', 'beforeinput']) {
    document.addEventListener(
      type,
      (event) => {
        const field = asField(event.target);
        if (field && !prompt) previous.set(field, readField(field));
      },
      true,
    );
  }
  for (const type of ['input', 'change']) {
    document.addEventListener(
      type,
      (event) => {
        const field = asField(event.target);
        if (!field) return;
        const restore = previous.get(field);
        const apply = readField(field);
        if (!restore || !conflicts(ownerOf(field)).length) {
          previous.set(field, apply);
          return;
        }
        event.stopImmediatePropagation();
        restore();
        if (prompt || reviewingField) return;
        // Finish Chrome's native edit transaction before a modal takes focus.
        reviewingField = true;
        setTimeout(() => {
          reviewingField = false;
          if (!field.isConnected) return;
          beforeDraftAction(field, () => {
            field.focus();
            apply();
            field.dispatchEvent(new Event('input', { bubbles: true }));
            field.dispatchEvent(new Event('change', { bubbles: true }));
          });
        }, 0);
      },
      true,
    );
  }
}
