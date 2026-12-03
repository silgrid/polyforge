// Playwright smoke for the built site: every page loads offline under the production CSP with no console errors,
// no failed or blocked requests and no request leaving the origin; light/dark; desktop/mobile without horizontal
// overflow; the copy button copies the install command. Uses the Playwright that client/ already installs.
// Network namespace only:
//   PLAYWRIGHT_BROWSERS_PATH=<…>/playwright unshare -n sh -c 'ip link set lo up && exec "$@"' netns node site/test/smoke.mjs
// SMOKE_SHOTS=DIR saves screenshots. Exit 0 when every check passes.
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../build.mjs';
import { androidPayload, envelope, macPayload, makeKey } from './fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(here, '..', '..', 'client', 'package.json'))('playwright');

// The site block of the VM Caddyfile (lane A moves it from K/files to R/vm/files).
export const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const caddyfiles = [
  '/root/code/aicoding/osp-ws/scratch/tasks/286-bundle-dev-channel/release/vm/files/Caddyfile.tmpl',
  '/root/code/aicoding/osp-ws/scratch/tasks/286-dist-vm/vm/files/Caddyfile.tmpl',
];

const SITE = 'https://polyforge.silgrid.ai';
const DL = 'https://dl.polyforge.silgrid.ai';
const failures = [];
const check = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); } catch (error) { failures.push(name); console.log(`  FAIL ${name}\n       ${String(error.message).split('\n').join('\n       ')}`); }
};

const caddy = caddyfiles.find(existsSync);
check('CSP equals the Caddyfile site block', () => {
  if (!caddy) { console.log('       (no Caddyfile found, skipped)'); return; }
  const line = readFileSync(caddy, 'utf8').match(/Content-Security-Policy "([^"]+)"/)?.[1];
  assert.equal(line, CSP, caddy);
});

const work = mkdtempSync(join(tmpdir(), 'pf-site-smoke-'));
const out = join(work, 'out');
const key = makeKey();
const mac = macPayload();
const result = build({ envelopeText: envelope(key, mac), androidEnvelopeText: envelope(key, androidPayload()), publicKeyPem: key.publicPem, out, dl: DL, site: SITE });

const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.sh': 'text/plain; charset=utf-8' };
const server = createServer((req, res) => {
  const headers = { 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
  let path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (path.endsWith('/')) path += 'index.html';
  const file = join(out, path);
  if (!file.startsWith(out) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { ...headers, 'content-type': types['.html'] }).end(readFileSync(join(out, '404.html')));
    return;
  }
  res.writeHead(200, { ...headers, 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const shots = process.env.SMOKE_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const browser = await chromium.launch();
try {
  for (const scheme of ['light', 'dark']) {
    for (const [device, viewport] of [['desktop', { width: 1100, height: 740 }], ['mobile', { width: 375, height: 760 }]]) {
      const context = await browser.newContext({ viewport, colorScheme: scheme, isMobile: device === 'mobile', hasTouch: device === 'mobile' });
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
      await context.addInitScript(() => {
        window.__csp = [];
        document.addEventListener('securitypolicyviolation', e => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
      });
      for (const [path, expectStatus] of [['/', 200], ['/verify/', 200], ['/404.html', 200], ['/no/such/page', 404]]) {
        const page = await context.newPage();
        const problems = [];
        const requests = [];
        page.on('console', msg => {
          if (msg.type() !== 'error' && msg.type() !== 'warning') return;
          // The 404 page itself is reported as a failed main resource; that is the expected status.
          if (expectStatus === 404 && /status of 404/.test(msg.text())) return;
          problems.push(`console ${msg.type()}: ${msg.text()}`);
        });
        page.on('pageerror', error => problems.push(`pageerror: ${error.message}`));
        page.on('requestfailed', request => problems.push(`requestfailed: ${request.url()} ${request.failure()?.errorText}`));
        page.on('request', request => requests.push(request.url()));
        page.on('response', response => {
          if (response.status() >= 400 && !(expectStatus === 404 && response.url() === origin + path)) problems.push(`HTTP ${response.status()} ${response.url()}`);
        });
        const response = await page.goto(origin + path, { waitUntil: 'networkidle' });
        const label = `${scheme}/${device} ${path}`;
        check(`${label}: status ${expectStatus}, no console errors, no failed requests`, () => {
          assert.equal(response.status(), expectStatus);
          assert.deepEqual(problems, []);
        });
        const csp = await page.evaluate(() => window.__csp);
        check(`${label}: CSP report empty`, () => assert.deepEqual(csp, []));
        check(`${label}: requests stay on the origin`, () => assert.deepEqual(requests.filter(url => !url.startsWith(origin)), []));
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        check(`${label}: no horizontal overflow`, () => assert.ok(overflow <= 0, `overflow ${overflow}px`));
        const css = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
        check(`${label}: ${scheme} background applied`, () => assert.equal(css, scheme === 'dark' ? 'rgb(20, 20, 22)' : 'rgb(255, 255, 255)'));
        if (path === '/') {
          const text = await page.textContent('body');
          const href = await page.getAttribute('a[download]', 'href');
          check(`${label}: version, size, sha256 and download link from the envelope`, () => {
            assert.equal(href, `${DL}/channels/dev/mac/latest`);
            assert.ok(text.includes(mac.version) && text.includes(mac.file) && text.includes(mac.sha256) && text.includes((mac.size / 1e6).toFixed(1)));
          });
          const apk = androidPayload();
          const apkHref = await page.getAttribute('a[download][href*="/android/"]', 'href');
          check(`${label}: stable says not released yet; dev lists the Android APK`, () => {
            assert.ok(text.includes('正式版尚未发布，可先使用开发版'));
            assert.equal(apkHref, `${DL}/channels/dev/android/latest`);
            assert.ok(text.includes(apk.file) && text.includes(apk.sha256) && text.includes(apk.versionName));
          });
          await page.click('button[data-copy="install-cmd"]');
          const copied = await page.evaluate(() => navigator.clipboard.readText());
          const label2 = await page.textContent('button[data-copy="install-cmd"]');
          check(`${label}: copy button copies the install command`, () => {
            assert.equal(copied, `curl -fsSL ${SITE}/install-mac.sh | sh`);
            assert.equal(label2, '已复制');
          });
        }
        if (path === '/verify/') {
          const text = await page.textContent('body');
          check(`${label}: fingerprint, key id and install-mac.sh sha256 shown`, () => {
            assert.ok(text.includes(result.fingerprint.match(/.{1,4}/g).join(' ')), 'fingerprint');
            assert.ok(text.includes(result.keyId), 'key id');
            assert.ok(text.includes(result.installerSha), 'install-mac.sh sha256');
          });
        }
        if (shots) await page.screenshot({ path: join(shots, `${scheme}-${device}${path.replace(/\W+/g, '_')}.png`), fullPage: true });
        await page.close();
      }
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
  rmSync(work, { recursive: true, force: true });
}
writeFileSync(1, `${failures.length ? `FAILED ${failures.length}` : 'all smoke checks passed'}\n`);
process.exit(failures.length ? 1 : 0);
