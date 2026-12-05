// carries: apps/client/src/renderer/save-file.ts, apps/client/src/renderer/ImageZoom.tsx, apps/client/src/renderer/MarkdownDiagram.tsx, apps/client/src/shared/client-app-bridge.ts, apps/android/app/src/main/kotlin/dev/polyforge/android/ShellPolicy.kt, apps/ios/PolyforgeCore/Sources/PolyforgeCore/Bridge.swift
// The page's one way to save a file (dev.30 M-BRIDGE, owner Q3). In a browser a diagram's 「SVG」 and an image's 「下载」
// still go to the browser's downloads; with a phone app that offers saveFile they go to the app instead, its failure
// in the page's words. Then the two apps' own shims, read from their sources as the apps inject them, over a fake
// native side: Android sends a header, ArrayBuffer chunks and an end (a host route read by the page itself, only the
// host's /api/), iPhone a host route as its URL and bytes as base64 chunks; both read the clipboard through the app
// and list and switch the app's saved hosts (owner 12-05 「乙」).
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { ClientAppBridge } from '../src/shared/client-app-bridge.ts';
import { routeReply, tiledPng } from './image-zoom-fixture.ts';

const photo = tiledPng(400, 300);
const big = randomBytes(600 * 1024 + 7);
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect class="box" width="40" height="20" fill="#4a7"/></svg>';
const reply = ['```svg', svg, '```', '', '![图表](data:image/png;base64,' + photo.toString('base64') + ')'].join('\n');

/** Opens the Pi history session showing `reply` (an SVG fence and an image; big.bin among its files). */
async function openReply(page: Page) {
  await routeReply(page, reply, { 'big.bin': big });
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  const session = page.getByRole('button', { name: 'Pi 历史 Pi', exact: true });
  const navigation = page.getByRole('button', { name: '会话导航', exact: true });
  await expect(session.or(navigation).first()).toBeVisible();
  if (!(await session.isVisible())) await navigation.click();
  await session.click();
  return page.getByRole('region', { name: '会话历史' });
}

const svgButton = (history: Locator) => history.getByRole('button', { name: '下载文件 (SVG)', exact: true });
async function zoom(page: Page, history: Locator) {
  await history.getByRole('button', { name: '放大查看：图表', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '图片预览：图表' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('in a browser a diagram\'s 「SVG」 and an image\'s 「下载」 go to the browser\'s downloads as before', async ({ page }) => {
  const history = await openReply(page);
  const [svgFile] = await Promise.all([page.waitForEvent('download'), svgButton(history).click()]);
  expect(svgFile.suggestedFilename()).toBe('image.svg');
  expect(readFileSync((await svgFile.path())!, 'utf8')).toContain('<rect class="box"');
  const dialog = await zoom(page, history);
  const [image] = await Promise.all([page.waitForEvent('download'), dialog.getByRole('button', { name: '下载', exact: true }).click()]);
  expect(image.suggestedFilename()).toBe('图表.png');
  expect(sha(readFileSync((await image.path())!))).toBe(sha(photo));
});

declare global {
  interface Window {
    __saves: { url?: string; type?: string; size?: number; text?: string; sha?: string; name: string; mime: string }[];
    __saveAnswer: unknown;
    __native: unknown[];
    __polyforgeAndroidSave?: (url: string, name: string, mime: string) => void;
  }
}
/** The phone apps' file members as the shims install them. */
type AppWindow = { polyforgeClient: Required<Pick<ClientAppBridge, 'saveFile' | 'share' | 'readClipboard' | 'listHosts' | 'switchHost' | 'openHostList'>> };

test('with an app that saves files the SVG and the image go to the app, its failure in the page\'s words', async ({ page }) => {
  await page.addInitScript(() => {
    window.__saves = [];
    window.__saveAnswer = { ok: true };
    // An app with saveFile and nothing else of a phone app's bridge: the page keeps its desktop layout.
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      async saveFile(source: { url?: string; bytes?: Blob }, name: string, mime: string) {
        const bytes = source.bytes;
        window.__saves.push(bytes
          ? { type: bytes.type, size: bytes.size, text: bytes.type.startsWith('image/svg') ? await bytes.text() : undefined, name, mime }
          : { url: source.url, name, mime });
        return window.__saveAnswer;
      },
    }) });
  });
  let downloads = 0;
  page.on('download', () => { downloads++; });
  const history = await openReply(page);
  await svgButton(history).click();
  await expect.poll(() => page.evaluate(() => window.__saves.length)).toBe(1);
  const [first] = await page.evaluate(() => window.__saves);
  expect(first).toMatchObject({ type: 'image/svg+xml;charset=utf-8', name: 'image.svg', mime: 'image/svg+xml' });
  expect(first.text).toContain('<rect class="box"');

  const dialog = await zoom(page, history);
  const save = dialog.getByRole('button', { name: '下载', exact: true });
  await save.click();
  await expect.poll(() => page.evaluate(() => window.__saves.length)).toBe(2);
  expect((await page.evaluate(() => window.__saves))[1]).toEqual({ type: 'image/png', size: photo.length, name: '图表.png', mime: 'image/png' });
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  // The app's failure reads as the page's notice; a closed share sheet says nothing.
  await page.evaluate(() => { window.__saveAnswer = { ok: false, code: 'failed', message: '无法写入文件，未能保存。' }; });
  await save.click();
  await expect(dialog.getByRole('alert')).toHaveText('无法下载图片：无法写入文件，未能保存。');
  await page.evaluate(() => { window.__saveAnswer = { ok: false, code: 'cancelled', message: '已取消。' }; });
  await save.click();
  await expect.poll(() => page.evaluate(() => window.__saves.length)).toBe(4);
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  expect(downloads).toBe(0);
});

