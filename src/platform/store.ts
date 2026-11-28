import { datasetGeneration, snapshotToken, StaleViewError } from '../core/view-command';
import {
  activeState,
  emptyState,
  type ReviewedView,
  type State,
  type StoredState,
} from '../core/model';
import { validateState } from '../core/validation';
import { pauseRestoredState } from '../core/migration';
export class DamagedStateError extends Error {}
export interface Store {
  load(): Promise<State>;
  save(state: State, forceBackup?: boolean, reviewed?: ReviewedView): Promise<void>;
  backups(): Promise<Snapshot[]>;
  restore(index: number, token?: string, reviewed?: ReviewedView): Promise<State>;
  raw?(): Promise<unknown>;
}
const request = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
type Snapshot = { at: number; state: StoredState };
// Retained records sort by commit order, including when the system clock moves backwards.
// The last key field supplies the sampling time without loading any historical state.
type RetainedKey = ['snapshot', number, number];
function retainedKeys(keys: IDBValidKey[]): RetainedKey[] {
  return keys.filter(
    (key): key is RetainedKey =>
      Array.isArray(key) &&
      key.length === 3 &&
      key[0] === 'snapshot' &&
      Number.isSafeInteger(key[1]) &&
      Number.isFinite(key[2]),
  );
}
function hasRecoveryData(keys: IDBValidKey[]) {
  return (
    retainedKeys(keys).length > 0 ||
    keys.some((key) =>
      ['previous', 'backups', 'corrupt-primary', 'corrupt-backups'].includes(String(key)),
    )
  );
}
function validSnapshot(value: unknown): value is Snapshot {
  if (
    !value ||
    typeof value !== 'object' ||
    !('at' in value) ||
    typeof value.at !== 'number' ||
    !Number.isFinite(value.at) ||
    !('state' in value)
  )
    return false;
  try {
    validateState(value.state);
    return true;
  } catch {
    return false;
  }
}

// Before generation IDs, distinct legacy datasets could share a revision number.
// Only collapse an overlap when the actual saved JSON trees agree.
function sameSavedValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, i) => sameSavedValue(value, right[i]))
    );
  if (
    Object.getPrototypeOf(left) !== Object.prototype ||
    Object.getPrototypeOf(right) !== Object.prototype
  )
    return false;
  const a = left as Record<string, unknown>,
    b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameSavedValue(a[k], b[k]))
  );
}
function sameLegacyRevision(a: Snapshot, b: Snapshot) {
  return (
    a.state.revision === b.state.revision &&
    datasetGeneration(a.state) === datasetGeneration(b.state) &&
    sameSavedValue(a.state, b.state)
  );
}

async function readRetained(records: IDBObjectStore, keys: IDBValidKey[]): Promise<Snapshot[]> {
  return Promise.all(
    retainedKeys(keys)
      .reverse()
      .map(async (key) => ({
        at: key[2],
        state: await request(records.get(key)),
      })),
  );
}

// All awaits in the operation are requests on this same IndexedDB transaction.
async function transaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  operation: (records: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const tx = db.transaction(
    'records',
    mode,
    mode === 'readwrite' ? { durability: 'strict' } : undefined,
  );
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Storage transaction aborted'));
  });
  try {
    const result = await operation(tx.objectStore('records'));
    await done;
    return result;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      /* IndexedDB may already have aborted. */
    }
    await done.catch(() => {});
    throw error;
  }
}

