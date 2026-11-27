import { DraftClock, showClockValue } from './draft-clock';
import { formChanged, trackDraft } from './drafts';
import {
  defaultPopupShortcuts,
  popupPresets,
  shortcutIconNames,
  type ShortcutIconName,
  type CustomSchedule,
  type CustomShortcut,
  type Recurrence,
  type Settings,
  type ShortcutId,
} from '../core/model';
import { iconForShortcut, iconLabels, shortcutIcon } from './shortcut-icons';
import { resolveCustomSchedule, resolveTimezone } from '../core/recurrence';

export { defaultPopupShortcuts, popupPresets } from '../core/model';

type RecurringEditor = (
  rule: Recurrence | undefined,
  clock: DraftClock,
) => { element: HTMLElement; read: () => Recurrence; refresh: () => void };
const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function button(text: string, fn: () => void, className = 'small quiet'): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = text;
  element.className = className;
  element.addEventListener('click', fn);
  return element;
}

function field(text: string, control: HTMLElement): HTMLLabelElement {
  const label = document.createElement('label');
  label.append(text, control);
  return label;
}

function select(choices: readonly (readonly [string, string])[], value: string): HTMLSelectElement {
  const element = document.createElement('select');
  for (const [key, text] of choices) element.add(new Option(text, key));
  element.value = value;
  return element;
}

function input(type: string, value: string): HTMLInputElement {
  const element = document.createElement('input');
  element.type = type;
  element.value = value;
  element.required = true;
  return element;
}

function customForm(
  previous: CustomShortcut | undefined,
  getSettings: () => Settings,
  recurringEditor: RecurringEditor,
  onApply: (result: CustomShortcut) => void,
  onCancel: () => void,
): HTMLFormElement {
  const form = document.createElement('form');
  form.className = 'shortcut-fields';
  const rule = previous?.schedule;
  const name = input('text', previous?.name ?? '');
  name.maxLength = 80;
  name.placeholder = 'e.g. After lunch';
  const kind = select(
    [
      ['delay', 'After a delay'],
      ['days-at', 'In days at a time'],
      ['weekday', 'Next weekday'],
      ['recurring', 'Recurring'],
    ],
    rule?.kind ?? 'delay',
  );
  const amount = input('number', String(rule?.kind === 'delay' ? rule.amount : 30));
  amount.min = '1';
  amount.step = '1';
  const unit = select(
    [
      ['minutes', 'Minutes'],
      ['hours', 'Hours'],
      ['days', 'Days'],
    ],
    rule?.kind === 'delay' ? rule.unit : 'minutes',
  );
  const days = input('number', String(rule?.kind === 'days-at' ? rule.days : 1));
  days.min = '0';
  days.max = '3650';
  days.step = '1';
  const weekday = select(
    weekdayNames.map((day, i) => [String(i), day]),
    String(rule?.kind === 'weekday' ? rule.weekday : 1),
  );
  const series = rule?.kind === 'recurring' ? rule.rule : undefined;
  const draftClock = new DraftClock(
    rule?.kind === 'days-at' || rule?.kind === 'weekday'
      ? rule.time
      : (series?.time ?? getSettings().morning),
    series?.timeSource,
  );
  const clock = input('time', draftClock.value(getSettings()));
  clock.addEventListener('input', () => draftClock.setTime(clock.value));
  const timing = document.createElement('div');
  timing.className = 'shortcut-timing';
  const preview = document.createElement('output');
  preview.className = 'hint shortcut-wake';
  const notice = document.createElement('p');
  notice.className = 'shortcut-error';
  notice.setAttribute('role', 'alert');
  let recurrence: ReturnType<RecurringEditor> | undefined;
  const read = (): CustomSchedule => {
    switch (kind.value) {
      case 'days-at':
        return { kind: 'days-at', days: days.valueAsNumber, time: draftClock.value(getSettings()) };
      case 'weekday':
        return {
          kind: 'weekday',
          weekday: Number(weekday.value),
          time: draftClock.value(getSettings()),
        };
      case 'recurring':
        return { kind: 'recurring', rule: recurrence!.read() };
      default:
        return {
          kind: 'delay',
          amount: amount.valueAsNumber,
          unit: unit.value as 'minutes' | 'hours' | 'days',
        };
    }
  };
  const showTime = () => {
    notice.textContent = '';
    // The shared recurrence editor includes its own next occurrence preview.
    preview.hidden = kind.value === 'recurring';
    if (preview.hidden) return;
    try {
      const { wakeAt } = resolveCustomSchedule(read(), getSettings());
      const format = new Intl.DateTimeFormat(undefined, {
        timeZone: resolveTimezone(getSettings().timezone),
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
      preview.textContent = 'If used now: ' + format.format(wakeAt);
    } catch {
      preview.textContent = '';
    }
  };
  const drawTiming = () => {
    timing.classList.toggle('shortcut-recurrence', kind.value === 'recurring');
    if (kind.value === 'days-at' || kind.value === 'weekday') {
      draftClock.freeze(getSettings());
      showClockValue(clock, draftClock.value(getSettings()));
    }
    switch (kind.value) {
      case 'days-at':
        timing.replaceChildren(field('Days from now', days), field('Wake time', clock));
        break;
      case 'weekday':
        timing.replaceChildren(field('Weekday', weekday), field('Wake time', clock));
        break;
      case 'recurring':
        recurrence ??= recurringEditor(series, draftClock);
        timing.replaceChildren(recurrence.element);
        recurrence.refresh();
        break;
      default:
        timing.replaceChildren(field('Amount', amount), field('Unit', unit));
    }
    showTime();
  };
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.className = 'small primary';
  submit.textContent = previous ? 'Apply changes' : 'Add to shortcuts';
  const actions = document.createElement('div');
  actions.className = 'row';
  actions.append(submit, button('Cancel', onCancel));
  form.append(
    field('Shortcut name', name),
    field('Schedule type', kind),
    timing,
    preview,
    notice,
    actions,
  );
  kind.addEventListener('change', drawTiming);
  form.addEventListener('input', showTime);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    try {
      const title = name.value.trim();
      if (!title) {
        name.focus();
        throw new Error('Enter a shortcut name.');
      }
      const schedule = read();
      resolveCustomSchedule(schedule, getSettings());
      onApply({ id: previous?.id ?? `custom-${crypto.randomUUID()}`, name: title, schedule });
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : 'Check the shortcut schedule.';
    }
  });
  drawTiming();
  return form;
}

