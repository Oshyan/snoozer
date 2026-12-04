import { test, expect, syntheticJob } from './harness';
import { emptyState, type State, type Job } from '../../src/core/model';

test('single tab capture persists before close, replay is idempotent, wake opens once', async ({
  app,
}) => {
  const win = await app.createWindow(['https://example.com/single']);
  const tab = (await app.tabs()).find((item) => item.windowId === win.id)!;
  const request = {
    scope: 'tab' as const,
    windowId: win.id!,
    tabId: tab.id,
    requestId: 'single-capture-request',
    wakeAt: Date.now() + 3_600_000,
  };
  await app.command({ type: 'capture', request });
  await app.command({ type: 'capture', request });
  const state = await app.state();
  expect(state.jobs).toHaveLength(1);
  expect(state.jobs[0].members[0].url).toBe('https://example.com/single');
  expect((await app.tabs()).some((item) => item.id === tab.id)).toBe(false);
  await app.command({ type: 'wake', ids: [state.jobs[0].id] });
  expect(
    (await app.tabs()).filter((item) => item.url === 'https://example.com/single'),
  ).toHaveLength(1);
  expect((await app.state()).jobs).toHaveLength(0);
});

test('three independent windows preserve 36 members, exact order, and distinct destinations', async ({
  app,
}) => {
  test.setTimeout(180_000);
  const jobs: Job[] = [];
  for (let windowIndex = 0; windowIndex < 3; windowIndex++) {
    jobs.push(
      await app.captureWindow(
        Array.from(
          { length: 12 },
          (_, index) => `https://example.com/window-${windowIndex}/${index}`,
        ),
      ),
    );
  }
  await app.command({ type: 'wake', ids: jobs.map((job) => job.id) });
  const tabs = await app.tabs();
  const destinationIds = new Set<number>();
  for (let windowIndex = 0; windowIndex < 3; windowIndex++) {
    const restored = tabs.filter((tab) =>
      tab.url?.startsWith(`https://example.com/window-${windowIndex}/`),
    );
    expect(restored).toHaveLength(12);
    expect(new Set(restored.map((tab) => tab.windowId)).size).toBe(1);
    destinationIds.add(restored[0].windowId);
    expect(restored.sort((a, b) => a.index - b.index).map((tab) => tab.url)).toEqual(
      jobs[windowIndex].members.map((member) => member.url),
    );
  }
  expect(destinationIds.size).toBe(3);
  expect(tabs.filter((tab) => destinationIds.has(tab.windowId))).toHaveLength(36);
  expect((await app.state()).jobs).toHaveLength(0);
});

test('one-member window stays separate and repeated URLs are not deduplicated', async ({ app }) => {
  const existing = await app.createWindow(['https://example.com/existing']);
  const single = await app.captureWindow(['https://example.com/same']);
  const duplicate = await app.captureWindow([
    'https://example.com/same',
    'https://example.com/same',
  ]);
  await app.command({ type: 'wake', ids: [single.id, duplicate.id] });
  const matching = (await app.tabs()).filter((tab) => tab.url === 'https://example.com/same');
  expect(matching).toHaveLength(3);
  expect(new Set(matching.map((tab) => tab.windowId)).size).toBe(2);
  expect(matching.every((tab) => tab.windowId !== existing.id)).toBe(true);
});

test('60 concurrently due recurring jobs advance once with duplicate reconcile requests', async ({
  app,
}) => {
  test.setTimeout(180_000);
  const jobs = await app.importJobs(
    Array.from({ length: 60 }, (_, index) =>
      syntheticJob(index, {
        recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
      }),
    ),
  );
  expect(jobs).toHaveLength(60);
  expect(jobs.every((job) => job.status === 'paused')).toBe(true);
  await app.command({ type: 'activate', ids: jobs.map((job) => job.id) });
  await Promise.all(Array.from({ length: 3 }, () => app.command({ type: 'reconcile' })));
  await expect
    .poll(
      async () =>
        (await app.state()).jobs.filter(
          (job) => job.status === 'scheduled' && job.wakeAt > Date.now(),
        ).length,
      { timeout: 60_000 },
    )
    .toBe(60);
  const matching = (await app.tabs()).filter((tab) =>
    tab.url?.startsWith('https://example.com/recurring/'),
  );
  expect(matching).toHaveLength(60);
  for (const job of jobs)
    expect(matching.filter((tab) => tab.url === job.members[0].url)).toHaveLength(1);
});

