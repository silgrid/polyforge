// carries: v0.3.0/client/src/renderer/PairLanding.tsx, v0.3.0/client/src/renderer/PwaSignIn.tsx, v0.3.0/client/src/renderer/InstallGuide.tsx, v0.3.0/client/src/renderer/browser-pairing.ts, v0.3.0/client/src/renderer/pwa.ts, v0.3.0/client/src/renderer/main.tsx, v0.3.0/client/src/renderer/pair-landing.css, v0.3.0/client/src/renderer/install-guide.css
import { expect, test } from '@playwright/test';
import type { Page, Request, TestInfo } from '@playwright/test';

// A phone browser signs in with the pairing QR code and installs the host page (PWA lane, dev.27), against a stand-in
// for POST /api/devices/claim (workstation/service/devices.ts and its tests own the rules): the landing page claims for
// a "web" device on 登录此浏览器 and opens the page, which shows 「添加到主屏幕」 for Safari's share sheet or Chrome's
// install prompt; on an iPhone it can instead copy the link for the Home Screen app; the installed app opened without a
// login offers the pairing link or the host key.

const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
const android = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';
const ticket = 'Ab3_-'.repeat(9).slice(0, 43);
const phone = (userAgent: string, width = 390) => ({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, userAgent });
/** The fixture's own login cookie (fixture.mjs), as the host's claim sets its session cookie (30 days for a browser). */
const sessionCookie = 'pi_web_session=fixture.token; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000';

type Claim = { status?: number; body?: Record<string, unknown> };
/** Answers POST /api/devices/claim with `reply` (default: signed in) and records each request body. */
async function serveClaim(page: Page, reply: Claim = {}) {
  const claims: Record<string, unknown>[] = [];
  await page.route('**/api/devices/claim', async route => {
    const request = route.request();
    claims.push({ ...request.postDataJSON(), method: request.method(), origin: await request.headerValue('origin') });
    const status = reply.status ?? 200;
    await route.fulfill({ status, json: reply.body ?? { deviceId: '0123456789abcdef', name: 'x', expiresAt: Date.now() + 30 * 86_400_000 },
      headers: status === 200 ? { 'set-cookie': sessionCookie, 'cache-control': 'no-store' } : {} });
  });
  return claims;
}

/** The station answers /app/pair with the page itself (static.ts); the fixture serves it at /pair. */
async function landing(page: Page, hash = `#v1.${ticket}`) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.context().clearCookies();
  // A fresh document each time (from /pair, another /pair#… would only change the hash).
  await page.goto('about:blank');
  const html = await (await page.request.get('/')).text();
  const api: string[] = [];
  page.on('request', (request: Request) => { if (new URL(request.url()).pathname.startsWith('/api/')) api.push(new URL(request.url()).pathname); });
  await page.route(url => url.pathname === '/pair', route => route.fulfill({ contentType: 'text/html', body: html }));
  await page.goto(`/pair${hash}`);
  await expect(page.getByRole('heading', { name: '登录 Polyforge' })).toBeVisible();
  return api;
}

/** Light and dark, at the viewport's width; full page. */
async function shoot(page: Page, testInfo: TestInfo, name: string) {
  const width = page.viewportSize()!.width;
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: testInfo.outputPath(`pwa-${name}-${width}-${scheme}.png`), fullPage: true });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

/** Nothing sticks out sideways at a phone's width. */
async function expectFits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
}

