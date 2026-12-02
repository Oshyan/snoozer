import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExtensionHarness, expect, test as base, testBuild } from './harness';

type Listeners = {
  invokeNotification: (id: string) => void;
  invokeMenu: (info: { menuItemId: string; linkUrl?: string }, tab: chrome.tabs.Tab) => void;
  invokeShortcut: (command: string, tab: chrome.tabs.Tab) => void;
};

// Chrome owns the OS menu and shortcut dispatch. Capture its registered callbacks
// in a disposable build so the test can deliver the original tab and switch focus
// before storage completes. The chooser, capture, and tab closures use Chrome.
const test = base.extend<{ app: ExtensionHarness }>({
  app: async ({}, use) => {
    const temp = await mkdtemp(join(tmpdir(), 'snoozer-event-test-'));
    const extension = join(temp, 'extension');
    const app = new ExtensionHarness(join(temp, 'profile'), 'default', false, false, extension);
    try {
      await cp(testBuild, extension, { recursive: true });
      const path = join(extension, 'background.js');
      const worker = await readFile(path, 'utf8');
      const capture = `for (const [key, event] of [['invokeNotification', chrome.notifications.onClicked], ['invokeMenu', chrome.contextMenus.onClicked], ['invokeShortcut', chrome.commands.onCommand]]) {
        const register = event.addListener.bind(event);
        event.addListener = listener => { self[key] = listener; return register(listener); };
      }\n`;
      await writeFile(path, capture + worker);
      await app.launch();
      await use(app);
    } finally {
      await app.context?.close();
      await rm(temp, { recursive: true, force: true });
    }
  },
});

async function chooser(app: ExtensionHarness, tab: chrome.tabs.Tab) {
  const opened = app.context.waitForEvent(
    'page',
    (p) => p.url().startsWith('chrome-extension://') || p.url() === 'about:blank',
  );
  await (
    await app.worker()
  ).evaluate(
    (tab) =>
      (globalThis as typeof globalThis & Listeners).invokeMenu({ menuItemId: 'choose' }, tab),
    tab,
  );
  const page = await opened;
  await expect(page.locator('.tab-context')).toHaveText(tab.title!);
  return page;
}

for (const action of ['accept selection', 'choose this tab', 'target outside selection'] as const) {
  test('chooser scope follows the invoking selection: ' + action, async ({ app }) => {
    const urls = ['first', 'second', 'outside'].map((name) => 'https://example.com/' + name);
    const win = await app.createWindow(urls);
    const tabs = (await app.tabs())
      .filter((t) => t.windowId === win.id)
      .sort((a, b) => a.index - b.index);
    await app.page.evaluate((id) => chrome.tabs.highlight({ windowId: id, tabs: [0, 1] }), win.id!);
    const outside = action === 'target outside selection';
    const target = tabs[outside ? 2 : 0];
    const popup = await chooser(app, target);
    const scope = popup.getByLabel('Tabs to snooze');
    await expect(scope).toHaveValue(outside ? 'tab' : 'selected');
    if (action === 'choose this tab') await scope.selectOption('tab');
    await popup.locator('[data-preset="tomorrow"]').click();
    const expected = action === 'accept selection' ? urls.slice(0, 2) : [target.url!];
    await expect
      .poll(async () => (await app.state()).jobs.flatMap((j) => j.members.map((m) => m.url)))
      .toEqual(expected);
    await expect
      .poll(async () => (await app.tabs()).filter((t) => t.windowId === win.id).map((t) => t.url))
      .toEqual(urls.filter((url) => !expected.includes(url)));
  });
}

