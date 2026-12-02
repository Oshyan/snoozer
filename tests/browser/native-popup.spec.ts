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
      const shortcuts = [...doc.querySelectorAll('.quick-column > .presets button[data-preset]')];
      const r = doc.createRange();
      r.selectNodeContents(repeat.lastChild!);
      const rows = new Set(Array.from(r.getClientRects(), (box) => Math.round(box.top)));
      return {
        width: view.innerWidth,
        height: view.innerHeight,
        fits: doc.documentElement.scrollWidth <= view.innerWidth,
        title: title.textContent,
        scope: doc.querySelector<HTMLSelectElement>('[aria-label="Tabs to snooze"]')!.value,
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
    scope: 'tab',
    repeatRows: 1,
    repeatInHeader: true,
    customizeSharesHeadingRow: true,
    quickCount: 4,
    quickRows: 2,
    fits: true,
  });
  const dimensions = (await measure())!;
  expect(dimensions.width).toBeGreaterThanOrEqual(520);
  expect(dimensions.width).toBeLessThanOrEqual(640);
  expect(dimensions.customizeGap).toBeGreaterThanOrEqual(0);
  expect(dimensions.customizeGap).toBeLessThan(dimensions.width / 3);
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
      const fitsSelected = (field: HTMLSelectElement, choices: HTMLOptionElement[]) => {
        const original = field.value;
        const result = choices.every((option) => {
          field.value = option.value;
          return fits(field, [option.text]);
        });
        field.value = original;
        return result;
      };
      return {
        triggerFits: fitsSelected(trigger, [...trigger.options]),
        zoneFits: fitsSelected(zone, [
          zone.selectedOptions[0],
          [...zone.options].find(
            (o) =>
              o.value === 'America/Argentina/Buenos_Aires' || o.value === 'America/Buenos_Aires',
          )!,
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
    if (scope.value !== 'selected') throw new Error('Chrome highlighted two tabs');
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

for (const desktop of ['wide', 'narrow'] as const) {
  test.describe(`schedule confirmation on a ${desktop} display`, () => {
    test.use({ desktop });
    test('a date pick keeps the confirmation visible, including while editing a repeat', async ({
      app,
    }, testInfo) => {
      await app.captureWindow(['https://example.com/previous']);
      await app.command({
        type: 'settings',
        patch: {
          timezone: 'local',
          theme: desktop === 'wide' ? 'dark' : 'light',
          customShortcuts: [
            {
              id: 'custom-three',
              name: 'In three days',
              schedule: { kind: 'days-at', days: 3, time: '09:00' },
            },
            {
              id: 'custom-weekday',
              name: 'Next Monday',
              schedule: { kind: 'weekday', weekday: 1, time: '09:00' },
            },
          ],
          popupShortcuts: [
            'later',
            'tomorrow',
            'custom-three',
            'custom-weekday',
            'next-week',
            'next-month',
          ],
        },
      });
      const source = await app.context.newPage();
      await source.goto('https://example.com/reading-list');
      await source.evaluate(() => {
        document.title = 'Reading group notes and a field guide to identifying garden birds';
      });
      await source.bringToFront();
      await (await app.worker()).evaluate(() => chrome.action.openPopup());
      await app.page.waitForFunction(() =>
        chrome.extension
          .getViews({ type: 'popup' })[0]
          ?.document.querySelector('.month-grid button:not(:disabled)'),
      );
      await app.page.evaluate(() => {
        const doc = chrome.extension.getViews({ type: 'popup' })[0].document;
        const dates = doc.querySelectorAll<HTMLButtonElement>('.month-grid button:not(:disabled)');
        // Pick a date different from the prefilled tomorrow to create an unsaved edit.
        const dayAfterTomorrow = dates[2];
        dayAfterTomorrow.scrollIntoView({ block: 'nearest' });
        dayAfterTomorrow.click();
      });
      const geometry = () =>
        app.page.evaluate(() => {
          const view = chrome.extension.getViews({ type: 'popup' })[0];
          const doc = view.document;
          const button = doc.querySelector<HTMLButtonElement>('button[type="submit"]');
          if (!button) return null;
          const rect = button.getBoundingClientRect();
          const repeatLast = doc.querySelector<HTMLElement>('.repeat-last')!;
          const preview = doc.getElementById('schedule-preview')!;
          const distinctActions =
            doc.querySelector('.custom-schedule summary')!.getBoundingClientRect().right <=
              preview.getBoundingClientRect().left + 1 &&
            preview.getBoundingClientRect().right <= rect.left &&
            Math.abs(
              rect.top +
                rect.height / 2 -
                (preview.getBoundingClientRect().top + preview.getBoundingClientRect().height / 2),
            ) < 2 &&
            view.getComputedStyle(button).backgroundColor !==
              view.getComputedStyle(repeatLast).backgroundColor;
          const hit = doc.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
          const repeat = doc.querySelector<HTMLElement>('.custom-schedule .check')!;
          const rr = repeat.getBoundingClientRect();
          const fields = [...doc.querySelectorAll('.popup-schedule-fields label:not(.check)')]
            .map((el) => el.getBoundingClientRect())
            .filter((r) => r.height);
          return {
            distinctActions,
            fieldsVisible: fields.every((r) => r.top >= 0 && r.bottom <= view.innerHeight),
            repeatVisible:
              rr.top >= 0 &&
              rr.height > 0 &&
              rr.bottom <= view.innerHeight &&
              repeat.contains(doc.elementFromPoint(rr.left + 12, rr.top + rr.height / 2)),
            editorTop: doc.querySelector('.custom-schedule')!.getBoundingClientRect().top,
            rows: new Set(fields.map((r) => Math.round(r.bottom))).size,
            reachable:
              rect.width > 0 &&
              rect.top >= 0 &&
              rect.bottom <= view.innerHeight &&
              button.contains(hit),
            width: view.innerWidth,
            height: view.innerHeight,
            bottom: rect.bottom,
            scroll: view.scrollY,
            contentHeight: doc.scrollingElement!.scrollHeight,
          };
        });
      console.log('Date selection geometry', desktop, await geometry());
      await expect.poll(geometry).toMatchObject({
        reachable: true,
        repeatVisible: true,
        fieldsVisible: true,
        distinctActions: true,
      });
      if (desktop === 'wide') {
        await expect.poll(geometry).toMatchObject({ rows: 1 });
        const actual = (await geometry())!;
        expect(actual.scroll).toBe(0);
        expect(actual.contentHeight).toBeLessThanOrEqual(actual.height + 1);
      }
      const cdp = await app.context.newCDPSession(app.page);
      const url = `chrome-extension://${app.id}/popup.html`;
      await screenshotBubble(cdp, url, testInfo.outputPath('date-confirmation.png'));
      const editorTop = (await geometry())!.editorTop;
      await app.page.evaluate(() => {
        const doc = chrome.extension.getViews({ type: 'popup' })[0].document;
        doc.querySelector<HTMLElement>('.more-times summary')!.click();
        const discard = [...doc.querySelectorAll<HTMLButtonElement>('dialog[open] button')].find(
          (b) => b.textContent === 'Discard and continue',
        );
        if (!discard) throw new Error('A new action must confirm discarding the calendar choice');
        discard.click();
        if (doc.querySelector('#popup-schedule'))
          throw new Error('The discarded schedule is still open');
        const dates = doc.querySelectorAll<HTMLButtonElement>('.month-grid button:not(:disabled)');
        dates[2].click();
      });
      await expect
        .poll(geometry)
        .toMatchObject({ editorTop, repeatVisible: true, reachable: true });
      const extraReachable = () =>
        app.page.evaluate(() => {
          const doc = chrome.extension.getViews({ type: 'popup' })[0].document;
          const column = doc.querySelector<HTMLElement>('.quick-column')!;
          const last = column.querySelector<HTMLElement>('.more-times .preset:last-child')!;
          const box = last.getBoundingClientRect();
          return last.contains(doc.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        });
      await expect.poll(extraReachable).toBe(true);
      await screenshotBubble(cdp, url, testInfo.outputPath('extra-choices.png'));
      await app.page.evaluate(() => {
        const doc = chrome.extension.getViews({ type: 'popup' })[0].document;
        doc.querySelector<HTMLInputElement>('.custom-schedule .check input')!.click();
      });
      await expect.poll(geometry).toMatchObject({ reachable: true });
      await app.page.evaluate(() => {
        const view = chrome.extension.getViews({ type: 'popup' })[0];
        view.scrollTo(0, view.document.scrollingElement!.scrollHeight);
      });
      await expect.poll(geometry).toMatchObject({ reachable: true });
      await screenshotBubble(cdp, url, testInfo.outputPath('repeat-confirmation.png'));
      for (const pattern of ['daily', 'weekly', 'monthly', 'yearly', 'interval', 'hourly']) {
        const layout = await app.page.evaluate((pattern) => {
          const view = chrome.extension.getViews({ type: 'popup' })[0];
          const doc = view.document;
          const controls = doc.querySelector<HTMLElement>('.custom-schedule .recurrence-controls')!;
          const select = controls.querySelector('select')!;
          select.value = pattern;
          select.dispatchEvent(new Event('input', { bubbles: true }));
          const bounds = controls.getBoundingClientRect();
          const labels = [...controls.querySelectorAll('label')].filter((label) => !label.hidden);
          const boxes = labels.map((label) => label.getBoundingClientRect());
          const gap = parseFloat(view.getComputedStyle(controls).columnGap);
          return {
            width: bounds.width,
            singleRowWidth:
              boxes.reduce((sum, box) => sum + box.width, 0) + (boxes.length - 1) * gap,
            rows: new Set(boxes.map((b) => Math.round(b.bottom))).size,
            lastDateWidth: Math.round(
              controls.querySelector('label:last-child input[type="date"]')!.getBoundingClientRect()
                .width,
            ),
            fits: boxes.every((b) => b.left >= bounds.left - 1 && b.right <= bounds.right + 1),
            wrapsOnlyWhenNeeded: boxes.every((b, i) => {
              const prev = boxes[i - 1];
              return (
                !prev ||
                Math.abs(prev.bottom - b.bottom) < 1 ||
                prev.right + gap + b.width > bounds.right - 1
              );
            }),
          };
        }, pattern);
        expect(layout, pattern).toMatchObject({ fits: true, wrapsOnlyWhenNeeded: true });
        expect(layout.lastDateWidth, pattern).toBeLessThan(155);
        // Native date/time controls and font metrics vary by platform.
        // Require a single row whenever the measured controls can share it.
        if (layout.singleRowWidth <= layout.width)
          expect(layout.rows, JSON.stringify({ pattern, ...layout })).toBe(1);
        else expect(layout.rows, JSON.stringify({ pattern, ...layout })).toBeGreaterThan(1);
      }
      await cdp.detach();
      expect((await app.state()).jobs).toHaveLength(1);
    });
  });
}
