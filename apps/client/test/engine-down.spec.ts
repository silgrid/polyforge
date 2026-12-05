// carries: apps/workstation/service/src.ts, apps/workstation/service/engine-state.ts, apps/workstation/service/station-pf.ts, apps/workstation/service/settings-service.ts, apps/client/src/renderer/settings/SettingsPolyforge.tsx, apps/client/src/renderer/settings/SettingsWorkspaces.tsx
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { build } from 'vite';

// dev.28's recoverability on the real station (polyforge#286 dev.29): the host service started as the launcher starts it
// (workstation/service/src.ts, the pf engine in its process), its configuration broken the way an owner breaks it — a
// workspace mapped in the default AIHub whose folder was deleted — so the engine refuses to start. The page opens,
// Settings says why without naming a Cell, the workspace's projects are cleared there, and the engine runs again.

const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866) + 11;
const base = `http://127.0.0.1:${port}`;
const password = 'engine-down-secret';
const banned = /工作站|客户端|宿主机|Cell/;
let station: ChildProcess | undefined;
let root = '';
let said = '';
let socket = '';
let config = '';

test.describe.configure({ mode: 'serial' });

const status = () => new Promise<number>(done => request({ socketPath: socket, path: '/status' }, res => {
  res.resume();
  res.once('end', () => done(res.statusCode ?? 0));
}).once('error', () => done(0)).end());

test.beforeAll(async () => {
  test.setTimeout(240_000);
  root = await mkdtemp(join(tmpdir(), 'pf-engine-down-'));
  const state = join(root, 'state');
  const home = join(state, 'home');
  const workspace = join(root, 'workspace');
  const gone = join(workspace, 'demo');
  const web = join(root, 'web');
  const data = join(state, 'polyforge-data');
  const configDir = join(state, 'polyforge-config', 'polyforge');
  socket = join(data, 'daemon.sock');
  config = join(configDir, 'cli.toml');
  for (const path of [home, workspace, configDir]) await mkdir(path, { recursive: true });
  await writeFile(config, `server = "http://127.0.0.1:9"\napi_key = "k-engine-down"\nuser_id = "usr_owner"\n\n[workspace."${gone}"]\nprojects = ["demo"]\n`, { mode: 0o600 });
  await writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [{ path: gone, name: 'demo', addedAt: '2026-12-04T00:00:00.000Z' }] }));
  await build({ configFile: 'vite.web.config.ts', logLevel: 'warn', build: { outDir: web, emptyOutDir: true } });
  const service = resolve('../workstation/service');
  station = spawn(process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning', join(service, 'src.ts'),
    '--config', config, '--data-dir', data, '--workflows-dir', resolve('../../workflows'), '--pi-bin', '/nonexistent/pi',
    '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0'], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(state, 'polyforge-config'), POLYFORGE_DATA_DIR: data,
      PF_DAEMON_SOCKET: socket, PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: base, PF_STATION_HOST: '127.0.0.1',
      PF_STATION_PORT: String(port), PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspace, PF_STATION_WEB: web,
      PF_STATION_PF: join(root, 'absent-pf') },
  });
  station.stdout!.on('data', chunk => { said += chunk; });
  station.stderr!.on('data', chunk => { said += chunk; });
  for (const until = Date.now() + 60_000; !said.includes('refusing to start') || !said.includes('Workstation listening');) {
    if (station.exitCode !== null || Date.now() > until) throw new Error(`the station did not come up with its engine refused:\n${said}`);
    await new Promise(done => setTimeout(done, 100));
  }
});
test.afterAll(async () => {
  test.setTimeout(90_000);
  // The station writes its data directory until it has exited: wait for the exit (SIGKILL after 30 s) before removing it,
  // or a slow shutdown under load races the rm (ENOTEMPTY, the dev.29 release run's verify).
  if (station && station.exitCode === null && station.signalCode === null) {
    const exited = new Promise<void>(done => station!.once('exit', () => done()));
    station.kill('SIGTERM');
    const timer = setTimeout(() => station?.kill('SIGKILL'), 30_000);
    await exited;
    clearTimeout(timer);
  }
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
/** AIHub › 连接 and 工作空间, pages of 设置's navigation (dev.30). */
const tab = (page: Page, name: 'AIHub' | '工作空间') => settings(page).getByRole('navigation', { name: '设置分类' })
  .getByRole('button', { name: name === 'AIHub' ? '连接' : name, exact: true });

async function openSettings(page: Page) {
  await page.goto(`${base}/app/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill(password);
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '连接', exact: true }).click();
}

test('an engine refused by its configuration: the page opens, Settings says why and fixes it, the engine runs again', async ({ page }) => {
  test.setTimeout(120_000);
  expect(await status(), 'no engine socket while the engine is refused').toBe(0);
  await openSettings(page);

  // AIHub: the reason, one sentence naming no Cell; the default AIHub's execution closed by it.
  await tab(page, 'AIHub').click();
  const reason = settings(page).getByRole('alert').filter({ hasText: 'pf 执行引擎未运行' });
  await expect(reason).toContainText('demo');
  await expect(reason).toContainText('在设置里修正配置后，它会自动重新启动。');
  expect(await reason.textContent()).not.toMatch(banned);
  await expect(settings(page)).toContainText('已禁用：pf 执行引擎未运行');

  // 工作空间: demo still maps a project in the default AIHub; its project list cannot be read without the engine, so the
  // names are typed — cleared and Enter unmaps it, written to the file at once.
  await tab(page, '工作空间').click();
  await expect(settings(page).getByRole('alert').filter({ hasText: 'pf 执行引擎未运行' })).toBeVisible();
  const detail = settings(page).getByRole('region', { name: '工作空间详情' });
  const binding = detail.getByRole('region', { name: 'AIHub default' });
  const names = binding.getByRole('textbox', { name: '项目名（逗号或空格分隔）' });
  await expect(names).toHaveValue('demo');
  expect(await detail.textContent()).not.toMatch(banned);
  await names.fill('');
  await names.press('Enter');
  await expect.poll(async () => (await readFile(config, 'utf8')).includes('[workspace.'), { timeout: 10_000 }).toBe(false);

  // The engine starts again right after that write (no restart of the host).
  await expect.poll(status, { timeout: 30_000, message: said }).toBe(200);
  await page.reload();
  await openSettingsAgain(page);
  await tab(page, 'AIHub').click();
  await expect(settings(page).getByRole('alert').filter({ hasText: 'pf 执行引擎未运行' })).toHaveCount(0);
  await expect(settings(page)).not.toContainText('已禁用：pf 执行引擎未运行');
});

/** After a reload the page is signed in already: Settings again. */
async function openSettingsAgain(page: Page) {
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '连接', exact: true }).click();
}
