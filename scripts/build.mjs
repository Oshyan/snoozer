import { build } from 'esbuild';
import { readFile, mkdir, cp, writeFile, rm } from 'node:fs/promises';
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });
await cp('public', 'dist', { recursive: true });
await cp('LICENSE', 'dist/LICENSE');
await build({
  entryPoints: {
    background: 'src/background.ts',
    app: 'src/ui/app.ts',
    marker: 'src/ui/marker.ts',
    offscreen: 'src/ui/offscreen.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome150',
  outdir: 'dist',
  alias: { '@js-temporal/polyfill': './src/platform/native-temporal.ts' },
  minify: true,
  sourcemap: false,
  metafile: true,
}).then((r) =>
  mkdir('work', { recursive: true }).then(() =>
    writeFile('work/build-meta.json', JSON.stringify(r.metafile)),
  ),
);
await writeFile(
  'dist/manifest.json',
  JSON.stringify(
    {
      manifest_version: 3,
      name: 'Snoozer',
      version: pkg.version,
      description: pkg.description,
      minimum_chrome_version: '150',
      permissions: [
        'storage',
        'tabs',
        'webNavigation',
        'alarms',
        'notifications',
        'contextMenus',
        'tabGroups',
        'offscreen',
      ],
      background: { service_worker: 'background.js', type: 'module' },
      action: {
        default_popup: 'popup.html',
        default_icon: { 16: 'icons/16.png', 32: 'icons/32.png', 128: 'icons/128.png' },
      },
      options_page: 'dashboard.html',
      icons: { 16: 'icons/16.png', 32: 'icons/32.png', 128: 'icons/128.png' },
      commands: {
        _execute_action: {
          suggested_key: { default: 'Alt+Shift+S' },
          description: 'Snooze current tab or window',
        },
        'snooze-tab-tomorrow': { description: 'Snooze current tab until tomorrow' },
        'snooze-window-tomorrow': { description: 'Snooze current window until tomorrow' },
        'repeat-last': { description: 'Repeat the last snooze schedule for this tab' },
        'open-dashboard': {
          suggested_key: { default: 'Alt+Shift+D' },
          description: 'Open snoozes',
        },
      },
      content_security_policy: {
        extension_pages: "script-src 'self'; object-src 'none'; base-uri 'none'",
      },
      incognito: 'not_allowed',
    },
    null,
    2,
  ),
);
console.log(`Built Snoozer ${pkg.version}`);
