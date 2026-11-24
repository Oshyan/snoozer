import type { Command, Response } from '../core/model';

export const commandPort = 'snoozer-command';

// Chrome limits each extension message to 64 MiB. Leave room for JSON escaping
// and UTF-8 expansion, and send the next part only when the reader is ready.
const partLength = 1024 * 1024;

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
      if (result.ok && result.state) {
        // Raw quarantine payloads belong in the export. Lists use their labels.
        result.state = {
          ...result.state,
          quarantine: result.state.quarantine.map(({ source, reason }) => ({
            source,
            reason,
            raw: null,
          })),
        };
      }
      json = JSON.stringify(result);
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
