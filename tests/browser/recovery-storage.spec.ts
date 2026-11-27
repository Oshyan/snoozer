import { emptyState } from '../../src/core/model';
import { expect, test, syntheticJob } from './harness';

test('a temporary read failure only offers a retry and cannot authorize a replacement', async ({
  app,
}) => {
  const job = await app.captureWindow(['https://example.com/saved']);
  const worker = await app.worker();
  const failNext = () =>
    worker.evaluate(() => {
      const get = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (key) {
        if (key === 'current' && this.transaction.mode === 'readonly') {
          IDBObjectStore.prototype.get = get;
          throw new DOMException('Temporary read failure', 'UnknownError');
        }
        return get.call(this, key);
      };
    });
  await failNext();
  await app.page.reload();
  await expect(
    app.page.getByRole('heading', { name: 'Could not load your snoozes' }),
  ).toBeVisible();
  await expect(app.page.getByText('Restore archive paused')).toHaveCount(0);
  await failNext();
  const restore = await app.raw({
    type: 'restore-archive',
    text: JSON.stringify({ format: 'snoozer', version: 1, state: emptyState() }),
    reviewed: { generation: null },
  });
  expect(restore.ok).toBe(false);
  await app.page.getByRole('button', { name: 'Try loading again' }).click();
  await expect(app.page.getByRole('heading', { name: 'Scheduled tabs' })).toBeVisible();
  expect((await app.state()).jobs).toEqual([job]);
});

test('a damaged dataset exports all eight large records through the Recovery download', async ({
  app,
}) => {
  test.setTimeout(240000);
  const size = 65 * 1024 * 1024;
  await app.page.evaluate(async (size) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('snoozer');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    try {
      const tx = db.transaction('records', 'readwrite');
      const records = tx.objectStore('records');
      records.clear(); // Seed exactly the eight legacy recovery records exercised below.
      const item = { raw: '~'.repeat(size) };
      records.put(item, 'current');
      records.put(item, 'previous');
      records.put(
        Array.from({ length: 5 }, () => ({ raw: item.raw })),
        'backups',
      );
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }, size);
  await app.page.reload();
  await expect(
    app.page.getByRole('heading', { name: 'Your saved data needs review.' }),
  ).toBeVisible();
  // Substitute only the native Save As selection; Chrome writes a real file.
  await app.page.evaluate(() => {
    if (!('showSaveFilePicker' in window)) throw new Error('File picker unavailable');
    Object.assign(window, {
      showSaveFilePicker: async ({ suggestedName }: { suggestedName: string }) =>
        (await navigator.storage.getDirectory()).getFileHandle(suggestedName, { create: true }),
    });
  });
  await app.page.getByRole('button', { name: 'Export recovery data' }).click();
  await expect(app.page.getByRole('status')).toContainText('Recovery file saved', {
    timeout: 180000,
  });
  const { structure, lengths } = await app.page.evaluate(async () => {
    const file = await (
      await (await navigator.storage.getDirectory()).getFileHandle('snoozer-recovery.json')
    ).getFile();
    const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
    let structure = '',
      length = 0;
    const lengths: number[] = [];
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      for (const match of chunk.value.matchAll(/~+|[^~]+/g)) {
        if (match[0][0] === '~') length += match[0].length;
        else {
          if (length) {
            lengths.push(length);
            length = 0;
          }
          structure += match[0];
        }
      }
    }
    return { structure, lengths };
  });
  expect(lengths).toEqual(Array(8).fill(size));
  const raw = { raw: '' };
  expect(JSON.parse(structure)).toEqual({
    format: 'snoozer-recovery',
    version: 1,
    data: {
      primary: raw,
      previous: raw,
      quarantined: { at: expect.any(Number), raw },
      backups: Array(5).fill(raw),
    },
  });
});

