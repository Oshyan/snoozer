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
  await app.command({ type: 'settings', patch: { timezone: 'local' } });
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
      if (!title || !repeat) return null;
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
      };
    });
  await expect.poll(async () => (await measure())?.width ?? 0).toBeGreaterThanOrEqual(750);
  const dimensions = await measure();
  expect(dimensions).toMatchObject({ title, titleFits: true, repeatRows: 1, fits: true });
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

test.describe('a constrained physical screen', () => {
  test.use({ desktop: 'narrow' });
  test('renders the native popup content within the width Chrome actually grants', async ({
    app,
  }) => {
    const source = await app.context.newPage();
    await source.goto('https://example.com/narrow-popup');
    await source.bringToFront();
    expect(await source.evaluate(() => screen.width)).toBe(800);
    await (await app.worker()).evaluate(() => chrome.action.openPopup());
    const read = () =>
      app.page.evaluate(() => {
        const view = chrome.extension.getViews({ type: 'popup' })[0];
        if (!view?.document.querySelector('.preset')) return null;
        return {
          width: view.innerWidth,
          content: view.document.documentElement.scrollWidth,
          fits: view.document.documentElement.scrollWidth <= view.innerWidth,
        };
      });
    await expect.poll(read).toMatchObject({ fits: true });
    const geometry = await read();
    expect(geometry!.width).toBeGreaterThan(500);
    expect(geometry!.width).toBeLessThan(800);
  });
});