test('separate context choosers retain their own inactive tabs and cancel a missing target', async ({
  app,
}) => {
  const urls = ['target-a', 'target-b', 'active'].map((name) => 'https://example.com/' + name);
  for (const url of urls) {
    const page = await app.context.newPage();
    await page.goto(url);
    await page.evaluate((name) => {
      document.title = name;
    }, url);
  }
  const tabs = await app.tabs();
  const targets = urls.map((url) => tabs.find((t) => t.url === url)!);
  expect(targets[0].active).toBe(false);
  const first = await chooser(app, targets[0]);
  const second = await chooser(app, targets[1]);
  await first.locator('[data-preset="tomorrow"]').click();
  await expect
    .poll(async () => (await app.state()).jobs.map((j) => j.members[0].url))
    .toEqual([urls[0]]);
  await app.page.evaluate((id) => chrome.tabs.remove(id), targets[1].id!);
  await second.locator('[data-preset="tomorrow"]').click();
  await expect(second.getByRole('status')).toContainText('closed or moved');
  await second.reload();
  await expect(second.getByRole('status')).toContainText('chooser expired');
  await expect(second.locator('[data-preset]')).toHaveCount(0);
  expect((await app.state()).jobs).toHaveLength(1);
  expect((await app.tabs()).some((t) => t.id === targets[2].id)).toBe(true);
});

for (const scope of ['tab', 'window'] as const) {
  test(
    'keyboard ' + scope + ' snooze retains the target supplied at invocation',
    async ({ app }) => {
      const urls = ['https://example.com/first', 'https://example.com/second'];
      const win = await app.createWindow(urls);
      const tabs = await app.tabs();
      const target = tabs.find((t) => t.url === urls[0])!;
      const unrelated = tabs.find((t) => t.id !== target.id && t.windowId !== win.id)!;
      await (
        await app.worker()
      ).evaluate(
        async ({ scope, target, unrelated }) => {
          (globalThis as typeof globalThis & Listeners).invokeShortcut(
            'snooze-' + scope + '-tomorrow',
            target,
          );
          await chrome.tabs.update(unrelated.id!, { active: true });
        },
        { scope, target, unrelated },
      );
      await expect
        .poll(async () => (await app.state()).jobs.map((j) => j.members.map((m) => m.url)))
        .toEqual([scope === 'tab' ? urls.slice(0, 1) : urls]);
      const remaining = await app.tabs();
      expect(remaining.some((t) => t.id === unrelated.id)).toBe(true);
      if (scope === 'tab') expect(remaining.some((t) => t.url === urls[1])).toBe(true);
    },
  );
}

test('a context chooser leaves a page that navigated after presentation open', async ({ app }) => {
  const source = await app.context.newPage();
  await source.goto('https://example.com/original');
  const tab = (await app.tabs()).find((tab) => tab.url === source.url())!;
  const popup = await chooser(app, tab);
  await source.goto('https://example.com/replacement');
  await popup.locator('[data-preset="tomorrow"]').click();
  await expect(popup.getByRole('status')).toContainText('selected page changed');
  expect((await app.state()).jobs).toEqual([]);
  expect((await app.tabs()).find((t) => t.id === tab.id)?.url).toBe(source.url());
});

test('Repeat last applies the displayed schedule after another chooser snoozes a tab', async ({
  app,
}) => {
  const open = async (name: string) => {
    const page = await app.context.newPage();
    await page.goto('https://example.com/' + name);
    return (await app.tabs()).find((tab) => tab.url === page.url())!;
  };
  const first = await open('first');
  await (await chooser(app, first)).locator('[data-preset="tomorrow"]').click();
  await expect.poll(async () => (await app.state()).lastSnooze?.preset).toBe('tomorrow');
  const target = await open('target');
  const stale = await chooser(app, target);
  const repeat = stale.getByRole('button', { name: 'Repeat last', exact: true });
  await expect(repeat).toHaveAttribute('title', /Tomorrow/);
  const other = await open('other');
  await (await chooser(app, other)).locator('[data-preset="next-month"]').click();
  await expect.poll(async () => (await app.state()).lastSnooze?.preset).toBe('next-month');
  await repeat.click();
  await expect(stale.getByRole('status')).toContainText('Last schedule applied');
  const { jobs } = await app.state();
  expect(jobs).toHaveLength(3);
  const wake = (url: string) => jobs.find((job) => job.members[0].url === url)!.wakeAt;
  expect(wake(target.url!)).toBe(wake(first.url!));
  expect(wake(target.url!)).not.toBe(wake(other.url!));
});

