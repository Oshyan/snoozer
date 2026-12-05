import { ARCHIVE_FILE_LIMIT, ARCHIVE_LIMIT_MESSAGE } from './model';
import { record } from './validation';
export const MAX_METADATA_DEPTH = 256;

export async function readExportText(file: Blob): Promise<string> {
  const bytes = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('This export is not valid UTF-8 text.');
  }
}

// Most JSON is small
// enough to fit even at three UTF-8 bytes per UTF-16 code unit.
export function fitsArchive(text: string, limit = ARCHIVE_FILE_LIMIT): boolean {
  if (text.length > limit) return false;
  if (text.length <= Math.floor(limit / 3)) return true;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const n = text.charCodeAt(i);
    if (n < 128) bytes++;
    else if (n < 2048) bytes += 2;
    else if (
      n >= 0xd800 &&
      n <= 0xdbff &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i++;
    } else bytes += 3;
    if (bytes > limit) return false;
  }
  return true;
}

// Bound both wire size and the work of materializing many small JSON entries.
export class ArchiveBudget {
  private bytes = 0;
  private structure = 0;
  private depth = 0;
  private quoted = false;
  private escaped = false;

  addBytes(size: number) {
    this.bytes += size;
    if (this.bytes > ARCHIVE_FILE_LIMIT) throw new Error(ARCHIVE_LIMIT_MESSAGE);
  }

  scan(text: string) {
    for (const ch of text) {
      if (this.quoted) {
        if (this.escaped) this.escaped = false;
        else if (ch === '\\') this.escaped = true;
        else if (ch === '"') this.quoted = false;
      } else if (ch === '"') this.quoted = true;
      else if (ch === ']' || ch === '}') this.depth--;
      else if (ch === '[' || ch === '{' || ch === ',' || ch === ':') {
        // Allow the archive envelope, state, history and journal wrappers around metadata.
        if ((ch === '[' || ch === '{') && ++this.depth > MAX_METADATA_DEPTH + 12)
          throw new Error('Backup metadata is too deeply nested.');
        if (++this.structure > 2_000_000)
          throw new Error('This backup contains too many JSON entries.');
      }
    }
  }
}

export function parseExportJson(text: string, invalidJson: string): unknown {
  new ArchiveBudget().scan(text);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(invalidJson);
  }
}

function checkDepth(value: unknown, depth = 0): void {
  if (depth > MAX_METADATA_DEPTH) throw new Error('Backup metadata is too deeply nested.');
  if (!value || typeof value !== 'object') return;
  for (const key in value)
    if (Object.hasOwn(value, key)) checkDepth((value as Record<string, unknown>)[key], depth + 1);
}

function checkJobDepth(job: unknown) {
  if (!record(job)) return checkDepth(job);
  for (const [key, value] of Object.entries(job)) {
    if (key === 'restoreJournals' && Array.isArray(value)) {
      for (const entry of value) {
        if (record(entry)) for (const field of Object.values(entry)) checkDepth(field);
        else checkDepth(entry);
      }
    } else checkDepth(value);
  }
}

// One combined allowance for records, saved tab members and request references,
// including copies held by History and Trash. Apply only at the full-backup boundary.
export function checkArchiveCollections(state: Record<string, unknown>): void {
  let count = 0;
  function charge(n: number) {
    count += n;
    if (count > 250_000)
      throw new Error('This backup contains too many saved records or tab references.');
  }
  for (const value of Object.values(state)) if (Array.isArray(value)) charge(value.length);
  for (const key of ['jobs', 'history', 'trash']) {
    const rows = state[key];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const job = key === 'jobs' ? row : record(row) && row.job;
      if (record(job) && Array.isArray(job.members)) charge(job.members.length);
    }
  }
  if (record(state.requests)) {
    for (const key in state.requests) {
      if (!Object.hasOwn(state.requests, key)) continue;
      const refs = state.requests[key];
      charge(1 + (Array.isArray(refs) ? refs.length : 0));
    }
  }
}

// Measure a job's metadata identically in every collection. Moving a job from
// Scheduled to Trash or History must not change whether its backup can be read.
export function checkNativeStateDepth(state: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(state)) {
    if (key === 'jobs' && Array.isArray(value)) {
      for (const job of value) checkJobDepth(job);
    } else if (['history', 'trash', 'quarantine'].includes(key) && Array.isArray(value)) {
      for (const row of value) {
        if (record(row))
          for (const [name, field] of Object.entries(row)) {
            if ((key === 'history' || key === 'trash') && name === 'job') checkJobDepth(field);
            else checkDepth(field);
          }
        else checkDepth(row);
      }
    } else checkDepth(value);
  }
}
