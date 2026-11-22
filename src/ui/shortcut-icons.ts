import type {
  CustomSchedule,
  PopupPreset,
  ShortcutId,
  ShortcutIconName,
  ShortcutIcons,
} from '../core/model';

const defaults: Record<PopupPreset, ShortcutIconName> = {
  later: 'clock',
  tonight: 'moon',
  tomorrow: 'sunrise',
  weekend: 'coffee',
  'next-week': 'week',
  'next-month': 'month',
  someday: 'compass',
};

const customDefaults: Record<CustomSchedule['kind'], ShortcutIconName> = {
  delay: 'clock',
  'days-at': 'sunrise',
  weekday: 'week',
  recurring: 'repeat',
};

export function iconForShortcut(
  id: ShortcutId,
  overrides?: ShortcutIcons,
  schedule?: CustomSchedule,
): ShortcutIconName {
  if (id in defaults) return overrides?.[id] ?? defaults[id as PopupPreset];
  return overrides?.[id] ?? (schedule ? customDefaults[schedule.kind] : 'bookmark');
}

// Each glyph uses the same 24-unit canvas and stroke. The adjacent shortcut label
// supplies the accessible name in both the popup and the icon picker.
export const iconLabels: Record<ShortcutIconName, string> = {
  clock: 'Clock',
  moon: 'Moon',
  sunrise: 'Sunrise',
  coffee: 'Coffee',
  week: 'Next week',
  month: 'Calendar',
  compass: 'Compass',
  repeat: 'Repeat',
  bookmark: 'Bookmark',
  book: 'Book',
  star: 'Star',
  flag: 'Flag',
};
const paths: Record<ShortcutIconName, string> = {
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 6.5V12l3.8 2.3',
  moon: 'M20.5 14.3A8.9 8.9 0 0 1 9.7 3.5a9 9 0 1 0 10.8 10.8Z',
  sunrise: 'M2.5 16.5h19M5 20h14M7 16a5 5 0 0 1 10 0M12 4v3M3.8 8.8 6 11m14.2-2.2L18 11',
  coffee: 'M4 8h12v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5V8Zm12 1h2a3 3 0 0 1 0 6h-2M3 21h15M7 5V3m5 2V3',
  week: 'M12 20H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v4M7 2v4m8-4v4M3 9h16M12 16h9m-4-4 4 4-4 4',
  month:
    'M5 4h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm2-2v4m10-4v4M3 9h18M7 13h2m4 0h2m-8 4h2m4 0h2',
  compass: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-5-4-2.4 5.6L8 16l2.4-5.6L16 8Z',
  repeat: 'M3 10a6 6 0 0 1 6-6h10m-3-3 3 3-3 3M21 14a6 6 0 0 1-6 6H5m3 3-3-3 3-3',
  bookmark: 'M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4V4Z',
  book: 'M12 6c-2-2-5.5-2.6-9-1.8v14c3.5-.8 7-.2 9 1.8 2-2 5.5-2.6 9-1.8v-14C17.5 3.4 14 4 12 6Zm0 0v14',
  star: 'm12 2.5 2.8 5.9 6.5 1-4.7 4.5 1.1 6.5-5.7-3.1-5.7 3.1 1.1-6.5-4.7-4.5 6.5-1L12 2.5Z',
  flag: 'M5 21V3c5-3 9 3 14 0v10c-5 3-9-3-14 0',
};

export function shortcutIcon(name: ShortcutIconName): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.classList.add('shortcut-icon');
  svg.dataset.icon = name;
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.65');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}
