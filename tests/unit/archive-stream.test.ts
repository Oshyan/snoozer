import { expect, it, vi } from 'vitest';
import { archiveHeader, archiveParts, readStreamedArchive } from '../../src/core/archive-stream';
import { ARCHIVE_FILE_LIMIT, ARCHIVE_LIMIT_MESSAGE, emptyState } from '../../src/core/model';
import { MAX_METADATA_DEPTH } from '../../src/core/archive';
import { parseImport, parseNativeRestore, prepareNativeState } from '../../src/core/migration';
import { readLegacyArchiveText } from '../../src/core/archive-stream';
import { readArchive, serveArchive } from '../../src/platform/archive-port';

function sample() {
  const state = emptyState();
  state.quarantine = [
    {
      source: 'Example',
      reason: 'Preserved',
      raw: {
        rows: Array.from({ length: 750 }, (_, id) => ({ id, value: '𝄞 \n He said “hello” 💤' })),
        other: [null, {}, '{\n}\n[\n]', JSON.parse('{"__proto__":{"example":true}}')],
      },
    },
  ];
  return state;
}

function fragments(text: string, width: number) {
  const bytes = new TextEncoder().encode(text);
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index === bytes.length) return controller.close();
      const end = Math.min(index + width, bytes.length);
      controller.enqueue(bytes.subarray(index, end));
      index = end;
    },
  });
}

it('enforces the complete UTF-8 size before accepting, exporting or restoring a backup', async () => {
  const base = [...archiveParts(emptyState())].join('');
  const padding = ' '.repeat(ARCHIVE_FILE_LIMIT - new Blob([base]).size);
  const near = new Blob([base.replace('\n', '\n' + padding)]);
  // Trailing spaces on the inline state are ordinary JSON whitespace.
  expect(await readStreamedArchive(near.stream())).toEqual(JSON.parse(base).state);
  const over = new Blob([near, ' ']);
  for (const read of [readStreamedArchive, readLegacyArchiveText])
    await expect(read(over.stream())).rejects.toThrow(ARCHIVE_LIMIT_MESSAGE);
  expect(() => parseNativeRestore(base + padding + ' ')).toThrow(ARCHIVE_LIMIT_MESSAGE);
  const state = emptyState();
  state.quarantine.push({
    source: 'Example',
    reason: 'Saved text',
    raw: 'é'.repeat(ARCHIVE_FILE_LIMIT / 2),
  });
  expect(() => Array.from(archiveParts(state))).toThrow(ARCHIVE_LIMIT_MESSAGE);
});

it('bounds nested JSON work across representations while treating punctuation inside strings as data', async () => {
  const state = emptyState();
  state.quarantine.push({
    source: 'Example',
    reason: 'Opaque metadata',
    raw: ','.repeat(2_000_001),
  });
  const accepted = new Blob([...archiveParts(state)]);
  expect(await readStreamedArchive(accepted.stream())).toEqual(state);
  const dense = '[' + '0,'.repeat(2_000_000) + '0]';
  const text = JSON.stringify(state).replace(JSON.stringify(state.quarantine[0].raw), () => dense);
  const plain = '{"format":"snoozer","version":1,"state":' + text + '}';
  const framed = archiveHeader + '\n' + text + '\n}\n';
  expect(() => parseNativeRestore(plain)).toThrow('too many JSON entries');
  await expect(readStreamedArchive(new Blob([framed]).stream())).rejects.toThrow(
    'too many JSON entries',
  );
});

it('counts records and tab references together across collections on restore and export', () => {
  const state = emptyState();
  state.requests = { example: Array(130_000).fill('id') };
  state.imports = Array.from({ length: 120_000 }, (_, i) => String(i));
  expect(() => prepareNativeState(state)).toThrow('too many saved records');
  expect(() => Array.from(archiveParts(state))).toThrow('too many saved records');
});

it('applies nesting limits before parsing compact JSON in either file format', async () => {
  const nested = '['.repeat(300) + 'null' + ']'.repeat(300);
  expect(() =>
    parseNativeRestore('{"format":"snoozer","version":1,"state":' + nested + '}'),
  ).toThrow('too deeply nested');
  await expect(parseImport(nested, 'UTC')).rejects.toThrow('too deeply nested');
  const compact = new Blob([archiveHeader, '\n', nested, '\n}\n']);
  await expect(readStreamedArchive(compact.stream())).rejects.toThrow('too deeply nested');
});

