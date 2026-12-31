import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { fixturePassword, serveWorkspaceShellFixture } from '../../station/test/fixtures/workspace-shell.ts';

export const supported = process.platform === 'linux' && existsSync('/usr/bin/python3') && existsSync('/bin/bash');
// Vite's dev styles carry a nonce the policy allows, xterm's own <style> elements do not.
const indexHtml = readFileSync('src/renderer/index.html', 'utf8');
const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(indexHtml)![1]
  .replace("style-src 'self'", "style-src 'self' 'nonce-shell-fixture'");
const viewport = /<meta name="viewport" content="[^"]+" \/>/.exec(indexHtml)![0];
const fixtureHtml = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">${viewport}<meta http-equiv="Content-Security-Policy" content="${policy}">` +
  '<meta property="csp-nonce" nonce="shell-fixture"><div id="root"></div><script type="module" src="/test/workspace-shell-fixture.tsx"></script></html>';

export async function station(page: Page) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-shell-browser-'));
  const first = join(root, 'fixture-one');
  const second = join(root, 'fixture-two');
  const home = join(root, 'home');
  await Promise.all([mkdir(first), mkdir(second), mkdir(home)]);
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const vite = await createServer({ configFile: false, cacheDir: `.cache/vite-workspace-shell-${process.env.CLIENT_FIXTURE_PORT}-${test.info().parallelIndex}`, logLevel: 'warn',
    optimizeDeps: { entries: ['test/workspace-shell-fixture.tsx'] }, server: { middlewareMode: true, ws: false, watch: null } });
  const server = await serveWorkspaceShellFixture(root, root, new Map([['one', first], ['two', second]]), (req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fixtureHtml);
    } else vite.middlewares(req, res);
  });
  const requests: [string, Record<string, unknown>][] = [];
  let streams = 0;
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/stream') streams++;
    const action = /^\/api\/stream\/[\w-]+\/(shell|close)$/.exec(path)?.[1];
    if (action) requests.push([action, request.postDataJSON()]);
    if (path === '/api/workstation/terminals') requests.push([request.method(), {}]);
  });
  const ids = Object.fromEntries(server.ids);
  await page.addInitScript(sessions => Object.assign(window, { shellFixtureIds: sessions }), ids);
  await page.goto(server.origin);
  const login = await page.evaluate(async password => {
    const response = await fetch('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
    return response.status;
  }, fixturePassword);
  expect(login).toBe(200);
  const shell = page.getByRole('complementary', { name: '终端' });
  return {
    root, first, second, home, ids, requests, shell, dropStreams: server.dropStreams,
    streams: () => streams,
    opened: () => requests.filter(([action, body]) => action === 'shell' && body.type === 'open').map(([, body]) => body),
    inputs: () => requests.filter(([action, body]) => action === 'shell' && body.type === 'input').map(([, body]) => body.data as string),
    sizes: () => requests.filter(([action, body]) => action === 'shell' && (body.type === 'resize' || body.type === 'open'))
      .map(([, body]) => ({ cols: body.cols as number, rows: body.rows as number })),
    closes: () => requests.filter(([action]) => action === 'close').map(([, body]) => body.channel),
    tab: (n: number) => shell.getByRole('tab', { name: new RegExp(`^终端 ${n}\\b`) }),
    screen: shell.locator('.workspace-shell-run:not([hidden]) .xterm-accessibility'),
    rows: shell.locator('.workspace-shell-run:not([hidden]) .xterm-rows'),
    cursor: shell.locator('.workspace-shell-run:not([hidden]) .xterm-rows .xterm-cursor'),
    selection: shell.locator('.workspace-shell-run:not([hidden]) .xterm-selection > div'),
    area: shell.locator('.workspace-shell-run:not([hidden]) .xterm-screen'),
    status: shell.locator('.workspace-shell-run:not([hidden])').getByRole('status'),
    async command(text: string) {
      await shell.locator('.workspace-shell-run:not([hidden]) .xterm-helper-textarea').focus();
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
    },
    async close() {
      await server.close();
      await vite.close();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    },
  };
}

export type Station = Awaited<ReturnType<typeof station>>;

export async function selectWord(page: Page, f: Station, text: string) {
  const box = (await f.rows.locator(':scope > div').filter({ hasText: new RegExp(`^${text}\\s*$`) }).last().boundingBox())!;
  await page.mouse.dblclick(box.x + 12, box.y + box.height / 2);
  await expect(f.selection.first()).toBeVisible();
}