/** Bridge.shim(version, binary) of ShellPolicy.kt: its Kotlin raw string with the templates filled. */
function androidShim(version: string) {
  const kotlin = readFileSync(resolve('../android/app/src/main/kotlin/dev/polyforge/android/ShellPolicy.kt'), 'utf8');
  const body = /fun shim\(version: String, binary: Boolean = true\): String = """\n([\s\S]*?)\n""".trimIndent\(\)/.exec(kotlin)?.[1];
  if (!body) throw new Error('ShellPolicy.kt: shim template not found');
  const values: Record<string, string> = {
    OBJECT: 'polyforgeAndroid', CHUNK: '262144', SAVE_FUNCTION: '__polyforgeAndroidSave', binary: 'true', 'JSONObject.quote(version)': JSON.stringify(version),
  };
  return body.replace(/\$\{([^}]+)\}|\$([A-Za-z_]+)/g, (_, braced: string | undefined, bare: string | undefined) => {
    const name = braced ?? bare!;
    if (!(name in values)) throw new Error(`ShellPolicy.kt: unknown template ${name}`);
    return values[name];
  });
}

/**
 * The Android app's side of `polyforgeAndroid` (WebShell's listener): records each message (an ArrayBuffer as its bytes'
 * length and base64) and answers as Saves and readClipboard do: a transfer's result after its end, the clipboard's text.
 */
