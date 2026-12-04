// An old host's migration entry in a real page (lib/smoke/legacy-image-check.mjs). Replaces banner-check.mjs (12-03, lane
// BANNER: dev.26 shipped a migration banner that never showed, its read asked /api/host/update?for=channel and every host
// route refuses a query string). From dev.27 the migration entry is the image layer of the two-layer update (lane IMGUPD):
// Settings → 常规 → 主机 →「镜像版本」 shows 「旧版镜像（<seed version>）」 and its 「检查更新」 says 「有新镜像可用」 — updating a
// dev.22–25 image is the migration. smoke.py runs it last, on the release under test as a dev.22–25 Linux host runs it
// after taking it from /bundle/dev2: the image's own channel.json (old format, the old server), no PF_STATION_LAUNCHER, the
// Linux installer's host directories. Signs in through the page's own login route, opens /app/, then Settings → 主机;
// needs the row's text, the check's 「有新镜像可用」 (whether or not the host reaches the new channel), every
// /api/host/image* read answered 200 without a query string, and no page error.
// Feature checks are IMGUPD's (client/src/renderer/settings/SettingsHostImage.tsx): update them here when the row changes;
// delete this file and its smoke.py phase with the legacy images (the old server's retirement, host-image.ts migrationChannel).
// Usage: SMOKE_CLIENT_DIR=<client dir with node_modules> node legacy-image-check.mjs <origin> <screenshot dir> <seed version>
//        < password. Last stdout line: JSON {legacy, shown, reads}.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

assert.ok(process.env.PLAYWRIGHT_BROWSERS_PATH, 'PLAYWRIGHT_BROWSERS_PATH (lib/common.sh exports the kit deps/ copy) is required');
assert.ok(process.env.SMOKE_CLIENT_DIR, 'SMOKE_CLIENT_DIR (the client directory with node_modules) is required');
const require = createRequire(join(process.env.SMOKE_CLIENT_DIR, 'package.json'));
const { chromium } = require('playwright');
const [origin, shots, seed] = process.argv.slice(2);
assert.ok(origin && shots && seed, 'usage: legacy-image-check.mjs <origin> <screenshot dir> <seed version> < password');
const password = readFileSync(0, 'utf8').trim();
// The release's own client helpers (client/test; its README「失败证据」「页面启动标记」): the page's boot marker, and on a
// failure <screenshot dir>/evidence/legacy-image-check/ with failure.txt, log.txt (console, page errors), a screenshot per open page.
const clientHelper = file => import(pathToFileURL(join(process.env.SMOKE_CLIENT_DIR, 'test', file)).href);
const { expectBooted } = await clientHelper('boot-marker.mjs');
const { smokeEvidence } = await clientHelper('smoke-evidence.mjs');
const evidence = smokeEvidence('legacy-image-check', { root: shots });

const browser = await chromium.launch();
const reads = [];
const errors = [];
let page;
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = evidence.watchPage(await context.newPage(), 'host');
  page.on('pageerror', error => errors.push(String(error).slice(0, 300)));
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.pathname.startsWith('/api/host/image')) reads.push(`${response.request().method()} ${url.pathname}${url.search} ${response.status()}`);
  });
  const login = await context.request.post(`${origin}/api/web-auth`, { headers: { origin }, data: { password } });
  assert.equal(login.status(), 200, `login ${login.status()}`);
  await page.goto(`${origin}/app/`);
  await expectBooted(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('navigation', { name: '常规分类' }).getByRole('button', { name: '主机', exact: true }).click();
  const row = settings.locator('#pf-settings-host-image');
  const wanted = `旧版镜像（${seed}）`;
  try {
    await row.locator('code').filter({ hasText: wanted }).waitFor({ state: 'visible', timeout: 30_000 });
  } catch {
    assert.fail(`no 「${wanted}」 under 镜像版本 after 30 s (shown: ${JSON.stringify(await row.innerText().catch(() => ''))}); ` +
      `the page's /api/host/image reads: ${JSON.stringify(reads)}; page errors: ${JSON.stringify(errors)}`);
  }
  await row.getByRole('button', { name: '检查更新', exact: true }).click();
  const group = settings.getByRole('group', { name: '镜像版本' });
  const available = group.locator('.pf-settings-host-image-available');
  try {
    await available.waitFor({ state: 'visible', timeout: 60_000 });
  } catch {
    assert.fail(`no 「有新镜像可用」 after the check (shown: ${JSON.stringify(await group.innerText().catch(() => ''))}); reads ${JSON.stringify(reads)}`);
  }
  const shown = (await available.innerText()).trim();
  assert.match(shown, /^有新镜像可用/, 'the check\'s verdict');
  await group.getByText('更新镜像即迁移到新的更新频道', { exact: false }).waitFor();
  assert.ok(reads.length >= 2 && reads.every(line => /^GET \/api\/host\/image(?:\/check)? 200$/.test(line)), `reads ${JSON.stringify(reads)}`);
  assert.deepEqual(errors, [], 'page errors');
  await page.screenshot({ path: join(shots, 'legacy-image.png') });
  console.log(`PASS legacy image shown as 「${wanted}」 with 「${shown}」; /api/host/image reads ${JSON.stringify(reads)}`);
  console.log(JSON.stringify({ legacy: true, shown: wanted, verdict: shown, reads }));
} catch (error) {
  if (page) await page.screenshot({ path: join(shots, 'legacy-image-failed.png') }).catch(() => {});
  await evidence.fail(error);
  throw error;
} finally {
  await browser.close();
}
