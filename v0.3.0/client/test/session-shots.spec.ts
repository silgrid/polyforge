// carries: v0.3.0/client/src/renderer/SessionView.tsx, v0.3.0/client/src/renderer/SessionMessage.tsx, v0.3.0/client/src/renderer/SessionTools.tsx, v0.3.0/client/src/renderer/session-view.css, v0.3.0/client/src/renderer/session-markdown.css, v0.3.0/client/src/renderer/session-tools.css
// Screenshots of the session look (lane SESS, dev.28), to set beside pi-web's of the same conversation
// (lanes/D26-dist/SESS/shots/piweb/): desktop 1440 and phone 390, a plain turn, the tools and a table, a running turn.
// Skipped unless SESS_SHOTS names the directory they go to. SESS_FONTS may name a directory with NotoSansSC.ttf and
// IBMPlexMono-{Regular,Medium}.ttf: the machine that takes the shots has one CJK face without bold, the owner's Mac draws
// with PingFang SC, and pi-web's shots were taken with these fonts in PingFang's place too.
//   SESS_SHOTS=/abs/dir npx playwright test test/session-shots.spec.ts --project=desktop
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { openLookSession, scrollThread } from './session-look-fixture.ts';

const shots = process.env.SESS_SHOTS;
const fonts = process.env.SESS_FONTS;

async function useFonts(page: Page) {
  if (!fonts) return;
  // The product's CSP has no font-src (default-src 'none'); only these shots' copy of the page gets one.
  await page.route(url => url.pathname === '/' || url.pathname.endsWith('/index.html'), async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("style-src 'self';", "style-src 'self'; font-src 'self';");
    await route.fulfill({ response, body });
  });
  await page.route('**/__sess/fonts/*', route => route.fulfill({ path: resolve(fonts, new URL(route.request().url()).pathname.split('/').pop()!) }));
  await page.route('**/__sess/fonts.css', route => route.fulfill({ contentType: 'text/css', body: [
    `@font-face { font-family: "PingFang SC"; src: url(/__sess/fonts/NotoSansSC.ttf) format("truetype"); font-weight: 100 900; }`,
    `@font-face { font-family: "IBM Plex Mono"; src: url(/__sess/fonts/IBMPlexMono-Regular.ttf) format("truetype"); font-weight: 400; }`,
    `@font-face { font-family: "IBM Plex Mono"; src: url(/__sess/fonts/IBMPlexMono-Medium.ttf) format("truetype"); font-weight: 500 700; }`,
  ].join('\n') }));
}

async function open(page: Page, request: APIRequestContext) {
  await useFonts(page);
  await openLookSession(page, request);
  if (fonts) await page.addStyleTag({ url: '/__sess/fonts.css' });
}

async function shoot(page: Page, name: string, keepPointer = false) {
  mkdirSync(shots!, { recursive: true });
  await page.evaluate(() => document.fonts.ready);
  // No pointer left over the transcript from the clicks that opened the session (a tap leaves a hover behind).
  if (!keepPointer) await page.mouse.move(1, 1);
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(shots!, `${name}.png`), animations: 'disabled', caret: 'hide' });
}

const emit = async (request: APIRequestContext, event: object) =>
  expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event } })).ok()).toBe(true);

/** A third turn at work: a read that ended, a command still running and the reply streaming. */
async function running(page: Page, request: APIRequestContext) {
  await page.getByLabel('消息', { exact: true }).fill('再核对一下 R/vm 有没有被改动。');
  await page.getByLabel('消息', { exact: true }).press('Enter');
  await expect(page.locator('.session-state')).toHaveText('运行中');
  const read = { toolCallId: 'r1', toolName: 'read', toolKey: '00000000-0000-4000-8000-000000000801' };
  await emit(request, { type: 'tool_execution_start', ...read, args: { path: 'R/vm/Caddyfile.tmpl' } });
  await emit(request, { type: 'tool_execution_end', ...read, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
  const bash = { toolCallId: 'b1', toolName: 'bash', toolKey: '00000000-0000-4000-8000-000000000802' };
  await emit(request, { type: 'tool_execution_start', ...bash, args: { command: 'git -C R status --short vm/' } });
  await emit(request, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0,
    delta: '已读完 Caddyfile 模板，正在核对 R/vm 的改动' } });
  await expect(page.locator('article[data-streaming]')).toContainText('正在核对');
  await scrollThread(page, 'bottom');
}

test.describe('session shots', () => {
  test.skip(!shots, 'SESS_SHOTS names the screenshot directory');

  test('desktop 1440', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, request);
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
      await scrollThread(page, 'top');
      await shoot(page, `desktop-1440-${scheme}-top`);
      await scrollThread(page, 'bottom');
      await shoot(page, `desktop-1440-${scheme}-bottom`);
    }
    // The first turn's process open, the pointer over the first prompt (its actions on hover).
    await page.emulateMedia({ colorScheme: 'light' });
    await scrollThread(page, 'top');
    await page.locator('.session-process-toggle').first().click();
    await page.locator('.session-message[data-role="user"]').first().hover();
    await shoot(page, 'desktop-1440-light-tools-open', true);
    await page.locator('.session-process-toggle').first().click();
    await running(page, request);
    await shoot(page, 'desktop-1440-light-running');
    expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  });

  test.describe('phone 390', () => {
    test.use({
      viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36',
    });
    test('phone 390', async ({ page, request }) => {
      await open(page, request);
      await page.emulateMedia({ colorScheme: 'light' });
      await scrollThread(page, 'top');
      await shoot(page, 'phone-390-light-top');
      await page.locator('.session-process-toggle').first().click();
      await shoot(page, 'phone-390-light-tools-open');
      await page.locator('.session-process-toggle').first().click();
      await scrollThread(page, 'bottom');
      await shoot(page, 'phone-390-light-bottom');
      await page.emulateMedia({ colorScheme: 'dark' });
      await scrollThread(page, 'top');
      await shoot(page, 'phone-390-dark-top');
      await page.emulateMedia({ colorScheme: 'light' });
      await running(page, request);
      await shoot(page, 'phone-390-light-running');
      expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
    });
  });
});
