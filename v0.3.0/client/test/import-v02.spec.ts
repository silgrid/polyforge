// carries: v0.3.0/client/src/renderer/settings/ImportV02.tsx, v0.3.0/client/src/renderer/settings/import-v02-client.ts, v0.3.0/client/src/renderer/settings/import-v02.css, v0.3.0/client/src/renderer/App.tsx, v0.3.0/workstation/service/import-v02-upload.ts
// The sidebar workspace menu's 「导入」 and 「导出」 against the real route (workstation/service/import-v02-upload.ts):
// the export tool download with its sha256, a chunked upload that drops and resumes, a reload resumed from the
// unfinished upload, cancelling, and the import and export conversations opening in the session list. Desktop 1440 and
// phone 390. Screenshots go to PF_IMPORT_SHOTS when it is set (lanes/D26-dist/MIG-UP/shots).
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { build } from 'vite';
import { HttpError } from '../../workstation/service/http.ts';
import { createImportV02Upload } from '../../workstation/service/import-v02-upload.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture } from './fixture.mjs';

const shots = process.env.PF_IMPORT_SHOTS;
const cookie = 'pi_web_session=fixture.token';
let server: Server;
let origin: string;
let root: string;
let ws: string;
let route: ReturnType<typeof createImportV02Upload>;
/** Fixture sessions made ahead for the route's store to hand out, and the names the route gave them. */
let premade: string[];
let titles: Map<string, string>;
/**
 * The upload chunks' fate: `delayMs` before the route reads each; `drops` breaks that many next connections, after the
 * answer started. The broken chunk's body is read to its end first: Chromium drops a 2xx that arrives while it is still
 * sending the body once the send then fails, and resends the PUT by itself on another socket (as for a reset before any
 * answer), so the page would never see the break.
 */
const control = { delayMs: 0, drops: 0 };

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const dialog = (page: Page) => page.getByRole('dialog', { name: /^导入 v0\.2 数据 · work$/ });
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function shoot(page: Page, name: string, of: 'page' | 'dialog' = 'page') {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  if (of === 'dialog') await dialog(page).screenshot({ path: join(shots, `${name}.png`) });
  else await page.screenshot({ path: join(shots, `${name}.png`) });
}

async function signIn(page: Page) {
  await page.goto(origin);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function workspaceMenu(page: Page, item?: string) {
  await rail(page).locator('.shell-directory-head').filter({ has: page.locator('summary[aria-label="work 工作空间菜单"]') }).hover();
  await rail(page).locator('summary[aria-label="work 工作空间菜单"]').click();
  const menu = rail(page).getByRole('menu', { name: 'work 工作空间菜单' });
  if (item) await menu.getByRole('menuitem', { name: item, exact: true }).click();
  return menu;
}

/** A fixture session in the workspace for the route's store to hand out next. */
async function premake(page: Page) {
  const reply = await page.request.post(`${origin}/api/agent/new`, { headers: { cookie }, data: { type: 'ensure_session', harness: 'pi', cwd: ws } });
  premade.push((await reply.json()).sessionId);
}

/** A package file on disk (its modification time is the one a reload picks again). */
function packageFile(name: string, size: number) {
  const bytes = randomBytes(size);
  const path = join(root, name);
  writeFileSync(path, bytes);
  return { path, bytes };
}

async function choose(page: Page, button: ReturnType<Page['getByRole']>, path: string) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button.click()]);
  await chooser.setFiles(path);
}

