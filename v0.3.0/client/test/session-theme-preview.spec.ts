// carries: v0.3.0/client/test/session-theme-preview.css, v0.3.0/client/src/renderer/SessionView.tsx, v0.3.0/client/src/renderer/SessionTools.tsx, v0.3.0/client/src/renderer/session-view.css, v0.3.0/client/src/renderer/session-markdown.css
// Preview only (lane SESSUI, dev.27/28): three visual directions for the session view, side by side with today's look,
// for the owner to choose from. The directions live in session-theme-preview.css, scoped to <html data-session-theme>;
// this spec injects that file and sets the attribute in the page, so the product never loads either. The DOM and the
// behaviour stay the product's own. Skipped unless SESSUI_SHOTS names the directory the screenshots go to:
//   SESSUI_SHOTS=/abs/dir npx playwright test test/session-theme-preview.spec.ts --project=desktop
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

const shots = process.env.SESSUI_SHOTS;
// Optional: a directory with NotoSansSC.ttf and IBMPlexMono-{Regular,Medium}.ttf. The machine that takes the shots has
// one CJK face without bold (WenQuanYi Zen Hei); the owner's Mac draws with PingFang SC. With fonts given, the page
// (every set, 'before' too) draws with Noto Sans SC in PingFang's place, so weights and headings read as on a Mac.
const fonts = process.env.SESSUI_FONTS;
const css = resolve('test/session-theme-preview.css');
const model = { id: 'glm-5.3', provider: 'fixture' };
const catalog = { models: [{ ...model, name: 'glm-5.3', efforts: ['low', 'medium', 'high'] }] };
const at = (second: number) => Date.UTC(2026, 11, 3, 6, 21, 0) + second * 1000;
const key = (n: number) => `00000000-0000-4000-8000-${String(700 + n).padStart(12, '0')}`;
const user = (text: string, second: number) => ({ role: 'user', content: text, timestamp: at(second) });
const reply = (text: string, second: number) => ({ role: 'assistant', content: text, timestamp: at(second), model: model.id, provider: model.provider });
const tool = (n: number, toolName: string, args: Record<string, unknown>, output = 'ok') =>
  ({ type: 'tool', toolKey: key(n), toolName, ended: true, isError: false, output, args });

// A conversation like the owner's screenshot: a report with headings, a table, inline code paths, emoji bullets and a
// numbered list after a folded process of seven calls, then a short follow-up turn with a code block.
const report = `## 结论

dev.27 发布前还剩 **3 个阻塞项**，其余都已合入 V。下面按负责的 lane 列出，路径都是相对 \`V/\` 的。

### 🚧 阻塞项

| # | 项目 | 负责 | 状态 | 说明 |
|---|---|---|---|---|
| 1 | 冒烟改用本地频道 | REL | 进行中 | \`R/lib/steps/smoke-local.sh\` 仍拉线上 Bundle |
| 2 | e2e 文案改为「Bundle 版本」 | INTEG | 待开始 | \`client/test/workstation-e2e.mjs:753\` |
| 3 | 重新登录框补一句配对码提示 | R401 | 已完成 | 等待合入 |

### ✅ 已就绪

- 📦 **Bundle**：签名和信封都校验过，\`sha256\` 与 \`latest.json\` 一致
- 📱 **Android**：冷启动冒烟 26/26 通过，\`knob-audit\` 无未登记开关
- 🌐 **主页**：SITE4 已发布，\`vm-check\` 0 FAIL
- 🔐 **PWA**：配对与 Cookie 续期 28/28 通过；真 iPhone 待发布后测

### 下一步

1. 先修 \`smoke-local.sh\`，改为 \`DIST_CHANNEL=local\` 并从本地频道取 Bundle
2. 再跑一次 \`dev-release.sh full --until rehearse\`
3. 全绿后由你确认发布 🚀

> 注意：\`workstation-e2e.mjs\` 的文案改动还没在真主机上跑过，rehearse 时一起验证。`;

