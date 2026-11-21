import { popupPresets, type PopupPreset } from '../core/model';
export { defaultPopupShortcuts, popupPresets } from '../core/model';

export function createShortcutEditor(
  current: readonly PopupPreset[],
  onSave: (next: PopupPreset[]) => Promise<void>,
  onClose: () => void,
  onError: (message: string) => void,
  titles?: ReadonlyMap<PopupPreset, string>,
): HTMLElement {
  const draft = [...current];
  const labels = new Map(popupPresets);
  const panel = document.createElement('fieldset');
  panel.className = 'shortcut-editor stack compact';
  const legend = document.createElement('legend');
  legend.textContent = 'Customize shortcuts';
  const hint = document.createElement('p');
  hint.className = 'hint';
  hint.textContent = 'Choose the shortcuts shown first. The rest stay under More times.';
  const list = document.createElement('div');
  list.className = 'shortcut-editor-list';
  const actions = document.createElement('div');
  actions.className = 'row';
  panel.append(legend, hint, list, actions);

  function action(text: string, fn: () => void, className = 'small quiet'): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.className = className;
    button.addEventListener('click', fn);
    return button;
  }

  function draw(): void {
    list.replaceChildren();
    const hidden = popupPresets.map(([id]) => id).filter((id) => !draft.includes(id));
    for (const key of [...draft, ...hidden]) {
      const name = titles?.get(key) ?? labels.get(key)!;
      const index = draft.indexOf(key);
      const row = document.createElement('div');
      row.className = 'row shortcut-editor-row';
      const label = document.createElement('label');
      label.className = 'check grow';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = index !== -1;
      checkbox.dataset.key = key;
      label.append(checkbox, name);
      row.append(label);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) draft.push(key);
        else draft.splice(index, 1);
        draw();
        list.querySelector<HTMLInputElement>(`input[data-key="${key}"]`)?.focus();
      });
      if (index !== -1) {
        for (const step of [-1, 1]) {
          const direction = step < 0 ? 'up' : 'down';
          const order = action(step < 0 ? '↑' : '↓', () => {
            const target = index + step;
            [draft[index], draft[target]] = [draft[target], draft[index]];
            draw();
            const same = list.querySelector<HTMLButtonElement>(
              `button[data-key="${key}"][data-direction="${direction}"]`,
            );
            if (same && !same.disabled) same.focus();
            else list.querySelector<HTMLInputElement>(`input[data-key="${key}"]`)?.focus();
          });
          order.dataset.key = key;
          order.dataset.direction = direction;
          order.title = `Move ${name} ${direction}`;
          order.setAttribute('aria-label', order.title);
          order.disabled = index + step < 0 || index + step >= draft.length;
          row.append(order);
        }
      }
      list.append(row);
    }
  }

  draw();
  const save = action(
    'Save shortcuts',
    async () => {
      panel.disabled = true;
      try {
        await onSave([...draft]);
        onClose();
      } catch (error) {
        panel.disabled = false;
        onError(error instanceof Error ? error.message : 'Could not save shortcuts.');
      }
    },
    'small primary',
  );
  actions.append(save, action('Cancel', onClose));
  return panel;
}