test('one chooser accepts one capture even when two different shortcuts are clicked together', async ({
  app,
}) => {
  const win = await app.createWindow(['https://example.com/once']);
  const tab = (await app.tabs()).find((t) => t.windowId === win.id)!;
  const popup = await chooser(app, tab);
  const worker = await app.worker();
  await worker.evaluate(() => {
    const get = chrome.windows.get.bind(chrome.windows);
    chrome.windows.get = (async (...args: [number]) => {
      chrome.windows.get = get;
      await new Promise<void>((resolve) => {
        Object.assign(globalThis, { releaseCapture: resolve });
      });
      return get(...args);
    }) as typeof chrome.windows.get;
  });
  const tomorrow = popup.locator('[data-preset="tomorrow"]');
  await tomorrow.click();
  await expect.poll(() => worker.evaluate(() => 'releaseCapture' in globalThis)).toBe(true);
  await popup.locator('[data-preset="next-month"]').click();
  await worker.evaluate(() =>
    (globalThis as typeof globalThis & { releaseCapture: () => void }).releaseCapture(),
  );
  await expect(popup.getByRole('status')).toContainText('Saved for');
  await expect(tomorrow).toBeDisabled();
  await expect(popup.locator('[data-preset="next-month"]')).toBeDisabled();
  const state = await app.state();
  expect(state.jobs).toHaveLength(1);
  expect(state.lastSnooze?.preset).toBe('tomorrow');
});

test('a rejected context-menu link reports the outcome and preserves the source tab', async ({
  app,
}) => {
  const page = await app.context.newPage();
  await page.goto('https://example.com/link-source');
  const tab = (await app.tabs()).find((t) => t.url === page.url())!;
  const worker = await app.worker();
  await worker.evaluate((tab) => {
    chrome.notifications.create = (async (options: chrome.notifications.NotificationOptions) => {
      Object.assign(globalThis, { reportedProblem: options.message });
      return 'notice';
    }) as typeof chrome.notifications.create;
    const trigger = (
      globalThis as unknown as {
        invokeMenu: (info: { menuItemId: string; linkUrl: string }, tab: chrome.tabs.Tab) => void;
      }
    ).invokeMenu;
    trigger({ menuItemId: 'tomorrow-link', linkUrl: 'about:blank' }, tab);
  }, tab);
  await expect
    .poll(() =>
      worker.evaluate(
        () => (globalThis as typeof globalThis & { reportedProblem?: string }).reportedProblem,
      ),
    )
    .toBe('Invalid link snooze');
  expect((await app.state()).jobs).toHaveLength(0);
  expect((await app.tabs()).some((t) => t.id === tab.id)).toBe(true);
});

