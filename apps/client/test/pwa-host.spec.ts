// carries: apps/client/pwa-manifest.mjs, apps/client/src/renderer/index.html, apps/client/src/renderer/pwa.ts, apps/client/src/renderer/main.tsx, apps/workstation/service/static.ts, apps/workstation/service/app-worker.ts, apps/client/src/renderer/pwa/*, apps/brand/*
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// The host page as an installable web app (PWA lane, dev.27), served the way the station serves it (test/pwa-server.mjs:
// the production build behind workstation/service/static.ts): the manifest and icons the build links, the service
// worker the host generates at /app/sw.js with scope /app/, which caches the app shell only — never /api — and lets the
// page start offline; Chrome finds the page installable.

const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866) + 1;
const base = `http://127.0.0.1:${port}`;
let server: ChildProcess | undefined;

test.describe.configure({ mode: 'serial' });
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36' });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  server = spawn(process.execPath, ['test/pwa-server.mjs'], { env: { ...process.env, PWA_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    server!.once('exit', code => reject(new Error(`pwa-server exited ${code}`)));
    server!.stdout!.on('data', chunk => { if (String(chunk).includes('listening')) resolve(); });
  });
});
test.afterAll(() => { server?.kill('SIGTERM'); });

async function reset(page: Page) {
  expect((await page.request.post(`${base}/__fixture/reset`, { data: {} })).ok()).toBe(true);
}

test('the page links a manifest (Polyforge, standalone, /app/ start and scope, light and dark colours) and its icons, all served', async ({ page }) => {
  await reset(page);
  await page.goto(`${base}/app/`);
  const head = await page.evaluate(() => ({
    manifest: document.querySelector<HTMLLinkElement>('link[rel="manifest"]')?.href,
    touch: [...document.querySelectorAll<HTMLLinkElement>('link[rel="apple-touch-icon"]')].map(link => [link.sizes.value, link.href]),
    favicons: [...document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')].map(link => [link.type, link.sizes.value, link.href]),
    meta: Object.fromEntries([...document.querySelectorAll<HTMLMetaElement>('meta[name]')].filter(meta => meta.name !== 'theme-color').map(meta => [meta.name, meta.content])),
    themes: [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map(meta => [meta.media, meta.getAttribute('content')]),
    csp: document.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]')?.content,
  }));
  expect(head.manifest).toMatch(new RegExp(`^${base}/app/assets/manifest-[a-f0-9]{10}\\.json$`));
  expect(head.touch.map(([size]) => size)).toEqual(['152x152', '167x167', '180x180']);
  expect(head.meta).toMatchObject({ 'apple-mobile-web-app-capable': 'yes', 'apple-mobile-web-app-title': 'Polyforge',
    'apple-mobile-web-app-status-bar-style': 'default', 'application-name': 'Polyforge' });
  // As served: the system's light and dark colours; the page then follows its own theme (light here).
  const served = await (await page.request.get(`${base}/app/`)).text();
  expect(served).toContain('<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />');
  expect(served).toContain('<meta name="theme-color" content="#1a1a1c" media="(prefers-color-scheme: dark)" />');
  expect(head.themes).toEqual([['(prefers-color-scheme: light)', '#ffffff'], ['(prefers-color-scheme: dark)', '#ffffff']]);
  expect(head.csp).toContain("manifest-src 'self'");
  expect(head.csp).toContain("worker-src 'self'");

  const reply = await page.request.get(head.manifest!);
  expect(reply.headers()['cache-control']).toBe('public, max-age=31536000, immutable');
  const manifest = await reply.json();
  expect(manifest).toMatchObject({ name: 'Polyforge', short_name: 'Polyforge', id: '/app/', start_url: '/app/', scope: '/app/',
    display: 'standalone', background_color: '#ffffff', theme_color: '#ffffff' });
  expect(manifest.icons.map((icon: Record<string, string>) => `${icon.sizes} ${icon.purpose}`)).toEqual(['192x192 any', '512x512 any', '512x512 maskable']);
  for (const href of [...manifest.icons.map((icon: { src: string }) => new URL(icon.src, head.manifest).href), ...head.touch.map(([, href]) => href)]) {
    const icon = await page.request.get(href);
    expect(icon.status(), href).toBe(200);
    expect(icon.headers()['content-type'], href).toBe('image/png');
  }
  // The tab icon: the small master (apps/brand/icon-small.svg, stem and ring) as SVG, and a 32 px PNG beside it; the
  // 192 px icon with its dots stays for the manifest only.
  expect(head.favicons.map(([type, sizes]) => `${type} ${sizes}`)).toEqual(['image/svg+xml any', 'image/png 32x32']);
  const [svg, png] = await Promise.all(head.favicons.map(([, , href]) => page.request.get(href)));
  expect(svg.headers()['content-type']).toBe('image/svg+xml');
  expect((await svg.text()).trim()).toBe(readFileSync('../brand/icon-small.svg', 'utf8').trim());
  expect(png.headers()['content-type']).toBe('image/png');
  const bytes = await png.body();
  expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([32, 32]);
  // The theme colour follows the page's own theme once it picks one.
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map(meta => meta.content)))
    .toEqual(['#1a1a1c', '#1a1a1c']);
});