test('replaying a confirmed history submission after restart creates one new snooze', async ({
  app,
}) => {
  const original = await app.captureWindow(['https://example.com/history']);
  await app.command({ type: 'wake', ids: [original.id] });
  const [entry] = (await app.state()).history;
  const command = {
    type: 'resnooze',
    id: entry.id,
    requestId: 'first-confirmation',
    wakeAt: Date.now() + 86400000,
  } as const;
  const first = await app.command(command);
  await app.stopWorker();
  expect((await app.command(command)).data).toEqual(first.data);
  expect((await app.state()).jobs).toHaveLength(1);
  await app.command({ ...command, requestId: 'new-confirmation' });
  expect((await app.state()).jobs).toHaveLength(2);
});

for (const point of ['before closing', 'after first close', 'after all closes'] as const) {
  test('a rejected checkpoint with 4 MiB of saved metadata ' + point, async ({ app }) => {
    const [seed] = await app.importJobs([
      syntheticJob(40, {
        provenance: { raw: 'A'.repeat(4 * 1024 * 1024) },
        wakeAt: Date.now() + 86400000,
      }),
    ]);
    const urls = ['https://example.com/checkpoint-a', 'https://example.com/checkpoint-b'];
    const source = await app.createWindow(urls);
    const worker = await app.worker();
    await worker.evaluate((point) => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = put.call(this, value, key);
        const job =
          key === 'current' && value.jobs.find((j: { id: string }) => j.id !== value.jobs[0].id);
        const closed =
          job && job.capture?.sources.filter((s: { closed: boolean }) => s.closed).length;
        if (
          job &&
          ((point === 'before closing' && closed === 0) ||
            (point === 'after first close' && closed === 1) ||
            (point === 'after all closes' && job.status === 'scheduled'))
        ) {
          IDBObjectStore.prototype.put = put;
          this.transaction.abort();
        }
        return request;
      };
    }, point);
    const command = {
      type: 'capture',
      request: {
        scope: 'window',
        windowId: source.id!,
        requestId: 'capture-pressure',
        wakeAt: Date.now() + 86400000,
      },
    } as const;
    expect((await app.raw(command)).ok).toBe(false);
    const before = await app.state();
    expect(before.jobs[0].id).toBe(seed.id);
    const remaining = (await app.tabs()).filter((t) => urls.includes(t.url!));
    expect(remaining.length).toBe(
      point === 'before closing' ? 2 : point === 'after first close' ? 1 : 0,
    );
    if (point !== 'before closing') expect(before.jobs[1].members.map((m) => m.url)).toEqual(urls);
    await app.stopWorker();
    await app.command({ type: 'reconcile' });
    await app.command(command);
    const saved = await app.state();
    expect(saved.jobs).toHaveLength(2);
    expect(saved.jobs[1]).toMatchObject({
      status: 'scheduled',
      members: urls.map((url) => ({ url })),
    });
    expect((await app.tabs()).some((t) => urls.includes(t.url!))).toBe(false);
  });
}

test('a later write between restore preflight and replacement survives in Chrome', async ({
  app,
}) => {
  const original = await app.captureWindow(['https://example.com/original']);
  const reviewed = await app.state();
  const later = structuredClone(reviewed);
  later.revision++;
  later.jobs.push(syntheticJob(905, { wakeAt: Date.now() + 86400000 }));
  await (
    await app.worker()
  ).evaluate((later) => {
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
      if (args[1] === 'readwrite') {
        IDBDatabase.prototype.transaction = transaction;
        // Queue another writer ahead of the archive replacement after its read-only preflight.
        const intervening = transaction.call(this, 'records', 'readwrite');
        intervening.objectStore('records').put(later, 'current');
      }
      return transaction.apply(this, args);
    };
  }, later);
  const result = await app.raw({
    type: 'restore-archive',
    text: JSON.stringify({ format: 'snoozer', version: 1, state: emptyState() }),
    reviewed: { generation: reviewed.generation ?? '', revision: reviewed.revision },
  });
  expect(result).toMatchObject({ ok: false, staleView: true });
  expect((await app.state()).jobs.map((j) => j.id)).toEqual([original.id, later.jobs[1].id]);
});

