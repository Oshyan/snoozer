import type { CDPSession } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { test, expect } from './harness';

// Chrome owns this bubble. Playwright's page list only includes ordinary tabs.
async function screenshotBubble(cdp: CDPSession, url: string, path: string): Promise<void> {
  const target = (await cdp.send('Target.getTargets')).targetInfos.find((t) => t.url === url);
  if (!target) throw new Error('Chrome did not expose the action popup');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId });
  try {
    const response = new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Popup screenshot timed out')), 5000);
      cdp.on('Target.receivedMessageFromTarget', (event) => {
        if (event.sessionId !== sessionId) return;
        const message = JSON.parse(event.message);
        if (message.id !== 1) return;
        clearTimeout(timer);
        if (message.error) reject(new Error(message.error.message));
        else resolve(Buffer.from(message.result.data, 'base64'));
      });
    });
    await cdp.send('Target.sendMessageToTarget', {
      sessionId,
      message: JSON.stringify({
        id: 1,
        method: 'Page.captureScreenshot',
        params: { format: 'png' },
      }),
    });
    await writeFile(path, await response);
  } finally {
    await cdp.send('Target.detachFromTarget', { sessionId });
  }
}

test.use({ desktop: 'wide' });

test('Chrome sizes the real toolbar bubble for the title, repeat action and scheduling fields', async ({
  app,
}, testInfo) => {
  await app.command({ type: 'settings', patch: { timezone: 'local', theme: 'light' } });
  await app.captureWindow(['https://example.com/native-previous']);
  const source = await app.context.newPage();
  await source.goto('https://example.com/native-popup');
  await source.bringToFront();
  const title =
    'A field guide to autumn trees: identifying maple, oak and birch by their leaves and bark';
  await source.evaluate((value) => {
    document.title = value;
  }, title);
  await (await app.worker()).evaluate(() => chrome.action.openPopup());
  const measure = () =>
    app.page.evaluate(() => {
      const view = chrome.extension.getViews({ type: 'popup' })[0];
      if (!view) return null;
      const doc = view.document;
      const title = doc.querySelector<HTMLElement>('.tab-context');
      const repeat = Array.from(doc.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Repeat last'),
      );
      const heading = doc.querySelector<HTMLElement>('.quick-heading h2');
      const customize = doc.querySelector<HTMLButtonElement>('[aria-label="Customize shortcuts"]');
      const header = doc.querySelector<HTMLElement>('.popup .header');
      if (!title || !repeat || !heading || !customize || !header) return null;
      const rect = (element: Element) => element.getBoundingClientRect();
      const shortcuts = [...doc.querySelectorAll('.popup > .presets button[data-preset]')];
      const r = doc.createRange();
      r.selectNodeContents(repeat);
      const rows = new Set(Array.from(r.getClientRects(), (box) => Math.round(box.top)));
      return {
        width: view.innerWidth,
        height: view.innerHeight,
        fits: doc.documentElement.scrollWidth <= view.innerWidth,
        title: title.textContent,
        titleFits:
          title.scrollWidth <= title.clientWidth && title.scrollHeight <= title.clientHeight + 1,
        repeatRows: rows.size,
        repeatInHeader:
          header.contains(repeat) && Math.abs(rect(repeat).right - rect(header).right) <= 4,
        customizeGap: rect(customize).left - rect(heading).right,
        customizeSharesHeadingRow:
          rect(customize).top < rect(heading).bottom && rect(customize).bottom > rect(heading).top,
        quickCount: shortcuts.length,
        quickRows: new Set(shortcuts.map((shortcut) => Math.round(rect(shortcut).top))).size,
        quickWidths: shortcuts.map((shortcut) => Math.round(rect(shortcut).width)),
      };
    });
  await expect.poll(measure).toMatchObject({
    title,
    titleFits: true,
    repeatRows: 1,
    repeatInHeader: true,
    customizeSharesHeadingRow: true,
    quickCount: 4,
    quickRows: 1,
    fits: true,
  });
  const dimensions = (await measure())!;
  expect(dimensions.width).toBeGreaterThanOrEqual(520);
  expect(dimensions.width).toBeLessThanOrEqual(640);
  expect(dimensions.customizeGap).toBeGreaterThanOrEqual(0);
  expect(dimensions.customizeGap).toBeLessThanOrEqual(24);
  const cdp = await app.context.newCDPSession(app.page);
  const popupUrl = `chrome-extension://${app.id}/popup.html`;
  await screenshotBubble(cdp, popupUrl, testInfo.outputPath('native-popup.png'));
  await app.page.evaluate(() => {
    const doc = chrome.extension.getViews({ type: 'popup' })[0].document;
    const disclosure = [...doc.querySelectorAll('summary')].find((s) =>
      /Custom date/i.test(s.textContent ?? ''),
    )!;
    disclosure.click();
  });
  const fieldWidths = () =>
    app.page.evaluate(() => {
      const view = chrome.extension.getViews({ type: 'popup' })[0];
      const doc = view.document;
      const trigger = [...doc.querySelectorAll('select')].find((s) =>
        [...s.options].some((o) => o.value === 'startup-recurring'),
      );
      const zone = [...doc.querySelectorAll('select')].find((s) =>
        [...s.options].some((o) => o.value === 'Asia/Tokyo'),
      );
      if (!zone || !trigger) return null;
      const fits = (field: HTMLSelectElement, texts: string[]) => {
        const style = view.getComputedStyle(field);
        const ctx = doc.createElement('canvas').getContext('2d')!;
        ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const available =
          field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 18;
        return texts.every((text) => ctx.measureText(text).width <= available);
      };
      return {
        triggerFits: fits(
          trigger,
          [...trigger.options].map((o) => o.text),
        ),
        zoneFits: fits(zone, [
          zone.selectedOptions[0].text,
          [...zone.options].find(
            (o) =>
              o.value === 'America/Argentina/Buenos_Aires' || o.value === 'America/Buenos_Aires',
          )!.text,
        ]),
        width: view.innerWidth,
        height: view.innerHeight,
      };
    });
  await expect.poll(fieldWidths).toMatchObject({ triggerFits: true, zoneFits: true });
  await screenshotBubble(cdp, popupUrl, testInfo.outputPath('native-custom-schedule.png'));
  await testInfo.attach('native-dimensions', {
    body: JSON.stringify({ closed: dimensions, custom: await fieldWidths() }),
    contentType: 'application/json',
  });
  console.log(
    'Native toolbar geometry',
    dimensions?.width,
    dimensions?.height,
    await fieldWidths(),
  );
  await cdp.detach();
});

