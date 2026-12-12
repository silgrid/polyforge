// One scenario of the simulated mobile path (run.sh, by hand, as root): a phone-sized Chromium in the cli namespace opens a
// session on the host in the srv namespace through the NAT, the scenario impairs the path, and one JSON line says what
// the page went through: the connection bar's episodes, the event stream's opens, failed and slow requests, how soon it
// recovered, each message's round trip, and what the host received (duplicates, losses).
//   node drive.mjs <scenario> <base>      base: https://10.77.2.2:8443 (HTTP/2, as behind Caddy) or http://10.77.2.2:8080
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';

const [scenario, base] = process.argv.slice(2);
const net = (...args) => spawnSync('bash', [new URL('./net.sh', import.meta.url).pathname, ...args], { stdio: 'inherit' });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const t0 = Date.now();
const at = () => Date.now() - t0;
const marks = [];
const mark = what => marks.push({ t: at(), what });

const browser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36' });
const page = await context.newPage();
await page.addInitScript(() => {
  const log = window.__bar = [];
  let last = 'hidden';
  const words = /主机请求超时或已取消|主机无响应|无法连接主机|主机服务暂时连不上|主机已断开|请检查连接/;
  window.__alerts = new Set();
  new MutationObserver(() => {
    const bar = document.querySelector('.connection-bar');
    const phase = bar?.getAttribute('data-phase') ?? 'hidden';
    if (phase !== last) { log.push({ t: Date.now(), phase, sources: bar?.getAttribute('data-sources') ?? '', title: bar?.getAttribute('title') ?? '' }); last = phase; }
    for (const alert of document.querySelectorAll('[role="alert"]')) if (words.test(alert.textContent ?? '')) window.__alerts.add(alert.textContent.trim().slice(0, 80));
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-phase'] });
});
const streams = [];
const failed = [];
const slow = [];
page.on('request', request => {
  const path = new URL(request.url()).pathname;
  if (path === '/api/stream') streams.push(at());
  request.__start = Date.now();
});
page.on('requestfailed', request => failed.push({ t: at(), path: new URL(request.url()).pathname.replace(/[A-Za-z0-9_-]{16,}/g, ':id'), why: request.failure()?.errorText }));
page.on('requestfinished', request => {
  const ms = Date.now() - request.__start;
  if (ms > 5_000 && new URL(request.url()).pathname !== '/api/stream') slow.push({ t: at(), path: new URL(request.url()).pathname.replace(/[A-Za-z0-9_-]{16,}/g, ':id'), ms });
});

const control = async (path, data = {}) => (await page.request.post(`${base}/__conn/${path}`, { data, ignoreHTTPSErrors: true })).json();
const { id } = await control('session', { name: `场景 ${scenario}` });
await page.goto(`${base}/app/`);
await page.getByRole('button', { name: '设置主机', exact: true }).click();
await page.getByLabel('主机密码').fill('conn-fixture-secret');
await page.getByRole('button', { name: '连接', exact: true }).click();
// The phone layout keeps the session list in a drawer.
const row = page.getByRole('button', { name: new RegExp(`^场景 ${scenario}`) }).first();
if (!await row.isVisible().catch(() => false)) await page.getByRole('button', { name: /会话|菜单|打开侧栏/ }).first().click().catch(() => undefined);
await row.click({ timeout: 30_000 });
const composer = page.getByRole('textbox', { name: '消息', exact: true });
await composer.waitFor({ timeout: 30_000 });

const trips = [];
/** Sends `text`; resolves with ms until its reply shows (null after `cap`). */
async function trip(text, cap = 90_000) {
  const start = Date.now();
  try {
    await composer.fill(text, { timeout: 10_000 });
    await page.getByRole('button', { name: '发送', exact: true }).click({ timeout: 10_000 });
    await page.getByText(`回复：${text}`, { exact: true }).first().waitFor({ timeout: cap });
    trips.push({ t: at(), text, ms: Date.now() - start });
  } catch { trips.push({ t: at(), text, ms: null }); }
}
await trip('起点');
mark('ready');

let restoreAt;
const cdp = await context.newCDPSession(page);
switch (scenario) {
  case 'base': await sleep(120_000); break;
  case 'nat30': net('nat-timeout', '30'); await sleep(75_000); await trip('空闲后一'); await sleep(60_000); break;
  case 'nat8': net('nat-timeout', '8'); await sleep(60_000); await trip('短空闲一'); await sleep(45_000); await trip('短空闲二'); break;
  case 'fade': {
    const fade = new Promise(resolve => setTimeout(resolve, 0)).then(() => net('fade', '1500', '10000', '120'));
    for (let i = 0; i < 4; i++) { await sleep(25_000); await trip(`衰落${i}`); }
    await fade;
    break;
  }
  case 'bh20': case 'bh60': {
    mark('blackhole on'); net('blackhole', 'on');
    await sleep(scenario === 'bh20' ? 20_000 : 60_000);
    net('blackhole', 'off'); mark('blackhole off'); restoreAt = Date.now();
    break;
  }
  case 'newip': mark('new ip'); net('newip'); restoreAt = Date.now(); break;
  case 'freeze': {
    mark('frozen+blackhole'); net('blackhole', 'on');
    await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
    await sleep(60_000);
    net('blackhole', 'off');
    await cdp.send('Page.setWebLifecycleState', { state: 'active' });
    mark('active'); restoreAt = Date.now();
    break;
  }
}
let recovery = null;
if (restoreAt) {
  // Back: until the bar is gone (or says 已重新连接) and a message makes its round trip.
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const phase = await page.evaluate(() => document.querySelector('.connection-bar')?.getAttribute('data-phase') ?? 'hidden').catch(() => 'error');
    if (phase === 'hidden' || phase === 'restored' || phase === 'pool') break;
    await sleep(250);
  }
  recovery = { barClearMs: Date.now() - restoreAt };
  await trip('恢复后');
  recovery.tripMs = trips.at(-1).ms;
}
await sleep(3_000);
const bar = await page.evaluate(() => window.__bar);
const alerts = await page.evaluate(() => [...window.__alerts]);
if (scenario === 'nat30' || scenario === 'nat8') net('nat-timeout', '432000');
if (scenario === 'newip') net('oldip');
const sent = await (await page.request.get(`${base}/__conn/sent?id=${id}`, { ignoreHTTPSErrors: true }).catch(() => null))?.json().catch(() => null);
const downs = [];
for (let i = 0; i < bar.length; i++) if (bar[i].phase === 'down') downs.push({ t: bar[i].t - t0, ms: (bar[i + 1]?.t ?? Date.now()) - bar[i].t, sources: bar[i].sources, why: bar[i].title.slice(0, 60) });
console.log(JSON.stringify({ scenario, base, total: at(), marks, streamOpens: streams.length, streams, barDowns: downs, recovery, trips,
  sentCount: sent?.length ?? null, dupes: sent ? sent.length - new Set(sent).size : null, alerts,
  failed: Object.entries(failed.reduce((acc, f) => { const k = `${f.path} ${f.why}`; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {})),
  slow }));
await browser.close();