test('retrying the same History form after losing its committed reply reuses the submission', async ({
  app,
}) => {
  const original = await app.captureWindow(['https://example.com/history-form']);
  await app.command({ type: 'wake', ids: [original.id] });
  await app.page.getByRole('button', { name: 'History', exact: true }).click();
  await app.page.getByRole('button', { name: 'Snooze again' }).click();
  await app.page.evaluate(() => {
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = ((info: chrome.runtime.ConnectInfo) => {
      const port = connect(info);
      const post = port.postMessage.bind(port);
      let discard = false;
      const add = port.onMessage.addListener.bind(port.onMessage);
      port.onMessage.addListener = (listener) =>
        add((msg, from) => {
          if (discard) {
            chrome.runtime.connect = connect;
            listener({ text: '', done: true }, from);
          } else listener(msg, from);
        });
      port.postMessage = (message) => {
        discard = message.type === 'resnooze';
        post(message);
      };
      return port;
    }) as typeof chrome.runtime.connect;
  });
  const submit = app.page.getByRole('button', { name: 'Create snooze' });
  await submit.click();
  await expect.poll(async () => (await app.state()).jobs.length).toBe(1);
  await app.stopWorker();
  await submit.click();
  await expect(app.page.getByRole('heading', { name: 'Scheduled tabs' })).toBeVisible();
  expect((await app.state()).jobs).toHaveLength(1);
});

test('stopping the worker during export preserves the existing destination file', async ({
  app,
}) => {
  await app.importJobs([syntheticJob(1, { provenance: { raw: 'x'.repeat(1024 * 1024) } })]);
  await app.page.getByRole('button', { name: 'Import & backups' }).click();
  await app.page.evaluate(async () => {
    const file = await (
      await navigator.storage.getDirectory()
    ).getFileHandle('existing.json', { create: true });
    const writer = await file.createWritable();
    await writer.write('previously saved contents');
    await writer.close();
    window.showSaveFilePicker = async () => file;
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = ((info: chrome.runtime.ConnectInfo) => {
      const port = connect(info);
      if (info.name === 'snoozer-archive-download') {
        const post = port.postMessage.bind(port);
        port.postMessage = (message) => {
          if (message === 1) {
            Object.assign(window, { firstPartWritten: true });
            return;
          }
          post(message);
        };
      }
      return port;
    }) as typeof chrome.runtime.connect;
  });
  await app.page.getByRole('button', { name: 'Export everything' }).click();
  await expect.poll(() => app.page.evaluate(() => 'firstPartWritten' in window)).toBe(true);
  await app.stopWorker();
  await expect(app.page.getByRole('status')).toContainText(/disconnected|interrupted|closed/i);
  const text = await app.page.evaluate(async () =>
    (
      await (
        await (await navigator.storage.getDirectory()).getFileHandle('existing.json')
      ).getFile()
    ).text(),
  );
  expect(text).toBe('previously saved contents');
});

for (const point of ['failure recorded', 'notification created', 'delivery recorded'] as const) {
  test('worker stops after recovery ' + point, async ({ app }) => {
    const job = await app.captureWindow(['https://example.com/notification']);
    await app.command({ type: 'settings', patch: { notifications: true } });
    const worker = await app.worker();
    await worker.evaluate((point) => {
      const held = () => Object.assign(globalThis, { recoveryAlertHeld: true });
      chrome.windows.create = (async () => {
        throw new Error('Window unavailable');
      }) as typeof chrome.windows.create;
      if (point === 'notification created') {
        const create = chrome.notifications.create.bind(chrome.notifications);
        chrome.notifications.create = (async (
          id: string,
          opts: chrome.notifications.NotificationCreateOptions,
        ) => {
          const result = await create(id, opts);
          await chrome.storage.session.set({ testAlertId: result });
          held();
          await new Promise(() => {});
          return result;
        }) as typeof chrome.notifications.create;
      } else {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (value, key) {
          const req = put.call(this, value, key);
          const notice = key === 'current' && value.jobs[0]?.occurrence?.notice;
          if (notice && notice.delivered === (point === 'delivery recorded'))
            this.transaction.oncomplete = held;
          return req;
        };
      }
    }, point);
    const wake = app.raw({ type: 'wake', ids: [job.id] }).catch(() => null);
    await expect.poll(() => worker.evaluate(() => 'recoveryAlertHeld' in globalThis)).toBe(true);
    await app.stopWorker();
    await wake;
    await app.command({ type: 'reconcile' });
    const interrupted = (await app.state()).jobs[0];
    expect(interrupted.status).toBe('recovery');
    expect(interrupted.occurrence?.notice?.delivered).toBe(true);
    if (point === 'notification created') {
      expect(
        (await app.page.evaluate(() => chrome.storage.session.get('testAlertId'))).testAlertId,
      ).toBe('recovery:' + interrupted.occurrence?.notice?.id);
    }
    await app.stopWorker();
    await app.command({ type: 'reconcile' });
    expect((await app.state()).jobs[0]).toEqual(interrupted);
    expect((await app.tabs()).some((t) => t.url === job.members[0].url)).toBe(false);
  });
}

