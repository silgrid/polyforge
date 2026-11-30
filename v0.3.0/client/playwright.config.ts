import { defineConfig } from '@playwright/test';

const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866);
export default defineConfig({
  testDir: './test',
  testMatch: '**/*.spec.ts',
  workers: 1,
  use: { baseURL: `http://127.0.0.1:${port}`, browserName: 'chromium', viewport: { width: 1100, height: 740 } },
  webServer: {
    command: 'node test/serve-fixture.mjs',
    env: { CLIENT_FIXTURE_PORT: String(port), CLIENT_FIXTURE_ASSETS: `.cache/browser-fixture-${port}` },
    url: `http://127.0.0.1:${port}`,
  },
});