test('manual early wake preserves recurrence and next scheduled instant', async ({ app }) => {
  const job = await app.captureWindow(['https://example.com/early-recurring'], true);
  await app.command({ type: 'wake', ids: [job.id] });
  const current = (await app.state()).jobs.find((item) => item.id === job.id)!;
  expect(current.recurrence).toEqual(job.recurrence);
  expect(current.wakeAt).toBe(job.wakeAt);
  expect(current.status).toBe('scheduled');
  expect(
    (await app.tabs()).filter((tab) => tab.url === 'https://example.com/early-recurring'),
  ).toHaveLength(1);
});

test('import preview is inert and repeated imports preserve intentional duplicate rows', async ({
  app,
}) => {
  const text = JSON.stringify(
    Array.from({ length: 2 }, () => ({
      url: 'https://example.com/migrated',
      title: 'Example migration',
      favicon: '',
      when: Date.now() - 60_000,
      sleepStart: Date.now() - 3_600_000,
      type: 'custom',
      extraField: { keep: true },
    })),
  );
  const preview = await app.command({ type: 'preview-import', text });
  expect(preview.data).toBeTruthy();
  expect((await app.state()).jobs).toHaveLength(0);
  await app.command({ type: 'import', text });
  await app.command({ type: 'import', text });
  const state = await app.state();
  expect(state.jobs).toHaveLength(2);
  expect(state.jobs.every((job) => job.status === 'paused')).toBe(true);
  expect(
    (await app.tabs()).filter((tab) => tab.url === 'https://example.com/migrated'),
  ).toHaveLength(0);
  const exported = await app.command({ type: 'export' });
  expect(JSON.stringify(exported.data)).toContain('extraField');
  expect(JSON.stringify(exported.data)).toContain('keep');
});

test('edit, pause, delete and undo remain durable across worker termination', async ({ app }) => {
  const job = await app.captureWindow(['https://example.com/lifecycle']);
  const wakeAt = Date.now() + 7_200_000;
  await app.command({ type: 'edit', id: job.id, patch: { title: 'Edited example', wakeAt } });
  await app.command({ type: 'pause', ids: [job.id], paused: true });
  await app.stopWorker();
  expect((await app.state()).jobs[0]).toMatchObject({
    title: 'Edited example',
    wakeAt,
    status: 'paused',
  });
  await app.command({ type: 'delete', ids: [job.id] });
  await app.stopWorker();
  expect((await app.state()).jobs).toHaveLength(0);
  await app.command({ type: 'undo', ids: [job.id] });
  expect((await app.state()).jobs[0]).toMatchObject({ id: job.id, title: 'Edited example' });
});

test('full browser relaunch retains pending jobs and completes due work once', async ({ app }) => {
  const job = await app.captureWindow(['https://example.com/relaunch']);
  await app.restartBrowser();
  expect((await app.state()).jobs.find((item) => item.id === job.id)).toBeTruthy();
  await app.command({ type: 'edit', id: job.id, patch: { wakeAt: Date.now() + 1500 } });
  await app.command({ type: 'reconcile' });
  await app.waitForUrls(['https://example.com/relaunch']);
  expect(
    (await app.tabs()).filter((tab) => tab.url === 'https://example.com/relaunch'),
  ).toHaveLength(1);
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  expect(
    (await app.tabs()).filter((tab) => tab.url === 'https://example.com/relaunch'),
  ).toHaveLength(1);
});