async function androidApp(page: Page) {
  await page.addInitScript(() => {
    window.__native = [];
    const port: { onmessage: ((event: { data: string }) => void) | null; postMessage(message: string | ArrayBuffer): void } = {
      onmessage: null,
      postMessage(message) {
        if (typeof message !== 'string') {
          let text = '';
          new Uint8Array(message).forEach(byte => { text += String.fromCharCode(byte); });
          window.__native.push({ bytes: message.byteLength, base64: btoa(text) });
          return;
        }
        const m = JSON.parse(message);
        window.__native.push(m);
        const answer = (value: unknown) => setTimeout(() => port.onmessage?.({ data: JSON.stringify({ t: 'reply', id: m.id, value }) }));
        if (m.t === 'end') answer(m.abort ? { ok: false, code: 'failed', message: '页面读取文件时出错，未能保存。' } : { ok: true });
        if (m.t === 'call' && m.method === 'clipboard') answer({ text: '剪贴板里的字', truncated: false });
        if (m.t === 'call' && m.method === 'hosts') answer([{ id: 'aaaaaaaaaaaaaaaa', name: '家里', origin: location.origin, current: true, status: 'online' }]);
        if (m.t === 'switch') answer(m.host === 'aaaaaaaaaaaaaaaa' ? { ok: true } : { ok: false, code: 'unreachable', message: '连不上主机（连接被拒绝）。' });
      },
    };
    (window as unknown as Record<string, unknown>).polyforgeAndroid = port;
  });
  await page.addInitScript(androidShim('0.3.0-dev.30'));
}

type Native = { t?: string; id?: number; name?: string; mime?: string; size?: number; bytes?: number; base64?: string; [key: string]: unknown };
const native = (page: Page) => page.evaluate(() => window.__native as Native[]);
/** The file and clipboard messages (not the bridge's own hello, onBack and theme). */
const transfers = async (page: Page) => (await native(page)).filter(m => !['hello', 'onBack', 'theme'].includes(m.t ?? ''));
/** One transfer's bytes, put back together from its ArrayBuffer messages. */
const joined = (messages: Native[]) => Buffer.concat(messages.filter(m => m.bytes !== undefined).map(m => Buffer.from(m.base64!, 'base64')));

