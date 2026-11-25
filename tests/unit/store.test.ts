import { snapshotToken } from '../../src/core/view-command';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { Database, DamagedStateError } from '../../src/platform/store';
import { emptyState, type Job } from '../../src/core/model';
const job = (): Job => ({
  id: 'job',
  revision: 0,
  title: 'Example',
  kind: 'tab',
  members: [
    { id: 'm', url: 'https://example.com/a', title: 'Example', pinned: false, active: true },
  ],
  wakeAt: 10,
  createdAt: 1,
  updatedAt: 1,
  status: 'scheduled',
});
async function rawWrite(key: string, value: unknown) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('snoozer', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('records', 'readwrite');
    tx.objectStore('records').put(value, key);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}
async function rawDelete(key: string) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('snoozer', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('records', 'readwrite');
    tx.objectStore('records').delete(key);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}
beforeEach(() => {
  vi.restoreAllMocks();
  globalThis.indexedDB = new IDBFactory();
});
describe('IndexedDB persistence and explicit recovery', () => {
  it('commits complete snapshots and returns detached records', async () => {
    const db = new Database(),
      state = emptyState();
    state.jobs = [job()];
    await db.save(state);
    state.jobs[0].title = 'Changed outside transaction';
    expect((await db.load()).jobs[0].title).toBe('Example');
    const loaded = await db.load();
    loaded.jobs = [];
    expect((await db.load()).jobs).toHaveLength(1);
  });
  it('a rejected current write cannot partially replace the prior state', async () => {
    const db = new Database(),
      state = emptyState();
    state.jobs = [job()];
    await db.save(state);
    const original = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (key === 'current') throw new DOMException('Injected quota failure', 'QuotaExceededError');
      return original.call(this, value, key);
    });
    const next = structuredClone(state);
    next.jobs[0].title = 'Would be lost';
    await expect(db.save(next)).rejects.toBeDefined();
    spy.mockRestore();
    expect((await db.load()).jobs[0].title).toBe('Example');
  });
  it('preserves a corrupt primary and refuses to silently initialize empty state', async () => {
    const db = new Database();
    await db.save(emptyState());
    const corrupt = { schema: 1, jobs: [{ url: 'https://example.com/a' }], unknown: 'retain' };
    await rawWrite('current', corrupt);
    await expect(db.load()).rejects.toThrow(/recovery/i);
    expect(await db.raw()).toMatchObject({ primary: corrupt, quarantined: { raw: corrupt } });
  });
  it('restores valid snapshots paused without promoting corrupt primary into backups', async () => {
    const db = new Database(),
      a = emptyState();
    a.jobs = [job()];
    await db.save(a);
    const b = structuredClone(a);
    b.jobs[0].title = 'Newer';
    await db.save(b);
    await rawWrite('current', { bad: 'retained' });
    const restored = await db.restore(0);
    expect(restored.jobs[0].status).toBe('paused');
    expect(restored.jobs[0].title).toBe('Example');
    expect((await db.backups()).every((x) => x.state.schema === 1)).toBe(true);
    expect(await db.raw()).toMatchObject({ quarantined: { raw: { bad: 'retained' } } });
  });
  it('filters invalid snapshots from restoration choices without deleting raw evidence', async () => {
    const db = new Database();
    await db.save(emptyState());
    const valid = emptyState();
    valid.jobs = [job()];
    await rawWrite('backups', [{ at: 1, state: { bad: true } }, { at: 2, state: valid }, null]);
    expect(await db.backups()).toHaveLength(1);
    const raw = await db.raw();
    expect(raw.backups).toHaveLength(3);
  });
  it('missing primary with existing backups requires recovery instead of returning an empty install', async () => {
    const db = new Database(),
      state = emptyState();
    state.jobs = [job()];
    await db.save(state);
    await db.save({ ...state, revision: 1 });
    await rawDelete('current');
    await expect(db.load()).rejects.toThrow(/recovery/i);
  });
});
describe('last committed state and malformed backup index', () => {
  it('keeps the immediately preceding commit even inside the rotating-backup interval', async () => {
    const db = new Database(),
      state = emptyState();
    state.jobs = [job()];
    await db.save(state);
    const second = structuredClone(state);
    second.revision = 1;
    second.jobs[0].title = 'Second';
    await db.save(second);
    const third = structuredClone(second);
    third.revision = 2;
    third.jobs[0].title = 'Third';
    await db.save(third);
    expect((await db.backups())[0].state.jobs[0].title).toBe('Second');
  });
  it('preserves malformed backup index while allowing valid primary state to commit', async () => {
    const db = new Database(),
      state = emptyState();
    state.jobs = [job()];
    await db.save(state);
    await rawWrite('backups', { unexpected: 'retain' });
    const next = structuredClone(state);
    next.jobs[0].title = 'Still valid';
    await db.save(next);
    expect((await db.load()).jobs[0].title).toBe('Still valid');
    expect(await db.raw()).toMatchObject({ quarantinedBackups: { unexpected: 'retain' } });
  });
});
it('rejects a stale backup selection after its indexed snapshot changes', async () => {
  const db = new Database(),
    state = emptyState();
  state.jobs = [job()];
  await db.save(state);
  const second = structuredClone(state);
  second.revision = 1;
  second.jobs[0].title = 'Second';
  await db.save(second);
  const before = (await db.backups())[0];
  const token = snapshotToken(before);
  const third = structuredClone(second);
  third.revision = 2;
  third.jobs[0].title = 'Third';
  await db.save(third);
  await expect(db.restore(0, token)).rejects.toThrow(/changed|refresh|stale/i);
  expect((await db.load()).jobs[0].title).toBe('Third');
});

