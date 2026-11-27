import { afterEach, expect, it, vi } from 'vitest';
import {
  closeSourceTab,
  navigateStagedTab,
  openPageTab,
  openPageWindow,
} from '../../src/platform/page-access';

afterEach(() => vi.unstubAllGlobals());

it('every browser operation on a local page checks current permission before its effect', async () => {
  const local = 'file:///example.html';
  const marker = 'about:blank#example';
  const permission = vi.fn().mockResolvedValue(false);
  const source = { id: 1, windowId: 2, url: local, incognito: false, status: 'complete' };
  const tabs = {
    get: vi.fn(async () => source),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
  };
  const windows = { create: vi.fn() };
  vi.stubGlobal('chrome', { extension: { isAllowedFileSchemeAccess: permission }, tabs, windows });
  const operations = [
    () => openPageTab({ url: local }),
    () => openPageWindow({ url: local }),
    () => closeSourceTab(1, 2, local),
    () => navigateStagedTab(1, 2, marker, local),
  ];
  for (const operate of operations)
    await expect(operate()).rejects.toThrow('Allow access to file URLs');
  expect(
    [tabs.create, windows.create, tabs.remove, tabs.update].map((f) => f.mock.calls.length),
  ).toEqual([0, 0, 0, 0]);
  permission.mockResolvedValue(true);
  await expect(openPageTab({ url: 'file://example.com/reading' })).rejects.toThrow(
    'on this device',
  );
  await openPageTab({ url: local });
  await openPageWindow({ url: local });
  await closeSourceTab(1, 2, local);
  source.url = marker;
  await navigateStagedTab(1, 2, marker, local);
  expect(
    [tabs.create, windows.create, tabs.remove, tabs.update].map((f) => f.mock.calls.length),
  ).toEqual([1, 1, 1, 1]);
  permission.mockRejectedValue(new Error('Permission unavailable'));
  await expect(openPageTab({ url: local })).rejects.toThrow('Permission unavailable');
  await openPageTab({ url: 'https://example.com/reading' });
  expect(tabs.create).toHaveBeenCalledTimes(2);
});