test.use({ viewport: { width: 1440, height: 980 } });
test.beforeAll(async ({}, info) => {
  test.setTimeout(180_000);
  const assets = join(info.project.outputDir, 'import-v02-menu-fixture', 'assets');
  await build({ configFile: false, root: resolve('src/renderer'), base: './', plugins: [react()],
    build: { outDir: assets, emptyOutDir: true }, logLevel: 'warn' });
  server = createFixture({ assets });
  const fallback = server.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
  server.removeListener('request', fallback);
  server.on('request', async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', origin);
    try {
      if (url.pathname.startsWith('/api/import-v02/')) {
        // As station.ts: behind the host login.
        const verify = () => { if (!(req.headers.cookie ?? '').includes(cookie)) throw new HttpError(401, 'Fixture login required.'); };
        verify();
        if (req.method === 'PUT') {
          if (control.drops) {
            control.drops--;
            await once(req.resume(), 'end');
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': '64' });
            res.write('{');
            setTimeout(() => res.destroy(), 20);
            return;
          }
          if (control.delayMs) await delay(control.delayMs);
        }
        if (!await route.handle(req, res, url, { token: 'fixture', verify, origin: new URL(origin) })) json(res, { error: 'Not found.' }, 404);
        return;
      }
      if (url.pathname === '/api/sessions' && req.method === 'GET') {
        const end = res.end.bind(res) as (body: string) => ServerResponse;
        res.end = ((body: string) => {
          const data = JSON.parse(String(body));
          for (const row of data.sessions ?? []) if (titles.has(row.id)) row.name = titles.get(row.id);
          return end(JSON.stringify(data));
        }) as typeof res.end;
      }
      fallback.call(server, req, res);
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      json(res, { error: error instanceof Error ? error.message : 'Fixture failed.', ...(error instanceof HttpError ? error.extra : {}) },
        error instanceof HttpError ? error.status : 500);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server port');
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (!server) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
});

test.beforeEach(async ({ page }) => {
  root = mkdtempSync(join(tmpdir(), 'pf-import-v02-menu-'));
  ws = join(root, 'work');
  mkdirSync(ws);
  premade = [];
  titles = new Map();
  Object.assign(control, { delayMs: 0, drops: 0 });
  const kit = join(root, 'station', 'migrate-v02');
  mkdirSync(join(kit, 'skills', 'export-v02'), { recursive: true });
  writeFileSync(join(kit, 'export-v02.mjs'), '#!/usr/bin/env node\nconsole.log("export");\n');
  writeFileSync(join(kit, 'skills', 'export-v02', 'SKILL.md'), '---\nname: export-v02\n---\n');
  route = createImportV02Upload({
    state: join(root, 'state'),
    station: { host: '0.0.0.0', port: 30141, origin: new URL('http://127.0.0.1:4615') },
    workspaces: {
      registered: () => [{ path: ws, name: 'work' }],
      disabledAt: () => false,
      scope: { pairs: async () => [{ workspace: ws, profile: 'default', project: 'polyforge' }] },
    },
    store: {
      create: (harness, cwd) => ({ id: premade.shift() ?? 'missing', harness, cwd, createdAt: Date.now(), inFlight: false }),
      update: (session, patch) => { if (patch.title) titles.set(session.id, patch.title); },
    },
    available: async harness => harness === 'pi',
    initialOptions: () => undefined,
    // The first message lands in the fixture session as the owner's.
    prompt: (session, text) => {
      void fetch(`${origin}/__fixture/emit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        id: session.id, history: { role: 'user', content: [{ type: 'text', text }] }, event: { type: 'message_end', message: { role: 'user', content: text } } }) });
    },
    kit,
  });
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { empty: true, workspaces: {
    list: [{ path: ws, name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }],
  } } })).ok()).toBe(true);
});

test.afterEach(() => { rmSync(root, { recursive: true, force: true }); });

test('「导入」: the export tool with its sha256, an upload that drops and resumes, then the import conversation opens; 「导出」 opens its own', async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const menu = await workspaceMenu(page);
  await expect(menu.getByRole('menuitem')).toHaveText(['重命名', '配置项目', '重新初始化', '停用', '导入', '导出']);
  await shoot(page, '01-menu-1440');
  await menu.getByRole('menuitem', { name: '导入', exact: true }).click();
  const box = dialog(page);
  await expect(box).toBeVisible();
  // The export tool for the v0.2 workstation: a download, its size and sha256, and where it goes there.
  const kit = box.getByRole('region', { name: '导出工具' });
  const kitBytes = Buffer.from(await (await fetch(`${origin}/api/import-v02/kit`, { headers: { cookie } })).arrayBuffer());
  await expect(kit).toContainText(`export-v02-kit.tar.gz · ${kitBytes.length} B · sha256 ${sha(kitBytes)}`);
  await expect(kit).toContainText('让 AI 核对 sha256 并解压到 /root/.pi/agent/skills/（Claude 为 /root/.claude/skills/），再让 AI 执行导出 skill；导出后在 Pi Web 文件浏览器下载数据包，回到这里上传。');
  const [download] = await Promise.all([page.waitForEvent('download'), kit.getByRole('link', { name: '下载导出工具' }).click()]);
  expect(download.suggestedFilename()).toBe('export-v02-kit.tar.gz');
  expect(sha(readFileSync((await download.path())!))).toBe(sha(kitBytes));
  await shoot(page, '02-import-dialog-1440', 'dialog');

  // 24 MiB, each chunk held back so the page shows it (the first is 1 MiB, the next sized to the speed); one breaks.
  const { path, bytes } = packageFile('pf-v02-export-20261203T100000Z-1a2b3c4d.tar.gz', 24 * 1024 * 1024);
  await premake(page);
  control.delayMs = 1500;
  await choose(page, box.getByRole('button', { name: '选择数据包…' }), path);
  const status = box.getByRole('group', { name: '上传进度' }).getByRole('status');
  await expect(status).toHaveText(/^正在上传 · 1\.0 MB \/ 24\.0 MB（4%）/, { timeout: 10_000 });
  await expect(box.getByRole('button', { name: '取消上传' })).toBeVisible();
  await shoot(page, '03-uploading-1440', 'dialog');
  control.drops = 1;
  await expect(status).toHaveText(/^连接中断（无法连接主机。），1 秒后从 [\d.]+ MB 处接着传（第 1 次重试）…$/, { timeout: 15_000 });
  await shoot(page, '04-retrying-1440', 'dialog');
  control.delayMs = 0;
  // Done: the dialog closes and the import conversation is the open tab, listed under the workspace.
  const pkg8 = sha(bytes).slice(0, 8);
  await expect(box).toHaveCount(0, { timeout: 20_000 });
  await expect(rail(page).getByRole('button', { name: new RegExp(`导入 v0\\.2 数据 · ${pkg8}`) })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(`用 import-v02 skill 导入 v02-import/${pkg8}/import.json`).first()).toBeVisible();
  await shoot(page, '05-import-conversation-1440');

  await premake(page);
  await workspaceMenu(page, '导出');
  await expect(rail(page).getByRole('button', { name: /导出数据 · work/ })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(`用 export-v02 skill 导出当前工作空间 ${ws}`).first()).toBeVisible();
  await shoot(page, '06-export-conversation-1440');
});

test('a reload in the middle of an upload: the dialog lists it and the same file continues; cancelling drops an upload', async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  const { path, bytes } = packageFile('pf-v02-export-20261202T080000Z-89abcdef.tar.gz', 4 * 1024 * 1024);
  control.delayMs = 1200;
  await workspaceMenu(page, '导入');
  await choose(page, dialog(page).getByRole('button', { name: '选择数据包…' }), path);
  await expect(dialog(page).getByRole('group', { name: '上传进度' }).getByRole('status')).toContainText('正在上传 · 1.0 MB', { timeout: 10_000 });
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  control.delayMs = 0;
  await workspaceMenu(page, '导入');
  const pending = dialog(page).getByRole('region', { name: '未完成的上传' });
  await expect(pending.getByRole('listitem')).toHaveText(/pf-v02-export-20261202T080000Z-89abcdef\.tar\.gz已传 1\.0 MB \/ 4\.0 MB（25%）/);
  await shoot(page, '07-resume-pending-1440', 'dialog');
  // Another file is refused for this upload; the same one continues from the host's bytes.
  const other = packageFile('other.tar.gz', 1024);
  await choose(page, pending.getByRole('button', { name: '选同一文件继续…' }), other.path);
  await expect(dialog(page).getByRole('alert')).toContainText('所选文件与未完成的上传「pf-v02-export-20261202T080000Z-89abcdef.tar.gz」不一致');
  await premake(page);
  await choose(page, pending.getByRole('button', { name: '选同一文件继续…' }), path);
  await expect(dialog(page)).toHaveCount(0, { timeout: 20_000 });
  await expect(rail(page).getByRole('button', { name: new RegExp(`导入 v0\\.2 数据 · ${sha(bytes).slice(0, 8)}`) })).toBeVisible({ timeout: 15_000 });

  // Cancel: the partial upload goes; nothing is listed afterwards.
  control.delayMs = 1500;
  await workspaceMenu(page, '导入');
  await choose(page, dialog(page).getByRole('button', { name: '选择数据包…' }), packageFile('cancel.tar.gz', 3 * 1024 * 1024).path);
  await expect(dialog(page).getByRole('button', { name: '取消上传' })).toBeVisible();
  await dialog(page).getByRole('button', { name: '取消上传' }).click();
  await expect(dialog(page).getByRole('button', { name: '选择数据包…' })).toBeVisible({ timeout: 10_000 });
  await expect(dialog(page).getByRole('region', { name: '未完成的上传' })).toHaveCount(0);
});

test.describe('phone 390', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('the menu, the dialog and the upload fit a phone; the import conversation opens', async ({ page }) => {
    test.setTimeout(90_000);
    await signIn(page);
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await workspaceMenu(page);
    await shoot(page, '10-menu-390');
    await rail(page).getByRole('menu', { name: 'work 工作空间菜单' }).getByRole('menuitem', { name: '导入', exact: true }).click();
    await expect(dialog(page)).toBeVisible();
    const overflow = await dialog(page).evaluate(element => element.scrollWidth - element.clientWidth);
    expect(overflow).toBe(0);
    await shoot(page, '11-import-dialog-390');
    const { path, bytes } = packageFile('pf-v02-export-phone.tar.gz', 3 * 1024 * 1024);
    await premake(page);
    control.delayMs = 1200;
    await choose(page, dialog(page).getByRole('button', { name: '选择数据包…' }), path);
    await expect(dialog(page).getByRole('group', { name: '上传进度' }).getByRole('status')).toContainText('正在上传 · 1.0 MB / 3.0 MB（33%）', { timeout: 10_000 });
    await shoot(page, '12-uploading-390');
    control.delayMs = 0;
    await expect(dialog(page)).toHaveCount(0, { timeout: 20_000 });
    await expect(page.getByText(`用 import-v02 skill 导入 v02-import/${sha(bytes).slice(0, 8)}/import.json`).first()).toBeVisible({ timeout: 15_000 });
    await shoot(page, '13-import-conversation-390');
  });
});