it('round-trips a large collection through complete JSON and local snapshots', async () => {
  const { parseNativeRestore } = await import('../../src/core/migration');
  const state = emptyState();
  state.jobs = Array.from({ length: 15000 }, (_, i) => ({
    ...job(),
    id: 'example-' + i,
    recurrence: { frequency: 'daily' as const, time: '10:00', timezone: 'UTC' },
  }));
  const db = new Database();
  await db.save(state);
  const text = JSON.stringify({
    format: 'snoozer',
    version: 1,
    state: await db.load(),
  });
  expect(Buffer.byteLength(text)).toBeLessThan(16 * 1024 * 1024);
  const restored = parseNativeRestore(text);
  expect(restored.jobs.map((j) => j.id)).toEqual(state.jobs.map((j) => j.id));
  expect(restored.jobs.every((j) => j.status === 'paused' && j.recurrence?.time === '10:00')).toBe(
    true,
  );
  await db.save(emptyState(), true);
  const result = await db.restore(0);
  expect(result.jobs).toEqual(restored.jobs);
});

it('reopens the stored journal after a transient connection error in the same worker', async () => {
  const state = emptyState();
  state.jobs = [job()];
  await new Database().save(state);
  const worker = new Database();
  vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
    throw new Error('Temporary connection failure');
  });
  await expect(worker.load()).rejects.toThrow('Temporary connection failure');
  expect((await worker.load()).jobs).toEqual(state.jobs);
});

it('snapshot selection includes the dataset generation when both clock and revision match', async () => {
  const db = new Database();
  const first = { ...emptyState(), generation: 'generation-one' };
  const second = { ...emptyState(), generation: 'generation-two' };
  await db.save(first);
  const entry = { at: 456, state: first };
  await rawWrite('previous', { ...entry, state: second });
  await expect(db.restore(0, snapshotToken(entry))).rejects.toThrow(/snapshot list changed/);
  const restored = await db.restore(0, snapshotToken({ ...entry, state: second }));
  expect(restored.generation).toBeTruthy();
  expect(restored.generation).not.toBe(second.generation);
  expect((await db.load()).generation).toBe(restored.generation);
});

it('checks replacement consent inside the writing transaction', async () => {
  const db = new Database();
  const healthy = {
    ...emptyState(),
    generation: 'original-generation',
    revision: 2,
    jobs: [job()],
  };
  await db.save(healthy);
  for (const reviewed of [
    { generation: null },
    { generation: 'original-generation', revision: 1 },
  ]) {
    await expect(db.save(emptyState(), true, reviewed)).rejects.toThrow(/changed/);
    expect(await db.load()).toEqual(healthy);
  }
});

it('distinguishes a new database from a missing primary at replacement', async () => {
  const db = new Database();
  await db.load();
  await expect(db.save(emptyState(), true, { generation: null })).rejects.toThrow(/changed/);
  await rawWrite('previous', { state: emptyState(), at: 1 });
  await expect(db.save(emptyState(), true, { generation: '', revision: 0 })).rejects.toThrow(
    /changed/,
  );
  await db.save(emptyState(), true, { generation: null });
  expect(await db.load()).toEqual(emptyState());
});

it('keeps the raw recovery export available when a damaged primary cannot be copied', async () => {
  const db = new Database();
  await db.load();
  const damaged = { sample: 'invalid primary' };
  await rawWrite('current', damaged);
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key?: IDBValidKey,
  ) {
    if (key === 'corrupt-primary') throw new DOMException('Storage full', 'QuotaExceededError');
    return put.call(this, value, key);
  });
  await expect(db.load()).rejects.toBeInstanceOf(DamagedStateError);
  expect((await db.raw()).primary).toEqual(damaged);
});
