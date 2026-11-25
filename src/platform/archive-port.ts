import { archiveParts } from '../core/archive-stream';
import type { State } from '../core/model';

export const archivePort = 'snoozer-archive-download';

// The dashboard acknowledges only after the last part is backed by a Blob.
// Keep one immutable journal snapshot for this download without holding the writer.
export function serveArchive(
  port: chrome.runtime.Port,
  snapshot: () => Promise<State>,
  encode: (state: State) => Generator<string> = archiveParts,
) {
  let iterator: Generator<string> | undefined;
  let started = false;
  let closed = false;
  let busy = false;
  let sequence = 0;
  const release = () => {
    closed = true;
    iterator?.return(undefined);
    iterator = undefined;
  };
  port.onDisconnect.addListener(release);
  port.onMessage.addListener(async (message: unknown) => {
    if (closed || busy) return;
    busy = true;
    try {
      if (!started) {
        if (message !== 'start') throw new Error('Invalid backup request.');
        started = true;
        const state = await snapshot();
        if (closed) return;
        iterator = encode(state);
      } else if (message !== sequence) throw new Error('Backup transfer was interrupted.');
      const part = iterator!.next();
      if (part.done) {
        port.postMessage({ sequence, done: true });
        release();
      } else port.postMessage({ sequence: sequence++, text: part.value });
    } catch (error) {
      if (!closed)
        port.postMessage({
          error: error instanceof Error ? error.message : 'Backup export failed.',
        });
      release();
    } finally {
      busy = false;
    }
  });
}

export function receiveArchive(port: chrome.runtime.Port): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const parts: Blob[] = [];
    const encoder = new TextEncoder();
    let size = 0;
    let sequence = 0;
    const fail = (error: unknown) => {
      parts.length = 0;
      reject(error);
      port.disconnect();
    };
    port.onDisconnect.addListener(() => {
      parts.length = 0;
      reject(new Error(chrome.runtime.lastError?.message ?? 'Backup transfer was interrupted.'));
    });
    port.onMessage.addListener((part) => {
      try {
        if (part.error) throw new Error(part.error);
        if (part.sequence !== sequence) throw new Error('Backup transfer was interrupted.');
        if (part.done) {
          if (!sequence) throw new Error('Received an empty backup.');
          const file = new Blob(parts, { type: 'application/json' });
          if (file.size !== size) throw new Error('The browser could not assemble this backup.');
          resolve(file);
          parts.length = 0;
          port.disconnect();
        } else {
          if (typeof part.text !== 'string' || !part.text.length)
            throw new Error('Invalid backup file data.');
          const bytes = encoder.encode(part.text);
          const blob = new Blob([bytes]);
          if (blob.size !== bytes.byteLength)
            throw new Error('The browser could not retain a backup part.');
          parts.push(blob);
          size += blob.size;
          port.postMessage(++sequence);
        }
      } catch (error) {
        fail(error);
      }
    });
    port.postMessage('start');
  });
}
