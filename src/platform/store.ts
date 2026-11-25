import { snapshotToken } from '../core/view-command';
import { emptyState, type State } from '../core/model';
import { validateState } from '../core/validation';
import { pauseRestoredState } from '../core/migration';
export interface Store {
  load(): Promise<State>;
  save(state: State, forceBackup?: boolean): Promise<void>;
  backups(): Promise<{ at: number; state: State }[]>;
  restore(index: number, token?: string): Promise<State>;
  raw?(): Promise<unknown>;
}
const request = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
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
  private async read(key: string) {
    return request(
      (await this.open()).transaction('records', 'readonly').objectStore('records').get(key),
    );
  }
  async load(): Promise<State> {
    const raw: unknown = await this.read('current');
    if (raw === undefined) {
      if (
        (await this.read('previous')) !== undefined ||
        (await this.read('backups')) !== undefined ||
        (await this.read('corrupt-primary')) !== undefined
      )
        throw new Error('Primary data is missing. Recovery snapshots have been preserved.');
      return emptyState();
    }
    try {
      validateState(raw);
      return raw;
    } catch {
      const db = await this.open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('records', 'readwrite', { durability: 'strict' });
        tx.objectStore('records').put({ at: Date.now(), raw }, 'corrupt-primary');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('Storage write aborted'));
      });
      throw new Error(
        'Saved data needs recovery. The original has been preserved. Export a backup or restore one explicitly from Recovery.',
      );
    }
  }
  async save(state: State, forceBackup = false): Promise<void> {
    validateState(state);
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('records', 'readwrite', { durability: 'strict' }),
        records = tx.objectStore('records');
      const current = records.get('current');
      current.onsuccess = () => {
        let previous = current.result as State | undefined;
        try {
          if (previous !== undefined) validateState(previous);
        } catch {
          records.put({ at: Date.now(), raw: previous }, 'corrupt-primary');
          previous = undefined;
        }
        if (previous) records.put({ at: Date.now(), state: previous }, 'previous');
        const backup = records.get('backups');
        backup.onsuccess = () => {
          const backupRaw = backup.result;
          const list = (Array.isArray(backupRaw) ? backupRaw : []) as {
            at: number;
            state: State;
          }[];
          if (backupRaw !== undefined && !Array.isArray(backupRaw))
            records.put(backupRaw, 'corrupt-backups');
          if (
            previous &&
            (forceBackup || !list.length || Date.now() - (list[0]?.at ?? 0) > 60_000)
          ) {
            list.unshift({ at: Date.now(), state: previous });
            records.put(list.slice(0, 5), 'backups');
          }
          records.put(structuredClone(state), 'current');
        };
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Storage write failed'));
      tx.onabort = () => reject(tx.error ?? new Error('Storage write aborted'));
    });
  }
  async raw() {
    return {
      primary: await this.read('current'),
      quarantined: await this.read('corrupt-primary'),
      quarantinedBackups: await this.read('corrupt-backups'),
      previous: await this.read('previous'),
      backups: await this.read('backups'),
    };
  }
  async backups() {
    const raw = await this.read('backups');
    const previous = await this.read('previous');
    const entries = [...(previous ? [previous] : []), ...(Array.isArray(raw) ? raw : [])];
    return entries.filter((v: unknown): v is { at: number; state: State } => {
      try {
        if (
          !v ||
          typeof v !== 'object' ||
          !('state' in v) ||
          !('at' in v) ||
          typeof v.at !== 'number'
        )
          return false;
        validateState(v.state);
        return true;
      } catch {
        return false;
      }
    });
  }
  async restore(index: number, token?: string) {
    const snapshots = await this.backups();
    const backup = snapshots[index];
    if (!backup) throw new Error('Backup not found');
    if (token !== undefined && token !== snapshotToken(backup))
      throw new Error('The recovery snapshot list changed. Refresh it and choose again.');
    validateState(backup.state);
    const next = pauseRestoredState(backup.state);
    next.revision++;
    await this.save(next, true);
    return next;
  }
}