test('rejected initial IndexedDB transaction closes no source tabs', async ({ app }) => {
  const win = await app.createWindow(['https://example.com/write-failure']);
  const original = (await app.tabs()).find((tab) => tab.windowId === win.id)!;
  const worker = await app.worker();
  await worker.evaluate(() => {
    const proto = IDBDatabase.prototype;
    const originalTransaction = proto.transaction;
    (globalThis as unknown as { restoreTransaction: () => void }).restoreTransaction = () => {
      proto.transaction = originalTransaction;
    };
    proto.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
      if (args[1] === 'readwrite')
        throw new DOMException('Injected failed durable write', 'QuotaExceededError');
      return originalTransaction.apply(this, args);
    };
  });
  try {
    const response = await app.raw({
      type: 'capture',
      request: {
        scope: 'window',
        windowId: win.id!,
        requestId: 'failed-save',
        wakeAt: Date.now() + 3_600_000,
      },
    });
    expect(response.ok).toBe(false);
    expect((await app.tabs()).find((tab) => tab.id === original.id)?.url).toBe(
      'https://example.com/write-failure',
    );
  } finally {
    await worker.evaluate(() =>
      (globalThis as unknown as { restoreTransaction: () => void }).restoreTransaction(),
    );
  }
  expect((await app.state()).jobs).toHaveLength(0);
});

test('malformed primary is preserved and never silently reset', async ({ app }) => {
  await app.captureWindow(['https://example.com/corruption']);
  await app.page.evaluate(async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('snoozer', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('records', 'readwrite');
        tx.objectStore('records').put(
          { schema: 1, jobs: [null], sentinel: 'preserve-corrupt-primary' },
          'current',
        );
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
    });
  });
  const response = await app.raw({ type: 'state' });
  expect(response.ok).toBe(false);
  const contents = await app.page.evaluate(
    async () =>
      await new Promise<unknown[]>((resolve, reject) => {
        const request = indexedDB.open('snoozer', 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const query = db.transaction('records').objectStore('records').getAll();
          query.onsuccess = () => {
            db.close();
            resolve(query.result as unknown[]);
          };
          query.onerror = () => reject(query.error);
        };
      }),
  );
  expect(JSON.stringify(contents)).toContain('preserve-corrupt-primary');
  expect(JSON.stringify(contents)).toContain('https://example.com/corruption');
});

test('native export round-trip keeps schedule and source provenance without activating jobs', async ({
  app,
}) => {
  const initial = emptyState();
  initial.jobs = [
    syntheticJob(100, {
      wakeAt: Date.now() + 3_600_000,
      provenance: { inventedField: 'retained' },
    }),
  ];
  await app.command({
    type: 'import',
    text: JSON.stringify({ format: 'snoozer', version: 1, state: initial }),
  });
  const exported = (await app.command({ type: 'export' })).data as { state: State };
  expect(exported.state.jobs[0].wakeAt).toBe(initial.jobs[0].wakeAt);
  expect(exported.state.jobs[0].status).toBe('paused');
  expect(JSON.stringify(exported.state.jobs[0].provenance)).toContain('retained');
});

