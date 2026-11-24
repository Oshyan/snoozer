import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ExtensionHarness, expect, test as base } from './harness';

type Listeners = {
  invokeMenu: (info: { menuItemId: string }, tab: chrome.tabs.Tab) => void;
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
      await cp(resolve('dist'), extension, { recursive: true });
      const path = join(extension, 'background.js');
      const worker = await readFile(path, 'utf8');
      const capture = `for (const [key, event] of [['invokeMenu', chrome.contextMenus.onClicked], ['invokeShortcut', chrome.commands.onCommand]]) {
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
  const worker = await app.worker();
  const tabs = await app.tabs();
  const targets = urls.map((url) => tabs.find((t) => t.url === url)!);
  expect(targets[0].active).toBe(false);
  const chooser = async (tab: chrome.tabs.Tab) => {
    const opened = app.context.waitForEvent(
      'page',
      (p) => p.url().startsWith('chrome-extension://') || p.url() === 'about:blank',
    );
    await worker.evaluate(
      (tab) =>
        (globalThis as typeof globalThis & Listeners).invokeMenu({ menuItemId: 'choose' }, tab),
      tab,
    );
    const page = await opened;
    await expect(page.locator('.tab-context')).toHaveText(tab.url!);
    return page;
  };
  const first = await chooser(targets[0]);
  const second = await chooser(targets[1]);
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
