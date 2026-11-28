import { Temporal } from '@js-temporal/polyfill';

type Day = Temporal.PlainDate;

export function distanceBand(days: number): string {
  if (days === 0) return 'today';
  if (days <= 3) return 'soon';
  if (days <= 7) return 'week';
  if (days <= 31) return 'month';
  return 'later';
}

export function miniCalendar(today: Day, pick: (date: Day) => void) {
  const element = document.createElement('section');
  element.className = 'mini-calendar';
  element.setAttribute('aria-label', 'Choose a wake date');
  const header = document.createElement('div');
  header.className = 'month-heading';
  const title = document.createElement('h2');
  let cursor = today;
  let selected: Day | undefined;
  let preview: Day | undefined;
  let previewToday: Day | undefined;
  const grid = document.createElement('div');
  grid.className = 'month-grid';

  function browse(offset: number) {
    const next = cursor.add({ months: offset });
    cursor = Temporal.PlainDate.compare(next, today) < 0 ? today : next;
    preview = undefined;
    previewToday = undefined;
    draw();
  }
  function arrow(label: string, glyph: string, offset: number) {
    const b = document.createElement('button');
    b.type = 'button';
    b.ariaLabel = label;
    b.title = label + (offset < 0 ? ' (Page Up in calendar)' : ' (Page Down in calendar)');
    b.textContent = glyph;
    b.onclick = () => {
      const hadFocus = document.activeElement === b;
      browse(offset);
      if (hadFocus && b.disabled) focusDay();
    };
    return b;
  }
  const previous = arrow('Previous month', '‹', -1);
  header.append(title, previous, arrow('Next month', '›', 1));
  element.append(header, grid);

  let renderedMonth = '';
  function renderMonth(month: Day) {
    title.textContent = month.toLocaleString(undefined, { month: 'long', year: 'numeric' });
    const start = month.subtract({ days: month.dayOfWeek % 7 });
    const cells = document.createDocumentFragment();
    for (let i = 0; i < 7; i++) {
      const heading = document.createElement('span');
      heading.textContent = start.add({ days: i }).toLocaleString(undefined, { weekday: 'narrow' });
      heading.setAttribute('aria-hidden', 'true');
      cells.append(heading);
    }
    for (let i = 0; i < 42; i++) {
      const day = start.add({ days: i });
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = String(day.day);
      b.dataset.date = day.toString();
      b.ariaLabel = day.toLocaleString(undefined, { dateStyle: 'full' });
      b.classList.toggle('adjacent', day.month !== month.month);
      b.onclick = () => {
        cursor = day;
        pick(day);
      };
      cells.append(b);
    }
    grid.replaceChildren(cells);
  }
  function draw() {
    const visible = preview ?? cursor;
    const month = visible.with({ day: 1 });
    if (month.toString() !== renderedMonth) {
      renderMonth(month);
      renderedMonth = month.toString();
    }
    previous.disabled = Temporal.PlainDate.compare(month, today.with({ day: 1 })) <= 0;
    const current = (previewToday ?? today).toString();
    const focus = visible.toString();
    const highlighted = preview?.toString();
    const chosen = selected?.toString();
    for (const b of grid.querySelectorAll('button')) {
      const iso = b.dataset.date!;
      b.disabled = iso < current;
      b.tabIndex = iso === focus && !b.disabled ? 0 : -1;
      b.classList.toggle('preview-day', iso === highlighted);
      b.ariaCurrent = iso === current ? 'date' : null;
      b.ariaPressed = String(iso === chosen);
    }
  }
  function focusDay() {
    grid.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus({ preventScroll: true });
  }
  grid.addEventListener('keydown', (event) => {
    const value = (event.target as HTMLElement).dataset.date;
    if (!value) return;
    const day = Temporal.PlainDate.from(value);
    const offsets: Record<string, number> = {
      ArrowLeft: -1,
      ArrowRight: 1,
      ArrowUp: -7,
      ArrowDown: 7,
    };
    const delta = offsets[event.key];
    let next: Day;
    if (delta !== undefined) next = day.add({ days: delta });
    else if (event.key === 'PageUp' || event.key === 'PageDown')
      next = day.add({ months: event.key === 'PageUp' ? -1 : 1 });
    else return;
    event.preventDefault();
    preview = undefined;
    previewToday = undefined;
    cursor = Temporal.PlainDate.compare(next, today) < 0 ? today : next;
    draw();
    focusDay();
  });
  draw();
  return {
    element,
    preview(day?: Day, relativeTo?: Day) {
      if (
        day?.toString() === preview?.toString() &&
        relativeTo?.toString() === previewToday?.toString()
      )
        return;
      preview = day;
      previewToday = relativeTo;
      draw();
    },
    sync(currentDay: Day, value?: Day) {
      if (today.equals(currentDay) && selected?.toString() === value?.toString()) return;
      today = currentDay;
      selected = value;
      cursor = value && Temporal.PlainDate.compare(value, today) >= 0 ? value : today;
      draw();
    },
    focusDay,
  };
}