test('selected tabs keep their destination control beside the scope in dark mode', async ({
  app,
}, testInfo) => {
  await app.command({ type: 'settings', patch: { theme: 'dark' } });
  await app.captureWindow(['https://example.com/previous-schedule']);
  const source = await app.context.newPage();
  await source.goto('https://example.com/native-selected');
  await source.bringToFront();
  await app.page.evaluate(async () => {
    const [active] = await chrome.tabs.query({ currentWindow: true, active: true });
    const second = await chrome.tabs.create({
      windowId: active.windowId,
      url: 'https://example.com/second-selected',
      active: false,
    });
    await chrome.tabs.highlight({ windowId: active.windowId, tabs: [active.index, second.index] });
  });
  await (await app.worker()).evaluate(() => chrome.action.openPopup());
  await app.page.waitForFunction(() =>
    chrome.extension.getViews({ type: 'popup' })[0]?.document.querySelector('.preset'),
  );
  const selected = await app.page.evaluate(() => {
    const doc = chrome.extension.getViews({ type: 'popup' })[0].document;
    const scope = doc.querySelector<HTMLSelectElement>('select[aria-label="Tabs to snooze"]')!;
    scope.value = 'selected';
    scope.dispatchEvent(new Event('change', { bubbles: true }));
    const checkbox = [...doc.querySelectorAll('label')].find(
      (label) =>
        label.querySelector('input[type="checkbox"]') && label.getBoundingClientRect().height > 0,
    )!;
    const repeat = [...doc.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Repeat last'),
    )!;
    const target = scope.getBoundingClientRect();
    const destination = checkbox.getBoundingClientRect();
    return {
      theme: doc.documentElement.style.colorScheme,
      sharesRow: target.top < destination.bottom && target.bottom > destination.top,
      repeatEnabled: !repeat.disabled,
    };
  });
  expect(selected).toMatchObject({ theme: 'dark', sharesRow: true, repeatEnabled: true });
  const cdp = await app.context.newCDPSession(app.page);
  await screenshotBubble(
    cdp,
    `chrome-extension://${app.id}/popup.html`,
    testInfo.outputPath('native-selected-dark.png'),
  );
  await cdp.detach();
});

test.describe('a constrained physical screen', () => {
  test.use({ desktop: 'narrow' });
  test('renders the native popup content within the width Chrome actually grants', async ({
    app,
  }) => {
    await app.command({ type: 'settings', patch: { popupShortcuts: ['tomorrow'] } });
    const source = await app.context.newPage();
    await source.goto('https://example.com/narrow-popup');
    await source.bringToFront();
    expect(await source.evaluate(() => screen.width)).toBe(580);
    await (await app.worker()).evaluate(() => chrome.action.openPopup());
    const read = () =>
      app.page.evaluate(() => {
        const view = chrome.extension.getViews({ type: 'popup' })[0];
        if (!view?.document.querySelector('.preset')) return null;
        const card = view.document.querySelector<HTMLButtonElement>('[data-preset="tomorrow"]')!;
        return {
          singleShortcutWidth: card.getBoundingClientRect().width,
          width: view.innerWidth,
          content: view.document.documentElement.scrollWidth,
          fits: view.document.documentElement.scrollWidth <= view.innerWidth,
        };
      });
    await expect.poll(read).toMatchObject({ fits: true });
    const geometry = await read();
    expect(geometry!.width).toBeGreaterThan(320);
    expect(geometry!.width).toBeLessThan(520);
    // One pinned shortcut should retain its normal size instead of filling a whole row.
    expect(geometry!.singleShortcutWidth).toBeLessThanOrEqual(160);
  });
});
