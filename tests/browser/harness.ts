import {
  test as base,
  expect,
  chromium,
  type BrowserContext,
  type Page,
  type Worker,
} from '@playwright/test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Command, Job, Response, State } from '../../src/core/model';
import { emptyState } from '../../src/core/model';

export const testBuild = resolve(process.env.SNOOZER_TEST_EXTENSION_DIR ?? 'dist');
type Desktop = 'default' | 'wide' | 'narrow' | 'windowed';

export class ExtensionHarness {
  context!: BrowserContext;
  page!: Page;
  id = '';
  constructor(
    readonly profile: string,
    readonly desktop: Desktop = 'default',
    readonly observeHistory = false,
    readonly installedProfile = false,
    readonly extensionDirectory = testBuild,
  ) {}

  async launch(): Promise<void> {
    const extensionPath = [
      this.extensionDirectory,
      ...(this.observeHistory ? [resolve('tests/browser/fixtures/history-observer')] : []),
    ].join(',');
    // The constrained-display test needs a reproducible physical work area even on a wide monitor.
    const headless =
      this.desktop === 'narrow' ||
      (this.desktop !== 'windowed' && process.env.SNOOZER_HEADED !== '1');
    const screenArgs =
      !headless || this.desktop === 'default'
        ? []
        : this.desktop === 'wide'
          ? ['--screen-info={1600x1000}', '--window-size=1320,850']
          : ['--screen-info={580x720}', '--window-size=550,660'];
    this.context = await chromium.launchPersistentContext(this.profile, {
      channel: 'chromium',
      ...(process.env.SNOOZER_BROWSER_EXECUTABLE
        ? { executablePath: process.env.SNOOZER_BROWSER_EXECUTABLE }
        : {}),
      headless,
      viewport: null,
      ...(this.installedProfile ? { ignoreDefaultArgs: ['--disable-extensions'] } : {}),
      args: [
        ...screenArgs,
        ...(this.installedProfile
          ? ['--enable-unsafe-extension-debugging']
          : [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`]),
      ],
    });
    // Install once so a relaunch dispatches Chrome's real profile startup event.
    if (this.installedProfile && !this.id) {
      const manager = await this.context.newPage();
      await manager.goto('chrome://extensions/');
      const devMode = manager.locator('#devMode');
      if (!(await devMode.evaluate((el) => (el as HTMLInputElement).checked)))
        await devMode.click();
      const browser = this.context.browser()!;
      const cdp = await browser.newBrowserCDPSession();
      try {
        await cdp.send('Extensions.loadUnpacked', { path: this.extensionDirectory });
        // Chrome's manager reloads this as a regular unpacked install that
        // survives a browser restart after the debugging connection closes.
        await manager
          .locator('extensions-item')
          .filter({ hasText: 'Snoozer' })
          .locator('#dev-reload-button')
          .click();
      } finally {
        await cdp.detach();
        await manager.close();
      }
    }
    await this.context.route('https://example.com/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><title>Synthetic page</title><p>Browser test fixture</p>',
      }),
    );
    const worker = await this.worker();
    this.id = new URL(worker.url()).host;
    this.page = await this.context.newPage();
    await this.page.goto(`chrome-extension://${this.id}/dashboard.html`);
    await this.command({ type: 'state' });
    await this.command({ type: 'settings', patch: { notifications: false, sound: false } });
  }

  // Use a real Chrome file in the disposable profile, substituting only the
  // operating system's Save As dialog. Stream its disk-backed File to Playwright.
  async saveBackupFile(button: string, success: string) {
    await this.page.evaluate(() => {
      if (typeof window.showSaveFilePicker !== 'function') throw new Error('Save As unavailable');
      window.showSaveFilePicker = async () =>
        (await navigator.storage.getDirectory()).getFileHandle('saved-fixture.json', {
          create: true,
        });
    });
    await this.page.getByRole('button', { name: button, exact: true }).click();
    await expect(this.page.getByRole('status')).toContainText(success, { timeout: 120000 });
    const download = this.page.waitForEvent('download');
    await this.page.evaluate(async () => {
      const handle = await (
        await navigator.storage.getDirectory()
      ).getFileHandle('saved-fixture.json');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(await handle.getFile());
      link.download = 'saved-fixture.json';
      link.click();
    });
    const saved = await download;
    const path = join(this.profile, saved.suggestedFilename());
    await saved.saveAs(path);
    return path;
  }

  async worker(): Promise<Worker> {
    return (
      this.context.serviceWorkers().find((worker) => worker.url().endsWith('/background.js')) ??
      (await this.context.waitForEvent('serviceworker', {
        predicate: (worker) => worker.url().endsWith('/background.js'),
        timeout: 30_000,
      }))
    );
  }

  async raw(command: Command): Promise<Response> {
    return this.page.evaluate(
      async (value) => (await chrome.runtime.sendMessage(value)) as Response,
      command,
    );
  }

  async command(command: Command): Promise<Extract<Response, { ok: true }>> {
    const response = await this.raw(command);
    if (!response.ok) throw new Error(`${command.type}: ${response.error}`);
    return response;
  }

  async state(): Promise<State> {
    const response = await this.command({ type: 'state' });
    if (!response.state) throw new Error('State response is missing state');
    return response.state;
  }

  async tabs(): Promise<chrome.tabs.Tab[]> {
    return this.page.evaluate(() => chrome.tabs.query({}));
  }

  async waitForUrls(urls: string[]): Promise<void> {
    const expected = new Map<string, number>();
    for (const url of urls) expected.set(url, (expected.get(url) ?? 0) + 1);
    await expect
      .poll(async () => {
        const tabs = await this.tabs();
        return [...expected].every(
          ([url, count]) => tabs.filter((tab) => tab.url === url).length >= count,
        );
      })
      .toBe(true);
  }

  async createWindow(urls: string[]): Promise<chrome.windows.Window> {
    const result = await this.page.evaluate(
      (url) => chrome.windows.create({ url, focused: false, type: 'normal' }),
      urls,
    );
    if (!result?.id) throw new Error('Window creation did not return an ID');
    await expect
      .poll(async () =>
        (await this.tabs())
          .filter((tab) => tab.windowId === result.id)
          .sort((a, b) => a.index - b.index)
          .map((tab) => tab.url),
      )
      .toEqual(urls);
    await expect
      .poll(async () =>
        (await this.tabs())
          .filter((tab) => tab.windowId === result.id)
          .every((tab) => tab.status === 'complete'),
      )
      .toBe(true);
    return result;
  }

  async captureWindow(urls: string[], recurring = false): Promise<Job> {
    const win = await this.createWindow(urls);
    const before = new Set((await this.state()).jobs.map((job) => job.id));
    await this.command({
      type: 'capture',
      request: {
        scope: 'window',
        windowId: win.id!,
        requestId: crypto.randomUUID(),
        wakeAt: Date.now() + 3_600_000,
        ...(recurring
          ? { recurrence: { frequency: 'daily' as const, time: '09:00', timezone: 'UTC' } }
          : {}),
      },
    });
    const job = (await this.state()).jobs.find((item) => !before.has(item.id));
    if (!job) throw new Error('Capture did not retain a job');
    return job;
  }

  async importJobs(jobs: Job[]): Promise<Job[]> {
    const state = emptyState();
    state.jobs = jobs;
    const text = JSON.stringify({ format: 'snoozer', version: 1, state });
    const before = new Set((await this.state()).jobs.map((job) => job.id));
    await this.command({ type: 'import', text });
    return (await this.state()).jobs.filter((job) => !before.has(job.id));
  }

  async suspendWorker(): Promise<void> {
    const cdp = await this.context.newCDPSession(this.page);
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    await cdp.detach();
  }

  async stopWorker(): Promise<void> {
    const worker = await this.worker();
    await worker.evaluate(() => {
      (globalThis as unknown as Record<string, unknown>).__terminationProbe = 'present';
    });
    await this.suspendWorker();
    // A real extension message restarts the worker; no production debug interface is involved.
    await this.command({ type: 'state' });
    const restarted = await this.worker();
    expect(
      await restarted.evaluate(
        () => (globalThis as unknown as Record<string, unknown>).__terminationProbe,
      ),
    ).toBeUndefined();
  }

  async restartBrowser(): Promise<void> {
    await this.context.close();
    await this.launch();
  }
}

export function syntheticJob(index: number, overrides: Partial<Job> = {}): Job {
  const now = Date.now();
  return {
    id: `fixture-job-${index}`,
    revision: 1,
    title: `Example ${index}`,
    kind: 'tab',
    members: [
      {
        id: `fixture-member-${index}`,
        url: `https://example.com/recurring/${index}`,
        title: `Example ${index}`,
        pinned: false,
        active: true,
      },
    ],
    wakeAt: now - 60_000,
    createdAt: now - 3_600_000,
    updatedAt: now - 3_600_000,
    status: 'scheduled',
    ...overrides,
  };
}

export const test = base.extend<{
  app: ExtensionHarness;
  desktop: Desktop;
  observeHistory: boolean;
  installedProfile: boolean;
}>({
  desktop: ['default', { option: true }],
  observeHistory: [false, { option: true }],
  installedProfile: [false, { option: true }],
  app: async ({ desktop, observeHistory, installedProfile }, use, testInfo) => {
    const profile = await mkdtemp(join(tmpdir(), 'snoozer-browser-test-'));
    if (process.env.SNOOZER_NATIVE_PICKER === '1') {
      // Give the OS dialog a predictable starting folder. The test still selects a visible row.
      const folder = join(profile, 'picker-fixtures');
      await mkdir(folder);
      await mkdir(join(profile, 'Default'));
      await writeFile(
        join(profile, 'Default', 'Preferences'),
        JSON.stringify({ selectfile: { last_directory: folder } }),
      );
    }
    const app = new ExtensionHarness(profile, desktop, observeHistory, installedProfile);
    try {
      await app.launch();
      await testInfo.attach('browser-version', {
        body: Buffer.from(
          JSON.stringify(
            await app.page.evaluate(() => ({
              userAgent: navigator.userAgent,
              extensionVersion: chrome.runtime.getManifest().version,
              nativeTemporal: typeof (globalThis as unknown as { Temporal?: unknown }).Temporal,
            })),
          ),
        ),
        contentType: 'application/json',
      });
      await use(app);
    } finally {
      if (app.context) await app.context.close().catch(() => {});
      await rm(profile, { recursive: true, force: true });
    }
  },
});
export { expect };