const fixed = `已改好，冒烟 **12/12 通过** 🎉。关键改动只有一处：

\`\`\`bash
# R/lib/steps/smoke-local.sh
-  channel_url="https://dl.polyforge.silgrid.ai/dev"
+  channel_url="file://$STAGE_DIR/channel"   # DIST_CHANNEL=local
\`\`\`

要我接着跑 \`dev-release.sh full --until rehearse\` 吗？大约需要 25 分钟。`;

const rows: [string, Record<string, unknown>][] = [
  ['u1', user('帮我看一下 dev.27 发布前还剩哪些阻塞项，顺便整理成表格。', 0)],
  ['t1', tool(1, 'read', { path: 'lanes/D26-dist/REL1/handoff.md' })],
  ['t2', tool(2, 'read', { path: 'lanes/D26-dist/INTEG-LIST.md' })],
  ['t3', tool(3, 'Bash', { command: 'rg -n "TODO|阻塞" R/lib/steps' })],
  ['t4', tool(4, 'read', { path: 'V/client/test/workstation-e2e.mjs' })],
  ['t5', tool(5, 'Bash', { command: 'R/test/run-tests.sh' })],
  ['t6', tool(6, 'grep', { pattern: 'DIST_CHANNEL', path: 'R/' })],
  ['t7', tool(7, 'read', { path: 'wave-plan.md' })],
  ['a1', reply(report, 16)],
  ['u2', user('好的，先修第 1 项，改完跑一遍冒烟。\n不要动 R/vm 下的文件。', 60)],
  ['t8', tool(8, 'edit', { path: 'R/lib/steps/smoke-local.sh' })],
  ['t9', tool(9, 'Bash', { command: 'R/test/run-tests.sh smoke-local' })],
  ['a2', reply(fixed, 101)],
];

async function useFonts(page: Page) {
  if (!fonts) return;
  // The product's CSP has no font-src (default-src 'none'); only these shots' copy of the page gets one.
  await page.route(url => url.pathname === '/' || url.pathname.endsWith('/index.html'), async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("style-src 'self';", "style-src 'self'; font-src 'self';");
    await route.fulfill({ response, body });
  });
  await page.route('**/__sessui/fonts/*', route => route.fulfill({ path: resolve(fonts, new URL(route.request().url()).pathname.split('/').pop()!) }));
  await page.route('**/__sessui/fonts.css', route => route.fulfill({ contentType: 'text/css', body: [
    `@font-face { font-family: "PingFang SC"; src: url(/__sessui/fonts/NotoSansSC.ttf) format("truetype"); font-weight: 100 900; }`,
    `@font-face { font-family: "IBM Plex Mono"; src: url(/__sessui/fonts/IBMPlexMono-Regular.ttf) format("truetype"); font-weight: 400; }`,
    `@font-face { font-family: "IBM Plex Mono"; src: url(/__sessui/fonts/IBMPlexMono-Medium.ttf) format("truetype"); font-weight: 500 700; }`,
  ].join('\n') }));
}