test('first failure leads directly to Recovery from the alert and popup', async ({ app }) => {
  const job = await app.captureWindow(['https://example.com/one', 'https://example.com/two']);
  await app.command({ type: 'settings', patch: { notifications: true } });
  const worker = await app.worker();
  await worker.evaluate(() => {
    chrome.windows.create = (async () => {
      throw new Error('Example creation failed');
    }) as typeof chrome.windows.create;
    chrome.notifications.create = (async (id: string) => {
      (globalThis as typeof globalThis & { noticeIds: string[] }).noticeIds.push(id);
      return id;
    }) as unknown as typeof chrome.notifications.create;
    Object.assign(globalThis, { noticeIds: [] });
  });
  await app.command({ type: 'wake', ids: [job.id] });
  const attempt = (await app.state()).jobs[0].occurrence!;
  const noticeId = 'recovery:' + attempt.notice!.id;
  await app.command({ type: 'recover', id: job.id, action: 'resume' });
  await app.command({ type: 'reconcile' });
  expect(
    await worker.evaluate(
      () => (globalThis as typeof globalThis & { noticeIds: string[] }).noticeIds,
    ),
  ).toEqual([noticeId]);
  await app.stopWorker();
  await app.command({ type: 'reconcile' });
  expect((await app.state()).jobs[0].occurrence?.notice).toEqual(attempt.notice);
  const opened = app.context.waitForEvent('page');
  await (
    await app.worker()
  ).evaluate(
    (id) => (globalThis as typeof globalThis & Listeners).invokeNotification(id),
    noticeId,
  );
  const review = await opened;
  await expect(review).toHaveURL(/dashboard\.html#recovery$/);
  await review.getByRole('button', { name: 'Review recovery' }).click();
  await expect(review.locator('form ol.members li strong')).toHaveText([
    'Not opened yet',
    'Not opened yet',
  ]);
  const popup = await app.context.newPage();
  await popup.goto('chrome-extension://' + app.id + '/popup.html');
  const link = popup.getByRole('link', { name: 'Review interrupted snoozes (1)', exact: true });
  await expect(link.locator('[aria-hidden="true"]')).toHaveText('!');
  await expect(link).toBeVisible();
  const viaPopup = app.context.waitForEvent('page');
  await link.click();
  await expect(await viaPopup).toHaveURL(/dashboard\.html#recovery$/);
});

for (const origin of ['History', 'link menu']) {
  test('Repeat last follows the newer snooze from ' + origin, async ({ app }) => {
    const source = await app.context.newPage();
    await source.goto('https://example.com/first-reading');
    const tab = (await app.tabs()).find((t) => t.url === source.url())!;
    const first = await chooser(app, tab);
    await first.getByText('More times', { exact: true }).click();
    await first.locator('[data-preset="next-month"]').click();
    await expect.poll(async () => (await app.state()).lastSnooze?.preset).toBe('next-month');
    const previous = (await app.state()).jobs[0];
    const targetPage = await app.context.newPage();
    await targetPage.goto('https://example.com/second-reading');
    const target = (await app.tabs()).find((t) => t.url === targetPage.url())!;
    if (origin === 'History') {
      await app.command({ type: 'wake', ids: [previous.id] });
      await app.page.goto('chrome-extension://' + app.id + '/dashboard.html#history');
      await app.page.getByRole('button', { name: 'Snooze again' }).click();
      await app.page.getByRole('button', { name: 'Create snooze' }).click();
      await expect(app.page.getByRole('status')).toContainText('New snooze created');
    } else {
      await (
        await app.worker()
      ).evaluate(
        (tab) =>
          (globalThis as typeof globalThis & Listeners).invokeMenu(
            { menuItemId: 'tomorrow-link', linkUrl: 'https://example.com/linked-reading' },
            tab,
          ),
        target,
      );
    }
    await expect
      .poll(async () => (await app.state()).jobs.some((j) => j.id !== previous.id))
      .toBe(true);
    const before = await app.state();
    const newest = before.jobs.find((j) => j.id !== previous.id)!;
    expect(newest.wakeAt).toBeLessThan(previous.wakeAt);
    if (origin === 'link menu') expect(before.lastSnooze?.preset).toBe('tomorrow');
    else expect(before.lastSnooze?.at).toBe(newest.wakeAt);
    const popup = await chooser(app, target);
    await popup.getByRole('button', { name: 'Repeat last', exact: true }).click();
    await expect
      .poll(
        async () => (await app.state()).jobs.find((j) => j.members[0].url === target.url)?.wakeAt,
      )
      .toBe(newest.wakeAt);
  });
}

test('a browser shortcut resolves pending edits before closing its original target', async ({
  app,
}) => {
  const page = app.page;
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const morning = page.getByLabel('Morning', { exact: true });
  const saved = await morning.inputValue();
  await morning.fill('14:15');
  const target = await app.context.newPage();
  await target.goto('https://example.com/invoked');
  const tab = (await app.tabs()).find((t) => t.url === target.url())!;
  const worker = await app.worker();
  const invoke = () =>
    worker.evaluate(
      (t) => (globalThis as typeof globalThis & Listeners).invokeShortcut('snooze-tab-tomorrow', t),
      tab,
    );
  await invoke();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  expect(await morning.inputValue()).toBe('14:15');
  expect((await app.tabs()).some((t) => t.id === tab.id)).toBe(true);
  await invoke();
  await page.getByRole('button', { name: 'Discard and continue' }).click();
  await expect
    .poll(async () => (await app.state()).jobs.map((j) => j.members[0].url))
    .toEqual(['https://example.com/invoked']);
  expect((await app.state()).settings.morning).toBe(saved);
});

async function reviewedSourceTabs(app: ExtensionHarness) {
  const urls = ['first', 'second', 'other'].map((name) => 'https://example.com/review/' + name);
  for (const url of urls) {
    const page = await app.context.newPage();
    await page.goto(url);
  }
  await app.page.bringToFront();
  await app.page.getByRole('button', { name: 'Settings', exact: true }).click();
  await app.page.getByLabel('Morning', { exact: true }).fill('08:17');
  const sources = (await app.tabs()).filter((tab) => urls.includes(tab.url!));
  await app.page.evaluate(
    (tabs) =>
      chrome.tabs.highlight({ windowId: tabs[0].windowId, tabs: [tabs[1].index, tabs[0].index] }),
    sources,
  );
  return sources;
}

for (const mode of [
  'independent',
  'repeat bundle',
  'change selection',
  'member navigated',
] as const) {
  test(
    'the chooser uses the selected pages after a browser draft review: ' + mode,
    async ({ app }) => {
      if (mode === 'repeat bundle')
        await app.command({
          type: 'schedule-link',
          url: 'https://example.com/previous',
          requestId: 'previous',
          wakeAt: Date.now() + 86400000,
          preset: 'tomorrow',
        });
      const sources = await reviewedSourceTabs(app);
      const opened = chooser(app, sources[0]);
      await app.page.getByRole('button', { name: 'Discard and continue' }).click();
      const popup = await opened;
      await popup.getByRole('combobox', { name: 'Tabs to snooze' }).selectOption('selected');
      if (mode === 'change selection') {
        await app.page.evaluate(
          (tab) => chrome.tabs.highlight({ windowId: tab.windowId, tabs: [tab.index] }),
          sources[2],
        );
      }
      if (mode === 'member navigated') {
        const member = app.context.pages().find((page) => page.url() === sources[1].url)!;
        await member.goto('https://example.com/replaced');
      }
      if (mode === 'repeat bundle') {
        await popup
          .getByLabel('Wake selected tabs together in a new window', { exact: true })
          .check();
        await popup.getByRole('button', { name: 'Repeat last', exact: true }).click();
      } else await popup.locator('[data-preset="tomorrow"]').click();
      if (mode === 'member navigated') {
        await expect(popup.getByRole('status')).toContainText('A selected page changed');
        expect((await app.state()).jobs).toEqual([]);
        expect((await app.tabs()).filter((t) => sources.some((s) => s.id === t.id))).toHaveLength(
          3,
        );
        return;
      }
      await expect(popup.getByRole('status')).toContainText('Saved for');
      const expected = mode === 'change selection' ? sources.slice(2) : sources.slice(0, 2);
      const captures = (await app.state()).jobs.filter(
        (j) => j.members[0].url !== 'https://example.com/previous',
      );
      expect(captures.map((j) => j.kind)).toEqual(
        mode === 'repeat bundle' ? ['window'] : expected.map(() => 'tab'),
      );
      expect(captures.flatMap((j) => j.members.map((m) => [m.url, m.active]))).toEqual(
        expected.map((t) => [
          t.url,
          t.id === (mode === 'change selection' ? sources[2].id : sources[1].id),
        ]),
      );
      expect(
        (await app.tabs()).filter((t) => expected.some((original) => original.id === t.id)),
      ).toHaveLength(0);
    },
  );
}

test('a reviewed whole-window command preserves its active page and includes arrivals', async ({
  app,
}) => {
  const sources = await reviewedSourceTabs(app);
  await (
    await app.worker()
  ).evaluate(
    (target) =>
      (globalThis as typeof globalThis & Listeners).invokeShortcut(
        'snooze-window-tomorrow',
        target,
      ),
    sources[1],
  );
  await app.page.getByRole('dialog').waitFor();
  const arrival = 'https://example.com/new-member';
  await app.page.evaluate(
    ({ windowId, url }) => chrome.tabs.create({ windowId, url, active: false }),
    { windowId: sources[0].windowId, url: arrival },
  );
  await app.waitForUrls([arrival]);
  await app.page.getByRole('button', { name: 'Discard and continue' }).click();
  await expect.poll(async () => (await app.state()).jobs[0]?.status).toBe('scheduled');
  const [job] = (await app.state()).jobs;
  const urls = [...sources.map((t) => t.url!), arrival];
  expect(job.members.map((m) => m.url)).toEqual(urls);
  expect(job.members.filter((m) => m.active).map((m) => m.url)).toEqual([sources[1].url]);
  await app.command({ type: 'wake', ids: [job.id] });
  await app.waitForUrls(urls);
  expect(
    (await app.tabs()).filter((t) => urls.includes(t.url!) && t.active).map((t) => t.url),
  ).toEqual([sources[1].url]);
});

for (const scope of ['selected', 'window'] as const) {
  test(
    'a detached chooser binds ' + scope + ' independently of its original tab',
    async ({ app }) => {
      const urls = ['origin', 'chosen', 'sibling'].map((s) => 'https://example.com/scope/' + s);
      const win = await app.createWindow(urls);
      const tabs = (await app.tabs()).filter((t) => t.windowId === win.id);
      const popup = await chooser(app, tabs[0]);
      await popup.getByRole('combobox', { name: 'Tabs to snooze' }).selectOption(scope);
      await app.page.evaluate(async (tabs) => {
        await chrome.tabs.remove(tabs[0].id!);
        const current = await chrome.tabs.get(tabs[1].id!);
        await chrome.tabs.highlight({ windowId: current.windowId, tabs: [current.index] });
      }, tabs);
      await popup.locator('[data-preset="tomorrow"]').click();
      await expect(popup.getByRole('status')).toContainText('Saved for');
      const expected = scope === 'selected' ? urls.slice(1, 2) : urls.slice(1);
      expect((await app.state()).jobs.flatMap((j) => j.members.map((m) => m.url))).toEqual(
        expected,
      );
      expect((await app.tabs()).filter((t) => expected.includes(t.url!))).toHaveLength(0);
    },
  );
}

test('mixed window feedback and all-ineligible control through normal chooser or quick shortcut', async ({
  app,
}) => {
  const worker = await app.worker();
  const notifications = () =>
    worker.evaluate(
      () => (globalThis as typeof globalThis & { exampleNotices: string[] }).exampleNotices,
    );
  await worker.evaluate(() => {
    const original = chrome.notifications.create.bind(chrome.notifications);
    const notices: string[] = [];
    Object.assign(globalThis, { exampleNotices: notices });
    chrome.notifications.create = ((...args: Parameters<typeof original>) => {
      const options = args.at(-1) as chrome.notifications.NotificationOptions;
      if (options.message) notices.push(options.message);
      return original(...args);
    }) as typeof original;
  });
  await app.command({ type: 'settings', patch: { notifications: true } });
  for (const flow of ['quick', 'menu', 'chooser', 'unsupported']) {
    const url = 'https://example.com/' + flow;
    const win = await app.createWindow(
      flow === 'unsupported' ? ['about:blank'] : [url, 'about:blank'],
    );
    const tabs = (await app.tabs()).filter((t) => t.windowId === win.id);
    const target = tabs[0];
    if (flow === 'chooser') {
      const view = await chooser(app, target);
      await view.getByRole('combobox', { name: 'Tabs to snooze' }).selectOption('window');
      await view.locator('[data-preset="tomorrow"]').click();
      await expect(view.getByRole('status')).toContainText('1 ineligible tab was left open');
    } else
      await worker.evaluate(
        ({ tab, menu }) => {
          const listeners = globalThis as typeof globalThis & Listeners;
          if (menu) listeners.invokeMenu({ menuItemId: 'tomorrow-window' }, tab);
          else listeners.invokeShortcut('snooze-window-tomorrow', tab);
        },
        { tab: target, menu: flow === 'menu' },
      );
    if (flow === 'unsupported') {
      await expect
        .poll(notifications)
        .toContain('No eligible pages. Internal, private, and unsupported pages remain open.');
    } else {
      await expect
        .poll(async () =>
          (await app.state()).jobs.some(
            (j) => j.status === 'scheduled' && j.members[0].url === url,
          ),
        )
        .toBe(true);
      expect((await app.tabs()).filter((t) => t.windowId === win.id).map((t) => t.url)).toEqual([
        'about:blank',
      ]);
      if (flow !== 'chooser')
        await expect
          .poll(
            async () =>
              (await notifications()).filter(
                (message) => message === '1 ineligible tab was left open.',
              ).length,
          )
          .toBe(flow === 'quick' ? 1 : 2);
    }
  }
});
