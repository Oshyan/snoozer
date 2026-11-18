# Snoozer

A local-first Chrome extension for snoozing tabs, selected tabs and ordered windows, with recurring schedules and explicit recovery. Active development; see [the architecture and implementation plan](docs/ARCHITECTURE.md). No real browsing profile is used by automated tests.

## Development

Use current Node LTS. Run `npm ci`, `npm run check`, `npx playwright install chromium`, then `npm run test:browser`. Load `dist/` as an unpacked extension in a disposable Chrome profile. The manifest version is generated from package.json. Increment it before building changed code.

No account, external scheduler, analytics or remote fonts are required. Existing snooze extensions are behavioral references only; no source reuse has been approved.
