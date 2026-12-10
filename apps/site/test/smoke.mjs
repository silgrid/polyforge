// Playwright smoke for the built site: every page loads offline under the production CSP with no console errors,
// no failed or blocked requests and no request leaving the origin; light/dark; desktop/mobile without horizontal
// overflow; the copy button copies the install command. Uses the Playwright that client/ already installs.
// Network namespace only:
//   PLAYWRIGHT_BROWSERS_PATH=<…>/playwright unshare -n sh -c 'ip link set lo up && exec "$@"' netns node site/test/smoke.mjs
// SMOKE_SHOTS=DIR saves screenshots. Exit 0 when every check passes.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../build.mjs';
import { androidPayload, envelope, installerPayload, macPayload, makeKey } from './fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(here, '..', '..', 'client', 'package.json'))('playwright');

// The site block of the VM Caddyfile: SITE_CADDYFILE names it (the release kit's vm/files/Caddyfile.tmpl), else the
// comparison is skipped.
export const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const SITE = 'https://polyforge.silgrid.ai';
const luminance = rgb => {
  const [r, g, b] = rgb.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const DL = 'https://dl.polyforge.silgrid.ai';
const failures = [];
const check = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); } catch (error) { failures.push(name); console.log(`  FAIL ${name}\n       ${String(error.message).split('\n').join('\n       ')}`); }
};

const caddy = process.env.SITE_CADDYFILE;
check('CSP equals the Caddyfile site block', () => {
  if (!caddy) { console.log('       (SITE_CADDYFILE not set, skipped)'); return; }
  assert.ok(existsSync(caddy), `SITE_CADDYFILE ${caddy} does not exist`);
  const line = readFileSync(caddy, 'utf8').match(/Content-Security-Policy "([^"]+)"/)?.[1];
  assert.equal(line, CSP, caddy);
});

const work = mkdtempSync(join(tmpdir(), 'pf-site-smoke-'));
const key = makeKey();
// The production shape from dev.28 on (owner 12-03): the mac envelope names the DMG beside the zip.
// The rc channel is the primary one; dev has its own release, release has none yet.
const mac = macPayload({ channel: 'rc', dmg: { file: 'Polyforge-0.3.0-dev.25-arm64.dmg', size: 320355699, sha256: 'd3'.repeat(32) } });
const out = join(work, 'out');
const result = build({ channels: {
  rc: { envelopeText: envelope(key, mac), androidEnvelopeText: envelope(key, androidPayload({ channel: 'rc', minHost: '0.3.0-dev.26' })),
    installerEnvelopeText: envelope(key, installerPayload()) },
  dev: { envelopeText: envelope(key, macPayload({ version: '0.3.0-rc.5.dev.1', file: 'Polyforge-0.3.0-rc.5.dev.1-arm64.zip' })),
    installerEnvelopeText: envelope(key, installerPayload({ channel: 'dev', version: '0.3.0-rc.5.dev.1' })) },
}, publicKeyPem: key.publicPem, out, dl: DL, site: SITE });