test('the Android app\'s shim streams a file as a header, ArrayBuffer chunks and an end, reads only the host\'s /api/ itself, lists and switches hosts',
  async ({ page }) => {
    await androidApp(page);
    const history = await openReply(page);
    await expect(page.locator('html')).toHaveAttribute('data-shell', 'android');

    // 「SVG」 in the app: one header, the file's bytes, an end with their count.
    await svgButton(history).click();
    await expect.poll(async () => (await transfers(page)).length).toBe(3);
    const [header, chunk, end] = await transfers(page);
    expect(header).toEqual({ t: 'save', name: 'image.svg', mime: 'image/svg+xml', id: header.id });
    expect(chunk.bytes).toBeGreaterThan(0);
    expect(end).toEqual({ t: 'end', id: header.id, size: chunk.bytes });
    expect(joined([chunk]).toString('utf8')).toContain('<rect class="box"');

    // A host route: the page reads it with its own login and streams it in chunks of at most 256 KiB; the name and type
    // are the reply's when the page gives none.
    await page.evaluate(() => { window.__native.length = 0; });
    const routed = await page.evaluate(() => (window as unknown as AppWindow).polyforgeClient.saveFile({ url: '/api/sessions/seed-pi/file-download?path=big.bin' }, '', ''));
    expect(routed).toEqual({ ok: true });
    const sent = await transfers(page);
    expect(sent[0]).toMatchObject({ t: 'save', name: 'big.bin', mime: 'application/octet-stream' });
    const chunks = sent.filter(m => m.bytes !== undefined);
    expect(Math.max(...chunks.map(m => m.bytes!))).toBeLessThanOrEqual(262_144);
    expect(sha(joined(sent))).toBe(sha(big));
    expect(sent.at(-1)).toEqual({ t: 'end', id: sent[0].id, size: big.length });

    // Nothing but the host's own /api/ is read; a refusal by the host comes back with its status, nothing sent.
    await page.evaluate(() => { window.__native.length = 0; });
    const refused = await page.evaluate(async () => [
      await (window as unknown as AppWindow).polyforgeClient.saveFile({ url: '/app/' }, 'x', ''),
      await (window as unknown as AppWindow).polyforgeClient.saveFile({ url: 'http://127.0.0.2:9/api/x' }, 'x', ''),
      await (window as unknown as AppWindow).polyforgeClient.saveFile({ url: '/api/sessions/seed-pi/file-download?path=missing.bin' }, 'x', ''),
    ]);
    expect(refused.map(r => r.ok ? 'ok' : r.code)).toEqual(['refused', 'refused', 'failed']);
    expect(refused[2]).toMatchObject({ status: 404, message: '主机拒绝了下载（HTTP 404）。' });
    expect(await transfers(page)).toEqual([]);

    // A text to share, the clipboard, and the DownloadListener's way back in (hidden from the page's own keys).
    expect(await page.evaluate(() => (window as unknown as AppWindow).polyforgeClient.share({ text: '你好，世界' }))).toEqual({ ok: true });
    const shared = await transfers(page);
    expect(shared[0]).toMatchObject({ t: 'share', text: true, mime: 'text/plain' });
    expect(joined(shared).toString('utf8')).toBe('你好，世界');
    expect(await page.evaluate(() => (window as unknown as AppWindow).polyforgeClient.readClipboard())).toEqual({ text: '剪贴板里的字', truncated: false });
    expect((await native(page)).at(-1)).toMatchObject({ t: 'call', method: 'clipboard' });
    await page.evaluate(() => { window.__native.length = 0; });
    expect(await page.evaluate(() => Object.keys(window).includes('__polyforgeAndroidSave'))).toBe(false);
    // An older page's <a download> of a host route (the DownloadListener's): read by the page the same way.
    await page.evaluate(() => window.__polyforgeAndroidSave!(`${location.origin}/api/sessions/seed-pi/file-download?path=big.bin`, '', ''));
    await expect.poll(async () => (await transfers(page)).at(-1)?.t).toBe('end');
    const fallback = await transfers(page);
    expect(fallback[0]).toMatchObject({ t: 'save', name: 'big.bin', mime: 'application/octet-stream', fallback: true });
    expect(sha(joined(fallback))).toBe(sha(big));

    // The app's saved hosts: listed, switched (a failure with its reason), and its own list opened.
    await page.evaluate(() => { window.__native.length = 0; });
    const hosts = await page.evaluate(async () => {
      const app = (window as unknown as AppWindow).polyforgeClient;
      const list = await app.listHosts();
      const same = await app.switchHost('aaaaaaaaaaaaaaaa');
      const away = await app.switchHost('bbbbbbbbbbbbbbbb');
      app.openHostList();
      return { list, same, away };
    });
    expect(hosts.list).toEqual([{ id: 'aaaaaaaaaaaaaaaa', name: '家里', origin: new URL(page.url()).origin, current: true, status: 'online' }]);
    expect(hosts.same).toEqual({ ok: true });
    expect(hosts.away).toEqual({ ok: false, code: 'unreachable', message: '连不上主机（连接被拒绝）。' });
    const asked = await transfers(page);
    expect(asked).toEqual([{ t: 'call', id: asked[0].id, method: 'hosts' }, { t: 'switch', id: asked[1].id, host: 'aaaaaaaaaaaaaaaa' },
      { t: 'switch', id: asked[2].id, host: 'bbbbbbbbbbbbbbbb' }, { t: 'hostList' }]);
  });

/** Bridge.shim(version:origin:) of Bridge.swift for `origin`: its Swift string template with the interpolations filled. */
function iosShim(origin: string) {
  const swift = readFileSync(resolve('../ios/PolyforgeCore/Sources/PolyforgeCore/Bridge.swift'), 'utf8');
  const body = /public static func shim\(version: String, origin: String\) -> String \{\n\s*"""\n([\s\S]*?)\n\s*"""/.exec(swift)?.[1];
  if (!body) throw new Error('Bridge.swift: shim template not found');
  const values: Record<string, string> = {
    'jsString(origin)': JSON.stringify(origin), 'jsString(version)': JSON.stringify('0.3.0 (30)'), handlerName: 'polyforgeIOS',
    'jsString(backFunction)': JSON.stringify('__polyforgeIOSBack'), chunkBytes: '196608', maxText: '262144',
  };
  return body.replace(/\\\(([^)]*\)?)\)/g, (_, name: string) => {
    if (!(name in values)) throw new Error(`Bridge.swift: unknown interpolation ${name}`);
    return values[name];
  });
}

