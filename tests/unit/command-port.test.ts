import { expect, it } from 'vitest';
import { serveCommand } from '../../src/platform/command-port';
import type { Command } from '../../src/core/model';

it('returns the full response in acknowledged parts without splitting a Unicode character', async () => {
  const parts: string[] = [];
  let done = false;
  let receive!: (message: Command | 'next') => Promise<void>;
  const port = {
    onDisconnect: { addListener: () => {} },
    onMessage: {
      addListener: (handler: typeof receive) => {
        receive = handler;
      },
    },
    postMessage: ({ text, done: finished }: { text: string; done: boolean }) => {
      // Model Chrome passing a JS string through a UTF-8 encoding boundary.
      parts.push(new TextDecoder().decode(new TextEncoder().encode(text)));
      done = finished;
    },
  };
  const prefix = '{"ok":true,"data":"';
  const data = 'x'.repeat(1024 * 1024 - prefix.length - 1) + '🌙';
  serveCommand(port as unknown as chrome.runtime.Port, async () => ({ ok: true, data }));
  await receive({ type: 'export' });
  expect(done).toBe(false);
  expect(parts).toHaveLength(1);
  await receive('next');
  expect(done).toBe(true);
  expect(JSON.parse(parts.join('')).data === data).toBe(true);
});