// static.ts (WEBPERF, dev.28): the page's text files go out compressed; the browser decodes them and the page starts.
test('the host sends the page and its scripts and styles compressed; the page starts', async ({ page }) => {
  await reset(page);
  const encodings = new Map<string, string | undefined>();
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path === '/app/' || /^\/app\/assets\/index-[^/]+\.(?:js|css)$/.test(path)) encodings.set(path, response.headers()['content-encoding']);
  });
  await page.goto(`${base}/app/`);
  await expect(page.getByRole('button', { name: '设置主机' })).toBeVisible();
  expect([...encodings.keys()].filter(path => path.startsWith('/app/assets/')).length).toBe(2);
  for (const [path, encoding] of encodings) expect(['br', 'gzip'], path).toContain(encoding);
});

test('the host serves /app/sw.js no-cache with an ETag; the page registers it with scope /app/, it caches the app shell and never /api', async ({ page, context }) => {
  await reset(page);
  const script = await page.request.get(`${base}/app/sw.js`);
  expect(script.status()).toBe(200);
  expect(script.headers()['content-type']).toBe('text/javascript; charset=utf-8');
  expect(script.headers()['cache-control']).toBe('no-cache');
  expect(script.headers()['etag']).toBeTruthy();

  await page.goto(`${base}/app/`);
  const registration = await page.evaluate(async () => {
    const ready = await navigator.serviceWorker.ready;
    return { scope: ready.scope, script: ready.active?.scriptURL };
  });
  expect(registration).toEqual({ scope: `${base}/app/`, script: `${base}/app/sw.js` });
  // Controlled after a reload; the shell and its assets come from the worker, the API never does.
  const apiReplies: { url: string; fromWorker: boolean }[] = [];
  page.on('response', response => {
    if (new URL(response.url()).pathname.startsWith('/api/')) apiReplies.push({ url: response.url(), fromWorker: response.fromServiceWorker() });
  });
  await page.reload();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await page.getByRole('button', { name: '设置主机' }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const direct = await page.evaluate(async () => (await fetch('/api/web-auth', { cache: 'no-store' })).json());
  expect(direct).toMatchObject({ authenticated: true });
  expect(apiReplies.length).toBeGreaterThan(2);
  expect(apiReplies.filter(reply => reply.fromWorker)).toEqual([]);
  const cached = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) urls.push(`${name} ${new URL(request.url).pathname}`);
    return urls;
  });
  expect(cached.length).toBeGreaterThan(2);
  expect(cached.every(entry => /^polyforge-app-[a-f0-9]{16} \/app\/(assets\/[\w.-]+)?$/.test(entry)), cached.join('\n')).toBe(true);
  expect(cached.some(entry => entry.endsWith(' /app/'))).toBe(true);
  expect(cached.some(entry => /\/app\/assets\/index-[\w-]+\.js$/.test(entry))).toBe(true);

  // Offline the page still starts from the cached shell (and then says the host cannot be reached).
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('#root')).not.toBeEmpty();
  await context.setOffline(false);
});

test('Chrome finds the page installable (no installability errors)', async ({ page, context }) => {
  await reset(page);
  await page.goto(`${base}/app/`);
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  const cdp = await context.newCDPSession(page);
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  expect(installabilityErrors).toEqual([]);
  const { url, errors, data } = await cdp.send('Page.getAppManifest');
  expect(url).toMatch(/\/app\/assets\/manifest-[a-f0-9]{10}\.json$/);
  expect(errors).toEqual([]);
  expect(JSON.parse(data!).name).toBe('Polyforge');
});