test('the iPhone app\'s shim hands the app a host route as its URL and bytes as base64 chunks; it lists and switches hosts', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.addInitScript(() => {
    window.__native = [];
    (window as unknown as Record<string, unknown>).webkit = { messageHandlers: { polyforgeIOS: { postMessage: async (m: { t: string }) => {
      window.__native.push(m);
      if (m.t === 'end' || (m.t === 'save' && 'url' in m) || (m.t === 'share' && 'text' in m)) return { ok: true };
      if (m.t === 'clipboard') return { text: '备忘录里的字', truncated: false };
      if (m.t === 'hosts') return [{ id: 'aaaaaaaaaaaaaaaa', name: '家里', origin: location.origin, current: true, status: 'online' }];
      if (m.t === 'switch') return (m as unknown as { host: string }).host === 'aaaaaaaaaaaaaaaa' ? { ok: true } : { ok: false, code: 'revoked', message: '此设备已被主机移除，请重新扫码。' };
      return true;
    } } } };
  });
  await page.addInitScript(iosShim(origin));
  const history = await openReply(page);
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'ios');
  await svgButton(history).click();
  await expect.poll(async () => (await transfers(page)).length).toBe(3);
  const [header, chunk, end] = await transfers(page);
  expect(header).toEqual({ t: 'save', id: header.id, name: 'image.svg', mime: 'image/svg+xml' });
  expect(chunk).toMatchObject({ t: 'chunk', id: header.id });
  const bytes = Buffer.from(chunk.data as string, 'base64');
  expect(bytes.toString('utf8')).toContain('<rect class="box"');
  expect(end).toEqual({ t: 'end', id: header.id, size: bytes.length });

  await page.evaluate(() => { window.__native.length = 0; });
  const results = await page.evaluate(async () => [
    await (window as unknown as AppWindow).polyforgeClient.saveFile({ url: '/api/sessions/seed-pi/file-download?path=big.bin' }, 'big.bin', ''),
    await (window as unknown as AppWindow).polyforgeClient.saveFile({ url: '/app/' }, 'x', ''),
    await (window as unknown as AppWindow).polyforgeClient.share({ text: '你好' }),
    await (window as unknown as AppWindow).polyforgeClient.readClipboard(),
    await (window as unknown as AppWindow).polyforgeClient.listHosts(),
    await (window as unknown as AppWindow).polyforgeClient.switchHost('aaaaaaaaaaaaaaaa'),
    await (window as unknown as AppWindow).polyforgeClient.switchHost('cccccccccccccccc'),
    (window as unknown as AppWindow).polyforgeClient.openHostList() ?? null,
  ]);
  expect(results).toEqual([{ ok: true }, { ok: false, code: 'refused', message: '只能保存当前主机的文件。' }, { ok: true },
    { text: '备忘录里的字', truncated: false }, [{ id: 'aaaaaaaaaaaaaaaa', name: '家里', origin, current: true, status: 'online' }],
    { ok: true }, { ok: false, code: 'revoked', message: '此设备已被主机移除，请重新扫码。' }, null]);
  const sent = await transfers(page);
  expect(sent).toEqual([
    { t: 'save', id: sent[0].id, url: `${origin}/api/sessions/seed-pi/file-download?path=big.bin`, name: 'big.bin', mime: '' },
    { t: 'share', id: sent[1].id, text: '你好' },
    { t: 'clipboard' },
    { t: 'hosts' },
    { t: 'switch', host: 'aaaaaaaaaaaaaaaa' },
    { t: 'switch', host: 'cccccccccccccccc' },
    { t: 'hostList' },
  ]);
});