for (const [revision, morning] of [
  [10, '08:15'],
  [11, '09:15'],
] as const) {
  test(
    'a retained revision has one body and restores revision ' + revision + ' through the dashboard',
    async ({ app }) => {
      const page = app.page;
      const state = await app.state();
      state.revision = 10;
      state.settings.morning = '08:15';
      state.jobs = [syntheticJob(1, { status: 'paused' })];
      // Start with the older physical layout, including its overlapping copies.
      await page.evaluate(async (state) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const r = indexedDB.open('snoozer');
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const tx = db.transaction('records', 'readwrite'),
          records = tx.objectStore('records');
        const legacy = { at: Date.now() - 120000, state: { ...state, revision: 9 } };
        records.clear();
        records.put(state, 'current');
        records.put(legacy, 'previous');
        records.put([legacy], 'backups');
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
        db.close();
      }, state);
      await page.reload();
      const settings = async (value: string) => {
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByLabel('Morning', { exact: true }).fill(value);
        await page.getByRole('button', { name: 'Save settings' }).click();
      };
      await page.getByRole('button', { name: 'Import & backups' }).click();
      await page.getByRole('button', { name: 'Show local backups' }).click();
      await expect(page.locator('.backup-row')).toHaveCount(1);
      // Abort after the migration and retention writes were queued, before the
      // authoritative state commits. Chrome must roll back the entire transaction.
      await (
        await app.worker()
      ).evaluate(() => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (value, key) {
          if (key === 'current') {
            IDBObjectStore.prototype.put = put;
            this.transaction.abort();
            throw new DOMException('Interrupted save', 'AbortError');
          }
          return put.call(this, value, key);
        };
      });
      await settings('09:15');
      await expect(page.getByRole('status')).toContainText('Interrupted save');
      await app.stopWorker();
      expect((await app.state()).revision).toBe(10);
      await page.reload();
      await settings('09:15');
      await expect(page.getByRole('status')).toContainText('Settings saved');
      await page.getByRole('button', { name: 'Import & backups' }).click();
      await page.getByRole('button', { name: 'Show local backups' }).click();
      const rows = page.locator('.backup-row');
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: 'revision 10' })).toHaveCount(1);
      const physical = await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const r = indexedDB.open('snoozer');
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const request = db.transaction('records').objectStore('records').getAllKeys();
        const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return keys;
      });
      expect(physical).not.toContain('previous');
      expect(physical).not.toContain('backups');
      expect(physical.filter(Array.isArray)).toHaveLength(2);
      await settings('10:15');
      await expect(page.getByRole('status')).toContainText('Settings saved');
      await app.stopWorker();
      await page.getByRole('button', { name: 'Import & backups' }).click();
      await page.getByRole('button', { name: 'Show local backups' }).click();
      await expect(rows).toHaveCount(3);
      await rows
        .filter({ hasText: 'revision ' + revision })
        .getByRole('button', { name: 'Review restore' })
        .click();
      await page
        .getByLabel('I exported my current state and want to restore this snapshot.')
        .check();
      await page.getByRole('button', { name: 'Restore paused', exact: true }).click();
      await expect(page.getByRole('status')).toContainText('Snapshot restored');
      const restored = await app.state();
      expect(restored.settings.morning).toBe(morning);
      expect(restored.jobs).toMatchObject([{ id: state.jobs[0].id, status: 'paused' }]);
    },
  );
}
