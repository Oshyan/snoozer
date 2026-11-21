import { test, expect } from './harness';

test('shortcuts show the wake time before capture, expose additional times, and save the displayed time', async ({
  app,
}) => {
  await app.command({
    type: 'settings',
    patch: { laterHours: 2, tomorrowTime: '07:45', timezone: 'local' },
  });
  const popup = await app.context.newPage();
  const source = await app.context.newPage();
  await source.goto('https://example.com/shortcut-preview');
  await source.bringToFront();
  const now = await source.evaluate(() => new Date(2040, 2, 14, 10, 15).valueOf());
  await popup.clock.setFixedTime(now);
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  const later = popup.locator('[data-preset="later"]');
  await expect(later).toContainText(/12:15/);
  await expect(later).not.toContainText(/Mar|GMT|UTC/);
  await expect(popup.locator('[data-preset="tomorrow"]')).toContainText(/Mar\s+15/i);
  await expect(popup.locator('[data-preset="tomorrow"]')).toContainText(/7:45/);
  await expect(popup.locator('[data-preset="someday"]')).toBeHidden();
  await popup.getByText('More times', { exact: true }).click();
  await expect(popup.locator('[data-preset="someday"]')).toBeVisible();
  await expect(popup.locator('[data-preset="tonight"]')).toBeVisible();
  await later.click();
  await expect(popup.getByRole('status')).toContainText('Saved for');
  expect((await app.state()).jobs).toMatchObject([
    { wakeAt: now + 2 * 3600000, members: [{ url: 'https://example.com/shortcut-preview' }] },
  ]);
});

test('customizing shortcut visibility and order survives reopening and cancelling edits', async ({
  app,
}) => {
  const popup = await app.context.newPage();
  await popup.goto(`chrome-extension://${app.id}/popup.html`);
  const customize = popup.getByRole('button', { name: 'Customize shortcuts' });
  await customize.click();
  await popup.locator('input[data-key="later"]').uncheck();
  await popup.locator('input[data-key="tonight"]').check();
  await popup.locator('button[data-key="tonight"][data-direction="up"]').click();
  await popup.getByRole('button', { name: 'Save shortcuts' }).click();
  await expect(popup.getByRole('button', { name: 'Save shortcuts' })).toBeHidden();
  const saved = (await app.state()).settings.popupShortcuts!;
  expect(saved).toContain('tonight');
  expect(saved).not.toContain('later');
  expect(saved.indexOf('tonight')).toBeLessThan(saved.length - 1);
  await popup.reload();
  const visible = popup.locator('[data-preset]:visible');
  await expect(visible).toHaveCount(saved.length);
  expect(
    await visible.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-preset'))),
  ).toEqual(saved);
  await customize.click();
  await popup.locator('input[data-key="someday"]').check();
  await popup.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(popup.locator('[data-preset="someday"]')).toBeHidden();
  expect((await app.state()).settings.popupShortcuts).toEqual(saved);
});
