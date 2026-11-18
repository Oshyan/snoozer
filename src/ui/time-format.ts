import { resolveTimezone } from '../core/recurrence';

// Reuse Intl formatters across long lists. Resolve "local" on every call so a
// device timezone change is reflected without altering the saved schedule.
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(
  zone: string,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = JSON.stringify([locale, zone, options]);
  let value = formatters.get(key);
  if (!value) {
    if (formatters.size >= 64) formatters.clear();
    value = new Intl.DateTimeFormat(locale, { ...options, timeZone: zone });
    formatters.set(key, value);
  }
  return value;
}

export function formatTimezone(ms: number, zone: string, locale?: string, generic = false): string {
  const resolved = resolveTimezone(zone);
  const name = formatter(resolved, locale, { timeZoneName: generic ? 'longGeneric' : 'long' })
    .formatToParts(ms)
    .find((part) => part.type === 'timeZoneName')!.value;
  // Keep a consistent signed offset even for UTC, for which Intl returns "GMT".
  const offset = formatter(resolved, 'en-US', { timeZoneName: 'longOffset' })
    .formatToParts(ms)
    .find((part) => part.type === 'timeZoneName')!
    .value.replace(/^GMT$/, 'GMT+00:00');
  return `${name} (${offset})`;
}

export function formatScheduledTime(ms: number, zone: string, locale?: string): string {
  const resolved = resolveTimezone(zone);
  const date = formatter(resolved, locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(ms);
  return `${date} ${formatTimezone(ms, resolved, locale)}`;
}
