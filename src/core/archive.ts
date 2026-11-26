import { ARCHIVE_FILE_LIMIT } from './model';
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

// Bound bytes for legacy files and individual streamed fields. Most JSON is small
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