export class Database implements Store {
  private db?: Promise<IDBDatabase>;
  private open() {
    if (this.db) return this.db;
    const opened = new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('snoozer', 1);
      let blocked = false;
      r.onupgradeneeded = () => r.result.createObjectStore('records');
      r.onsuccess = () => {
        const db = r.result;
        if (blocked) {
          db.close();
          return;
        }
        const invalidate = () => {
          if (this.db === opened) this.db = undefined;
        };
        db.onversionchange = () => {
          db.close();
          invalidate();
        };
        db.onclose = invalidate;
        resolve(db);
      };
      r.onerror = () => reject(r.error);
      r.onblocked = () => {
        blocked = true;
        reject(new Error('Close other Snoozer pages and retry the database update.'));
      };
    });
    this.db = opened;
    void opened.catch(() => {
      if (this.db === opened) this.db = undefined;
    });
    return opened;
  }
  async load(): Promise<State> {
    const db = await this.open();
    const raw = await transaction(db, 'readonly', async (records) => {
      const current: unknown = await request(records.get('current'));
      if (current === undefined && hasRecoveryData(await request(records.getAllKeys())))
        throw new DamagedStateError(
          'Primary data is missing. Recovery snapshots have been preserved.',
        );
      return current;
    });
    if (raw === undefined) return emptyState();
    try {
      validateState(raw);
      return activeState(raw);
    } catch {
      await transaction(db, 'readwrite', async (records) => {
        await request(records.put({ at: Date.now(), raw }, 'corrupt-primary'));
      }).catch(() => {
        throw new DamagedStateError(
          'Your saved data needs review. Snoozer could not make a local recovery copy. Export the original data before restoring a backup.',
        );
      });
      throw new DamagedStateError(
        'Saved data needs recovery. The original has been preserved. Export a backup or restore one explicitly from Recovery.',
      );
    }
  }
  async save(state: State, forceBackup = false, reviewed?: ReviewedView): Promise<void> {
    validateState(state);
    const db = await this.open();
    await transaction(db, 'readwrite', async (records) => {
      const [raw, keys] = await Promise.all([
        request(records.get('current')),
        request(records.getAllKeys()),
      ]);
      let previous: StoredState | undefined = raw;
      if (raw !== undefined) {
        try {
          validateState(raw);
        } catch {
          records.put({ at: Date.now(), raw }, 'corrupt-primary');
          previous = undefined;
        }
      }
      if (reviewed) {
        const observed = raw === undefined && !hasRecoveryData(keys) ? emptyState() : previous;
        if (
          datasetGeneration(observed) !== reviewed.generation ||
          (observed && observed.revision !== reviewed.revision)
        ) {
          throw new StaleViewError(
            'Your saved data changed. Reopen the backup view before replacing it.',
          );
        }
      }
      const retained = retainedKeys(keys);
      const retain = (snapshot: Snapshot) => {
        const key: RetainedKey = ['snapshot', (retained.at(-1)?.[1] ?? 0) + 1, snapshot.at];
        records.add(snapshot.state, key);
        retained.push(key);
        if (retained.length > 5) records.delete(retained.shift()!);
      };

      // Migrate the old history on the first successful write. A failed or
      // rejected save leaves the complete old format readable and exportable.
      if (keys.includes('backups')) {
        const legacy: unknown = await request(records.get('backups'));
        if (Array.isArray(legacy)) {
          const valid = legacy.filter(validSnapshot);
          if (valid.length !== legacy.length) records.put(legacy, 'corrupt-backups');
          for (const entry of valid.slice(0, 5).reverse()) retain(entry);
          if (!previous && valid.length && keys.includes('previous')) {
            const roll = await request(records.get('previous'));
            if (validSnapshot(roll) && sameLegacyRevision(roll, valid[0]))
              records.delete('previous');
          }
        } else records.put(legacy, 'corrupt-backups');
        records.delete('backups');
      }

      if (previous) {
        const at = Date.now();
        const newest = retained.at(-1);
        if (forceBackup || !newest || at - newest[2] > 60_000) {
          // This retained snapshot is also the immediately previous commit.
          retain({ at, state: previous });
          records.delete('previous');
        } else {
          records.put({ at, state: previous }, 'previous');
        }
      }
      records.put(state, 'current');
    });
  }
  async raw() {
    return transaction(await this.open(), 'readonly', async (records) => {
      const [keys, primary, quarantined, quarantinedBackups, previous, legacy] = await Promise.all([
        request(records.getAllKeys()),
        ...['current', 'corrupt-primary', 'corrupt-backups', 'previous', 'backups'].map((key) =>
          request(records.get(key)),
        ),
      ]);
      const retained = await readRetained(records, keys);
      return {
        primary,
        quarantined,
        quarantinedBackups,
        previous,
        backups: legacy === undefined ? retained : legacy,
        ...(legacy !== undefined && retained.length ? { retained } : {}),
      };
    });
  }
  async backups(): Promise<Snapshot[]> {
    return transaction(await this.open(), 'readonly', async (records) => {
      const [keys, previous, legacy] = await Promise.all([
        request(records.getAllKeys()),
        request(records.get('previous')),
        request(records.get('backups')),
      ]);
      const history = Array.isArray(legacy) ? legacy.filter(validSnapshot) : [];
      const retained = await readRetained(records, keys);
      const result = retained.filter(validSnapshot).concat(history);
      if (validSnapshot(previous) && !(history[0] && sameLegacyRevision(previous, history[0])))
        result.unshift(previous);
      return result;
    });
  }
  async restore(index: number, token?: string, reviewed?: ReviewedView) {
    const snapshots = await this.backups();
    const backup = snapshots[index];
    if (!backup) throw new Error('Backup not found');
    if (token !== undefined && token !== snapshotToken(backup))
      throw new Error('The recovery snapshot list changed. Refresh it and choose again.');
    validateState(backup.state);
    const next = pauseRestoredState(backup.state);
    next.revision++;
    await this.save(next, true, reviewed);
    return next;
  }
}