test('worker death after destination creation resumes the existing marker window', async ({
  app,
}) => {
  const job = await app.captureWindow([
    'https://example.com/interrupted/one',
    'https://example.com/interrupted/two',
  ]);
  const worker = await app.worker();
  await worker.evaluate(() => {
    const api = chrome.windows as unknown as {
      create: (info: Record<string, unknown>) => Promise<chrome.windows.Window>;
    };
    const create = api.create.bind(api);
    api.create = async (info) => {
      const result = await create(info);
      // Suspend the acknowledgement after the real browser side effect. The next
      // worker starts without this override and must find the durable marker.
      await new Promise<void>(() => {});
      return result;
    };
  });
  const pendingWake = app.raw({ type: 'wake', ids: [job.id] }).catch(() => null);
  await expect
    .poll(async () => (await app.tabs()).filter((tab) => tab.url?.includes('/marker.html')).length)
    .toBeGreaterThan(0);
  const marker = (await app.tabs()).find((tab) => tab.url?.includes('/marker.html'))!;
  const destinationId = marker.windowId;
  await app.stopWorker();
  await pendingWake;
  await app.command({ type: 'reconcile' });
  const state = await app.state();
  // Recovery may require an explicit resume, but it must never replay creation.
  const recovery = state.jobs.find((item) => item.id === job.id);
  if (recovery?.status === 'recovery')
    await app.command({ type: 'recover', id: job.id, action: 'resume' });
  const restored = (await app.tabs()).filter((tab) =>
    tab.url?.startsWith('https://example.com/interrupted/'),
  );
  expect(restored.map((tab) => tab.url).sort()).toEqual(
    job.members.map((member) => member.url).sort(),
  );
  expect(restored.every((tab) => tab.windowId === destinationId)).toBe(true);
  expect((await app.tabs()).filter((tab) => tab.windowId === destinationId)).toHaveLength(2);
  expect((await app.state()).jobs.some((item) => item.id === job.id)).toBe(false);
});

test('notification rejection cannot undo a completed wake', async ({ app }) => {
  const job = await app.captureWindow(['https://example.com/notification-failure']);
  await app.command({ type: 'settings', patch: { notifications: true } });
  const worker = await app.worker();
  await worker.evaluate(() => {
    const api = chrome.notifications as unknown as {
      create: (...args: unknown[]) => Promise<string>;
    };
    api.create = async () => {
      throw new Error('Injected notification rejection');
    };
  });
  await app.command({ type: 'wake', ids: [job.id] });
  await app.command({ type: 'reconcile' });
  expect(
    (await app.tabs()).filter((tab) => tab.url === 'https://example.com/notification-failure'),
  ).toHaveLength(1);
  expect((await app.state()).jobs).toHaveLength(0);
});

test('missing alarms are reconstructed from durable schedules after worker restart', async ({
  app,
}) => {
  await app.captureWindow(['https://example.com/alarm-repair']);
  await app.page.evaluate(() => chrome.alarms.clearAll());
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  const alarms = await app.page.evaluate(() => chrome.alarms.getAll());
  expect(alarms.length).toBeGreaterThan(0);
});

test('window capture preserves pinned state and native group metadata', async ({ app }) => {
  const win = await app.createWindow([
    'https://example.com/fidelity/pinned',
    'https://example.com/fidelity/group-one',
    'https://example.com/fidelity/group-two',
  ]);
  const tabs = (await app.tabs())
    .filter((tab) => tab.windowId === win.id)
    .sort((a, b) => a.index - b.index);
  await app.page.evaluate(
    async (ids) => {
      await chrome.tabs.update(ids[0], { pinned: true });
      const tab = await chrome.tabs.get(ids[1]);
      const groupId = await chrome.tabs.group({
        tabIds: [ids[1], ids[2]],
        createProperties: { windowId: tab.windowId },
      });
      await chrome.tabGroups.update(groupId, {
        title: 'Example group',
        color: 'green',
        collapsed: true,
      });
    },
    tabs.map((tab) => tab.id!),
  );
  await app.command({
    type: 'capture',
    request: {
      scope: 'window',
      windowId: win.id!,
      wakeAt: Date.now() + 3_600_000,
      requestId: 'fidelity-window',
    },
  });
  const job = (await app.state()).jobs[0];
  expect(job.members, JSON.stringify({ job, tabs: await app.tabs() })).toHaveLength(3);
  expect(job.members[0].pinned).toBe(true);
  await app.command({ type: 'wake', ids: [job.id] });
  const restored = (await app.tabs())
    .filter((tab) => tab.url?.startsWith('https://example.com/fidelity/'))
    .sort((a, b) => a.index - b.index);
  expect(restored.map((tab) => tab.url)).toEqual(job.members.map((member) => member.url));
  expect(restored[0].pinned).toBe(true);
  expect(new Set(restored.map((tab) => tab.windowId)).size).toBe(1);
  expect(restored[1].groupId).toBe(restored[2].groupId);
  const group = await app.page.evaluate(
    (groupId) => chrome.tabGroups.get(groupId),
    restored[1].groupId!,
  );
  expect(group.title).toBe('Example group');
  expect(group.color).toBe('green');
});