export function createShortcutEditor(
  getSettings: () => Settings,
  onSave: (
    patch: Pick<Settings, 'customShortcuts' | 'popupShortcuts' | 'shortcutIcons'>,
  ) => Promise<void>,
  onClose: () => void,
  onError: (message: string) => void,
  titles: ReadonlyMap<string, string> | undefined,
  recurringEditor: RecurringEditor,
  customizeToggle: HTMLButtonElement,
): HTMLElement {
  const settings = getSettings();
  const pinned = [...(settings.popupShortcuts ?? defaultPopupShortcuts)];
  const custom = [...(settings.customShortcuts ?? [])];
  const icons = { ...settings.shortcutIcons };
  const panel = document.createElement('fieldset');
  panel.className = 'shortcut-editor stack compact';
  const layout = () =>
    JSON.stringify([pinned, custom, Object.entries(icons).sort(([a], [b]) => a.localeCompare(b))]);
  const original = layout();
  let editing: (() => boolean) | undefined;
  const draft = trackDraft(
    panel,
    'shortcut customization',
    onClose,
    () => layout() !== original || Boolean(editing?.()),
  );
  draft.related(customizeToggle);
  const legend = document.createElement('legend');
  legend.textContent = 'Customize shortcuts';
  const hint = document.createElement('p');
  hint.className = 'hint';
  hint.textContent =
    'The first six checked shortcuts appear under Quick snooze. The rest appear in More times. Click an icon to change it.';
  const list = document.createElement('div');
  list.className = 'shortcut-editor-list';
  const actions = document.createElement('div');
  actions.className = 'row';
  const restoreFocus = (key: ShortcutId) =>
    list.querySelector<HTMLInputElement>(`input[data-key="${CSS.escape(key)}"]`)?.focus();

  function edit(previous?: CustomShortcut): void {
    legend.textContent = previous ? 'Edit shortcut' : 'New shortcut';
    const finish = () => {
      draw();
      if (previous) restoreFocus(previous.id);
      else add.focus();
    };
    const form = customForm(
      previous,
      getSettings,
      recurringEditor,
      (item) => {
        if (previous) custom.splice(custom.indexOf(previous), 1, item);
        else {
          custom.push(item);
          pinned.push(item.id);
        }
        draw();
        restoreFocus(item.id);
      },
      finish,
    );
    editing = formChanged(form);
    panel.replaceChildren(legend, form);
    form.querySelector('input')?.focus();
  }

  function chooseIcon(key: ShortcutId, name: string, schedule?: CustomSchedule): void {
    legend.textContent = 'Icon for ' + name;
    const back = () => {
      draw();
      list.querySelector<HTMLButtonElement>(`button[data-icon-for="${CSS.escape(key)}"]`)?.focus();
    };
    const choices = document.createElement('div');
    choices.className = 'icon-choices';
    const choice = (title: string, glyph: ShortcutIconName, value?: ShortcutIconName) => {
      const option = button(
        title,
        () => {
          if (value) icons[key] = value;
          else delete icons[key];
          back();
        },
        'small',
      );
      option.prepend(shortcutIcon(glyph));
      option.setAttribute('aria-pressed', String(icons[key] === value));
      return option;
    };
    choices.append(choice('Automatic', iconForShortcut(key, undefined, schedule)));
    for (const icon of shortcutIconNames) choices.append(choice(iconLabels[icon], icon, icon));
    const cancel = button('Cancel', back);
    panel.replaceChildren(legend, choices, cancel);
    choices.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
  }

  function draw(): void {
    legend.textContent = 'Customize shortcuts';
    list.replaceChildren();
    const labels = new Map<ShortcutId, string>(
      popupPresets.map(([id, label]) => [id, titles?.get(id) ?? label]),
    );
    for (const item of custom) labels.set(item.id, item.name);
    for (const key of [...pinned, ...[...labels.keys()].filter((id) => !pinned.includes(id))]) {
      const name = labels.get(key)!;
      const index = pinned.indexOf(key);
      const row = document.createElement('div');
      row.className = 'shortcut-editor-row';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = index !== -1;
      checkbox.dataset.key = key;
      const label = document.createElement('label');
      label.className = 'check';
      label.append(checkbox, name);
      const item = custom.find((s) => s.id === key);
      const glyph = iconForShortcut(key, icons, item?.schedule);
      const iconButton = button(
        '',
        () => chooseIcon(key, name, item?.schedule),
        'small change-icon',
      );
      iconButton.dataset.iconFor = key;
      iconButton.setAttribute('aria-label', 'Change icon for ' + name);
      iconButton.title = 'Change icon for ' + name + ' (' + iconLabels[glyph] + ')';
      iconButton.append(shortcutIcon(glyph));
      row.append(iconButton, label);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) pinned.push(key);
        else pinned.splice(index, 1);
        draw();
        restoreFocus(key);
      });
      if (item) {
        const editButton = button('Edit', () => edit(item));
        editButton.setAttribute('aria-label', `Edit ${name}`);
        const remove = button('Delete', () => {
          custom.splice(custom.indexOf(item), 1);
          delete icons[key];
          if (index !== -1) pinned.splice(index, 1);
          draw();
          add.focus();
        });
        remove.setAttribute('aria-label', `Delete ${name}`);
        row.append(editButton, remove);
      }
      if (index !== -1) {
        for (const step of [-1, 1]) {
          const direction = step < 0 ? 'up' : 'down';
          const order = button(step < 0 ? '↑' : '↓', () => {
            const target = index + step;
            [pinned[index], pinned[target]] = [pinned[target], pinned[index]];
            draw();
            const same = list.querySelector<HTMLButtonElement>(
              `button[data-key="${CSS.escape(key)}"][data-direction="${direction}"]`,
            );
            if (same && !same.disabled) same.focus();
            else restoreFocus(key);
          });
          order.dataset.key = key;
          order.dataset.direction = direction;
          order.title = `Move ${name} ${direction}`;
          order.setAttribute('aria-label', order.title);
          order.disabled = index + step < 0 || index + step >= pinned.length;
          row.append(order);
        }
      }
      list.append(row);
    }
    add.disabled = custom.length >= 64;
    editing = undefined;
    panel.replaceChildren(legend, hint, add, list, actions);
    draft.change();
  }
  const add = button('Add shortcut', () => edit(), 'small shortcut-add');
  const save = button(
    'Save shortcuts',
    async () => {
      panel.disabled = true;
      try {
        await onSave({
          popupShortcuts: [...pinned],
          customShortcuts: [...custom],
          shortcutIcons: { ...icons },
        });
        onClose();
      } catch (error) {
        panel.disabled = false;
        onError(error instanceof Error ? error.message : 'Could not save shortcuts.');
      }
    },
    'small primary',
  );
  actions.append(save, button('Cancel', onClose));
  draw();
  return panel;
}
