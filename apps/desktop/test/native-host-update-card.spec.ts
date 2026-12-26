// carries: apps/desktop/src/renderer/NativeHostUpdateCard.tsx, apps/desktop/src/renderer/native-host-update-card.css, apps/desktop/src/renderer/refresh-check.ts
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { build } from 'vite';

const root = process.cwd();
const entry = resolve(root, 'test/native-host-update-card-runtime-fixture.tsx');
const fixture = `
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { NativeHostUpdate } from '../src/renderer/NativeHostUpdateCard.tsx';
import { registerRefreshParticipant } from '../src/renderer/refresh-check.ts';
import '../src/renderer/style.css';
const listeners = new Set();
// '?menu': an app whose main process tells the page of an update it did not start; an older one has no such member.
const bridge = { update: action => window.__update(action), ...(location.search === '?menu' && {
  onUpdateChange(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; } }) };
let reloads = 0, control;
const flushCalls = [], parts = new Map();
function Fixture() {
  const [hostKey, setHostKey] = useState('host-a');
  const [mounted, setMounted] = useState(true);
  control = { setHostKey, setMounted };
  return mounted ? <div style={{ width: 224 }}><NativeHostUpdate hostKey={hostKey} bridge={bridge} reloadPage={() => { reloads++; }} /></div> : null;
}
createRoot(document.getElementById('root')).render(<Fixture />);
window.__fixture = {
  get reloads() { return reloads; }, get flushCalls() { return flushCalls; },
  notify: () => { for (const listener of listeners) listener(); }, get listeners() { return listeners.size; },
  setHostKey: key => control?.setHostKey(key), setMounted: value => control?.setMounted(value),
  addParticipant(id, spec = {}) {
    const item = { dirty: spec.dirty ?? true, off: () => {} };
    item.off = registerRefreshParticipant({ id, dirty: () => item.dirty, ...(spec.flush ? { flush: async () => {
      flushCalls.push(id);
      if (spec.flush === 'ok') { item.dirty = false; return true; }
      if (spec.flush === 'throw') throw new Error('flush failed');
      return false;
    } } : {}) });
    parts.set(id, item);
  },
  setDirty(id, value) { const item = parts.get(id); if (item) item.dirty = value; },
};
`;
let url: string;
let server: Server;
test.beforeAll(async () => {
  const result = await build({ configFile: false, root, logLevel: 'warn',
    plugins: [{ name: 'runtime-fixture', resolveId: s => s === entry ? entry : null, load: id => id === entry ? fixture : null }],
    build: { write: false, rollupOptions: { input: entry } } });
  if (Array.isArray(result) || !('output' in result)) throw new Error('Expected a single fixture build');
  const files = new Map(result.output.map(f => [`/${f.fileName}`, f.type === 'chunk' ? f.code : f.source]));
  const js = result.output.find(f => f.type === 'chunk' && f.isEntry)!;
  const css = result.output.filter(f => f.type === 'asset' && f.fileName.endsWith('.css'));
  files.set('/', `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `${css.map(f => `<link rel="stylesheet" href="/${f.fileName}">`).join('')}</head><body><div id="root"></div>` +
    `<script type="module" src="/${js.fileName}"></script></body></html>`);
  const mime: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', woff2: 'font/woff2' };
  server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0], file = files.get(path);
    const ext = path === '/' ? 'html' : path.split('.').at(-1)!;
    res.writeHead(file === undefined ? 404 : 200, { 'Content-Type': mime[ext] ?? 'application/octet-stream' });
    res.end(file);
  });
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
test.afterAll(async () => { if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve())); });
test.beforeEach(async ({ context }) => {
  const origin = new URL(url).origin;
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
});
const prepared = { version: '0.3.0-rc.6', source: { type: 'channel' as const, channel: 'rc' as const } };
type Reply = { ok: boolean; prepared?: typeof prepared | null; progress?: { status: string; events: { step: string; ev: string; detail?: string }[]; op?: { id: string; kind: string };
  local?: true; reason?: string; download?: { received: number; total?: number } } | null; code?: string; message?: string };
const running: Reply = { ok: true, progress: { status: 'running', events: [] } };
const committed: Reply = { ok: true, progress: { status: 'committed', events: [] } };
const card = (page: Page, name: string) => page.getByRole('region', { name });
const polls = (calls: string[]) => calls.filter(action => action === 'poll').length;
async function setup(page: Page, options: { initialPoll?: Reply | Promise<Reply>; check?: Reply | Promise<Reply>; start?: Reply | Promise<Reply>; polls?: (Reply | Promise<Reply>)[]; menu?: boolean; clock?: boolean } = {}) {
  const calls: string[] = [], queue = [...(options.polls ?? [])];
  let polled = false;
  const withOp = (reply: Reply) => reply.progress && !reply.progress.op && ['running', 'waiting', 'committed', 'rolled-back', 'failed'].includes(reply.progress.status)
    ? { ...reply, progress: { ...reply.progress, op: { id: 'op_upgrade', kind: 'upgrade' } } } : reply;
  await page.exposeFunction('__update', async (action: string) => {
    calls.push(action);
    if (action === 'poll') {
      if (!polled) { polled = true; return withOp(await (options.initialPoll ?? { ok: true, progress: null })); }
      const next = queue.shift();
      return next === undefined ? { ok: true, progress: null } : withOp(await next);
    }
    if (action === 'check') return options.check ?? { ok: true, prepared: null };
    if (action === 'start') return options.start ?? { ok: true };
    return { ok: false, message: 'unexpected action' };
  });
  if (options.clock !== false) await page.clock.install();
  await page.goto(options.menu ? `${url}?menu` : url);
  return { calls, queue };
}
const reloads = (page: Page) => page.evaluate(() => (window as unknown as { __fixture: { reloads: number } }).__fixture.reloads);
const flushCalls = (page: Page) => page.evaluate(() => (window as unknown as { __fixture: { flushCalls: string[] } }).__fixture.flushCalls);
const control = (page: Page, method: string, ...args: unknown[]) => page.evaluate(([name, params]) => {
  const f = (window as unknown as { __fixture: Record<string, (...p: unknown[]) => unknown> }).__fixture;
  return f[name as string]!(...(params as unknown[]));
}, [method, args] as const);

test('the candidate card is compact, shows the version, and leaves no empty status line', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 480 });
  await setup(page, { check: { ok: true, prepared } });
  const view = card(page, '主机有新版本');
  await expect(view).toBeVisible();
  await expect(view.locator('h2')).toHaveText('主机可更新');
  const restart = view.getByText('更新会重启主机服务', { exact: true });
  await expect(restart).toBeVisible();
  await expect(restart).toHaveCSS('color', 'rgb(156, 51, 65)');
  const version = view.locator('.native-host-update-summary');
  await expect(version).toHaveText('新版本：0.3.0-rc.6');
  const muted = await version.evaluate(el => getComputedStyle(el).color);
  await expect(view.getByText('若中断请用电脑恢复。', { exact: true })).toHaveCSS('color', muted);
  await expect(view).not.toContainText('频道');
  await expect(view.locator('.native-host-update-status')).toHaveCount(0);
  await expect(view.getByRole('button', { name: '稍后' })).toBeVisible();
  await expect(view.getByRole('button', { name: '更新' })).toBeVisible();
  const box = (await view.boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(224);
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(320);
  expect(await view.evaluate(el => getComputedStyle(el).paddingTop)).toBe('10px');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await expect(restart).toHaveCSS('color', 'rgb(255, 180, 191)');
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  await expect(restart).toHaveCSS('color', 'rgb(156, 51, 65)');
  await view.getByRole('button', { name: '稍后' }).click();
  await expect(view).toHaveCount(0);
});
test('each type size is one pixel smaller and follows the interface scale', async ({ page }) => {
  await setup(page, { check: { ok: true, prepared }, start: { ok: false, message: '主机忙' } });
  const view = card(page, '主机有新版本');
  await expect(view).toBeVisible();
  await view.getByRole('button', { name: '更新', exact: true }).click();
  await expect(view.locator('.native-host-update-status')).toHaveText('主机忙');
  const sizes = () => view.evaluate(element => {
    const px = (selector: string) => parseFloat(getComputedStyle(element.querySelector(selector)!).fontSize);
    return { title: px('h2'), summary: px('.native-host-update-summary'), body: px('p:not([class])'), status: px('.native-host-update-status'), button: px('button') };
  });
  expect(await sizes()).toEqual({ title: 13, summary: 12, body: 12, status: 11, button: 12 });
  await page.evaluate(() => document.documentElement.style.setProperty('--pf-ui-scale', '1.5'));
  expect(await sizes()).toEqual({ title: 19.5, summary: 18, body: 18, status: 16.5, button: 18 });
});
test('pending start shows immediate indeterminate feedback until progress takes over', async ({ page }) => {
  const start = Promise.withResolvers<Reply>();
  const { calls } = await setup(page, { check: { ok: true, prepared }, start: start.promise });
  const firstFrame = await page.getByRole('button', { name: '更新' }).evaluate((button: HTMLButtonElement) => {
    button.click(); button.click();
    return new Promise<string>(resolve => requestAnimationFrame(() => resolve(document.body.innerText)));
  });
  expect(firstFrame).toContain('正在启动…');
  const bar = page.getByRole('progressbar');
  await expect(bar).toBeVisible();
  await expect(bar).not.toHaveAttribute('aria-valuenow');
  await expect(page.getByRole('button')).toHaveCount(0);
  await page.clock.fastForward(2000);
  await expect(page.getByText('正在启动…')).toBeVisible();
  await expect(bar).toBeVisible();
  await expect.poll(() => calls.filter(action => action === 'start')).toEqual(['start']);
  start.resolve({ ok: true });
  await expect(page.getByText('更新中')).toBeVisible();
  await expect(bar).toHaveAttribute('aria-valuenow', String(1 / 11));
  expect(calls.filter(action => action === 'start')).toHaveLength(1);
});
test('failed start restores the candidate despite a late check and allows retry', async ({ page }) => {
  const check = Promise.withResolvers<Reply>(), start = Promise.withResolvers<Reply>();
  const options = { check: Promise.resolve({ ok: true, prepared } as Reply), start: start.promise };
  const { calls } = await setup(page, options);
  const update = page.getByRole('button', { name: '更新' });
  await expect(update).toBeVisible();
  options.check = check.promise;
  await page.clock.fastForward(300000);
  await expect.poll(() => calls.filter(a => a === 'check').length).toBe(2);
  await update.click();
  await expect(page.getByText('正在启动…')).toBeVisible();
  check.resolve({ ok: true, prepared: null });
  start.resolve({ ok: false, message: '主机忙' });
  await expect(page.getByRole('status')).toHaveText('主机忙');
  await expect(page.locator('.native-host-update-summary')).toHaveText('新版本：0.3.0-rc.6');
  await expect(page.getByRole('button', { name: '稍后' })).toBeVisible();
  options.start = Promise.resolve({ ok: true });
  await update.click();
  await expect(page.getByText('更新中')).toBeVisible();
  expect(calls.filter(a => a === 'start')).toHaveLength(2);
});
test('failed start without a message shows the fallback even for cancelled', async ({ page }) => {
  await setup(page, { check: { ok: true, prepared }, start: { ok: false, code: 'cancelled' } });
  await page.getByRole('button', { name: '更新' }).click();
  await expect(page.getByRole('status')).toHaveText('未能启动更新。');
});
test('the running card shows step, verification wording and bar, then the committed card closes', async ({ page }) => {
  await setup(page, { initialPoll: { ok: true, progress: { status: 'running', events: [{ step: 'verify', ev: 'wait', detail: 'stable-ms-remaining=2500' }] } }, polls: [committed] });
  const view = card(page, '主机更新');
  await expect(view).toBeVisible();
  await expect(view.locator('h2')).toHaveText('更新中');
  await expect(view.locator('.native-host-update-summary')).toHaveText('正在确认新版本运行正常…');
  await expect(view.getByRole('progressbar', { name: '主机更新进度' })).toHaveAttribute('aria-valuenow', String(10 / 11));
  await expect(view.locator('.native-host-update-status')).toHaveCount(0);
  await page.clock.fastForward(2000);
  await expect(view.locator('h2')).toHaveText('主机更新');
  await expect(view.locator('.native-host-update-summary')).toHaveText('主机已更新。');
  await expect(view.getByRole('progressbar')).toHaveCount(0);
  await view.getByRole('button', { name: '关闭' }).click();
  await expect(view).toHaveCount(0);
});
test('verifying shows no countdown', async ({ page }) => {
  await setup(page, { initialPoll: { ok: true, progress: { status: 'running', events: [{ step: 'verify', ev: 'wait', detail: 'stable-ms-remaining=3400' }] } } });
  const view = card(page, '主机更新');
  await expect(view.locator('.native-host-update-summary')).toHaveText('正在确认新版本运行正常…');
  await expect(view).not.toContainText('还剩');
  await expect(view).not.toContainText('秒');
});
test('the bar moves while the update runs', async ({ page }) => {
  await setup(page, { clock: false, initialPoll: running });
  const bar = page.getByRole('progressbar', { name: '主机更新进度' });
  await expect(bar).toBeVisible();
  const layer = () => bar.evaluate(element => {
    const style = getComputedStyle(element, '::before');
    return { content: style.content, name: style.animationName, state: style.animationPlayState, transform: style.transform };
  });
  await expect.poll(async () => (await layer()).name).not.toBe('none');
  expect((await layer()).content).not.toBe('none');
  expect((await layer()).state).toBe('running');
  const before = (await layer()).transform;
  await expect.poll(async () => (await layer()).transform, { timeout: 3_000 }).not.toBe(before);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(async () => (await layer()).name).toBe('none');
});
test('a page-started upgrade flushes a dirty flushable participant and reloads once on committed', async ({ page }) => {
  await setup(page, { check: { ok: true, prepared }, polls: [committed] });
  await expect(card(page, '主机有新版本')).toBeVisible();
  await control(page, 'addParticipant', 'files', { dirty: true, flush: 'ok' });
  await page.getByRole('button', { name: '更新' }).click();
  await expect(card(page, '主机更新')).toBeVisible();
  await page.clock.fastForward(2000);
  await expect(page.getByText('主机已更新。')).toBeVisible();
  await expect.poll(() => reloads(page)).toBe(1);
  expect(await flushCalls(page)).toEqual(['files']);
});
test('resuming a running upgrade reloads once even when committed polls repeat', async ({ page }) => {
  const { calls } = await setup(page, { initialPoll: running, polls: [committed, committed] });
  await expect(card(page, '主机更新')).toBeVisible();
  await page.clock.fastForward(4000);
  await expect(page.getByText('主机已更新。')).toBeVisible();
  await expect.poll(() => reloads(page)).toBe(1);
  await page.clock.fastForward(4000);
  expect(await reloads(page)).toBe(1); expect(polls(calls)).toBeGreaterThanOrEqual(2);
});
for (const status of ['committed', 'rolled-back', 'failed']) {
  test(`an old ${status} terminal read on open does not reload`, async ({ page }) => {
    const { calls } = await setup(page, { initialPoll: { ok: true, progress: { status, events: [] } }, check: { ok: true, prepared: null } });
    await expect.poll(() => calls.includes('check')).toBe(true);
    await expect(card(page, '主机更新')).toHaveCount(0);
    expect(await reloads(page)).toBe(0); expect(await flushCalls(page)).toEqual([]);
  });
}
for (const [status, text] of [['rolled-back', '更新未完成，已回到原版本。'], ['failed', '更新失败，请用电脑到主机管理查看。']] as const) {
  test(`a tracked upgrade ending ${status} shows its terminal text and does not reload`, async ({ page }) => {
    await setup(page, { initialPoll: running, polls: [{ ok: true, progress: { status, events: [] } }] });
    await expect(card(page, '主机更新')).toBeVisible();
    await page.clock.fastForward(2000);
    await expect(page.getByText(text)).toBeVisible();
    expect(await reloads(page)).toBe(0); expect(await flushCalls(page)).toEqual([]);
    await page.getByRole('button', { name: '关闭' }).click();
    await expect(card(page, '主机更新')).toHaveCount(0);
  });
}
test('unsaved work blocks auto refresh, shows the reason and manual refresh works once clean', async ({ page }) => {
  await setup(page, { initialPoll: running, polls: [committed] });
  await control(page, 'addParticipant', 'files', { dirty: true });
  await page.clock.fastForward(2000);
  await expect(page.getByText(/文件栏.*手动刷新/)).toBeVisible();
  expect(await reloads(page)).toBe(0);
  await page.getByRole('button', { name: '手动刷新' }).click();
  await expect(page.getByText(/文件栏.*手动刷新/)).toBeVisible();
  expect(await reloads(page)).toBe(0);
  await control(page, 'setDirty', 'files', false);
  await page.getByRole('button', { name: '手动刷新' }).click();
  await expect.poll(() => reloads(page)).toBe(1);
});
test('a failed flush blocks auto refresh and manual refresh retries the check', async ({ page }) => {
  await setup(page, { initialPoll: running, polls: [committed] });
  await control(page, 'addParticipant', 'files', { dirty: true, flush: 'fail' });
  await page.clock.fastForward(2000);
  await expect(page.getByText(/无法保存文件栏.*手动刷新/)).toBeVisible();
  expect(await reloads(page)).toBe(0); expect(await flushCalls(page)).toEqual(['files']);
  expect(await page.getByText(/dr_|files/).count()).toBe(0);
  await page.getByRole('button', { name: '手动刷新' }).click();
  await expect.poll(() => flushCalls(page)).toHaveLength(2);
  expect(await reloads(page)).toBe(0);
});
for (const cut of ['hostKey', 'unmount'] as const) {
  test(`a late committed reply after ${cut} does not reload`, async ({ page }) => {
    let release!: (reply: Reply) => void;
    const delayed = new Promise<Reply>(resolve => { release = resolve; });
    const { calls } = await setup(page, { initialPoll: running, polls: [delayed] });
    await expect(card(page, '主机更新')).toBeVisible();
    await page.clock.fastForward(2000);
    await expect.poll(() => polls(calls)).toBe(2);
    if (cut === 'hostKey') await control(page, 'setHostKey', 'host-b');
    else await control(page, 'setMounted', false);
    await expect(card(page, '主机更新')).toHaveCount(0);
    release(committed);
    await page.clock.fastForward(2000);
    expect(await reloads(page)).toBe(0); expect(await flushCalls(page)).toEqual([]);
  });
}
test('switching hostKey drops the old host tracking and reloads only the new page once', async ({ page }) => {
  const { calls } = await setup(page, { initialPoll: running, polls: [running, committed] });
  await expect(card(page, '主机更新')).toBeVisible();
  await control(page, 'setHostKey', 'host-b');
  await expect.poll(() => polls(calls)).toBe(2);
  await expect(card(page, '主机更新')).toBeVisible();
  expect(await reloads(page)).toBe(0);
  await page.clock.fastForward(2000);
  await expect(page.getByText('主机已更新。')).toBeVisible();
  await expect.poll(() => reloads(page)).toBe(1);
});
test('remounting after reload reads an old committed terminal without reloading again', async ({ page }) => {
  const { calls, queue } = await setup(page, { initialPoll: running, polls: [committed] });
  await expect(card(page, '主机更新')).toBeVisible();
  await page.clock.fastForward(2000);
  await expect.poll(() => reloads(page)).toBe(1);
  await control(page, 'setMounted', false);
  await expect(card(page, '主机更新')).toHaveCount(0);
  queue.push(committed);
  await control(page, 'setMounted', true);
  await expect.poll(() => calls.includes('check')).toBe(true);
  expect(await reloads(page)).toBe(1);
  await expect(card(page, '主机更新')).toHaveCount(0);
});
test('a slow initial poll returning running after blocked committed keeps terminal and manual refresh works', async ({ page }) => {
  let release!: (reply: Reply) => void;
  const delayed = new Promise<Reply>(resolve => { release = resolve; });
  await setup(page, { initialPoll: delayed, check: { ok: true, prepared }, polls: [committed] });
  await page.clock.fastForward(5 * 60_000);
  await expect(card(page, '主机有新版本')).toBeVisible(); await control(page, 'addParticipant', 'files', { dirty: true });
  await page.getByRole('button', { name: '更新' }).click(); await expect(card(page, '主机更新')).toBeVisible();
  await page.clock.fastForward(2000);
  await expect(page.getByText('主机已更新。')).toBeVisible(); await expect(page.getByText(/文件栏.*手动刷新/)).toBeVisible();
  release(running);
  await expect(page.getByText('更新中')).toHaveCount(0);
  await expect(page.getByText('主机已更新。')).toBeVisible(); await expect(page.getByText(/文件栏.*手动刷新/)).toBeVisible();
  expect(await reloads(page)).toBe(0); await control(page, 'setDirty', 'files', false);
  await page.getByRole('button', { name: '手动刷新' }).click(); await expect.poll(() => reloads(page)).toBe(1);
});
test('slow 2s polls never overlap and a late running reply after host switch is ignored', async ({ page }) => {
  let release!: (reply: Reply) => void;
  const delayed = new Promise<Reply>(resolve => { release = resolve; });
  const { calls } = await setup(page, { initialPoll: running, polls: [delayed] });
  await expect(card(page, '主机更新')).toBeVisible(); await page.clock.fastForward(4000);
  await expect.poll(() => polls(calls)).toBe(2);
  await control(page, 'setHostKey', 'host-b'); release(running);
  await page.clock.fastForward(2000); expect(await reloads(page)).toBe(0);
});
test('non-upgrade and no-op blocked/expired operations are ignored without staying updating or reloading', async ({ page }) => {
  const { calls } = await setup(page, { initialPoll: { ok: true, progress: { status: 'running', events: [], op: { id: 'op_addr', kind: 'readdress' } } }, check: { ok: true, prepared },
    polls: [{ ok: true, progress: { status: 'committed', events: [], op: { id: 'op_addr', kind: 'readdress' } } }, { ok: true, progress: { status: 'blocked', events: [] } }, { ok: true, progress: { status: 'expired', events: [] } }] });
  await expect.poll(() => calls.includes('check')).toBe(true);
  await expect(card(page, '主机有新版本')).toBeVisible(); await expect(card(page, '主机更新')).toHaveCount(0);
  for (let n = 0; n < 3; n++) {
    await page.getByRole('button', { name: '更新' }).click(); await expect(card(page, '主机更新')).toBeVisible();
    await page.clock.fastForward(2000); await expect(card(page, '主机更新')).toHaveCount(0);
    expect(await reloads(page)).toBe(0);
  }
});

const local = (status: string, rest: Partial<NonNullable<Reply['progress']>> = {}, id = 'op_local'): Reply =>
  ({ ok: true, progress: { status, local: true, op: { id, kind: 'upgrade' }, events: [], ...rest } });
const at = (step: string) => ({ events: [{ step, ev: 'step' }] });
test('local host: the card shows the download, then the steps, and refreshes once', async ({ page }) => {
  await setup(page, { menu: true, check: { ok: true, prepared }, polls: [local('running', { download: { received: 45, total: 100 } }),
    local('running', { download: { received: 45 } }), local('running', at('stop')), local('committed', at('commit'))] });
  await page.getByRole('button', { name: '更新' }).click();
  const summary = page.locator('.native-host-update-summary'), bar = page.getByRole('progressbar', { name: '主机更新进度' });
  await expect(card(page, '主机更新')).toBeVisible();
  await page.clock.fastForward(2000);
  await expect(summary).toHaveText('正在下载 45%');
  await expect(bar).toHaveAttribute('aria-valuenow', '0.45');
  // Without a total there is no share to show.
  await page.clock.fastForward(2000);
  await expect(summary).toHaveText('正在下载…');
  await expect(bar).toBeVisible();
  await expect(bar).not.toHaveAttribute('aria-valuenow');
  await page.clock.fastForward(2000);
  await expect(summary).toHaveText('停止服务…');
  expect(await reloads(page)).toBe(0);
  await page.clock.fastForward(2000);
  await expect(summary).toHaveText('主机已更新。');
  await expect.poll(() => reloads(page)).toBe(1);
  await control(page, 'notify');
  await page.clock.fastForward(4000);
  expect(await reloads(page)).toBe(1);
});
test('local host: an update started from the menu shows at once and is followed to its one refresh', async ({ page }) => {
  const { calls, queue } = await setup(page, { menu: true });
  await expect.poll(() => calls).toEqual(['poll', 'check']);
  // Another operation of the host: nothing to show.
  await control(page, 'notify');
  await expect.poll(() => polls(calls)).toBe(2);
  await expect(page.getByRole('region')).toHaveCount(0);
  queue.push(local('running', { download: { received: 1, total: 3 } }), local('running', at('verify')), local('committed'));
  await control(page, 'notify');
  await expect(page.locator('.native-host-update-summary')).toHaveText('正在下载 33%');
  await control(page, 'notify');
  await expect(page.locator('.native-host-update-summary')).toHaveText('正在确认新版本运行正常…');
  await page.clock.fastForward(2000);
  await expect(page.getByText('主机已更新。')).toBeVisible();
  await expect.poll(() => reloads(page)).toBe(1);
  expect(calls).not.toContain('start');
  await control(page, 'setMounted', false);
  expect(await page.evaluate(() => (window as unknown as { __fixture: { listeners: number } }).__fixture.listeners)).toBe(0);
});
test('local host: an update that ended before the page read it still shows its end', async ({ page }) => {
  const { calls, queue } = await setup(page, { menu: true });
  await expect.poll(() => calls).toEqual(['poll', 'check']);
  queue.push(local('committed'));
  await control(page, 'notify');
  await expect(page.getByText('主机已更新。')).toBeVisible();
  await expect.poll(() => reloads(page)).toBe(1);
});
for (const [status, reason, text] of [['failed', '更新失败：主机启动后迟迟没有就绪', '更新失败：主机启动后迟迟没有就绪'],
  ['rolled-back', undefined, '更新未完成，已回到原版本。']] as const) {
  test(`local host: an update that ends ${status} says so without a refresh, and the next one takes its place`, async ({ page }) => {
    const { queue } = await setup(page, { menu: true, initialPoll: local('running'), polls: [local(status, reason ? { reason } : {})] });
    await expect(card(page, '主机更新')).toBeVisible();
    await page.clock.fastForward(2000);
    await expect(page.locator('.native-host-update-summary')).toHaveText(text);
    expect(await reloads(page)).toBe(0);
    queue.push(local('running', at('stop'), 'op_next'), local('committed', {}, 'op_next'));
    await control(page, 'notify');
    await expect(page.locator('.native-host-update-summary')).toHaveText('停止服务…');
    await page.clock.fastForward(2000);
    await expect.poll(() => reloads(page)).toBe(1);
  });
}
test('local host: unsent work holds the refresh after an update from the menu, with the reason and 手动刷新', async ({ page }) => {
  const { calls, queue } = await setup(page, { menu: true });
  await expect.poll(() => calls).toEqual(['poll', 'check']);
  await control(page, 'addParticipant', 'files', { dirty: true });
  queue.push(local('running'), local('committed'));
  await control(page, 'notify');
  await expect(card(page, '主机更新')).toBeVisible();
  await page.clock.fastForward(2000);
  await expect(page.getByText(/文件栏.*手动刷新/)).toBeVisible();
  await expect(page.getByText('主机已更新。')).toBeVisible();
  // The end was read once; a later word of it changes nothing.
  await control(page, 'notify');
  await expect.poll(() => polls(calls)).toBe(4);
  await expect(page.getByText('主机已更新。')).toBeVisible();
  expect(await reloads(page)).toBe(0);
  await control(page, 'setDirty', 'files', false);
  await page.getByRole('button', { name: '手动刷新' }).click();
  await expect.poll(() => reloads(page)).toBe(1);
});
