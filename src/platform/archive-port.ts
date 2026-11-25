export const archivePort = 'snoozer-archive-download';
export const recoveryPort = 'snoozer-recovery-download';

// Read one consistent snapshot. Send the next chunk after the receiver writes the previous one.
export function serveArchive<T>(
  port: chrome.runtime.Port,
  snapshot: () => Promise<T>,
  encode: (state: T) => Generator<string>,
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

export async function readArchive(
  port: chrome.runtime.Port,
  write: (bytes: Uint8Array<ArrayBuffer>) => void | Promise<void>,
) {
  const encoder = new TextEncoder();
  let sequence = 0;
  let size = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      port.onDisconnect.addListener(() =>
        reject(new Error(chrome.runtime.lastError?.message ?? 'Backup transfer was interrupted.')),
      );
      port.onMessage.addListener(async (part) => {
        try {
          if (part.error) throw new Error(part.error);
          if (part.sequence !== sequence) throw new Error('Backup transfer was interrupted.');
          if (part.done) {
            if (!sequence) throw new Error('Received an empty backup.');
            resolve();
            return;
          }
          if (typeof part.text !== 'string' || !part.text.length)
            throw new Error('Invalid backup file data.');
          const bytes = encoder.encode(part.text);
          await write(bytes);
          size += bytes.byteLength;
          port.postMessage(++sequence);
        } catch (error) {
          reject(error);
        }
      });
      port.postMessage('start');
    });
    return size;
  } finally {
    port.disconnect();
  }
}

declare global {
  interface Window {
    showSaveFilePicker(options: { suggestedName: string }): Promise<FileSystemFileHandle>;
  }
}

export async function saveArchiveFile(
  portName: typeof recoveryPort | typeof archivePort,
  suggestedName: string,
) {
  let handle: FileSystemFileHandle;
  try {
    handle = await window.showSaveFilePicker({ suggestedName });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return false;
    throw error;
  }
  const file = await handle.createWritable();
  try {
    const size = await readArchive(chrome.runtime.connect({ name: portName }), (bytes) =>
      file.write(bytes),
    );
    await file.close();
    if ((await handle.getFile()).size !== size)
      throw new Error('The saved file has an unexpected size. Choose a new file and try again.');
  } catch (error) {
    await file.abort().catch(() => {});
    throw error;
  }
  return true;
}
