// The 「数据迁移」 page against a real host (../browser.sh runs it inside a network/mount/pid namespace): host.mjs starts
// the station from this tree's source serving the built page, a Pi on the model stand-in and this machine's sshd as
// the machine the host runs on; panel.spec.ts walks the five steps in Chromium.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: 'panel.spec.ts',
  workers: 1,
  timeout: 240_000,
  globalSetup: './host.mjs',
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:30141', browserName: 'chromium', viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure', screenshot: 'only-on-failure',
  },
});
