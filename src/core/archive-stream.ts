// This is ordinary native v1 JSON. Newlines frame complete values or structural
// tokens so a large file can be restored without materializing its entire text.
import type { State } from './model';
import {
  ArchiveBudget,
  checkArchiveCollections,
  checkNativeStateDepth,
  MAX_METADATA_DEPTH,
} from './archive';

export const archiveHeader = '{"format":"snoozer","version":1,"stream":"records-v1","state":';
const partSize = 256 * 1024;
const inlineSize = 32 * 1024;
const scalarError = 'An individual encoded JSON value in this backup exceeds the 500 MiB limit.';
type Value = unknown;
type ArchiveOptions = { partSize?: number };

// An upper bound on a small value. Stop traversing as soon as it should be split.
function inlineCost(value: Value, budget: number): number {
  if (typeof value === 'string') return 2 + value.length * 6;
  if (!value || typeof value !== 'object') return 24;
  let cost = 2;
  // JSON serializes empty array slots as nulls.
  if (Array.isArray(value)) cost += value.length * 5;
  if (cost > budget) return cost;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const item = (value as Record<string, unknown>)[key];
    cost += 4 + key.length * 6 + inlineCost(item, budget - cost);
    if (cost > budget) break;
  }
  return cost;
}

// A long scalar may contain quotes or Unicode that expand in JSON/UTF-8.
// Never build a second full-sized escaped copy merely to stream it.
function* quoted(text: string): Generator<string> {
  if (text.length <= inlineSize) {
    yield JSON.stringify(text);
    return;
  }
  const encoder = new TextEncoder();
  let bytes = 2;
  yield '"';
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + inlineSize, text.length);
    if (
      end < text.length &&
      text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff
    )
      end--;
    const escaped = JSON.stringify(text.slice(start, end)).slice(1, -1);
    bytes += encoder.encode(escaped).length;
    if (bytes > 500 * 1024 * 1024) throw new Error(scalarError);
    yield escaped;
    start = end;
  }
  yield '"';
}

function* valueLines(value: Value): Generator<string> {
  if (typeof value === 'string') {
    yield* quoted(value);
    yield '\n';
    return;
  }
  if (!value || typeof value !== 'object' || inlineCost(value, inlineSize) <= inlineSize) {
    yield JSON.stringify(value) + '\n';
    return;
  }
  const array = Array.isArray(value);
  yield array ? '[\n' : '{\n';
  let first = true;
  if (array) {
    for (const item of value) {
      if (!first) yield ',\n';
      first = false;
      yield* valueLines(item ?? null);
    }
  } else {
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      const item = (value as Record<string, Value>)[key];
      if (item === undefined) continue;
      if (!first) yield ',\n';
      first = false;
      yield* quoted(key);
      yield ':\n';
      yield* valueLines(item);
    }
  }
  yield array ? ']\n' : '}\n';
}

// Keep Chrome port messages small, including a single long string in a record.
// A UTF-16 surrogate pair must reach the receiver in the same message.
function* chunks(pieces: Iterable<string>, size: number): Generator<string> {
  let buffer = '';
  for (const piece of pieces) {
    let start = 0;
    while (start < piece.length) {
      let end = Math.min(start + size - buffer.length, piece.length);
      if (
        end < piece.length &&
        piece.charCodeAt(end - 1) >= 0xd800 &&
        piece.charCodeAt(end - 1) <= 0xdbff
      )
        end--;
      buffer += piece.slice(start, end);
      start = end;
      if (buffer.length >= size - 1) {
        yield buffer;
        buffer = '';
      }
    }
  }
  if (buffer) yield buffer;
}

export function* recoveryParts(data: unknown): Generator<string> {
  yield* chunks(valueLines({ format: 'snoozer-recovery', version: 1, data }), partSize);
}

function* framed(state: State) {
  yield archiveHeader + '\n';
  yield* valueLines(state);
  yield '}\n';
}

export function* archiveParts(state: State, options: ArchiveOptions = {}): Generator<string> {
  const size = options.partSize ?? partSize;
  if (!Number.isInteger(size) || size < 4 || size > partSize)
    throw new Error('Invalid backup transfer size.');
  checkArchiveCollections(state);
  checkNativeStateDepth(state);
  const budget = new ArchiveBudget();
  const encoder = new TextEncoder();
  for (const part of chunks(framed(state), size)) {
    budget.addBytes(encoder.encode(part).byteLength);
    budget.scan(part);
    yield part;
  }
}

async function* archiveBytes(bytes: ReadableStream<Uint8Array>, budget: ArchiveBudget) {
  const reader = bytes.getReader();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      budget.addBytes(value.byteLength);
      yield value;
    }
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

export async function readLegacyArchiveText(bytes: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts: string[] = [];
  for await (const chunk of archiveBytes(bytes, new ArchiveBudget())) {
    parts.push(decoder.decode(chunk, { stream: true }));
  }
  parts.push(decoder.decode());
  return parts.join('');
}

async function* lines(bytes: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const budget = new ArchiveBudget();
  let parts: string[] = [];
  for await (const value of archiveBytes(bytes, budget)) {
    for (let from = 0; from < value.byteLength;) {
      const newline = value.indexOf(10, from);
      const end = newline < 0 ? value.byteLength : newline;

      if (end > from) parts.push(decoder.decode(value.subarray(from, end), { stream: true }));
      if (newline === -1) break;
      parts.push(decoder.decode());
      const line = parts.join('');
      budget.scan(line);
      yield line;
      parts = [];
      from = end + 1;
    }
  }
  const tail = decoder.decode();
  if (tail) parts.push(tail);
  if (parts.length) {
    const line = parts.join('');
    budget.scan(line);
    yield line;
  }
}

export async function readStreamedArchive(bytes: ReadableStream<Uint8Array>): Promise<unknown> {
  const input = lines(bytes);
  const invalid = () => new Error('Incomplete or invalid streamed Snoozer backup.');
  const next = async () => {
    const line = await input.next();
    if (line.done) throw invalid();
    return line.value;
  };
  const read = async (line: string, depth: number): Promise<Value> => {
    // Metadata may live beneath state.history[i].job.restoreJournals[j].field.
    if (depth > MAX_METADATA_DEPTH + 8) throw new Error('Backup metadata is too deeply nested.');
    if (line !== '{' && line !== '[') {
      return JSON.parse(line);
    }
    const array = line === '[';
    const close = array ? ']' : '}';
    const result: Value[] | Record<string, Value> = array ? [] : Object.create(null);
    let token = await next();
    if (token === close) return result;
    for (;;) {
      if (array) (result as Value[]).push(await read(token, depth + 1));
      else {
        if (!token.endsWith(':')) throw invalid();
        const key: unknown = JSON.parse(token.slice(0, -1));
        if (typeof key !== 'string' || Object.hasOwn(result, key)) throw invalid();
        (result as Record<string, Value>)[key] = await read(await next(), depth + 1);
      }
      token = await next();
      if (token === close) return result;
      if (token !== ',') throw invalid();
      token = await next();
    }
  };
  try {
    if ((await next()) !== archiveHeader) throw invalid();
    const state = await read(await next(), 0);
    if ((await next()) !== '}' || !(await input.next()).done) throw invalid();
    return state;
  } finally {
    await input.return(undefined);
  }
}
