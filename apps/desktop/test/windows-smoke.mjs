// Usage: node windows-smoke.mjs DIRECTORY (the one holding the development installer).
// It installs, runs, upgrades and removes the app of this Windows account, so the account must not have it.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { _electron as playwrightElectron, expect as baseExpect } from '@playwright/test';
import { DEV_PRODUCT_NAME } from '../scripts/client-identity.mjs';
import { addFromLauncher, fakeHost, quit } from './fake-host.mjs';
import { smokeEvidence } from './smoke-evidence.mjs';

assert.equal(process.platform, 'win32', 'This smoke installs the Windows app: run it on Windows.');
// PowerShell 7 hands its module path down, and Windows PowerShell, which the installer finds running copies with, can fail on it.
delete process.env.PSModulePath;

const { APPDATA, LOCALAPPDATA } = process.env;
const installDir = join(LOCALAPPDATA, 'Programs', 'polyforge-client-dev');
const executablePath = join(installDir, `${DEV_PRODUCT_NAME}.exe`);
const shortcut = join(APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${DEV_PRODUCT_NAME}.lnk`);
const userData = join(APPDATA, DEV_PRODUCT_NAME);
const present = paths => paths.filter(path => existsSync(path));
assert.deepEqual(present([installDir, shortcut, userData]), [], `${DEV_PRODUCT_NAME} is already on this account.`);
const directory = resolve(process.argv[2]);
const installers = readdirSync(directory).filter(name => name.endsWith('.exe'));
assert.equal(installers.length, 1, `one installer in ${directory}: ${installers}`);
const installer = join(directory, installers[0]);

const evidence = smokeEvidence('windows-smoke');
const electron = evidence.electron(playwrightElectron);
const expect = baseExpect.configure({ timeout: 60_000 });
const run = async (file, args = []) => {
  evidence.log(`run ${file} ${args.join(' ')}`);
  await promisify(execFile)(file, args, { timeout: 240_000 });
};
const step = async (name, page) => {
  if (page) await page.screenshot({ path: join(evidence.dir, `${name}.png`) });
  evidence.log(name);
  console.log(`ok ${name}`);
};
// What 设置 › 应用 › 已安装的应用 lists and runs.
function uninstallEntry() {
  const { stdout } = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' | Where-Object DisplayName -like '${DEV_PRODUCT_NAME} *' |
      Select-Object DisplayName, QuietUninstallString | ConvertTo-Json -Compress`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  return stdout.trim() ? JSON.parse(stdout) : undefined;
}

let server;
const host = await fakeHost(async listener => {
  server = createServer(listener).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}, '办公室', 'office key ✓');
let app, crashes;
async function launch() {
  app = await electron.launch({ executablePath, timeout: 120_000 });
  const seen = crashes = [];
  const watch = page => page.on('crash', () => seen.push(page.url()));
  app.on('window', watch);
  app.windows().forEach(watch);
}
async function hostPage() {
  const find = () => app.windows().find(page => page.url() === `${host.origin}/app/`);
  await expect.poll(() => !!find()).toBe(true);
  await expect(find().getByText('已登录')).toBeVisible();
  return find();
}
const windows = () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().map(window => window.isMinimized() ? 'minimized' : window.isVisible() ? 'shown' : 'hidden'));
async function leave() {
  assert.deepEqual(crashes, []);
  await quit(app, 30_000);
}

try {
  await run(installer, ['/S']);
  assert.deepEqual(present([executablePath, shortcut]), [executablePath, shortcut]);
  const { version } = JSON.parse(readFileSync(join(installDir, 'resources', 'release.json'), 'utf8'));
  assert.equal(uninstallEntry()?.DisplayName, `${DEV_PRODUCT_NAME} ${version}`);
  await step('1-installed');

  await launch();
  const launcher = await app.firstWindow();
  await expect(launcher.getByRole('heading', { name: '连接主机' })).toBeVisible();
  assert.equal(await app.evaluate(({ app: main }) => main.getPath('userData')), userData);
  await step('2-first-start', launcher);
  await addFromLauncher(launcher, host.label, host.origin, host.key);
  await step('3-host-added', await hostPage());
  await leave();

  await launch();
  await step('4-host-kept-after-restart', await hostPage());
  await run(executablePath);
  await expect.poll(windows).toEqual(['shown']);
  await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0].minimize());
  await expect.poll(windows).toEqual(['minimized']);
  await run(executablePath);
  await expect.poll(windows).toEqual(['shown']);
  await step('5-second-start-shows-the-open-window', await hostPage());

  assert.deepEqual(crashes, []);
  const running = app.process();
  await run(installer, ['/S']);
  await expect.poll(() => running.exitCode).not.toBeNull();
  await launch();
  await step('6-host-kept-after-upgrade', await hostPage());
  await leave();

  const [, uninstaller, args] = /^"(.+)" (.+)$/.exec(uninstallEntry().QuietUninstallString);
  await run(uninstaller, args.split(' '));
  // The uninstaller goes on in a copy of itself after this one has exited.
  await expect.poll(() => present([installDir, shortcut])).toEqual([]);
  await expect.poll(uninstallEntry).toBeUndefined();
  assert.deepEqual(present([join(userData, 'remote-workstations.json')]), [join(userData, 'remote-workstations.json')]);
  await step('7-uninstalled');
} catch (error) {
  await evidence.fail(error);
  throw error;
} finally {
  await app?.close();
  server.closeAllConnections();
  server.close();
}