test('unsupported source pages remain open while eligible window members are snoozed', async ({
  app,
}) => {
  const win = await app.createWindow(['https://example.com/eligible', 'about:blank']);
  await app.command({
    type: 'capture',
    request: {
      scope: 'window',
      windowId: win.id!,
      wakeAt: Date.now() + 3_600_000,
      requestId: 'eligible-window',
    },
  });
  expect((await app.state()).jobs[0].members.map((member) => member.url)).toEqual([
    'https://example.com/eligible',
  ]);
  expect((await app.tabs()).filter((tab) => tab.windowId === win.id).map((tab) => tab.url)).toEqual(
    ['about:blank'],
  );
});

test('due recurring wake and concurrent manual request do not open two occurrences', async ({
  app,
}) => {
  const [job] = await app.importJobs([
    syntheticJob(500, { recurrence: { frequency: 'daily', time: '09:00', timezone: 'UTC' } }),
  ]);
  await app.command({ type: 'activate', ids: [job.id] });
  await Promise.all([
    app.command({ type: 'reconcile' }),
    app.command({ type: 'wake', ids: [job.id] }),
    app.command({ type: 'reconcile' }),
  ]);
  expect((await app.tabs()).filter((tab) => tab.url === job.members[0].url)).toHaveLength(1);
  const retained = (await app.state()).jobs.find((item) => item.id === job.id)!;
  expect(retained.wakeAt).toBeGreaterThan(Date.now());
  expect(retained.recurrence).toEqual(job.recurrence);
});

test('restored window retains feasible captured geometry', async ({ app }) => {
  const win = await app.createWindow(['https://example.com/geometry']);
  const source = await app.page.evaluate(
    (windowId) =>
      chrome.windows.update(windowId, {
        left: 24,
        top: 24,
        width: 720,
        height: 540,
        state: 'normal',
      }),
    win.id!,
  );
  await app.command({
    type: 'capture',
    request: {
      scope: 'window',
      windowId: win.id!,
      wakeAt: Date.now() + 3_600_000,
      requestId: 'geometry',
    },
  });
  const job = (await app.state()).jobs[0];
  expect(job.bounds).toMatchObject({
    left: source.left,
    top: source.top,
    width: source.width,
    height: source.height,
  });
  await app.command({ type: 'wake', ids: [job.id] });
  const restored = (await app.tabs()).find((tab) => tab.url === 'https://example.com/geometry')!;
  const destination = await app.page.evaluate(
    (windowId) => chrome.windows.get(windowId),
    restored.windowId,
  );
  expect(destination.width).toBe(source.width);
  expect(destination.height).toBe(source.height);
  expect(destination.left).toBe(source.left);
  expect(destination.top).toBe(source.top);
});

