import { snoozeTitle } from '../core/model';
import { record } from '../core/validation';
import type { Command, ImportPreview, Job, Response, State } from '../core/model';

export const commandPort = 'snoozer-command';

// Chrome limits each extension message to 64 MiB. Leave room for JSON escaping
// and UTF-8 expansion, and send the next part only when the reader is ready.
const partLength = 1024 * 1024;

// Archive evidence stays in the worker. Only Export everything requests the full payload.
function displayJob(job: Job): Job {
  const { provenance, restoreJournals, pausedInSnoozz, ...display } = job;
  display.title = snoozeTitle(job);
  if (
    record(provenance) &&
    provenance.source === 'snoozz' &&
    record(provenance.raw) &&
    provenance.raw.paused === true
  )
    return { ...display, pausedInSnoozz: true };
  return display;
}
function displayQuarantine(records: State['quarantine']): State['quarantine'] {
  return records.map(({ source, reason, raw }) => {
    const row = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const label = [source, row.title, row.url].filter(
      (part): part is string => typeof part === 'string' && part.length > 0,
    );
    return {
      source: label.map((part, i) => (i === 0 ? part : part.slice(0, 256))).join(' · '),
      reason,
      raw: null,
    };
  });
}
function displayResponse(command: Command, response: Response): Response {
  if (!response.ok) return response;
  if (response.state) {
    const s = response.state;
    return {
      ...response,
      state: {
        ...s,
        jobs: s.jobs.map(displayJob),
        history: s.history.map((entry) => ({ ...entry, job: displayJob(entry.job) })),
        trash: s.trash.map((entry) => ({ ...entry, job: displayJob(entry.job) })),
        quarantine: displayQuarantine(s.quarantine),
      },
    };
  }
  if (command.type === 'preview-import') {
    const preview = response.data as ImportPreview;
    return {
      ...response,
      data: {
        ...preview,
        jobs: preview.jobs.map(displayJob),
        quarantine: displayQuarantine(preview.quarantine),
      },
    };
  }
  return response;
}

export function serveCommand(
  port: chrome.runtime.Port,
  dispatch: (c: Command) => Promise<Response>,
) {
  let started = false;
  let closed = false;
  let json = '';
  let offset = 0;
  port.onDisconnect.addListener(() => {
    closed = true;
    json = '';
  });
  const next = () => {
    if (closed) return;
    let end = Math.min(offset + partLength, json.length);
    // Chrome converts message strings to UTF-8. Keep surrogate pairs in one part.
    const last = json.charCodeAt(end - 1);
    if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--;
    const text = json.slice(offset, end);
    offset += text.length;
    const done = offset === json.length;
    port.postMessage({ text, done });
    if (done) json = '';
  };
  port.onMessage.addListener(async (message) => {
    if (started) {
      if (message === 'next' && json) next();
      return;
    }
    started = true;
    try {
      const result = await dispatch(message);
      if (closed) return;
      json = JSON.stringify(displayResponse(message, result));
    } catch (error) {
      json = JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    next();
  });
}

export function sendCommand(command: Command): Promise<Response> {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: commandPort });
    const parts: string[] = [];
    port.onDisconnect.addListener(() =>
      reject(new Error(chrome.runtime.lastError?.message ?? 'Snoozer disconnected.')),
    );
    port.onMessage.addListener(({ text, done }: { text: string; done: boolean }) => {
      parts.push(text);
      if (!done) {
        port.postMessage('next');
        return;
      }
      try {
        resolve(JSON.parse(parts.join('')) as Response);
      } catch (error) {
        reject(error);
      } finally {
        port.disconnect();
      }
    });
    port.postMessage(command);
  });
}