function ports() {
  type Listener = (message: unknown) => unknown;
  const listeners: Listener[][] = [[], []];
  const disconnects: (() => void)[][] = [[], []];
  let closed = false;
  return [0, 1].map(
    (i) =>
      ({
        onMessage: { addListener: (f: Listener) => listeners[i].push(f) },
        onDisconnect: { addListener: (f: () => void) => disconnects[i].push(f) },
        postMessage: (m: unknown) =>
          queueMicrotask(() => {
            if (!closed) for (const f of listeners[1 - i]) void f(structuredClone(m));
          }),
        disconnect: () => {
          if (closed) return;
          closed = true;
          for (const f of disconnects.flat()) f();
        },
      }) as unknown as chrome.runtime.Port,
  );
}

it('streams ordinary v1 JSON and preserves Unicode over arbitrary framing and UTF-8 boundaries', async () => {
  const state = sample();
  const parts = [...archiveParts(state, { partSize: 19 })];
  expect(parts.every((part) => part.length > 0 && part.length <= 19)).toBe(true);
  const text = parts
    .map((part) => new TextDecoder().decode(new TextEncoder().encode(part)))
    .join('');
  expect(text.startsWith(archiveHeader)).toBe(true);
  expect(JSON.parse(text).state).toEqual(state);
  const parsed = await readStreamedArchive(fragments(text, 11));
  expect(parsed).toEqual(state);
  expect(prepareNativeState(parsed).quarantine).toEqual(state.quarantine);
});

it('rejects truncation, trailing input, duplicate structural keys and invalid UTF-8', async () => {
  for (const body of ['{\n"k":\n1\n,\n"k":\n2\n}\n}\n', '[\n1\n,\n]\n}\n', '{}\n}\n{}\n', '{}\n'])
    await expect(readStreamedArchive(fragments(archiveHeader + '\n' + body, 2))).rejects.toThrow();
  const invalid = new Blob([archiveHeader + '\n"', new Uint8Array([0xff]), '"\n}\n']);
  await expect(readStreamedArchive(invalid.stream())).rejects.toThrow();
});

it('uses the same metadata depth limit in streamed exports and restores', async () => {
  const state = emptyState();
  let raw: unknown = 'x'.repeat(32767) + '💤' + '\ud800' + '"\n'.repeat(3000);
  for (let d = 0; d < MAX_METADATA_DEPTH; d++) raw = { next: raw };
  state.quarantine.push({ source: 'Example', reason: 'Metadata', raw });
  const file = new Blob([...archiveParts(state)]);
  const restored = prepareNativeState(await readStreamedArchive(file.stream()));
  expect(restored.quarantine).toEqual(state.quarantine);
  state.quarantine[0].raw = { next: raw };
  expect(() => [...archiveParts(state)]).toThrow('too deeply nested');
});

it('round trips through the acknowledged export port and rejects a partial transfer', async () => {
  vi.stubGlobal('chrome', { runtime: {} });
  try {
    const source = sample();
    const [worker, dashboard] = ports();
    serveArchive(
      worker,
      async () => source,
      (state) => archiveParts(state, { partSize: 91 }),
    );
    const bytes: BlobPart[] = [];
    await readArchive(dashboard, (chunk) => {
      bytes.push(chunk);
    });
    const file = new Blob(bytes);
    expect(await readStreamedArchive(file.stream())).toEqual(source);
    const [failing, receiver] = ports();
    serveArchive(
      failing,
      async () => source,
      function* () {
        yield archiveHeader;
        throw new Error('Synthetic interruption');
      },
    );
    await expect(readArchive(receiver, () => {})).rejects.toThrow('Synthetic interruption');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('produces one part per acknowledgement and releases the snapshot on disconnect', async () => {
  const sent: unknown[] = [];
  let ask!: (message: unknown) => Promise<void>;
  let stop!: () => void;
  const port = {
    onMessage: {
      addListener: (listener: typeof ask) => {
        ask = listener;
      },
    },
    onDisconnect: {
      addListener: (listener: typeof stop) => {
        stop = listener;
      },
    },
    postMessage: (message: unknown) => sent.push(message),
  } as unknown as chrome.runtime.Port;
  let produced = 0,
    released = false;
  serveArchive(
    port,
    async () => emptyState(),
    function* () {
      try {
        while (true) yield String(++produced);
      } finally {
        released = true;
      }
    },
  );
  await ask('start');
  expect(sent).toEqual([{ sequence: 0, text: '1' }]);
  await ask(1);
  expect(produced).toBe(2);
  stop();
  expect(released).toBe(true);
  await ask(2);
  expect(produced).toBe(2);
});