for (const width of [390, 430]) {
  test.describe(`iPhone Safari at ${width}`, () => {
    test.use(phone(iphone, width));

    test('the pairing link signs this browser in on 登录此浏览器 (platform web, its name), then the page shows Safari\'s 添加到主屏幕 steps', async ({ page }, testInfo) => {
      const claims = await serveClaim(page);
      const api = await landing(page);
      expect(page.url()).not.toContain('#');
      await expect(page.getByRole('main')).toContainText(`这是主机 ${new URL(page.url()).host} 的手机配对码。`);
      await expect(page.getByRole('group', { name: '在主屏幕 App 里用' })).toContainText('主屏幕 App 与 Safari 的登录不共用');
      await expectFits(page);
      await shoot(page, testInfo, 'landing-iphone');
      expect(api).toEqual([]);

      await page.getByRole('button', { name: '登录此浏览器' }).click();
      await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
      expect(new URL(page.url()).pathname).toBe('/');
      expect(claims).toEqual([{ ticket, name: 'iPhone · Safari', platform: 'web', method: 'POST', origin: new URL(page.url()).origin }]);
      const guide = page.getByRole('dialog', { name: '已登录。添加到主屏幕' });
      await expect(guide).toBeVisible();
      await expect(guide).toContainText('点 Safari 的分享按钮');
      await expect(guide).toContainText('选「添加到主屏幕」');
      await expect(guide).toContainText('主屏幕 App 与 Safari 的登录不共用');
      await expect(guide.getByRole('button', { name: '安装 Polyforge' })).toHaveCount(0);
      await expectFits(page);
      await shoot(page, testInfo, 'guide-iphone');
      await guide.getByRole('button', { name: '知道了' }).click();
      await expect(guide).toHaveCount(0);
      // Once: a reload shows the page alone.
      await page.reload();
      await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
      await expect(page.getByRole('dialog', { name: '已登录。添加到主屏幕' })).toHaveCount(0);
    });
  });
}

test.describe('iPhone Safari, for the Home Screen app', () => {
  test.use(phone(iphone));

  test('复制配对链接 copies the unused link, leaves the browser signed out, shows the steps and drops /pair from the address', async ({ page, context }, testInfo) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const claims = await serveClaim(page);
    const api = await landing(page);
    await page.getByRole('button', { name: '复制配对链接' }).click();
    const steps = page.getByRole('status');
    await expect(steps).toContainText('已复制配对链接。');
    await expect(steps).toContainText('点「粘贴配对链接」');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${new URL(page.url()).origin}/app/pair#v1.${ticket}`);
    expect(new URL(page.url()).pathname).toBe('/');
    await expect(page.getByRole('button', { name: '登录此浏览器' })).toHaveCount(0);
    expect(claims).toEqual([]);
    expect(api).toEqual([]);
    await shoot(page, testInfo, 'landing-copied');
  });

  test('the host\'s refusals read as they are: a used code, a cleartext address, a host before dev.27', async ({ page }) => {
    const cases: [Claim, RegExp][] = [
      [{ status: 401, body: { error: '二维码已失效（过期、已用过或已重新生成），请在主机的「设置 → 对外访问 → 手机」重新生成。', code: 'pairing-invalid' } }, /^二维码已失效/],
      [{ status: 403, body: { error: '浏览器只能经 https 地址配对：…', code: 'pairing-needs-https' } }, /^浏览器只能经 https 地址配对/],
      [{ status: 404, body: { error: 'Not found.' } }, /^此主机版本过旧，不支持浏览器配对/],
    ];
    for (const [reply, message] of cases) {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await serveClaim(page, reply);
      await landing(page);
      await page.getByRole('button', { name: '登录此浏览器' }).click();
      await expect(page.getByRole('alert')).toHaveText(message);
      if (reply.body?.code === 'pairing-invalid') await expect(page.getByRole('button', { name: '登录此浏览器' })).toBeDisabled();
    }
  });
});