async function openSession(page: Page, request: APIRequestContext) {
  await useFonts(page);
  expect((await request.post('/__fixture/reset', { data: { usage: { usedTokens: 41_200, contextWindow: 200_000 } } })).ok()).toBe(true);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: rows.map(([, row]) => row), entryIds: rows.map(([id]) => id), oldestEntryId: rows[0][0], hasMore: false } } }));
  await page.route('**/api/sessions/seed-pi/permissions', route => route.fulfill({ json: {
    requested: 'workspace', active: 'workspace', available: ['confirm', 'workspace', 'unknown'] } }));
  await page.route('**/api/agent/*', route => {
    const body = route.request().postDataJSON();
    if (body?.type !== 'get_harness_options') return route.continue();
    return route.fulfill({ json: { requested: { model, effort: 'high' }, runtime: {}, locked: false, ...(body.catalog ? { catalog } : {}) } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ });
  if (!(await session.isVisible())) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await session.click();
  await expect(page.getByText('大约需要 25 分钟')).toBeVisible();
  await expect(page.locator('.session-process-toggle').first()).toContainText('7 次工具调用 · 耗时 16 秒');
}

/** Today's look ('before') or a direction: the preview stylesheet is in the page either way, the attribute picks. */
// The page's CSP takes stylesheets from its own origin only: the file is served there by route, under a path the
// fixture server does not have.
async function applyTheme(page: Page, theme: string) {
  await page.route('**/__sessui/session-theme-preview.css', route => route.fulfill({ path: css, contentType: 'text/css' }));
  if (fonts) await page.addStyleTag({ url: '/__sessui/fonts.css' });
  await page.addStyleTag({ url: '/__sessui/session-theme-preview.css' });
  await page.evaluate(value => {
    if (value === 'before') delete document.documentElement.dataset.sessionTheme;
    else document.documentElement.dataset.sessionTheme = value;
  }, theme);
}

async function shoot(page: Page, theme: string, name: string, keepPointer = false) {
  const dir = resolve(shots!, theme);
  mkdirSync(dir, { recursive: true });
  // Let the fonts settle (CJK fallback and the emoji face load lazily).
  await page.evaluate(() => document.fonts.ready);
  // No pointer left over the transcript from the clicks that opened the session (a tap leaves a hover behind).
  if (!keepPointer) await page.mouse.move(1, 1);
  await page.screenshot({ path: resolve(dir, `${name}.png`), animations: 'disabled', caret: 'hide' });
}

const scrollThread = (page: Page, where: 'top' | 'bottom') => page.locator('.session-thread').evaluate((el, end) => {
  el.scrollTop = end === 'top' ? 0 : el.scrollHeight;
}, where);

const themes = ['before', 'a', 'b', 'c'];
const folder = (theme: string) => theme === 'before' ? 'before' : theme.toUpperCase();

test.describe('session theme preview', () => {
  test.skip(!shots, 'SESSUI_SHOTS names the screenshot directory');

  for (const theme of themes) {
    test(`desktop 1440 ${theme}`, async ({ page, request }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await openSession(page, request);
      await applyTheme(page, theme);
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
        await scrollThread(page, 'top');
        await shoot(page, folder(theme), `desktop-1440-${scheme}-top`);
        await scrollThread(page, 'bottom');
        await shoot(page, folder(theme), `desktop-1440-${scheme}-bottom`);
      }
      // The first turn's process opened, and a pointer over the first prompt (hover-revealed actions).
      await page.emulateMedia({ colorScheme: 'light' });
      await scrollThread(page, 'top');
      await page.locator('.session-process-toggle').first().click();
      await page.locator('.session-message[data-role="user"]').first().hover();
      await shoot(page, folder(theme), 'desktop-1440-light-process-open', true);
      await page.locator('.session-process-toggle').first().click();
    });
  }

  test.describe('phone 390', () => {
    test.use({
      viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36',
    });
    for (const theme of themes) {
      test(`phone 390 ${theme}`, async ({ page, request }) => {
        await openSession(page, request);
        await applyTheme(page, theme);
        await page.emulateMedia({ colorScheme: 'light' });
        await scrollThread(page, 'top');
        await shoot(page, folder(theme), 'phone-390-light-top');
        await page.locator('.session-thread').evaluate(el => { el.scrollTop = el.clientHeight * 0.8; });
        await shoot(page, folder(theme), 'phone-390-light-middle');
        await scrollThread(page, 'bottom');
        await shoot(page, folder(theme), 'phone-390-light-bottom');
        await page.emulateMedia({ colorScheme: 'dark' });
        await scrollThread(page, 'top');
        await shoot(page, folder(theme), 'phone-390-dark-top');
      });
    }
  });
});