test.describe('persistently installed extension', () => {
  test.use({ installedProfile: true, desktop: 'windowed' });

  test('startup snoozes distinguish worker reactivation from a full browser session', async ({
    app,
  }) => {
    test.setTimeout(340_000);
    await app.command({ type: 'settings', patch: { wakeInBackground: false } });
    const overdue = await app.captureWindow(['https://example.com/overdue-window']);
    const manual = await app.captureWindow(['https://example.com/manual']);
    const jobs: Job[] = [];
    for (const recurring of [false, true]) {
      const win = await app.createWindow([
        `https://example.com/startup/${recurring ? 'recurring' : 'once'}`,
      ]);
      await app.command({
        type: 'capture',
        request: {
          scope: recurring ? 'window' : 'tab',
          windowId: win.id!,
          tabId: (await app.tabs()).find((tab) => tab.windowId === win.id)!.id,
          wakeAt: Date.now() + 86_400_000,
          wakeOnStartup: true,
          startupRecurring: recurring,
          requestId: `startup-${recurring}`,
        },
      });
      jobs.push(
        (await app.state()).jobs.find((job) =>
          job.members[0].url.endsWith(recurring ? '/recurring' : '/once'),
        )!,
      );
    }
    await app.stopWorker();
    await app.command({ type: 'reconcile' });
    expect(
      (await app.tabs()).filter((tab) => tab.url?.startsWith('https://example.com/startup/')),
    ).toHaveLength(0);
    const manager = await app.context.newPage();
    await manager.goto('chrome://extensions/');
    const toggle = manager
      .locator('extensions-item')
      .filter({ hasText: 'Snoozer' })
      .locator('#enableToggle');
    await toggle.click();
    await expect(toggle).toHaveJSProperty('checked', false);
    await toggle.click();
    await expect(toggle).toHaveJSProperty('checked', true);
    app.page = await app.context.newPage();
    await app.page.goto(`chrome-extension://${app.id}/dashboard.html`);
    await app.command({ type: 'reconcile' });
    expect((await app.state()).jobs).toHaveLength(4);
    expect((await app.state()).history).toHaveLength(0);
    const due = Date.now() + 3000;
    await app.command({ type: 'edit', id: overdue.id, patch: { wakeAt: due } });
    await app.context.close();
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, due - Date.now()) + 100));
    const launched = Date.now();
    await app.launch();
    const graceEnds = (await app.page.evaluate(() => chrome.alarms.get('due')))!.scheduledTime;
    expect(graceEnds).toBeGreaterThanOrEqual(launched + 120_000);
    await app.stopWorker();
    await app.command({ type: 'reconcile' });
    expect((await app.state()).history).toHaveLength(0);
    expect((await app.page.evaluate(() => chrome.alarms.get('due')))!.scheduledTime).toBe(
      graceEnds,
    );
    await app.page
      .locator('[data-job-id="' + manual.id + '"]')
      .getByRole('button', { name: 'Wake now', exact: true })
      .click();
    await expect.poll(async () => (await app.state()).history.length).toBe(1);
    const working = (await app.tabs()).find((tab) => tab.url === app.page.url())!.windowId;
    // Observe Chrome directly, so polling cannot wake Snoozer before its own alarm.
    const births = app.page.evaluate(
      () =>
        new Promise<number[]>((resolve) => {
          const times: number[] = [];
          const observe = () => {
            times.push(Date.now());
            if (times.length === 3) {
              chrome.tabs.onCreated.removeListener(observe);
              resolve(times);
            }
          };
          chrome.tabs.onCreated.addListener(observe);
        }),
    );
    await app.suspendWorker();
    const wakeUrls = [overdue, ...jobs].map((job) => job.members[0].url);
    await expect
      .poll(
        async () => (await app.tabs()).filter((tab) => wakeUrls.includes(tab.url ?? '')).length,
        { timeout: 145_000, intervals: [1000] },
      )
      .toBe(3);
    expect(Math.min(...(await births))).toBeGreaterThanOrEqual(graceEnds);
    await expect.poll(async () => (await app.state()).history.length).toBe(4);
    let state = await app.state();
    expect(
      state.history
        .filter((entry) => entry.job.id !== manual.id)
        .every((entry) => entry.at >= graceEnds),
    ).toBe(true);
    const reopened = await app.tabs();
    expect(reopened.find((tab) => tab.url === jobs[0].members[0].url)?.windowId).toBe(working);
    expect(reopened.find((tab) => tab.url === overdue.members[0].url)?.windowId).not.toBe(working);
    expect(state.jobs.some((job) => job.id === jobs[0].id)).toBe(false);
    expect(state.jobs.find((job) => job.id === jobs[1].id)?.startupRecurring).toBe(true);
    await app.stopWorker();
    expect((await app.state()).history.filter((entry) => entry.action === 'woke')).toHaveLength(4);
    await app.restartBrowser();
    await expect
      .poll(
        async () => (await app.state()).history.filter((entry) => entry.action === 'woke').length,
        { timeout: 145_000, intervals: [1000] },
      )
      .toBe(5);
    state = await app.state();
    expect(state.jobs).toHaveLength(1);
    expect(state.jobs[0].id).toBe(jobs[1].id);
  });
});