test.describe('Android Chrome', () => {
  test.use(phone(android));

  test('after signing in the guide names Chrome\'s menu, and offers 安装 Polyforge once Chrome offers its install prompt', async ({ page }, testInfo) => {
    await serveClaim(page);
    await landing(page);
    // No iPhone Home Screen detour on Android.
    await expect(page.getByRole('group', { name: '在主屏幕 App 里用' })).toHaveCount(0);
    await page.getByRole('button', { name: '登录此浏览器' }).click();
    const guide = page.getByRole('dialog', { name: '已登录。添加到主屏幕' });
    await expect(guide).toContainText('点 Chrome 右上角的菜单 ⋮');
    await shoot(page, testInfo, 'guide-android-menu');
    // Chrome's beforeinstallprompt: kept by the page, its prompt behind the guide's button.
    await page.evaluate(() => {
      const event = new Event('beforeinstallprompt', { cancelable: true }) as Event & Record<string, unknown>;
      event.prompt = async () => { (window as unknown as Record<string, boolean>).prompted = true; };
      event.userChoice = Promise.resolve({ outcome: 'accepted' });
      window.dispatchEvent(event);
    });
    await expect(guide.getByRole('button', { name: '安装 Polyforge' })).toBeVisible();
    await shoot(page, testInfo, 'guide-android-prompt');
    await guide.getByRole('button', { name: '安装 Polyforge' }).click();
    await expect(guide).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as Record<string, boolean>).prompted)).toBe(true);
  });
});

test.describe('the installed web app', () => {
  test.use(phone(iphone));

  /** iOS's Home Screen web app: navigator.standalone is true. */
  async function homeScreen(page: Page) {
    expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
    await page.context().clearCookies();
    await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true, configurable: true }));
  }

  test('signed out it asks for a pairing link once (wrong ones explained), signs in with it and opens the page — no install guide inside the app', async ({ page, context }, testInfo) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await homeScreen(page);
    const claims = await serveClaim(page);
    await page.goto('/');
    const card = page.getByRole('main');
    await expect(page.getByRole('heading', { name: '登录主屏幕上的 Polyforge' })).toBeVisible();
    await expect(card).toContainText('主屏幕 App 与 Safari 的登录不共用');
    await expect(page.getByRole('button', { name: '设置主机' })).toHaveCount(0);
    await expectFits(page);
    await shoot(page, testInfo, 'signin');
    const origin = new URL(page.url()).origin;
    const field = page.getByLabel('配对链接');
    await field.fill('https://example.com/');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText(/^这不是配对链接。/);
    await field.fill(`https://other.tail1234.ts.net/app/pair#v1.${ticket}`);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText(/^这是另一个地址（https:\/\/other\.tail1234\.ts\.net）的配对链接/);
    expect(claims).toEqual([]);
    // 粘贴 reads the clipboard (what PairLanding's 复制配对链接 or the host's 复制链接 put there).
    await page.evaluate(text => navigator.clipboard.writeText(text), `${origin}/app/pair#v1.${ticket}`);
    await page.getByRole('button', { name: '粘贴', exact: true }).click();
    await expect(field).toHaveValue(`${origin}/app/pair#v1.${ticket}`);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    expect(claims).toEqual([{ ticket, name: 'iPhone · 主屏幕', platform: 'web', method: 'POST', origin }]);
    await expect(page.getByRole('dialog', { name: '已登录。添加到主屏幕' })).toHaveCount(0);
    await shoot(page, testInfo, 'standalone-home');
  });

  test('用主机密钥登录 leads to the page\'s own sign-in; signed in, the app opens straight to the page', async ({ page }) => {
    await homeScreen(page);
    await page.goto('/');
    await page.getByRole('button', { name: '用主机密钥登录' }).click();
    await page.getByRole('button', { name: '设置主机' }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '登录主屏幕上的 Polyforge' })).toHaveCount(0);
  });

  test('display-mode standalone (an installed app on Android) is the installed app too; a browser tab is not', async ({ page }) => {
    expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
    await page.context().clearCookies();
    // Chromium cannot emulate display-mode: the media query answers as an installed app's would.
    await page.addInitScript(() => {
      const real = window.matchMedia.bind(window);
      window.matchMedia = query => query === '(display-mode: standalone)' && sessionStorage.getItem('as-installed') !== 'no'
        ? { ...real(query), matches: true, media: query } as MediaQueryList : real(query);
    });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: '登录主屏幕上的 Polyforge' })).toBeVisible();
    await page.evaluate(() => sessionStorage.setItem('as-installed', 'no'));
    await page.reload();
    await expect(page.getByRole('button', { name: '设置主机' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '登录主屏幕上的 Polyforge' })).toHaveCount(0);
  });
});