const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.sh': 'text/plain; charset=utf-8' };
let hashes = '';
const server = createServer((req, res) => {
  const headers = { 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
  let path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (path.endsWith('/')) path += 'index.html';
  const file = join(out, path);
  if (path === '/dev-channel-hashes') {
    res.writeHead(200, { ...headers, 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' }).end(hashes);
    return;
  }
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
        // Light or dark background and text with enough contrast (WCAG relative luminance).
        const colours = await page.evaluate(() => [getComputedStyle(document.body).backgroundColor, getComputedStyle(document.body).color]);
        check(`${label}: ${scheme} theme applied, body text contrast ≥ 7`, () => {
          const [bg, fg] = colours.map(luminance);
          assert.ok(scheme === 'dark' ? bg < 0.05 : bg > 0.8, `background ${colours[0]}`);
          assert.ok((Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05) >= 7, `contrast ${colours}`);
        });
        // Owner 12-03: GitHub icon link at the right end of the header on every page, phone included (icon only, theme colour).
        const gh = await page.evaluate(() => {
          const a = document.querySelector('header.bar a.gh');
          if (!a) return null;
          const r = a.getBoundingClientRect(), bar = document.querySelector('header.bar').getBoundingClientRect();
          const svg = a.querySelector('svg'), s = svg.getBoundingClientRect();
          const others = [...document.querySelectorAll('header.bar nav a')].filter(e => e !== a && e.checkVisibility()).map(e => e.getBoundingClientRect().right);
          return { href: a.getAttribute('href'), target: a.target, rel: a.rel, label: a.getAttribute('aria-label'), text: a.textContent.trim(),
            visible: a.checkVisibility() && r.width > 0, fill: getComputedStyle(svg.querySelector('path')).fill, color: getComputedStyle(a).color,
            size: [Math.round(s.width), Math.round(s.height)], centred: Math.abs((r.top + r.bottom) / 2 - (bar.top + bar.bottom) / 2) <= 2,
            rightmost: others.every(x => x <= r.left + 1), inside: r.right <= innerWidth };
        });
        check(`${label}: GitHub source link at the right of the header, new tab, noopener, labelled, currentColor`, () => {
          assert.ok(gh, 'header a.gh missing');
          assert.equal(gh.href, 'https://github.com/silgrid/polyforge');
          assert.equal(gh.target, '_blank');
          assert.equal(gh.rel, 'noopener noreferrer');
          assert.equal(gh.label, 'GitHub 上的 Polyforge 源码');
          assert.equal(gh.text, '', 'icon only');
          assert.ok(gh.visible && gh.inside && gh.rightmost && gh.centred, JSON.stringify(gh));
          assert.deepEqual(gh.size, [20, 20]);
          assert.equal(gh.fill, gh.color, 'fill follows currentColor');
        });
        if (path === '/') {
          const text = await page.textContent('body');
          const href = await page.getAttribute('a[download]', 'href');
          const zipLinks = await page.$$eval(`#mac a[download][href="${DL}/channels/rc/mac/latest"]`, links => links.map(a => a.textContent));
          check(`${label}: version, size, sha256 and download link (DMG first, zip beside it) from the envelope`, () => {
            assert.equal(href, `${DL}/channels/rc/mac/latest.dmg`);
            assert.deepEqual(zipLinks, ['zip 包']);
            assert.ok(text.includes(mac.version) && text.includes(mac.dmg.file) && text.includes(mac.dmg.sha256) && text.includes(mac.sha256) && text.includes((mac.dmg.size / 1e6).toFixed(1)));
          });
          const apk = androidPayload();
          const apkHref = await page.getAttribute('a[download][href*="/android/"]', 'href');
          check(`${label}: release says not released yet; rc lists the Android APK`, () => {
            assert.ok(text.includes('正式版尚未发布，可先使用预览版'));
            assert.equal(apkHref, `${DL}/channels/rc/android/latest`);
            assert.ok(text.includes(apk.file) && text.includes(apk.sha256) && text.includes(apk.versionName));
          });
          const hero = await page.evaluate(() => {
            const r = document.querySelector('a[download]').getBoundingClientRect();
            const h1 = document.querySelectorAll('h1').length;
            return { inView: r.top >= 0 && r.bottom <= innerHeight, text: document.querySelector('a[download]').textContent.trim(), h1 };
          });
          check(`${label}: hero 「下载 Mac 版」 is the first download link, inside the first screen; one h1`, () => {
            assert.equal(hero.text, '下载 Mac 版');
            assert.ok(hero.inView, 'not in the first viewport');
            assert.equal(hero.h1, 1);
          });
          const diagram = await page.evaluate(() => [...document.querySelectorAll('svg.wf')].map(e => getComputedStyle(e).display));
          check(`${label}: workflow diagram shows the ${device === 'mobile' ? 'tall' : 'wide'} variant only`, () => {
            assert.deepEqual(diagram, device === 'mobile' ? ['none', 'block'] : ['block', 'none']);
          });
          const visible = () => page.evaluate(() => ['release', 'rc', 'dev'].map(id => getComputedStyle(document.getElementById(id)).display !== 'none'));
          const before = await visible();
          const devHidden = await page.locator('label.ch-tab:has(#ch-dev)').isHidden();
          await page.click('label.ch-tab:has(#ch-release)');
          const afterRelease = await visible();
          await page.keyboard.press('ArrowRight');
          const afterKey = await visible();
          await page.evaluate(() => document.getElementById('ch-dev').checked = true);
          const afterDev = await visible();
          const devLinks = await page.$$eval('#dev a[download]', links => links.map(a => a.getAttribute('href')));
          await page.click('label.ch-tab:has(#ch-rc)');
          check(`${label}: channel switch defaults to rc; hidden dev is not displayed even if selected programmatically`, () => {
            assert.deepEqual(before, [false, true, false]);
            assert.equal(devHidden, true, 'dev must be hidden without a key');
            assert.deepEqual(afterRelease, [true, false, false]);
            assert.deepEqual(afterKey, [false, true, false]);
            assert.deepEqual(afterDev, [false, false, false]);
            assert.deepEqual(devLinks, [`${DL}/channels/dev/mac/latest`]);
          });
          // Owner 12-03 (SITE5): client downloads only — five cards; Windows and Linux desktop are muted 「即将推出」 cards
          // without any link or button; remote hosts get one hint line under the grid.
          const clients = await page.evaluate(() => {
            const cards = [...document.querySelectorAll('#rc .platforms > article.platform')];
            return { ids: cards.map(c => c.id), soon: cards.filter(c => c.classList.contains('platform-soon')).map(c => {
              const h = c.querySelector('h4'), tag = h.querySelector('.soon'), r = c.getBoundingClientRect();
              return { id: c.id, heading: h.textContent.replace(/\s+/g, ' ').trim(), tagVisible: !!tag && tag.checkVisibility(), interactive: c.querySelectorAll('a, button, details, input').length,
                dashed: getComputedStyle(c).borderTopStyle, headColour: getComputedStyle(h).color, height: Math.round(r.height) };
            }), fg: getComputedStyle(document.body).color,
            hint: [...document.querySelectorAll('#rc .hosts-note')].map(e => e.checkVisibility() && e.textContent),
            hostSteps: /新建 Docker 主机|添加远程主机/.test(document.getElementById('download').textContent),
            linux: [...document.querySelectorAll('#rc .host-cmd code')].map(e => e.checkVisibility() && e.textContent) };
          });
          check(`${label}: five client cards; Windows/Linux muted 「即将推出」 with no link or button; one remote-host hint and one Linux host command`, () => {
            assert.deepEqual(clients.ids, ['mac', 'windows', 'linux', 'android', 'iphone']);
            assert.deepEqual(clients.soon.map(s => [s.id, s.heading]), [['windows', 'Windows 即将推出'], ['linux', 'Linux 即将推出']]);
            for (const s of clients.soon) {
              assert.ok(s.tagVisible && s.interactive === 0 && s.dashed === 'dashed' && s.headColour !== clients.fg && s.height < 140, JSON.stringify(s));
            }
            assert.deepEqual(clients.hint, ['Linux 服务器可在应用里用向导添加为远程主机。']);
            assert.equal(clients.hostSteps, false);
            assert.deepEqual(clients.linux, [`curl -fsSL ${SITE}/install-linux-rc.sh | sudo bash -s -- --scheme https --host HOST --port 443 ` +
              '--data-dir /srv/polyforge/data --workspace-dir /srv/polyforge/workspace']);
          });
          // Owner 12-05: 「三种用法」 — three mode cards shown whole (no clipped text), side by side on desktop, stacked on a
          // phone; every 「怎么开始」 page link lands on an element of the page.
          const modes = await page.evaluate(() => [...document.querySelectorAll('#modes .mode')].map(c => {
            const r = c.getBoundingClientRect();
            return { title: c.querySelector('h3').textContent, left: Math.round(r.left), top: Math.round(r.top), inside: r.left >= 0 && r.right <= innerWidth,
              clipped: [...c.querySelectorAll('h3, p, a')].filter(e => e.scrollWidth > e.clientWidth + 1 || !e.checkVisibility()).map(e => e.textContent),
              targets: [...c.querySelectorAll('a[href^="#"]')].map(a => !!document.getElementById(a.getAttribute('href').slice(1))) };
          }));
          check(`${label}: three mode cards, whole, ${device === 'mobile' ? '1 column' : '3 in a row'}; 怎么开始 page links resolve`, () => {
            assert.deepEqual(modes.map(m => m.title), ['单人使用', '团队协作', '云端智能体军团']);
            for (const m of modes) assert.ok(m.inside && m.clipped.length === 0 && m.targets.every(Boolean), JSON.stringify(m));
            const cols = new Set(modes.map(m => m.left)).size, rows = new Set(modes.map(m => m.top)).size;
            assert.deepEqual([cols, rows], device === 'mobile' ? [1, 3] : [3, 1]);
          });
          // SITE6 (owner 12-03): six feature cards, 「工作流」 first; icon left of the title on one row, centred; 3×2 grid on desktop.
          const feats = await page.evaluate(() => [...document.querySelectorAll('#features .feature')].map(c => {
            const i = c.querySelector('.f-icon').getBoundingClientRect(), h = c.querySelector('h3').getBoundingClientRect(), r = c.getBoundingClientRect();
            return { title: c.querySelector('h3').textContent, left: Math.round(r.left), top: Math.round(r.top), iconLeftOfTitle: i.right <= h.left,
              centred: Math.abs((i.top + i.bottom) / 2 - (h.top + h.bottom) / 2) <= 2, descLines: Math.round(c.querySelector('p').getBoundingClientRect().height / parseFloat(getComputedStyle(c.querySelector('p')).lineHeight)) };
          }));
          check(`${label}: six feature cards, 工作流 first, icon and title side by side, ${device === 'mobile' ? '1 column' : '3×2 grid'}`, () => {
            assert.equal(feats.length, 6);
            assert.equal(feats[0].title, '工作流');
            for (const f of feats) assert.ok(f.iconLeftOfTitle && f.centred, JSON.stringify(f));
            const cols = new Set(feats.map(f => f.left)).size, rows = new Set(feats.map(f => f.top)).size;
            assert.deepEqual([cols, rows], device === 'mobile' ? [1, 6] : [3, 2]);
            if (device === 'desktop') for (const f of feats) assert.ok(f.descLines <= 2, `${f.title}: ${f.descLines} lines`);
          });
          const ip = await page.evaluate(() => ({ steps: [...document.querySelectorAll('#iphone .steps li')].map(e => e.textContent), note: document.querySelector('#iphone .note')?.textContent,
            host: [...document.querySelectorAll('#android .facts dt')].find(e => e.textContent === '主机')?.nextElementSibling.textContent }));
          check(`${label}: iPhone browser-pairing steps + one fallback line; Android host line from minHost`, () => {
            assert.equal(ip.steps.length, 5);
            assert.ok(ip.steps[3].includes('「登录此浏览器」') && ip.steps[4].includes('「添加到主屏幕」'));
            assert.equal(ip.note, '主机低于 0.3.0-dev.27：扫网址码并输入主机密钥');
            assert.equal(ip.host, '需 0.3.0-dev.26 或更新');
          });
          // Secondary download facts live in native <details>「详细信息」: closed by default, opened from the keyboard.
          const shaShown = () => page.evaluate(sha => [...document.querySelectorAll('code')].some(e => e.textContent === sha && e.checkVisibility()), mac.sha256);
          const summaries = await page.evaluate(() => [...document.querySelectorAll('#rc details.more > summary')].map(e => e.textContent));
          const shaBefore = await shaShown();
          await page.focus('#mac details.more > summary');
          await page.keyboard.press('Enter');
          const shaAfter = await shaShown();
          const open = await page.evaluate(() => document.querySelector('#mac details.more').open);
          await page.keyboard.press('Space');
          const closed = await page.evaluate(() => !document.querySelector('#mac details.more').open);
          check(`${label}: Mac, Android 「详细信息」 details, closed by default; Enter opens (sha256 visible), Space closes`, () => {
            assert.deepEqual(summaries, ['详细信息', '详细信息']);
            assert.equal(shaBefore, false);
            assert.ok(open && shaAfter, 'Enter on the summary opens it and shows the sha256');
            assert.ok(closed, 'Space closes it again');
          });
          // SITE4: with every 「详细信息」 open, the steps and key/value lists fit the width, and the sha256 copy button copies it.
          await page.evaluate(() => { for (const d of document.querySelectorAll('details')) d.open = true; });
          const openOverflow = await page.evaluate(() => ({ page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            cells: [...document.querySelectorAll('.facts dd, .steps li')].filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.textContent.slice(0, 40)) }));
          await page.click('button[data-copy="sha-android"]');
          const shaCopied = await page.evaluate(() => navigator.clipboard.readText());
          await page.evaluate(() => { for (const d of document.querySelectorAll('details')) d.open = false; });
          check(`${label}: details open: no overflow in steps or key/value lists; sha256 copy button copies the APK sha256`, () => {
            assert.ok(openOverflow.page <= 0, `page overflow ${openOverflow.page}px`);
            assert.deepEqual(openOverflow.cells, []);
            assert.equal(shaCopied, apk.sha256);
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
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    const keyText = 'fixture-only-not-a-real-key';
    const digest = createHash('sha256').update(keyText, 'utf8').digest('hex');
    const listRequests = [];
    page.on('request', req => { if (req.url().includes('/dev-channel-hashes')) listRequests.push(req.url()); });
    await page.goto(`${origin}/#key=${encodeURIComponent(keyText)}`);
    const dev = page.locator('label.ch-tab:has(#ch-dev)');
    const missing = await dev.isHidden();
    check('empty list hides dev', () => assert.ok(missing));
    hashes = `${digest}\n`;
    await page.reload();
    await dev.waitFor({ state: 'visible' });
    check('matching SHA256 shows dev; fragment is never sent', () => {
      assert.equal(listRequests.length >= 2, true);
      assert.ok(listRequests.every(url => !url.includes(keyText) && !url.includes('#')));
    });
    await page.click('label.ch-tab:has(#ch-dev)');
    const devEntry = await page.evaluate(() => ({
      links: [...document.querySelectorAll('#dev a[download]')].filter(a => a.checkVisibility()).map(a => a.getAttribute('href')),
      linux: [...document.querySelectorAll('#dev .host-cmd code')].filter(e => e.checkVisibility()).map(e => e.textContent) }));
    check('the 开发版 entry: the dev channel\'s Mac app and the Linux host command with --dev', () => {
      assert.deepEqual(devEntry.links, [`${DL}/channels/dev/mac/latest`]);
      assert.deepEqual(devEntry.linux, [`curl -fsSL ${SITE}/install-linux-dev.sh | sudo bash -s -- --dev --scheme https --host HOST --port 443 ` +
        '--data-dir /srv/polyforge/data --workspace-dir /srv/polyforge/workspace']);
    });
    hashes = 'bad-format';
    await page.reload();
    const malformed = await dev.isHidden();
    check('malformed list hides dev', () => assert.ok(malformed));
    hashes = `${digest}\n`;
    await page.evaluate(() => { location.hash = '#key=another'; });
    await page.waitForFunction(() => document.querySelector('[data-dev-channel]').hidden);
    const changed = await dev.isHidden();
    check('changed key hides dev immediately', () => assert.ok(changed));
    await context.close();
  }
  {
    const context = await browser.newContext({ viewport: { width: 820, height: 1000 } });
    const page = await context.newPage();
    await page.goto(`${origin}/`);
    const lefts = await page.evaluate(() => [...document.querySelectorAll('#features .feature')].map(c => Math.round(c.getBoundingClientRect().left)));
    check('tablet 820: feature cards in 2 columns (3 rows)', () => assert.equal(new Set(lefts).size, 2));
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
  rmSync(work, { recursive: true, force: true });
}
writeFileSync(1, `${failures.length ? `FAILED ${failures.length}` : 'all smoke checks passed'}\n`);
process.exit(failures.length ? 1 : 0);
