import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { defineConfig } from '@playwright/test';

const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866);
// The phone specs (the Android app's shell, plan-android §8 S3) run once per phone width, touch on, as a Pixel-class
// Chrome; every other spec runs once in the desktop project.
const phoneSpecs = '**/mobile-*.spec.ts';
const phoneAgent = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';
const phone = (width: number) => ({
  name: `phone-${width}`, testMatch: phoneSpecs,
  use: { viewport: { width, height: 800 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: phoneAgent },
});
// A failed test keeps its evidence in its output directory (README「失败证据」; --output picks the root, test-results/ by
// default): trace.zip, test-failed-*.png, video.webm, error-context.md, and from the reporter console.log (the browser's
// console and page errors) and fixture-server.log (this run's requests while it ran); failure-index.json lists them all.
// Playwright keeps none of it for a passing test. The env variable also reaches the reporter when --reporter replaces the
// list here (--reporter=line,./test/failure-evidence-reporter.mjs).
const fixtureLog = resolve(`.cache/browser-fixture-${port}.log`);
process.env.CLIENT_FIXTURE_LOG = fixtureLog;
// The web server's build of the renderer (test/serve-fixture.mjs), done once before any spec runs; a spec that serves the
// page from a server of its own (a TLS origin, its own routes) serves these files too (test/fixture.mjs fixtureAssets)
// instead of building the renderer again in its beforeAll — a build of 15–25 s that crowded the hook's 30 s under load.
const fixtureAssets = resolve(`.cache/browser-fixture-${port}`);
process.env.CLIENT_FIXTURE_ASSETS = fixtureAssets;
// The host service that specs and their servers import (../workstation/service) runs the @polyforge/* packages from
// source, through their "source" export condition (packages/*/src), as `npm run test:unit` does with --conditions=source;
// a checkout builds no dist/. The runner is already running when it reads this file, so a resolve hook adds the
// condition to its own module resolution (it loads the specs to list them); everything it starts gets the flag through
// NODE_OPTIONS: the workers, the fixture server and the host servers specs spawn (conn-host-server.mjs). That scope is
// Playwright's own process tree. The real host service is started without the flag (F3), so a real Pi it spawns never
// inherits a --conditions flag; under Playwright the Pi and Claude Code are fakes, which may inherit it.
const sourceCondition = '--conditions=source';
registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier, context.conditions.includes('source') ? context : { ...context, conditions: [...context.conditions, 'source'] }),
});
const nodeOptions = (process.env.NODE_OPTIONS ?? '').split(/\s+/).filter(Boolean);
if (!nodeOptions.includes(sourceCondition)) process.env.NODE_OPTIONS = [...nodeOptions, sourceCondition].join(' ');
export default defineConfig({
  testDir: './test',
  testMatch: '**/*.spec.ts',
  workers: 1,
  reporter: [[process.env.CI ? 'dot' : 'list'], ['./test/failure-evidence-reporter.mjs']],
  use: {
    baseURL: `http://127.0.0.1:${port}`, browserName: 'chromium', viewport: { width: 1100, height: 740 },
    trace: 'retain-on-failure', screenshot: 'only-on-failure', video: 'retain-on-failure',
  },
  projects: [{ name: 'desktop', testIgnore: phoneSpecs }, phone(360), phone(390), phone(412)],
  webServer: {
    command: 'node test/serve-fixture.mjs',
    env: { CLIENT_FIXTURE_PORT: String(port), CLIENT_FIXTURE_ASSETS: fixtureAssets, CLIENT_FIXTURE_LOG: fixtureLog },
    url: `http://127.0.0.1:${port}`,
  },
});
