import { test, expect } from './harness';

for (const count of [5000, 20000]) {
  test(`large grouped preview (${count}) leaves schedules unchanged and releases queued reconciliation`, async ({
    app,
  }, testInfo) => {
    const before = await app.state();
    const result = await app.page.evaluate(async (count) => {
      const text = JSON.stringify({
        '12345': Array.from({ length: count }, (_, i) => ({
          url: `https://example.com/import/${i}`,
          groupId: 'example-group',
          index: count - i - 1,
        })),
      });
      const started = performance.now();
      const preview = chrome.runtime.sendMessage({ type: 'preview-import', text });
      const reconcile = chrome.runtime.sendMessage({ type: 'reconcile' });
      const [p, r] = await Promise.all([preview, reconcile]);
      return {
        elapsed: performance.now() - started,
        preview: p.ok
          ? {
              ok: true,
              jobs: p.data.jobs.length,
              members: p.data.jobs[0].members.length,
              first: p.data.jobs[0].members[0].url,
            }
          : p,
        reconciled: r.ok,
      };
    }, count);
    expect(result.reconciled).toBe(true);
    // A regression ceiling for this fixture, not a universal scheduling guarantee.
    expect(result.elapsed).toBeLessThan(5000);
    if (count === 5000)
      expect(result.preview).toEqual({
        ok: true,
        jobs: 1,
        members: 5000,
        first: 'https://example.com/import/4999',
      });
    else
      expect(result.preview).toMatchObject({ ok: false, error: 'Window group exceeds 5000 tabs.' });
    const after = await app.state();
    expect(after.jobs).toEqual(before.jobs);
    expect(after.imports).toEqual(before.imports);
    expect(after.quarantine).toEqual(before.quarantine);
    await testInfo.attach('preview-timing', {
      body: JSON.stringify({ count, elapsedMs: result.elapsed }),
      contentType: 'application/json',
    });
    console.log(
      `Grouped preview ${count}: ${Math.round(result.elapsed)} ms including queued reconciliation`,
    );
  });
}
