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
export default defineConfig({
  testDir: './test',
  testMatch: '**/*.spec.ts',
  workers: 1,
  use: { baseURL: `http://127.0.0.1:${port}`, browserName: 'chromium', viewport: { width: 1100, height: 740 } },
  projects: [{ name: 'desktop', testIgnore: phoneSpecs }, phone(360), phone(390), phone(412)],
  webServer: {
    command: 'node test/serve-fixture.mjs',
    env: { CLIENT_FIXTURE_PORT: String(port), CLIENT_FIXTURE_ASSETS: `.cache/browser-fixture-${port}` },
    url: `http://127.0.0.1:${port}`,
  },
});
