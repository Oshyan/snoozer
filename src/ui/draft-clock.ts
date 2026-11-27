import type { Recurrence, Settings } from '../core/model';

// One editable clock for alternate presentations of a schedule. An hourly edit
// replaces only the minute. A linked clock is evaluated against current settings.
export class DraftClock {
  private hour = '';
  minute = '';
  source: Recurrence['timeSource'];

  constructor(time: string, source?: Recurrence['timeSource']) {
    this.setTime(time);
    this.source = source;
  }

  setTime(time: string) {
    [this.hour, this.minute = ''] = time.split(':');
    this.source = undefined;
  }

  setMinute(minute: string) {
    this.hour ||= '00';
    this.minute = minute === '' ? '' : minute.padStart(2, '0');
    this.source = undefined;
  }

  value(settings: Settings) {
    if (this.source) return settings[this.source];
    return this.hour && /^\d\d$/.test(this.minute) && Number(this.minute) < 60
      ? this.hour + ':' + this.minute
      : '';
  }

  freeze(settings: Settings) {
    if (this.source) this.setTime(this.value(settings));
  }
}

export function showClockValue(input: HTMLInputElement, value: string) {
  // Assigning even the same value can disrupt an incomplete native input.
  if (input.value !== value) input.value = value;
}