test('full archive restore recovers settings, history and paused schedules', async ({ app }) => {
  const job = await app.captureWindow(['https://example.com/archive/one']);
  const completed = await app.captureWindow(['https://example.com/archive/completed']);
  await app.command({ type: 'wake', ids: [completed.id] });
  await app.command({ type: 'settings', patch: { morning: '08:15', theme: 'dark' } });
  const archive = (await app.command({ type: 'export' })).data;
  await app.command({ type: 'delete', ids: [job.id] });
  await app.command({ type: 'settings', patch: { morning: '10:30', theme: 'light' } });
  await app.command({ type: 'restore-archive', text: JSON.stringify(archive) });
  const state = await app.state();
  expect(state.jobs).toHaveLength(1);
  expect(state.jobs[0]).toMatchObject({ id: job.id, status: 'paused', wakeAt: job.wakeAt });
  expect(state.settings).toMatchObject({ morning: '08:15', theme: 'dark' });
  expect(
    state.history.some((entry) => entry.job.id === completed.id && entry.action === 'woke'),
  ).toBe(true);
});

test('link snooze is repeatable without closing or navigating an existing tab', async ({ app }) => {
  const before = (await app.tabs()).map((tab) => ({ id: tab.id, url: tab.url }));
  const command = {
    type: 'schedule-link' as const,
    url: 'https://example.com/deferred-link',
    title: 'Example link',
    wakeAt: Date.now() + 3_600_000,
    requestId: 'link-example',
  };
  await app.command(command);
  await app.command(command);
  const state = await app.state();
  expect(state.jobs).toHaveLength(1);
  expect(state.jobs[0].members[0].url).toBe(command.url);
  expect((await app.tabs()).map((tab) => ({ id: tab.id, url: tab.url }))).toEqual(before);
});

test('worker death after member creation resumes the existing member marker', async ({ app }) => {
  const job = await app.captureWindow([
    'https://example.com/member-crash',
    'https://example.com/second-member',
  ]);
  const worker = await app.worker();
  await worker.evaluate(() => {
    const api = chrome.tabs as unknown as {
      create: (info: Record<string, unknown>) => Promise<chrome.tabs.Tab>;
    };
    const create = api.create.bind(api);
    api.create = async (info) => {
      const result = await create(info);
      await new Promise<void>(() => {});
      return result;
    };
  });
  const pendingWake = app.raw({ type: 'wake', ids: [job.id] }).catch(() => null);
  await expect
    .poll(async () => (await app.tabs()).filter((tab) => tab.url?.includes('/marker.html')).length)
    .toBe(2);
  const markedIds = (await app.tabs())
    .filter((tab) => tab.url?.includes('/marker.html'))
    .map((tab) => tab.id);
  await app.stopWorker();
  await pendingWake;
  await app.command({ type: 'reconcile' });
  const recovery = (await app.state()).jobs.find((item) => item.id === job.id);
  if (recovery?.status === 'recovery')
    await app.command({ type: 'recover', id: job.id, action: 'resume' });
  const restored = (await app.tabs()).filter((tab) => tab.url === job.members[0].url);
  expect(restored).toHaveLength(1);
  expect(markedIds).toContain(restored[0].id);
  expect((await app.tabs()).filter((tab) => tab.url?.includes('/marker.html'))).toHaveLength(0);
});

