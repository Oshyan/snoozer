import type { Temporal as API } from '@js-temporal/polyfill';
/** Build-time replacement: current Chrome supplies Temporal natively. Node tests use the reference polyfill. */
export const Temporal = (globalThis as unknown as { Temporal: typeof API }).Temporal;
if (!Temporal) throw new Error('Snoozer requires a current Chrome version with native Temporal.');
