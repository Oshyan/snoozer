import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, syntheticJob, test } from './harness';

for (const kind of ['web', 'file'] as const) {
  test(
    'draft confirmation preserves background opens for a saved ' + kind + ' page',
    async ({ app }) => {
      const job = syntheticJob(18);
      if (kind === 'file') {
        const path = join(app.profile, 'example.html');
        await writeFile(path, '<title>Example file</title>');
        job.members[0].url = pathToFileURL(path).href;
      }
      const [saved] = await app.importJobs([job]);
      const url = job.members[0].url;
      const page = app.page;
      const link = page.getByRole(kind === 'web' ? 'link' : 'button', {
        name: job.title,
        exact: true,
      });
      const draft = await app.context.newPage();
      await draft.goto('chrome-extension://' + app.id + '/dashboard.html#settings');
      const morning = draft.getByLabel('Morning', { exact: true });
      const initial = await morning.inputValue();
      const opens = async () => (await app.tabs()).filter((t) => t.url === url);
      for (const gesture of [{ button: 'middle' as const }, { modifiers: ['Meta' as const] }]) {
        await morning.fill('11:22');
        await page.bringToFront();
        const active = (await app.tabs()).find((t) => t.active && t.url === page.url())!;
        expect(active.id).toBeDefined();
        const before = (await opens()).length;
        await link.click(gesture);
        await page.getByRole('button', { name: 'Keep editing' }).click();
        expect(await opens()).toHaveLength(before);
        await expect(morning).toHaveValue('11:22');
        await link.click(gesture);
        await page.getByRole('button', { name: 'Discard and continue' }).click();
        await expect.poll(async () => (await opens()).length).toBe(before + 1);
        expect((await opens()).every((t) => !t.active)).toBe(true);
        expect((await app.tabs()).find((t) => t.windowId === active.windowId && t.active)?.id).toBe(
          active.id,
        );
        await expect(morning).toHaveValue(initial);
        expect((await app.state()).jobs).toEqual([saved]);
      }
    },
  );
}

test('middle-click on ordinary actions leaves the draft and snooze alone; primary Delete still asks', async ({
  app,
}) => {
  const [job] = await app.importJobs([syntheticJob(20)]);
  const draft = await app.context.newPage();
  await draft.goto('chrome-extension://' + app.id + '/dashboard.html#settings');
  const morning = draft.getByLabel('Morning', { exact: true });
  await morning.fill('11:22');
  const page = app.page;
  await page.bringToFront();
  const row = page.locator('[data-job-id="' + job.id + '"]');
  for (const name of ['Delete', 'Wake now']) {
    await row.getByRole('button', { name, exact: true }).click({ button: 'middle' });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(morning).toHaveValue('11:22');
    const state = await app.state();
    expect(state.jobs).toEqual([job]);
    expect(state.history).toHaveLength(0);
    expect(state.trash).toHaveLength(0);
  }
  await row.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Discard and continue' }).click();
  await expect
    .poll(async () => (await app.state()).trash.map((entry) => entry.job.id))
    .toEqual([job.id]);
});