test('worker death after navigation reconciles the acknowledged browser tab', async ({ app }) => {
  const job = await app.captureWindow(['https://example.com/navigation-crash']);
  const worker = await app.worker();
  await worker.evaluate(() => {
    const api = chrome.tabs as unknown as {
      update: (id: number, info: Record<string, unknown>) => Promise<chrome.tabs.Tab>;
    };
    const update = api.update.bind(api);
    api.update = async (id, info) => {
      const result = await update(id, info);
      if (info.url) await new Promise<void>(() => {});
      return result;
    };
  });
  const pendingWake = app.raw({ type: 'wake', ids: [job.id] }).catch(() => null);
  await expect
    .poll(async () => (await app.tabs()).filter((tab) => tab.url === job.members[0].url).length)
    .toBe(1);
  const originalId = (await app.tabs()).find((tab) => tab.url === job.members[0].url)!.id;
  await app.stopWorker();
  await pendingWake;
  await app.command({ type: 'reconcile' });
  const recovery = (await app.state()).jobs.find((item) => item.id === job.id);
  if (recovery?.status === 'recovery')
    await app.command({ type: 'recover', id: job.id, action: 'resume' });
  const restored = (await app.tabs()).filter((tab) => tab.url === job.members[0].url);
  expect(restored).toHaveLength(1);
  expect(restored[0].id).toBe(originalId);
  expect((await app.state()).jobs).toHaveLength(0);
});

test('completion cleanup survives worker death with history disabled', async ({ app }) => {
  await app.command({ type: 'settings', patch: { historyLimit: 0 } });
  const legacy = `chrome-extension://${app.id}/marker.html#interrupted%3Aanchor`;
  const win = await app.createWindow([legacy, legacy]);
  const [original, copy] = (await app.tabs()).filter((tab) => tab.windowId === win.id);
  await app.page.evaluate(
    async ({ marker, tabId, windowId }) => {
      const session = (await chrome.storage.session.get('session')).session ?? crypto.randomUUID();
      await chrome.storage.session.set({ session });
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('snoozer', 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('records', 'readwrite');
          const records = tx.objectStore('records');
          const current = records.get('current');
          current.onsuccess = () =>
            records.put(
              { ...current.result, cleanup: [{ marker, session, tabId, windowId }, marker] },
              'current',
            );
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      });
    },
    { marker: legacy, tabId: original.id!, windowId: win.id! },
  );
  const worker = await app.worker();
  await worker.evaluate(() => {
    const api = chrome.tabs as unknown as { remove: (id: number) => Promise<void> };
    const remove = api.remove.bind(api);
    api.remove = async (id) => {
      const tab = await chrome.tabs.get(id);
      if (tab.url?.includes('/marker.html')) {
        (globalThis as typeof globalThis & { cleanupStarted?: boolean }).cleanupStarted = true;
        await new Promise<void>(() => {});
      }
      await remove(id);
    };
  });
  const pendingWake = app.raw({ type: 'reconcile' }).catch(() => null);
  await expect
    .poll(() =>
      worker.evaluate(() =>
        Boolean((globalThis as typeof globalThis & { cleanupStarted?: boolean }).cleanupStarted),
      ),
    )
    .toBe(true);
  await app.stopWorker();
  await pendingWake;
  await app.command({ type: 'reconcile' });

  expect((await app.tabs()).filter((tab) => tab.url === legacy).map((tab) => tab.id)).toEqual([
    copy.id,
  ]);
  const state = await app.state();
  expect(state.cleanup).toEqual([]);
  expect(state.jobs).toHaveLength(0);
  expect(state.history).toHaveLength(0);
});
