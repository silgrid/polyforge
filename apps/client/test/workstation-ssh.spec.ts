// carries: apps/client/src/renderer/settings/WorkstationDialog.tsx, apps/client/src/renderer/settings/RemoteInstallSteps.tsx, apps/client/src/renderer/settings/SettingsWorkstations.tsx, apps/client/src/renderer/client-workstations.ts, apps/client/src/renderer/workstations.css, apps/client/src/shared/workstation-copy.ts
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { goToSettings, hostTab, showHostTab } from './settings-nav.ts';
import { aihubReason } from '../src/shared/bundle-update-reasons.ts';
import { centre, regionAt } from './app-region.ts';
import type { PrecheckResult, RemoteInstallEvent } from '../src/shared/client-app-bridge.ts';
import { authorizedKeyCommand } from '../src/shared/workstation-install.ts';
import { WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';
import { screens } from './screens.ts';

// 「添加远程主机」's SSH wizard and Settings → 主机's resource limits, against fake bridges in the page: the Mac app's
// host list (polyforgeClient.workstations), its SSH install (polyforgeClient.remoteInstall) and, on this Mac's own host,
// polyforgeLocalWorkstation. Every call is recorded; a test queues the next results through window.__fakeResults (an
// array is used up one call at a time) and sends install events through window.__emit.
type Row = { id: string; local: boolean; name: string; origin: string; current: boolean; status: string; proxy?: string; ca?: { fingerprint: string } };
type Call = [string, ...unknown[]];
// chrome: the Mac app's inset title bar (polyforgeClient.windowChrome, main/window-chrome.ts), whose toolbar row moves the window.
// localMode: the run mode the local bridge reports (LocalHostModeState); setHostMode keeps what it saves.
type Fake = { rows: Row[]; remote?: 'full' | 'partial' | 'none'; local?: Record<string, unknown>; localMode?: Record<string, unknown>; chrome?: boolean };

const { ssh, check, docker, installer: installerCopy, resources, aihub: aihubCopy, settings: settingsCopy } = WORKSTATION_COPY;
const localRow = (current = true): Row => ({ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', current, status: 'online' });
const office: Row = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: 'https://office.example.com:8443', current: false, status: 'online' };
const lab: Row = { id: 'r-fedcba9876543210', local: false, name: '实验室', origin: 'http://lab.example.com:30141', current: false, status: 'online' };
// The app's installer from the channel's signed manifest (main/installer-source.ts): the command checks its sha256.
const installer = { url: 'https://dl.example.com/channels/dev/installer/polyforge-host-installer-v0.3.0-dev.19.tar.gz', version: 'v0.3.0-dev.19',
  sha256: 'ab'.repeat(32), size: 15000 };
const download = `curl -fsSL --proto '=https' -o polyforge-host-installer.tar.gz '${installer.url}' && ` +
  `printf '%s  %s\\n' ${installer.sha256} polyforge-host-installer.tar.gz | sha256sum -c --quiet && ` +
  'tar -xzf polyforge-host-installer.tar.gz && cd polyforge-host-installer';
const generatedKey = 'Qm9ndXMta2V5LWZvci10aGUtc3BlYy0wMTIzNDU2Nzg5';
const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBogusPublicKeyForTheSpec0123456789abcdefABCD polyforge-mac-20261201';
const identity = { publicKey, fingerprint: 'SHA256:Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE', appendCommand: authorizedKeyCommand(publicKey) };
const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:c2VydmVyLWtleS1uZXctMDEyMzQ1Njc4OWFiY2RlZmdo' };
const oldHostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:c2VydmVyLWtleS1vbGQtMDEyMzQ1Njc4OWFiY2RlZmdo' };
const facts = { system: 'Ubuntu 24.04.1 LTS', cpus: 8, memoryMiB: 32768, docker: '29.1.2', compose: '2.40.3' };
const passing: PrecheckResult = {
  facts, hosts: [], checks: [
    { id: 'root', status: 'pass', message: check.root.pass },
    { id: 'os', status: 'pass', message: check.os.pass(facts.system, 8, '32 GiB') },
    { id: 'docker', status: 'pass', message: check.docker.pass('29.1.2') },
    { id: 'compose', status: 'pass', message: check.compose.pass('2.40.3') },
    { id: 'port', status: 'pass', message: check.port.pass(8443) },
    { id: 'disk', status: 'pass', message: check.disk.pass('41 GiB') },
  ],
};
const password = 'hunter2-only-once';

const menuSummary = (page: Page) => page.locator('.shell-station-menu summary');
const addDialog = (page: Page) => page.getByRole('dialog', { name: '添加远程主机' });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __fakeCalls: Call[] }).__fakeCalls);
const named = async (page: Page, name: string) => (await calls(page)).filter(call => call[0] === name).map(call => call.slice(1));
const setResults = (page: Page, results: Record<string, unknown>) =>
  page.evaluate(next => { Object.assign((window as unknown as { __fakeResults: object }).__fakeResults, next); }, results);
const emit = (page: Page, event: RemoteInstallEvent) =>
  page.evaluate(value => (window as unknown as { __emit: (event: unknown) => void }).__emit(value), event);

async function fakeApp(page: Page, fake: Fake) {
  await page.addInitScript(({ rows, installer, key, remote, local, localMode, identity, passing, chrome }) => {
    const win = window as unknown as Record<string, unknown>;
    const calls: unknown[][] = [];
    const listeners = new Set<(event: unknown) => void>();
    const results: Record<string, unknown> = {};
    win.__fakeCalls = calls;
    win.__fakeResults = results;
    win.__emit = (event: unknown) => { for (const listener of listeners) listener(event); };
    const record = (name: string, ...args: unknown[]) => { calls.push([name, ...args]); };
    // A call the dialog may abandon carries its `attempt`: recorded on its own ('<name>-attempt'), the input without it.
    const withAttempt = (name: string, input: unknown) => {
      const { attempt, ...rest } = input as { attempt?: unknown };
      record(name, rest);
      if (attempt !== undefined) record(`${name}-attempt`, attempt);
    };
    const next = (name: string, fallback: unknown) => {
      const value = results[name];
      if (Array.isArray(value)) return value.length ? value.shift() : fallback;
      return value ?? fallback;
    };
    // A result that never settles, e.g. a restart that reloads the page instead.
    const settle = (value: unknown) => value === 'pending' ? new Promise(() => {}) : Promise.resolve(value);
    let runs = 0;
    const lastRun: Record<string, string> = {};
    const remoteInstall = {
      identity: async () => { record('identity'); return identity; },
      targets: async () => { record('targets'); return next('targets', {}); },
      connect: async (input: unknown) => { withAttempt('connect', input); return settle(next('connect', { ok: true, session: 's-1', hostKey: {}, keyAdded: false })); },
      // A test's PrecheckResult comes back as the bridge's SshResult.
      precheck: async (session: string, plan: unknown) => {
        record('precheck', session, plan);
        const value = next('precheck', passing);
        if (value === 'pending') return settle(value);
        return 'ok' in (value as object) ? value : { ok: true, ...(value as object) };
      },
      hosts: async (session: string) => { record('hosts', session); return next('hosts', { ok: true, facts: passing.facts, hosts: [] }); },
      installDocker: async (session: string, options: unknown) => {
        record('installDocker', session, options);
        lastRun.docker = `d-${++runs}`;
        return next('installDocker', { ok: true, run: lastRun.docker });
      },
      connectExisting: async (session: string, input: unknown) => { record('connectExisting', session, input); return next('connectExisting', { ok: true, id: 'r-2222222222222222' }); },
      startExisting: async (session: string, input: unknown) => { record('startExisting', session, input); return next('startExisting', { ok: true, id: 'r-3333333333333333' }); },
      install: async (session: string, input: unknown) => {
        record('install', session, input);
        lastRun.host = `r-${++runs}`;
        return next('install', { ok: true, run: lastRun.host });
      },
      // Like the main process: Ctrl-C ends the run, whose 'done' arrives before cancel resolves.
      cancel: async (run: string) => {
        record('cancel', run);
        const kind = run.startsWith('d-') ? 'docker' : 'host';
        (win.__emit as (event: unknown) => void)({ run, kind, type: 'done', result: { ok: false, code: 'cancelled', message: '已取消。已开始的步骤可能留在服务器上，之后可以重新运行。' } });
      },
      // 'hold': the reply waits for window.__release(), so a test sees the page while docker update runs.
      updateResources: async (...args: unknown[]) => {
        record('updateResources', ...args);
        const value = next('updateResources', { ok: true });
        if (value !== 'hold') return value;
        await new Promise(resolve => { win.__release = resolve; });
        return { ok: true };
      },
      fetchHostCa: async (id: string) => { record('fetchHostCa', id); return next('fetchHostCa', { ok: true, fingerprint: 'EF:52' }); },
      onEvent: (listener: (event: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      close: async (session: string) => { record('close', session); },
    };
    win.polyforgeClient = {
      setThemeSource() {},
      ...(chrome && { windowChrome: { titleBar: 'inset', trafficLights: { width: 78 }, fullScreen: false, onFullScreenChange: () => () => {} } }),
      workstations: {
        list: async () => rows,
        refresh: async () => rows,
        onChange: () => () => {},
        generateKey: async () => { record('generateKey'); return key; },
        test: async (input: unknown) => { withAttempt('test', input); return settle(next('test', { ok: true })); },
        add: async (draft: unknown) => { withAttempt('add', draft); return settle(next('add', { ok: true, id: 'r-1111111111111111' })); },
        abort: async (attempt: string) => { record('abort', attempt); },
        open: async (id: string) => { record('open', id); return { ok: true }; },
        update: async (id: string, change: unknown) => { record('update', id, change); return next('update', { ok: true }); },
        remove: async () => ({ ok: true }),
        signInAgain: async () => ({ ok: true }),
        installerSource: async () => installer,
      },
      ...(remote === 'full' && { remoteInstall }),
      ...(remote === 'partial' && { remoteInstall: { connect: remoteInstall.connect } }),
    };
    if (!local) return;
    win.polyforgeLocalWorkstation = {
      update: async () => {},
      resources: async () => { record('resources'); return next('resources', local); },
      setResources: async (limits: unknown) => { record('setResources', limits); return next('setResources', { ok: true }); },
      restartLocal: async () => { record('restartLocal'); return settle(next('restartLocal', 'pending')); },
      ...(localMode && {
        hostMode: async () => { record('hostMode'); return { ...localMode }; },
        setHostMode: async (change: { mode: string; openAtLogin: boolean }) => {
          record('setHostMode', change);
          const result = next('setHostMode', { ok: true }) as { ok: boolean };
          if (result.ok) Object.assign(localMode, { saved: change.mode, openAtLogin: change.openAtLogin });
          return result;
        },
        restartForMode: async () => { record('restartForMode'); return settle(next('restartForMode', 'pending')); },
      }),
    };
  }, { rows: fake.rows, installer, key: generatedKey, remote: fake.remote ?? 'full', local: fake.local, localMode: fake.localMode, identity, passing,
    chrome: fake.chrome });
}

async function openSignedIn(page: Page, fake: Fake) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await fakeApp(page, fake);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openAdd(page: Page, fake: Fake = { rows: [localRow(), office] }) {
  await openSignedIn(page, fake);
  await menuSummary(page).click();
  await page.getByRole('group', { name: '主机', exact: true }).getByRole('button', { name: '添加远程主机' }).click();
  return addDialog(page);
}

/** Fills the host fields (the published port stays 8443); the SSH server follows the address. */
async function fillHost(page: Page, address = 'office2.example.com') {
  const add = addDialog(page);
  await add.getByLabel('主机名称').fill('新办公室');
  await add.getByLabel('主机地址').fill(address);
}

/** The read-only access address under the protocol | host | port row. */
const accessLine = (page: Page) => addDialog(page).getByText(/^访问地址：/);

/** Light and dark screenshots; SSH_SHOTS_DIR collects them for the hand-off, else the test's output folder. */
async function shoot(page: Page, info: TestInfo, name: string) {
  const dir = process.env.SSH_SHOTS_DIR;
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: dir ? join(dir, `${name}-${scheme}.png`) : info.outputPath(`${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

/** Neither the page's storage, the host's saved UI state nor the console holds `secret`. */
async function expectNowhere(page: Page, logs: readonly string[], secret: string) {
  const stored = await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));
  expect(stored).not.toContain(secret);
  expect(await (await page.request.get('/api/client-state')).text()).not.toContain(secret);
  expect(logs.join('\n')).not.toContain(secret);
}

const steps = (page: Page) => addDialog(page).getByRole('list', { name: '安装步骤' });
const currentStep = (page: Page) => steps(page).locator('[aria-current="step"]');

test.use({ viewport: { width: 1280, height: 1000 } });

test('the wizard: the form with root and the app key, a first fingerprint, the precheck, the live log, then the new host opens', async ({ page, context }, info) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const logs: string[] = [];
  page.on('console', message => logs.push(message.text()));
  const add = await openAdd(page);
  await expect(steps(page).getByRole('listitem')).toHaveText(['①填信息', '②登录', '③预检结果', '④安装日志', '⑤完成']);
  await expect(currentStep(page)).toHaveText('①填信息');
  await expect(add.getByLabel('主机名称')).toBeFocused();
  // SSH: the server follows the address until edited, port 22, root with the reason beside it.
  const login = add.getByRole('region', { name: 'SSH 登录' });
  await expect(login.getByLabel('SSH 端口')).toHaveValue('22');
  await expect(login.getByLabel('用户', { exact: true })).toHaveValue('root');
  await expect(login.getByText(ssh.userHint)).toBeVisible();
  await expect(login.getByLabel('用户', { exact: true })).toHaveAccessibleDescription(ssh.userHint);
  await expect(login.getByRole('radio', { name: '应用公钥' })).toBeChecked();
  await expect(login.getByRole('radio', { name: '密码（只用这一次，不保存）' })).not.toBeChecked();
  // Filled first: a field's error under it would move the buttons between press and release.
  await fillHost(page);
  await expect(login.getByLabel('服务器')).toHaveValue('office2.example.com');
  await expect(accessLine(page)).toHaveText('访问地址：https://office2.example.com:8443');
  // The command already carries the key: no 应用公钥 or 指纹 rows above it, the sentence, the command and both copies stay.
  const key = login.getByRole('group', { name: '应用公钥' });
  await expect(key.getByRole('term')).toHaveCount(0);
  await expect(key.getByRole('definition')).toHaveCount(0);
  await expect(key.getByText(identity.fingerprint)).toHaveCount(0);
  await expect(key.getByText(/指纹/)).toHaveCount(0);
  await expect(key.getByText(ssh.appendHint)).toBeVisible();
  await expect(key.getByLabel('复制追加命令')).toHaveText(identity.appendCommand);
  await key.getByRole('button', { name: '复制追加命令' }).click();
  await expect(key.getByRole('status')).toHaveText('已复制追加命令。');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(identity.appendCommand);
  await key.getByRole('button', { name: '复制公钥' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(publicKey);
  // The limits are optional: blank is the server's 70 %.
  await expect(add.getByLabel('CPU 上限（核）')).toHaveAttribute('placeholder', '默认 70%');
  await expect(add.getByLabel('内存上限（MiB）')).toHaveValue('');
  // The built-in AIHub under the limits, off unless ticked.
  const aihub = add.getByRole('checkbox', { name: aihubCopy.start });
  await expect(aihub).not.toBeChecked();
  await expect(aihub).toHaveAccessibleDescription(aihubCopy.hint);
  // 「手动安装」 is folded away.
  const manual = add.locator('details', { hasText: ssh.manualInstall });
  await expect(manual).not.toHaveAttribute('open', '');
  await expect(add.getByLabel('安装命令')).toBeHidden();
  await shoot(page, info, 'ssh-1-form');

  // ② An unknown server: its fingerprint and the command to compare it, nothing trusted yet.
  await setResults(page, { connect: [{ ok: false, code: 'host-unknown', message: ssh.fail['host-unknown'], hostKey },
    { ok: true, session: 's-1', hostKey, keyAdded: false }] });
  await add.getByRole('button', { name: '登录并检查' }).click();
  await expect(currentStep(page)).toHaveText('②登录');
  const card = add.getByRole('region', { name: '首次连接 office2.example.com:22' });
  await expect(card.getByRole('definition')).toHaveText(`ssh-ed25519 ${hostKey.fingerprint}`);
  await expect(card.getByLabel(ssh.verifyHint)).toHaveText('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub');
  await shoot(page, info, 'ssh-2-fingerprint');
  expect(await named(page, 'connect')).toEqual([[{ host: 'office2.example.com', port: 22, user: 'root', auth: { method: 'key' } }]]);
  await add.getByRole('button', { name: '信任并继续' }).click();

  // ③ All checks pass: the default limits and 开始安装.
  await expect(currentStep(page)).toHaveText('③预检结果');
  expect((await named(page, 'connect'))[1]).toEqual([{ host: 'office2.example.com', port: 22, user: 'root', auth: { method: 'key' },
    trust: hostKey.fingerprint }]);
  expect(await named(page, 'precheck')).toEqual([['s-1', { scheme: 'https', host: 'office2.example.com', port: 8443,
    dataDir: '~/polyforge/新办公室/data', workspaceDir: '~/polyforge/新办公室/workspace' }]]);
  const checks = add.getByRole('list', { name: '预检结果' });
  await expect(checks.getByRole('listitem')).toHaveCount(6);
  await expect(checks.getByRole('img', { name: '通过' })).toHaveCount(6);
  await expect(add.getByText('资源上限：CPU 5 核、内存 22.4 GiB（服务器的 70%）')).toBeVisible();
  await expect(add.getByText(aihubCopy.summary(false))).toBeVisible();
  await shoot(page, info, 'ssh-3-precheck');
  await add.getByRole('button', { name: '开始安装' }).click();

  // ④ The live log follows its end; the phases move on.
  await expect(currentStep(page)).toHaveText('④安装日志');
  expect(await named(page, 'install')).toEqual([['s-1', { name: '新办公室', key: { kind: 'new', key: generatedKey }, plan: {
    scheme: 'https', host: 'office2.example.com', port: 8443, dataDir: '~/polyforge/新办公室/data', workspaceDir: '~/polyforge/新办公室/workspace' } }]]);
  const run = 'r-1';
  await emit(page, { run, kind: 'host', type: 'phase', phase: 'download' });
  await emit(page, { run, kind: 'host', type: 'phase', phase: 'install' });
  await emit(page, { run, kind: 'host', type: 'log', stream: 'out', lines: Array.from({ length: 80 }, (_, index) => `step ${index + 1}`) });
  // The installer's own steps (download, load, health check) show under the phases while 「安装」 runs.
  const progress = add.locator('.workstation-dialog-progress');
  await emit(page, { run, kind: 'host', type: 'log', stream: 'out', lines: [
    'Downloading the host image polyforge-base-0.3.0-dev.19-amd64.tar.zst (137 MB, 10 connections)...'] });
  await expect(progress).toHaveText('正在下载主机镜像（137 MB）…');
  await emit(page, { run, kind: 'host', type: 'log', stream: 'out', lines: ['Loading the host image into Docker...',
    'Host image: 0.3.0-dev.19 (base level 1, image 0123456789ab)',
    'Starting the host (waiting up to 300 s for it to report healthy, up to 2000 s while a new Bundle is on trial)...'] });
  const log = add.getByRole('log', { name: '安装日志' });
  await expect(log).toContainText('Starting the host (waiting up to 300 s for it to report healthy');
  await expect(progress).toHaveText('正在启动主机，等待健康检查…');
  // Not asked for, the AIHub has nothing to say when the installer finishes.
  await emit(page, { run, kind: 'host', type: 'log', stream: 'out', lines: ['Resources: cpus=5 memory=22937m'] });
  await expect(log).toContainText('Resources: cpus=5 memory=22937m');
  await expect(add.locator('.workstation-dialog-warning')).toHaveCount(0);
  await expect.poll(() => log.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
  const phases = add.locator('.workstation-dialog-phases li');
  await expect(phases).toHaveText(['下载', '安装', '验证', '打开']);
  await expect(add.locator('.workstation-dialog-phases [aria-current="step"]')).toHaveText('安装');
  await expect(add.getByText(/^已用 \d\d:\d\d$/)).toBeVisible();
  await expect(add.getByRole('button', { name: '取消安装' })).toBeVisible();
  await shoot(page, info, 'ssh-4-log');

  // ⑤ The app added and opened the host: the dialog says so, ends the session and goes.
  await emit(page, { run, kind: 'host', type: 'phase', phase: 'verify' });
  await emit(page, { run, kind: 'host', type: 'phase', phase: 'open' });
  await emit(page, { run, kind: 'host', type: 'done', result: { ok: true, id: 'r-4444444444444444' } });
  await expect(currentStep(page)).toHaveText('⑤完成');
  await expect(add.getByRole('status').filter({ hasText: installerCopy.opening })).toBeVisible();
  await expect(add).toHaveCount(0);
  expect(await named(page, 'close')).toEqual([['s-1']]);
  await expectNowhere(page, logs, generatedKey);
});

// Once on each kind of screen, the design's values through ./screens.ts (a 普通屏 shows them at 13/12).
for (const screen of screens) test.describe(`on a ${screen.name}`, () => {
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('新建 Docker 主机: protocol | host | port on one row, a typed port moves to its field, the access address follows, the key shows and hides', async ({ page, context }, info) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const add = await openAdd(page);
    const scheme = add.getByRole('combobox', { name: '协议', exact: true });
    const address = add.getByLabel('主机地址');
    const port = add.getByLabel('对外端口');
    const key = add.getByLabel('密钥', { exact: true });
    const server = add.getByRole('region', { name: 'SSH 登录' }).getByLabel('服务器');
    const access = accessLine(page);
    // One row in this order, the hint saying the address carries no port, the key on its own line below.
    await expect(scheme).toHaveValue('https');
    await expect(port).toHaveValue('8443');
    const [schemeBox, addressBox, portBox, keyBox] = await Promise.all([scheme, address, port, key].map(field => field.boundingBox()));
    expect(Math.abs(schemeBox!.y + schemeBox!.height / 2 - (addressBox!.y + addressBox!.height / 2))).toBeLessThan(2);
    expect(Math.abs(addressBox!.y - portBox!.y)).toBeLessThan(1);
    expect(schemeBox!.x + schemeBox!.width).toBeLessThanOrEqual(addressBox!.x);
    expect(addressBox!.x + addressBox!.width).toBeLessThanOrEqual(portBox!.x);
    expect(keyBox!.y).toBeGreaterThan(portBox!.y + portBox!.height);
    await expect(address).toHaveAccessibleDescription(/填域名或 IP，不带端口；端口在右边「对外端口」里填。/);
    await expect(access).toHaveText('访问地址：—');

    // The key: read only and hidden; the eye at its right edge shows and hides it, by pointer and by keyboard. (The name
    // first: its error under it would move the eye between press and release.)
    await add.getByLabel('主机名称').fill('新办公室');
    await expect(key).toHaveValue(generatedKey);
    await expect(key).toHaveAttribute('readonly', '');
    await expect(key).toHaveAttribute('type', 'password');
    await expect(add.getByText(WORKSTATION_COPY.dialog.keyHintInstall)).toBeVisible();
    const show = add.getByRole('button', { name: '显示密钥' });
    const hide = add.getByRole('button', { name: '隐藏密钥' });
    const toggleBox = (await show.boundingBox())!;
    expect(toggleBox.x).toBeGreaterThan(keyBox!.x + keyBox!.width / 2);
    expect(toggleBox.x + toggleBox.width).toBeLessThanOrEqual(keyBox!.x + keyBox!.width);
    await show.click();
    await expect(key).toHaveAttribute('type', 'text');
    await expect(show).toHaveCount(0);
    await hide.click();
    await expect(key).toHaveAttribute('type', 'password');
    await key.focus();
    await page.keyboard.press('Tab');
    await expect(show).toBeFocused();
    await page.keyboard.press('Space');
    await expect(key).toHaveAttribute('type', 'text');
    await expect(hide).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(key).toHaveAttribute('type', 'password');
    await expect(show).toBeFocused();
    expect(await named(page, 'connect')).toEqual([]);

    // A port typed into the address counts at once and moves to 对外端口 on blur, with a note; the SSH server follows.
    await address.fill('198.51.100.7:9443');
    await expect(access).toHaveText('访问地址：https://198.51.100.7:9443');
    await address.blur();
    await expect(address).toHaveValue('198.51.100.7');
    await expect(port).toHaveValue('9443');
    await expect(add.getByRole('status').filter({ hasText: '已把端口 9443 移到「对外端口」。' })).toBeVisible();
    await expect(access).toHaveText('访问地址：https://198.51.100.7:9443');
    await expect(server).toHaveValue('198.51.100.7');
    await expect(add.getByRole('alert')).toHaveCount(0);
    // The manual command carries the host and the port apart.
    await add.getByText(ssh.manualInstall).click();
    await expect(add.getByLabel('安装命令')).toContainText("--scheme https --host '198.51.100.7' --port 9443 ");
    await add.locator('.desktop-dialog-body').evaluate(body => { body.scrollTop = body.scrollHeight; });
    await shoot(page, info, 'remote-add-form-lower');
    await add.getByText(ssh.manualInstall).click();
    await add.locator('.desktop-dialog-body').evaluate(body => { body.scrollTop = 0; });
    await shoot(page, info, 'remote-add-form');

    // A pasted URL: the protocol and the port move; the address is the host alone.
    await address.fill('HTTP://Office2.Example.com:8080/');
    await expect(access).toHaveText('访问地址：http://office2.example.com:8080');
    await address.blur();
    await expect(scheme).toHaveValue('http');
    await expect(port).toHaveValue('8080');
    await expect(address).toHaveValue('Office2.Example.com');
    await expect(add.getByRole('status').filter({ hasText: '已把协议设为 HTTP，端口 8080 移到「对外端口」。' })).toBeVisible();
    await expect(add.getByText('HTTP 会明文传输密钥，只适合内网或 VPN。')).toBeVisible();
    // HTTP only on a loopback host (dev.31): this one is refused until HTTPS is chosen.
    await expect(add.getByRole('alert')).toHaveText('远程主机只能用 HTTPS；HTTP 只用于 localhost、127.0.0.0/8 或 ::1。');
    // The access address follows each field; the old 「主机地址的端口应为 …」 cannot happen.
    await port.fill('80');
    await expect(access).toHaveText('访问地址：http://office2.example.com');
    await expect(add.getByRole('status').filter({ hasText: '已把' })).toHaveCount(0);
    await scheme.selectOption('https');
    await expect(access).toHaveText('访问地址：https://office2.example.com:80');
    await port.fill('443');
    await expect(access).toHaveText('访问地址：https://office2.example.com');
    await port.fill('8443');
    await address.fill('office2.example.com');
    await address.blur();
    await expect(access).toHaveText('访问地址：https://office2.example.com:8443');
    await expect(add.getByRole('alert')).toHaveCount(0);
    await expect(add.getByText(/主机地址的端口应为/)).toHaveCount(0);
    // A bad port is the port's own error, and there is no address until it is fixed.
    await port.fill('');
    await port.blur();
    await expect(add.getByRole('alert')).toHaveText('请输入 1 到 65535 之间的端口。');
    await expect(port).toHaveAttribute('aria-invalid', 'true');
    await expect(access).toHaveText('访问地址：—');
    await port.fill('8443');
    // IPv6 is written in brackets and installed so (install-workstation.sh takes it since dev.31).
    await address.fill('2001:DB8::1');
    await expect(access).toHaveText('访问地址：https://[2001:db8::1]:8443');
    await expect(add.getByRole('alert')).toHaveCount(0);
    await add.getByText(ssh.manualInstall).click();
    await expect(add.getByLabel('安装命令')).toContainText("--scheme https --host '[2001:db8::1]' --port 8443 ");
    await add.getByText(ssh.manualInstall).click();
    await address.fill('office.example.com');
    await expect(add.getByRole('alert')).toHaveText('已添加这个连接地址。');

    // The SSH server can differ from the address; the main process gets the same SSH target and plan as before.
    await address.fill('198.51.100.7');
    await port.fill('9443');
    await server.fill('10.0.0.5');
    await address.fill('198.51.100.8');
    await expect(server).toHaveValue('10.0.0.5');
    await add.getByRole('button', { name: '登录并检查' }).click();
    await expect(currentStep(page)).toHaveText('③预检结果');
    expect(await named(page, 'connect')).toEqual([[{ host: '10.0.0.5', port: 22, user: 'root', auth: { method: 'key' } }]]);
    expect(await named(page, 'precheck')).toEqual([['s-1', { scheme: 'https', host: '198.51.100.8', port: 9443,
      dataDir: '~/polyforge/新办公室/data', workspaceDir: '~/polyforge/新办公室/workspace' }]]);
  });
});

test('a password is used for one login: refused, it is gone and shows under its field; accepted, the app key takes over', async ({ page }) => {
  const logs: string[] = [];
  page.on('console', message => logs.push(message.text()));
  const add = await openAdd(page);
  await fillHost(page);
  const login = add.getByRole('region', { name: 'SSH 登录' });
  await login.getByRole('radio', { name: '密码（只用这一次，不保存）' }).check();
  await expect(login.getByRole('group', { name: '应用公钥' })).toHaveCount(0);
  const field = login.getByLabel('密码', { exact: true });
  await expect(field).toHaveAttribute('type', 'password');
  await add.getByRole('button', { name: '登录并检查' }).click();
  await expect(login.getByRole('alert')).toHaveText('请输入密码。');
  expect(await named(page, 'connect')).toEqual([]);

  await field.fill(password);
  await setResults(page, { connect: [{ ok: false, code: 'auth-rejected', message: ssh.passwordRejected }] });
  await add.getByRole('button', { name: '登录并检查' }).click();
  await expect(currentStep(page)).toHaveText('①填信息');
  await expect(login.getByRole('alert')).toHaveText(ssh.passwordRejected);
  await expect(field).toHaveValue('');
  await expect(field).toBeFocused();

  await field.fill(password);
  await setResults(page, { connect: [{ ok: true, session: 's-2', hostKey, keyAdded: true }] });
  await add.getByRole('button', { name: '登录并检查' }).click();
  await expect(currentStep(page)).toHaveText('③预检结果');
  expect(await named(page, 'connect')).toEqual([
    [{ host: 'office2.example.com', port: 22, user: 'root', auth: { method: 'password', password } }],
    [{ host: 'office2.example.com', port: 22, user: 'root', auth: { method: 'password', password } }],
  ]);
  // Back on the form the app key is the way in; the password is not kept anywhere.
  await add.getByRole('button', { name: '返回修改' }).click();
  expect(await named(page, 'close')).toEqual([['s-2']]);
  await expect(login.getByRole('radio', { name: '应用公钥' })).toBeChecked();
  await login.getByRole('radio', { name: '密码（只用这一次，不保存）' }).check();
  await expect(login.getByLabel('密码', { exact: true })).toHaveValue('');
  await expectNowhere(page, logs, password);
});

test('a refused app key says how to add it, then 重试 or 改用密码', async ({ page }) => {
  const add = await openAdd(page);
  await fillHost(page);
  const refused = { ok: false, code: 'auth-rejected', message: ssh.keyNotOnServer };
  await setResults(page, { connect: [refused, refused] });
  await add.getByRole('button', { name: '登录并检查' }).click();
  await expect(currentStep(page)).toHaveText('②登录');
  await expect(add.getByRole('alert')).toHaveText(ssh.keyNotOnServer);
  await expect(add.getByLabel('复制追加命令')).toHaveText(identity.appendCommand);
  await add.getByRole('button', { name: '重试' }).click();
  await expect.poll(async () => (await named(page, 'connect')).length).toBe(2);
  await add.getByRole('button', { name: '改用密码' }).click();
  await expect(currentStep(page)).toHaveText('①填信息');
  await expect(add.getByLabel('密码', { exact: true })).toBeFocused();
  await expect(add.getByRole('radio', { name: '密码（只用这一次，不保存）' })).toBeChecked();
});

test('a changed fingerprint warns, shows both, and trusts the new one only after 「我已在服务器上核对」', async ({ page }, info) => {
  const add = await openAdd(page);
  await fillHost(page);
  await setResults(page, { connect: [{ ok: false, code: 'host-changed', message: ssh.fail['host-changed'], hostKey, knownHostKey: oldHostKey }] });
  await add.getByRole('button', { name: '登录并检查' }).click();
  const card = add.getByRole('region', { name: 'office2.example.com:22 的指纹和上次不同' });
  await expect(card.getByRole('alert')).toHaveText(ssh.fail['host-changed']);
  await expect(card.getByRole('term')).toHaveText(['上次记住的指纹', '这次的指纹']);
  await expect(card.getByRole('definition')).toHaveText([`ssh-ed25519 ${oldHostKey.fingerprint}`, `ssh-ed25519 ${hostKey.fingerprint}`]);
  const trust = add.getByRole('button', { name: '我已核对，信任新指纹' });
  await expect(trust).toBeDisabled();
  await shoot(page, info, 'ssh-2b-host-changed');
  await card.getByRole('checkbox', { name: '我已在服务器上核对' }).check();
  await trust.click();
  await expect(currentStep(page)).toHaveText('③预检结果');
  expect((await named(page, 'connect'))[1]).toEqual([{ host: 'office2.example.com', port: 22, user: 'root', auth: { method: 'key' },
    trust: hostKey.fingerprint, replace: true }]);
});

test('failed checks give the reason and a fix, block 开始安装 until 重新检查 passes, and limits over the server block too', async ({ page, context }, info) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const add = await openAdd(page);
  await fillHost(page);
  await add.getByLabel('CPU 上限（核）').fill('16');
  const failing: PrecheckResult = { facts, hosts: [], checks: [
    passing.checks[0], passing.checks[1],
    { id: 'docker-service', status: 'fail', message: check.dockerService.fail, fix: check.dockerService.fix },
    { id: 'port', status: 'warn', message: check.port.unchecked(8443) },
    { id: 'disk', status: 'fail', message: check.disk.fail('/var/lib/docker', '1.2 GiB'), fix: check.disk.fix },
  ] };
  await setResults(page, { precheck: [failing, passing, passing] });
  await add.getByRole('button', { name: '登录并检查' }).click();
  const checks = add.getByRole('list', { name: '预检结果' });
  await expect(checks.getByRole('img', { name: '未通过' })).toHaveCount(2);
  await expect(checks.getByRole('img', { name: '警告' })).toHaveCount(1);
  const service = checks.getByRole('listitem').filter({ hasText: check.dockerService.fail });
  await expect(service.getByLabel(check.dockerService.fail)).toHaveText('systemctl enable --now docker');
  await service.getByRole('button', { name: '复制' }).click();
  await expect(service.getByRole('status')).toHaveText('已复制。');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('systemctl enable --now docker');
  await expect(add.getByText(check.blocked)).toBeVisible();
  await expect(add.getByRole('button', { name: '开始安装' })).toBeDisabled();
  await expect(add.getByRole('alert').filter({ hasText: 'CPU 上限须为 1 到 8 之间的整数。' })).toBeVisible();
  await shoot(page, info, 'ssh-3b-precheck-failed');

  await add.getByRole('button', { name: '重新检查' }).click();
  await expect(checks.getByRole('img', { name: '未通过' })).toHaveCount(0);
  // Still over the server's 8 cores.
  await expect(add.getByRole('button', { name: '开始安装' })).toBeDisabled();
  await add.getByRole('button', { name: '返回修改' }).click();
  await add.getByLabel('CPU 上限（核）').fill('6');
  await add.getByRole('button', { name: '登录并检查' }).click();
  await expect(add.getByText('资源上限：CPU 6 核 · 内存 22.4 GiB（服务器 8 核 / 32 GiB）')).toBeVisible();
  await expect(add.getByRole('button', { name: '开始安装' })).toBeEnabled();
  expect((await named(page, 'precheck')).at(-1)?.[1]).toMatchObject({ cpus: 6 });
});

test('no Docker: 「自动安装 Docker」 (secondary: the footer leads) shows the commands and daemon.json first, installs after 确认, then checks again @host30', async ({ page }, info) => {
  const add = await openAdd(page);
  await fillHost(page);
  const noDocker = (offer: PrecheckResult['dockerInstall']): PrecheckResult => ({ facts: { ...facts, docker: undefined, compose: undefined }, hosts: [],
    dockerInstall: offer, checks: [passing.checks[0], passing.checks[1],
      { id: 'docker', status: 'fail', message: offer?.auto ? check.docker.missingAuto : check.docker.missing, ...(offer?.auto && { action: 'install-docker' as const }) }] });
  await setResults(page, { precheck: [noDocker({ auto: true }), passing] });
  await add.getByRole('button', { name: '登录并检查' }).click();
  const row = add.getByRole('list', { name: '预检结果' }).getByRole('listitem').filter({ hasText: check.docker.missingAuto });
  // One primary on the screen (K21): the footer's 「开始安装」 leads, so this one is secondary.
  await expect(row.getByRole('button', { name: '自动安装 Docker' })).toHaveAttribute('data-kind', 'secondary');
  await row.getByRole('button', { name: '自动安装 Docker' }).click();
  const panel = add.getByRole('region', { name: '自动安装 Docker' });
  await expect(panel.getByLabel('Docker 数据目录（data-root）')).toHaveValue('/var/lib/docker');
  await expect(panel.getByText(docker.noMirror)).toBeVisible();
  const commands = panel.getByLabel(docker.commands);
  await expect(commands).toContainText("curl -fsSL --proto '=https' --max-time 300 https://get.docker.com");
  await expect(commands).toContainText('systemctl enable --now docker');
  const config = panel.getByLabel('将写入 /etc/docker/daemon.json');
  await expect(config).toContainText('"data-root": "/var/lib/docker"');
  await expect(config).toContainText('"max-size": "10m"');
  await expect(config).toContainText('"max-file": "3"');
  await panel.getByLabel('Docker 数据目录（data-root）').fill('docker');
  await expect(panel.getByRole('alert')).toHaveText(docker.err.dataRoot);
  await expect(panel.getByRole('button', { name: '确认并安装' })).toBeDisabled();
  await panel.getByLabel('Docker 数据目录（data-root）').fill('/data/docker');
  await expect(config).toContainText('"data-root": "/data/docker"');
  await shoot(page, info, 'ssh-3c-docker');
  expect(await named(page, 'installDocker')).toEqual([]);
  await panel.getByRole('button', { name: '确认并安装' }).click();
  await expect.poll(() => named(page, 'installDocker')).toEqual([['s-1', { dataRoot: '/data/docker', logMaxSize: '10m', logMaxFile: 3 }]]);
  await expect(add.locator('.workstation-dialog-phases li')).toHaveText(['写入配置', '下载脚本', '安装 Docker', '启用服务', '验证']);
  await emit(page, { run: 'd-1', kind: 'docker', type: 'phase', phase: 'install' });
  await emit(page, { run: 'd-1', kind: 'docker', type: 'log', stream: 'err', lines: ['# Executing docker install script'] });
  await expect(add.getByRole('log')).toHaveText('# Executing docker install script');
  await emit(page, { run: 'd-1', kind: 'docker', type: 'done', result: { ok: true } });
  // Checked again: Docker is there now.
  await expect(add.getByRole('img', { name: '通过' })).toHaveCount(6);
  expect(await named(page, 'precheck')).toHaveLength(2);
  await expect(add.getByRole('button', { name: '开始安装' })).toBeEnabled();

  // A system get.docker.com does not take gets the manual way only.
  await setResults(page, { precheck: [noDocker({ auto: false, reason: 'system' })] });
  await add.getByRole('button', { name: '重新检查' }).click();
  await expect(add.getByText(docker.unsupported(facts.system))).toBeVisible();
  await expect(add.getByRole('button', { name: '自动安装 Docker' })).toHaveCount(0);
});

test('hosts already on the server: their address, version and directories, 直接连接, 启动并连接 and 保留数据并升级 @host30', async ({ page }, info) => {
  const add = await openAdd(page);
  await fillHost(page);
  const host = (container: string, extra: Record<string, unknown>) => ({ container, dataDir: `/srv/${container}/data`,
    workspaceDir: `/srv/${container}/workspace`, storage: 'directories', state: 'running', health: 'healthy', ...extra });
  const found = [
    host('c-same', { origin: 'https://office.example.com:8443', version: 'v0.3.0-dev.19', compare: 'same', savedId: office.id }),
    host('c-old', { origin: 'https://old.example.com:8443', version: 'v0.3.0-dev.17', compare: 'older', cpus: 4, memoryMiB: 8192 }),
    host('c-stopped', { origin: 'http://stopped.example.com:30141', version: 'v0.3.0-dev.19', compare: 'same', state: 'stopped', health: undefined }),
    host('c-new', { origin: 'https://new.example.com:8443', version: 'v0.3.1', compare: 'newer' }),
  ];
  await setResults(page, { precheck: { ...passing, hosts: found } });
  await add.getByRole('button', { name: '登录并检查' }).click();
  const list = add.getByRole('region', { name: '这台服务器上已有 4 台 Polyforge 主机' });
  const item = (origin: string) => list.getByRole('listitem', { name: origin });
  // The address heads each row, once; the directories are the server's own (Q13: 「服务器上」).
  await expect(item('https://old.example.com:8443').getByText('https://old.example.com:8443')).toHaveCount(1);
  await expect(item('https://old.example.com:8443').getByRole('term')).toHaveText(['镜像版本', '数据目录（服务器上）', '工作空间目录（服务器上）']);
  await expect(item('https://old.example.com:8443').getByRole('definition')).toHaveText([
    'v0.3.0-dev.17（较旧）', '/srv/c-old/data', '/srv/c-old/workspace']);
  await expect(item('https://office.example.com:8443').getByText('已添加')).toBeVisible();
  await expect(item('https://office.example.com:8443').getByRole('button')).toHaveText(['直接连接']);
  await expect(item('https://old.example.com:8443').getByRole('button')).toHaveText(['直接连接', '升级到 v0.3.0-dev.19（保留数据和密钥）']);
  await expect(item('http://stopped.example.com:30141').getByRole('button')).toHaveText(['启动并连接']);
  await expect(item('https://new.example.com:8443').getByText('这台主机比本应用自带的安装包新（v0.3.1 > v0.3.0-dev.19），请先更新 Mac 应用再重装。')).toBeVisible();
  await expect(item('https://new.example.com:8443').getByRole('button')).toHaveText(['直接连接']);
  await shoot(page, info, 'ssh-3d-existing');

  // 升级 keeps the data and the key: the installer gets the old container's key from the app.
  await item('https://old.example.com:8443').getByRole('button', { name: /^升级到/ }).click();
  await expect.poll(() => named(page, 'install')).toEqual([['s-1', { name: '新办公室', key: { kind: 'keep', container: 'c-old' }, plan: {
    scheme: 'https', host: 'old.example.com', port: 8443, dataDir: '/srv/c-old/data', workspaceDir: '/srv/c-old/workspace' } }]]);
  await emit(page, { run: 'r-1', kind: 'host', type: 'done', result: { ok: false, code: 'install-failed', message: '拉取主机镜像失败，请检查服务器能否访问 ghcr.io。' } });
  await add.getByRole('button', { name: '返回', exact: true }).click();

  // 直接连接: a failure stays on its row; then the app adds and opens it.
  await setResults(page, { connectExisting: [{ ok: false, code: 'unreachable', message: '新办公室 当前离线。' }] });
  await item('https://office.example.com:8443').getByRole('button', { name: '直接连接' }).click();
  await expect(item('https://office.example.com:8443').getByRole('alert')).toHaveText('新办公室 当前离线。');
  await item('http://stopped.example.com:30141').getByRole('button', { name: '启动并连接' }).click();
  expect(await named(page, 'startExisting')).toEqual([['s-1', { container: 'c-stopped', name: '新办公室' }]]);
  await expect(add.getByRole('status').filter({ hasText: installerCopy.opening })).toBeVisible();
  await expect(add).toHaveCount(0);
  expect(await named(page, 'connectExisting')).toEqual([['s-1', { container: 'c-same', name: '新办公室' }]]);
});

// 连接已有主机 › 通过 SSH: the SSH login of the install wizard, then the hosts on that server; the app reads the chosen
// host's address and key there (connectExisting), so the page never has either.
const attachSteps = (page: Page) => addDialog(page).getByRole('list', { name: '连接步骤' });
async function openAttach(page: Page, fake?: Fake) {
  const add = await openAdd(page, fake);
  await add.getByRole('button', { name: '连接已有主机' }).click();
  await add.getByRole('group', { name: '连接方法' }).getByRole('button', { name: '通过 SSH' }).click();
  return add;
}
const foundHost = (container: string, extra: Record<string, unknown>) => ({ container, dataDir: `/srv/${container}/data`,
  workspaceDir: `/srv/${container}/workspace`, storage: 'directories', state: 'running', health: 'healthy', version: 'v0.3.0-dev.19', compare: 'same', ...extra });

test('连接已有主机 › 通过 SSH: log in, pick a host on the server (直接连接 / 启动并连接, no 升级), the app connects with what it reads there @host30', async ({ page }, info) => {
  const add = await openAttach(page);
  const attach = WORKSTATION_COPY.attach;
  await expect(attachSteps(page).locator('[aria-current="step"]')).toHaveText('①填信息');
  await expect(add.getByText(attach.intro)).toBeVisible();
  // No address or key to type: they come from the server.
  await expect(add.getByLabel('主机地址')).toHaveCount(0);
  await expect(add.locator('input[name=key]')).toHaveCount(0);
  await expect(add.getByText(attach.hostHint)).toBeVisible();
  // The name is required, as for any host.
  await add.getByLabel('服务器').fill('office.example.com');
  await add.getByRole('button', { name: attach.connect }).click();
  await expect(add.getByText('请输入一个远程主机名称', { exact: false })).toBeVisible();
  expect(await named(page, 'connect')).toEqual([]);
  await add.getByLabel('主机名称').fill('办公室 SSH');
  await shoot(page, info, 'ssh-attach-1-form');

  await setResults(page, { hosts: { ok: true, facts, hosts: [
    foundHost('c-same', { origin: 'https://office.example.com:8443', savedId: office.id }),
    foundHost('c-old', { origin: 'https://old.example.com:8443', version: 'v0.3.0-dev.17', compare: 'older' }),
    foundHost('c-stopped', { origin: 'http://127.0.0.1:30141', state: 'stopped', health: undefined }),
    foundHost('c-new', { origin: 'https://new.example.com:8443', version: 'v0.3.1', compare: 'newer' }),
  ] } });
  await add.getByRole('button', { name: attach.connect }).click();
  await expect.poll(() => named(page, 'connect')).toEqual([[{ host: 'office.example.com', port: 22, user: 'root', auth: { method: 'key' },
    }]]);
  await expect(attachSteps(page).locator('[aria-current="step"]')).toHaveText('③选择主机');
  const list = add.getByRole('region', { name: '这台服务器上已有 4 台 Polyforge 主机' });
  const item = (origin: string) => list.getByRole('listitem', { name: origin });
  await expect(item('https://office.example.com:8443').getByRole('button')).toHaveText(['直接连接']);
  await expect(item('https://old.example.com:8443').getByRole('button')).toHaveText(['直接连接']);
  await expect(item('http://127.0.0.1:30141').getByRole('button')).toHaveText(['启动并连接']);
  // Connecting is not reinstalling: no note about a newer host than the app's installer.
  await expect(item('https://new.example.com:8443').getByText(/请先更新 Mac 应用再重装/)).toHaveCount(0);
  await shoot(page, info, 'ssh-attach-3-hosts');

  // A host this Mac cannot reach: the app's reason and the command it gives stay on the row.
  const tunnel = 'ssh -N -L 30141:127.0.0.1:30141 root@office.example.com';
  await setResults(page, { startExisting: [{ ok: false, code: 'unreachable', fix: tunnel,
    message: '主机只在服务器本机可达（http://127.0.0.1:30141）：在这台 Mac 上运行下面的命令打开 SSH 隧道（保持终端开着）后点「重试」；长期使用请在主机的 设置 › 对外访问 打开 Tailscale。' }] });
  await item('http://127.0.0.1:30141').getByRole('button', { name: '启动并连接' }).click();
  await expect(item('http://127.0.0.1:30141').getByRole('alert')).toContainText('主机只在服务器本机可达');
  await expect(item('http://127.0.0.1:30141').getByLabel(/主机只在服务器本机可达/)).toHaveText(tunnel);
  expect(await named(page, 'startExisting')).toEqual([['s-1', { container: 'c-stopped', name: '办公室 SSH' }]]);

  await item('https://office.example.com:8443').getByRole('button', { name: '直接连接' }).click();
  await expect(add.getByRole('status').filter({ hasText: attach.opening })).toBeVisible();
  await expect(add).toHaveCount(0);
  expect(await named(page, 'connectExisting')).toEqual([['s-1', { container: 'c-same', name: '办公室 SSH' }]]);
  expect(await named(page, 'install')).toEqual([]);
  expect(await named(page, 'add')).toEqual([]);
});

test('连接已有主机 › 通过 SSH: a server without hosts says so and offers 新建 Docker 主机 with the same login; 返回修改 keeps the form', async ({ page }) => {
  const add = await openAttach(page);
  const attach = WORKSTATION_COPY.attach;
  await add.getByLabel('主机名称').fill('空服务器');
  await add.getByLabel('服务器').fill('empty.example.com');
  await add.getByRole('button', { name: attach.connect }).click();
  await expect(add.getByText(attach.none)).toBeVisible();
  await add.getByRole('button', { name: attach.refind }).click();
  await expect.poll(async () => (await named(page, 'hosts')).length).toBe(2);
  await add.getByRole('button', { name: '返回修改' }).click();
  await expect(add.getByLabel('服务器')).toHaveValue('empty.example.com');
  await add.getByRole('button', { name: attach.connect }).click();
  await add.getByRole('button', { name: attach.toInstall }).click();
  await expect(add.getByRole('button', { name: '新建 Docker 主机' })).toHaveAttribute('aria-pressed', 'true');
  await expect(add.getByLabel('主机地址')).toBeVisible();
  await expect(add.locator('input[name=sshHost]')).toHaveValue('empty.example.com');
});

test('连接已有主机 › 通过 SSH: a changed fingerprint is refused until 「我已在服务器上核对」; a phone or older app has the address and key only', async ({ page }) => {
  const add = await openAttach(page);
  const attach = WORKSTATION_COPY.attach;
  await add.getByLabel('主机名称').fill('办公室 SSH');
  await add.getByLabel('服务器').fill('office2.example.com');
  await setResults(page, { connect: [{ ok: false, code: 'host-changed', message: ssh.fail['host-changed'], hostKey, knownHostKey: oldHostKey }] });
  await add.getByRole('button', { name: attach.connect }).click();
  const card = add.getByRole('region', { name: 'office2.example.com:22 的指纹和上次不同' });
  await expect(card.getByRole('alert')).toHaveText(ssh.fail['host-changed']);
  const trust = add.getByRole('button', { name: '我已核对，信任新指纹' });
  await expect(trust).toBeDisabled();
  expect(await named(page, 'hosts')).toEqual([]);
  await card.getByRole('checkbox', { name: '我已在服务器上核对' }).check();
  await trust.click();
  await expect(attachSteps(page).locator('[aria-current="step"]')).toHaveText('③选择主机');
  expect((await named(page, 'connect'))[1]).toEqual([{ host: 'office2.example.com', port: 22, user: 'root', auth: { method: 'key' },
    trust: hostKey.fingerprint, replace: true }]);

  // Without the SSH bridge (a phone, an app before it): 连接已有主机 is the address and key.
  const plain = await openAdd(page, { rows: [localRow(), office], remote: 'none' });
  await plain.getByRole('button', { name: '连接已有主机' }).click();
  await expect(plain.getByRole('group', { name: '连接方法' })).toHaveCount(0);
  await expect(plain.getByLabel('主机地址')).toBeVisible();
});

test('one server, several hosts: the directories follow the name; the port of another host offers 改用 N; the host already in the data directory is connected first, 重装 only once confirmed @host30', async ({ page }, info) => {
  const add = await openAdd(page);
  const name = add.getByLabel('主机名称');
  const data = add.getByLabel('数据目录');
  const workspace = add.getByLabel('工作空间目录');
  await expect(data).toHaveValue('');
  await expect(data).toHaveAttribute('placeholder', '~/polyforge/<名称>/data');
  await expect(workspace).toHaveAttribute('placeholder', '~/polyforge/<名称>/workspace');
  await name.fill('实验室');
  await expect(data).toHaveValue('~/polyforge/实验室/data');
  await expect(workspace).toHaveValue('~/polyforge/实验室/workspace');
  await name.fill('lab/2');
  await expect(data).toHaveValue('~/polyforge/lab-2/data');
  // Edited, the data directory no longer follows the name; the workspace directory still follows it.
  await data.fill('/srv/lab/data');
  await expect(workspace).toHaveValue('/srv/lab/workspace');
  await name.fill('办公室 2');
  await expect(data).toHaveValue('/srv/lab/data');
  await data.fill('~/polyforge/办公室 2/data');
  await expect(workspace).toHaveValue('~/polyforge/办公室 2/workspace');
  await add.getByLabel('主机地址').fill('office2.example.com');
  const plan = { scheme: 'https', host: 'office2.example.com', port: 8443, dataDir: '~/polyforge/办公室 2/data', workspaceDir: '~/polyforge/办公室 2/workspace' };

  // The port belongs to another host: its row offers 直接连接, the check 「改用 8444」, which checks again with that port.
  const there = { container: 'c-there', origin: 'https://office2.example.com:8443', dataDir: '/root/polyforge/办公室 2/data',
    workspaceDir: '/root/polyforge/办公室 2/workspace', storage: 'directories', state: 'running', health: 'healthy', compare: 'same',
    version: 'v0.3.0-dev.19', savedId: office.id } as const;
  const taken = { id: 'port', status: 'fail', message: check.port.takenHost(8443, '/root/polyforge/办公室/data'), fix: check.port.fix(8443),
    action: 'use-port', port: 8444 } as const;
  await setResults(page, { precheck: [
    { ...passing, checks: passing.checks.map(item => item.id === 'port' ? taken : item) },
    // On 8444 the data directory is the one of a host already there: the same name, the same host.
    { ...passing, checks: passing.checks.map(item => item.id === 'port' ? { ...item, message: check.port.pass(8444) } : item),
      hosts: [there], target: 'c-there' },
  ] });
  await add.getByRole('button', { name: '登录并检查' }).click();
  await expect(currentStep(page)).toHaveText('③预检结果');
  const checks = add.getByRole('list', { name: '预检结果' });
  await expect(checks.getByText(taken.message)).toBeVisible();
  await expect(add.getByRole('button', { name: '开始安装' })).toBeDisabled();
  await checks.getByRole('button', { name: '改用 8444' }).click();
  await expect.poll(() => named(page, 'precheck')).toEqual([['s-1', plan], ['s-1', { ...plan, port: 8444 }]]);

  // The host in that data directory: 直接连接（不重装） first, the footer connects it; nothing is installed.
  const target = add.getByRole('region', { name: '这个数据目录里已有主机' });
  await expect(target).toContainText('数据目录 /root/polyforge/办公室 2/data 里已有一台主机（https://office2.example.com:8443，这台 Mac 上叫「办公室 Linux」）。');
  await expect(target.getByRole('radio', { name: '直接连接（不重装）' })).toBeChecked();
  await expect(add.getByRole('region', { name: '这台服务器上已有 1 台 Polyforge 主机' }).getByText('已添加为「办公室 Linux」')).toBeVisible();
  await expect(add.getByRole('button', { name: '开始安装' })).toHaveCount(0);
  await shoot(page, info, 'ssh-3e-target');
  // 重装: what it costs, and 开始安装 waits for the confirmation.
  await target.getByRole('radio', { name: '重装', exact: true }).check();
  await expect(target.getByText('重装会换密钥，其他设备要重新登录或配对；数据目录和工作空间里的内容保留。')).toBeVisible();
  const start = add.getByRole('button', { name: '开始安装' });
  await expect(start).toBeDisabled();
  await target.getByRole('checkbox', { name: '我确认重装这台主机' }).check();
  await start.click();
  await expect.poll(() => named(page, 'install')).toEqual([['s-1', { name: '办公室 2', key: { kind: 'new', key: generatedKey },
    plan: { ...plan, port: 8444 }, replace: 'c-there' }]]);
  await emit(page, { run: 'r-1', kind: 'host', type: 'done', result: { ok: false, code: 'install-failed', message: '安装失败。' } });
  // Back on ③ after the failure, the choice starts over at 直接连接, which connects the host found there.
  await setResults(page, { precheck: { ...passing, hosts: [there], target: 'c-there' } });
  await add.getByRole('button', { name: '返回', exact: true }).click();
  await expect(target.getByRole('radio', { name: '直接连接（不重装）' })).toBeChecked();
  await add.getByRole('button', { name: '直接连接', exact: true }).last().click();
  await expect(add).toHaveCount(0);
  expect(await named(page, 'connectExisting')).toEqual([['s-1', { container: 'c-there', name: '办公室 2' }]]);
  expect(await named(page, 'install')).toHaveLength(1);
});

test('the log: 取消安装 after a confirmation, a failure with its fix and 重试 of the same install, 重新连接 once installed', async ({ page }) => {
  const add = await openAdd(page);
  await fillHost(page);
  await add.getByRole('button', { name: '登录并检查' }).click();
  await add.getByRole('button', { name: '开始安装' }).click();
  await emit(page, { run: 'r-1', kind: 'host', type: 'phase', phase: 'download' });
  await add.getByRole('button', { name: '取消安装' }).click();
  const confirm = page.getByRole('dialog', { name: '取消安装' });
  await expect(confirm).toContainText(installerCopy.cancelConfirm);
  await confirm.getByRole('button', { name: '返回' }).click();
  expect(await named(page, 'cancel')).toEqual([]);
  await add.getByRole('button', { name: '取消安装' }).click();
  await confirm.getByRole('button', { name: '取消安装' }).click();
  expect(await named(page, 'cancel')).toEqual([['r-1']]);
  await expect(add.getByRole('alert')).toHaveText(ssh.fail.cancelled);
  await expect(add.getByRole('button', { name: '重新连接' })).toHaveCount(0);

  // 重试 runs the same install with the same key.
  await add.getByRole('button', { name: '重试' }).click();
  await expect.poll(async () => (await named(page, 'install')).length).toBe(2);
  const installs = await named(page, 'install');
  expect(installs[1]).toEqual(installs[0]);
  await expect(add.getByRole('log')).toHaveText('');
  await emit(page, { run: 'r-2', kind: 'host', type: 'log', stream: 'err', lines: ['install-workstation: another install holds the data directory lock'] });
  await emit(page, { run: 'r-2', kind: 'host', type: 'done', result: { ok: false, code: 'install-failed', message: '上一次安装还在服务器上运行，请稍后重试。' } });
  await expect(add.getByRole('alert')).toHaveText('上一次安装还在服务器上运行，请稍后重试。');

  // The installer finished but the Mac cannot reach the host: the fix, and 重新连接 adds it without installing again.
  await add.getByRole('button', { name: '重试' }).click();
  await emit(page, { run: 'r-3', kind: 'host', type: 'phase', phase: 'verify' });
  await emit(page, { run: 'r-3', kind: 'host', type: 'done', result: { ok: false, code: 'unreachable',
    message: installerCopy.macUnreachable('https://office2.example.com:8443', 8443), fix: installerCopy.macUnreachableFix(8443) } });
  await expect(add.getByLabel(installerCopy.macUnreachable('https://office2.example.com:8443', 8443))).toHaveText(installerCopy.macUnreachableFix(8443));
  await setResults(page, { hosts: { ok: true, facts, hosts: [{ container: 'c-new', origin: 'https://office2.example.com:8443', dataDir: '/root/polyforge/data',
    workspaceDir: '/root/polyforge/workspace', storage: 'directories', state: 'running', health: 'healthy', compare: 'same', version: 'v0.3.0-dev.19' }] } });
  await add.getByRole('button', { name: '重新连接' }).click();
  await expect(add).toHaveCount(0);
  expect(await named(page, 'connectExisting')).toEqual([['s-1', { container: 'c-new', name: '新办公室' }]]);
  expect(await named(page, 'install')).toHaveLength(3);
});

test('closing the dialog during an install asks, then cancels the run and ends the session', async ({ page }) => {
  const add = await openAdd(page);
  await fillHost(page);
  await add.getByRole('button', { name: '登录并检查' }).click();
  await add.getByRole('button', { name: '开始安装' }).click();
  await expect(add.getByRole('button', { name: '取消安装' })).toBeVisible();
  await add.getByRole('button', { name: '关闭', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: installerCopy.closeConfirm });
  await confirm.getByRole('button', { name: '取消安装' }).click();
  await expect(add).toHaveCount(0);
  expect(await named(page, 'cancel')).toEqual([['r-1']]);
  expect(await named(page, 'close')).toEqual([['s-1']]);
});

test('「手动安装」 keeps the copied command, with the limits filled in, and adds the host without them @host30', async ({ page }) => {
  const add = await openAdd(page);
  await fillHost(page);
  await add.getByLabel('CPU 上限（核）').fill('4');
  await add.getByLabel('内存上限（MiB）').fill('1024');
  await add.getByLabel('内存上限（MiB）').blur();
  await expect(add.getByRole('alert')).toHaveText('内存上限须为不小于 2048 的整数（MiB）。');
  await add.getByText(ssh.manualInstall).click();
  await expect(add.getByText('填好以上各项后显示安装命令。')).toBeVisible();
  await add.getByLabel('内存上限（MiB）').fill('8192');
  const manualCommand = `${download} && printf '%s\\n' '${generatedKey}' | ` +
    `./install-workstation.sh --scheme https --host 'office2.example.com' --port 8443 --data-dir "$HOME"'/polyforge/新办公室/data' ` +
    `--workspace-dir "$HOME"'/polyforge/新办公室/workspace' --cpus 4 --memory 8192`;
  await expect(add.getByLabel('安装命令')).toHaveText(`${manualCommand} --key-stdin`);
  // 「同时启动内置 AIHub」 adds --aihub to the command; its administrator is then the server's host user (no --aihub-owner).
  const aihub = add.getByRole('checkbox', { name: aihubCopy.start });
  await aihub.check();
  await expect(add.getByLabel('安装命令')).toHaveText(`${manualCommand} --aihub --key-stdin`);
  await aihub.uncheck();
  await expect(add.getByLabel('安装命令')).toHaveText(`${manualCommand} --key-stdin`);
  await aihub.check();
  // Secondary: the footer's 「登录并检查」 leads this step (K21).
  await expect(add.getByRole('button', { name: '添加并打开' })).toHaveAttribute('data-kind', 'secondary');
  await add.getByRole('button', { name: '添加并打开' }).click();
  await expect(add).toHaveCount(0);
  expect(await named(page, 'add')).toEqual([[{ name: '新办公室', origin: 'https://office2.example.com:8443', key: generatedKey,
    install: { scheme: 'https', host: 'office2.example.com', port: 8443, dataDir: '~/polyforge/新办公室/data', workspaceDir: '~/polyforge/新办公室/workspace' } }]]);
  expect(await named(page, 'connect')).toEqual([]);
});

test('「同时启动内置 AIHub」: the plan and the summary carry it; a failed start is a warning, ⑤ stays and 打开主机 opens it', async ({ page }, info) => {
  const add = await openAdd(page);
  await fillHost(page);
  await add.getByRole('checkbox', { name: aihubCopy.start }).check();
  await add.getByRole('button', { name: '登录并检查' }).click();
  await expect(currentStep(page)).toHaveText('③预检结果');
  const wanted = { scheme: 'https', host: 'office2.example.com', port: 8443, dataDir: '~/polyforge/新办公室/data', workspaceDir: '~/polyforge/新办公室/workspace', aihub: true };
  expect(await named(page, 'precheck')).toEqual([['s-1', wanted]]);
  await expect(add.getByText(aihubCopy.summary(true))).toBeVisible();
  await add.getByRole('button', { name: '开始安装' }).click();
  expect(await named(page, 'install')).toEqual([['s-1', { name: '新办公室', key: { kind: 'new', key: generatedKey }, plan: wanted }]]);
  await emit(page, { run: 'r-1', kind: 'host', type: 'phase', phase: 'install' });
  await emit(page, { run: 'r-1', kind: 'host', type: 'log', stream: 'out', lines: ['Starting the built-in AIHub...'] });
  await expect(add.getByRole('log')).toContainText('Starting the built-in AIHub...');
  await expect(add.locator('.workstation-dialog-warning')).toHaveCount(0);
  await emit(page, { run: 'r-1', kind: 'host', type: 'log', stream: 'out', lines: ['AIHub: failed aihub-busy', 'Resources: cpus=5 memory=22937m'] });
  // A warning (amber, a status) with the Chinese reason and where to start it later, never the run's error.
  const failed = aihubCopy.failed(aihubReason('aihub-busy'));
  expect(failed).toContain('内置 AIHub 还有待办或运行中的工单');
  expect(failed).toContain('设置 → AIHub');
  const warning = add.getByRole('status').filter({ hasText: failed });
  await expect(warning).toBeVisible();
  await expect(warning).toHaveClass('workstation-dialog-warning');
  await expect(add.getByRole('alert')).toHaveCount(0);
  await shoot(page, info, 'ssh-aihub-warning');
  await emit(page, { run: 'r-1', kind: 'host', type: 'phase', phase: 'verify' });
  await emit(page, { run: 'r-1', kind: 'host', type: 'phase', phase: 'open' });
  await emit(page, { run: 'r-1', kind: 'host', type: 'done', result: { ok: true, id: 'r-4444444444444444' } });
  // The app added the host without switching to it: ⑤ stays (past the usual close) with the reason and 「打开主机」.
  await expect(currentStep(page)).toHaveText('⑤完成');
  await expect(add.getByRole('status').filter({ hasText: aihubCopy.added })).toBeVisible();
  await expect(add.getByRole('status').filter({ hasText: failed })).toBeVisible();
  await page.waitForTimeout(2500);
  await expect(add).toBeVisible();
  await shoot(page, info, 'ssh-aihub-done');
  expect(await named(page, 'open')).toEqual([]);
  await add.getByRole('button', { name: aihubCopy.open }).click();
  await expect(add).toHaveCount(0);
  expect(await named(page, 'open')).toEqual([['r-4444444444444444']]);
});

test('「同时启动内置 AIHub」: a finished install that never mentions it (an older Mac app) says so; running says nothing and the host opens as before', async ({ page }) => {
  const add = await openAdd(page);
  await fillHost(page);
  await add.getByRole('checkbox', { name: aihubCopy.start }).check();
  await add.getByRole('button', { name: '登录并检查' }).click();
  await add.getByRole('button', { name: '开始安装' }).click();
  await emit(page, { run: 'r-1', kind: 'host', type: 'log', stream: 'out', lines: ['Workstation available at https://office2.example.com:8443/app/'] });
  await expect(add.getByRole('log')).toContainText('Workstation available');
  await expect(add.locator('.workstation-dialog-warning')).toHaveCount(0);
  await emit(page, { run: 'r-1', kind: 'host', type: 'log', stream: 'out', lines: ['Resources: cpus=5 memory=22937m'] });
  await expect(add.getByRole('status').filter({ hasText: aihubCopy.skipped })).toBeVisible();
  await emit(page, { run: 'r-1', kind: 'host', type: 'phase', phase: 'verify' });
  await emit(page, { run: 'r-1', kind: 'host', type: 'done', result: { ok: false, code: 'unreachable', message: installerCopy.noResponse } });
  // 重试 the same plan; this time the AIHub starts: no warning, and ⑤ closes by itself, the new host in front.
  await add.getByRole('button', { name: '重试' }).click();
  await expect.poll(async () => (await named(page, 'install')).length).toBe(2);
  expect((await named(page, 'install'))[1]).toEqual((await named(page, 'install'))[0]);
  await emit(page, { run: 'r-2', kind: 'host', type: 'log', stream: 'out', lines: ['AIHub: running', 'Resources: cpus=5 memory=22937m'] });
  await expect(add.getByRole('log')).toContainText('AIHub: running');
  await expect(add.locator('.workstation-dialog-warning')).toHaveCount(0);
  await emit(page, { run: 'r-2', kind: 'host', type: 'phase', phase: 'verify' });
  await emit(page, { run: 'r-2', kind: 'host', type: 'phase', phase: 'open' });
  await emit(page, { run: 'r-2', kind: 'host', type: 'done', result: { ok: true, id: 'r-4444444444444444' } });
  await expect(currentStep(page)).toHaveText('⑤完成');
  await expect(add.getByRole('status').filter({ hasText: installerCopy.opening })).toBeVisible();
  await expect(add.getByRole('button', { name: aihubCopy.open })).toHaveCount(0);
  await expect(add).toHaveCount(0);
  expect(await named(page, 'open')).toEqual([]);
});

test('without the whole SSH bridge 「新建 Docker 主机」 is the copied command only, as in an older app', async ({ page }) => {
  for (const remote of ['none', 'partial'] as const) {
    const add = await openAdd(page, { rows: [localRow(), office], remote });
    await expect(add.getByRole('region', { name: '在远程机器上安装' })).toBeVisible();
    await expect(add.getByRole('region', { name: 'SSH 登录' })).toHaveCount(0);
    await expect(add.getByRole('list', { name: '安装步骤' })).toHaveCount(0);
    await expect(add.getByText(ssh.manualInstall)).toHaveCount(0);
    await expect(add.getByLabel('CPU 上限（核）')).toHaveCount(0);
    await expect(add.getByRole('checkbox', { name: aihubCopy.start })).toHaveCount(0);
    await expect(add.getByRole('button', { name: '添加并打开' })).toBeVisible();
    await expect(add.getByRole('button', { name: '登录并检查' })).toHaveCount(0);
    expect(await named(page, 'identity')).toEqual([]);
  }
});

test('the Mac app\'s inset title bar: the dialog\'s × over the toolbar row still closes it', async ({ page }) => {
  // The Mac window's default size (main/index.ts 1280 × 840): the wizard is tall enough that its head, × included, sits
  // over the toolbar row, which moves the window (app-shell.css). A press there never reached the page (owner 12-03).
  await page.setViewportSize({ width: 1280, height: 840 });
  const add = await openAdd(page, { rows: [localRow(), office], chrome: true });
  await expect(page.locator('html')).toHaveAttribute('data-titlebar', 'inset');
  const close = add.getByRole('button', { name: '关闭', exact: true });
  const title = add.getByRole('heading', { name: '添加远程主机' });
  // Under the dialog's head the row moves the window; the head, its × and title, takes the press itself.
  for (const point of [await centre(close), await centre(title)]) {
    expect(await regionAt(page, point, { underneath: true }), 'the toolbar row under the head').toBe('drag');
    expect(await regionAt(page, point)).toBe('no-drag');
  }
  // Only the head reaches the row: the body starts below it.
  const toolbar = (await page.locator('.shell-topbar').boundingBox())!;
  expect((await add.locator('.desktop-dialog-body').boundingBox())!.y).toBeGreaterThanOrEqual(toolbar.y + toolbar.height);
  // The dialog itself stays unmarked: marked, Electron frees the whole window and the rows beside it stop moving it.
  expect(await add.evaluate(element => getComputedStyle(element).getPropertyValue('-webkit-app-region'))).toBe('none');
  await close.click();
  await expect(add).toHaveCount(0);
});

test('× and Esc close the dialog at any time: a login, a precheck or a test still running is abandoned, and it opens again clean', async ({ page }) => {
  // The login never answers: × closes, and the app is told to abandon that very login.
  let add = await openAdd(page);
  await fillHost(page);
  await setResults(page, { connect: ['pending'] });
  await add.getByRole('button', { name: '登录并检查' }).click();
  await expect(currentStep(page)).toHaveText('②登录');
  await add.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(add).toHaveCount(0);
  const [[login]] = await named(page, 'connect-attempt') as [[string]];
  expect(login).toMatch(/^[0-9a-f]{32}$/);
  expect(await named(page, 'close')).toEqual([[login]]);
  // Opened again: ① with nothing filled in, nothing pending.
  await menuSummary(page).click();
  await page.getByRole('group', { name: '主机', exact: true }).getByRole('button', { name: '添加远程主机' }).click();
  add = addDialog(page);
  await expect(currentStep(page)).toHaveText('①填信息');
  await expect(add.getByLabel('主机名称')).toHaveValue('');
  await expect(add.getByRole('button', { name: '登录并检查' })).toBeEnabled();

  // The precheck never answers: Esc closes as × does, and ends the session the precheck runs on.
  await fillHost(page);
  await setResults(page, { precheck: ['pending'] });
  await add.getByRole('button', { name: '登录并检查' }).click();
  await expect(currentStep(page)).toHaveText('③预检结果');
  await expect(add.getByRole('status')).toHaveText(WORKSTATION_COPY.wizard.checking);
  await page.keyboard.press('Escape');
  await expect(add).toHaveCount(0);
  expect((await named(page, 'close')).slice(1)).toEqual([['s-1']]);

  // 手动安装's 测试 never answers: 取消 closes too (enabled while it runs), and the app abandons that test.
  add = await openAdd(page);
  await fillHost(page);
  await setResults(page, { test: ['pending'] });
  await add.getByText(ssh.manualInstall).click();
  await add.getByRole('button', { name: '测试', exact: true }).click();
  await expect(add.getByRole('button', { name: '处理中…' })).toBeVisible();
  await add.getByRole('button', { name: '取消', exact: true }).click();
  await expect(add).toHaveCount(0);
  const [[tested]] = await named(page, 'test-attempt') as [[string]];
  expect(tested).toMatch(/^[0-9a-f]{32}$/);
  expect(await named(page, 'abort')).toEqual([[tested]]);
});

test('without the SSH bridge (an older app) × closes the add form while 测试 or 添加 still runs, abandoning it', async ({ page }) => {
  for (const [button, call] of [['测试', 'test'], ['添加并打开', 'add']] as const) {
    const add = await openAdd(page, { rows: [localRow(), office], remote: 'none' });
    await fillHost(page);
    await setResults(page, { [call]: ['pending'] });
    await add.getByRole('button', { name: button, exact: true }).click();
    await expect(add.getByRole('button', { name: '处理中…' })).toBeVisible();
    await add.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(add).toHaveCount(0);
    const [[sent]] = await named(page, `${call}-attempt`) as [[string]];
    expect(sent).toMatch(/^[0-9a-f]{32}$/);
    expect(await named(page, 'abort')).toEqual([[sent]]);
  }
});

test('a narrow window keeps the wizard on screen without sideways scrolling', async ({ page }) => {
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const add = await openAdd(page);
    await fillHost(page);
    const body = add.locator('.desktop-dialog-body');
    expect(await body.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await add.getByRole('button', { name: '登录并检查' }).click();
    await add.getByRole('button', { name: '开始安装' }).click();
    await emit(page, { run: 'r-1', kind: 'host', type: 'log', stream: 'out', lines: [`${'x'.repeat(300)}`] });
    await expect(add.getByRole('log')).toContainText('xxx');
    expect(await body.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  }
});

const localResources = {
  machine: { cpus: 10, memoryMiB: 16384 }, defaults: { cpus: 7, memoryMiB: 11468 }, saved: null,
  range: { cpus: { min: 1, max: 10 }, memoryMiB: { min: 2048, max: 14745 } },
  effective: { cpus: 2, memoryMiB: 8192 }, engine: 'bundled', applied: false,
};

/** Settings → 主机 › `name`; on the Mac app's 此主机, its tab `tab` (dev.31 SETLAYOUT: 连接, 资源与安装, 数据). */
/** 「管理…」 (⋯) at the end of a host's row in the top bar's menu (owner 12-06, polyforge#314): 设置 shows that host. */
async function manageHost(page: Page, name: string) {
  const dialog = page.getByRole('dialog', { name: '设置', exact: true });
  if (await dialog.count()) await dialog.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.locator('.shell-station-menu summary').click();
  await page.getByRole('group', { name: '主机', exact: true }).getByRole('button', { name: `管理 ${name}…`, exact: true }).click();
  await expect(dialog).toBeVisible();
}

async function openHostSettings(page: Page, name = '此主机', tab?: '连接' | '资源与安装' | '数据') {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, name);
  if (tab) await showHostTab(page, tab);
}

test('此主机 on this Mac: the limits and what runs now; a change asks before 重启本机 (red), 稍后 only saves; blank fields are the defaults @host30', async ({ page }, info) => {
  await openSignedIn(page, { rows: [localRow(), office], local: localResources });
  await openHostSettings(page, '此主机', '资源与安装');
  const row = settings(page).getByRole('region', { name: '资源上限' });
  await expect(row).toContainText('本设备');
  await expect(row.getByText('CPU 7 核 · 内存 11.2 GiB（这台 Mac 10 核 / 16 GiB）')).toBeVisible();
  await expect(row.getByText('当前生效：2 核 / 8 GiB，重启本机后生效。')).toBeVisible();
  await expect(row.getByText(resources.notApplied)).toHaveCount(0);
  await row.scrollIntoViewIfNeeded();
  await shoot(page, info, 'settings-resources-local');

  // CPU and memory are edited in place and saved together; no dialog.
  const limits = row.getByRole('group', { name: resources.limits });
  const cpus = limits.getByLabel('CPU 上限（核）');
  const memory = limits.getByLabel('内存上限（MiB）');
  await expect(cpus).toHaveValue('7');
  await expect(memory).toHaveValue('11468');
  await expect(row.getByRole('button', { name: /调整/ })).toHaveCount(0);
  await cpus.fill('12');
  await cpus.press('Enter');
  await expect(limits.getByRole('alert')).toHaveText('CPU 上限须为 1 到 10 之间的整数。');
  expect(await named(page, 'setResources')).toEqual([]);
  // What the app refuses shows at the group's end; the change stays.
  await setResults(page, { setResources: [{ ok: false, message: '无法保存资源上限。' }] });
  await cpus.fill('6');
  await memory.fill('8192');
  await memory.press('Enter');
  await expect(limits.getByRole('alert')).toHaveText('无法保存资源上限。');
  await expect(cpus).toHaveValue('6');
  await memory.press('Enter');
  await expect.poll(() => named(page, 'setResources')).toEqual([[{ cpus: 6, memoryMiB: 8192 }], [{ cpus: 6, memoryMiB: 8192 }]]);
  const ask = page.getByRole('dialog', { name: resources.restartTitle });
  await expect(ask).toContainText(resources.restartBody);
  // The restart stops the whole Kiri engine: the user's own containers in it stop too, and the question says so; its key is red (K5).
  await expect(ask).toContainText('同一 Kiri 里的其他容器');
  await expect(ask.getByRole('button', { name: '重启本机' })).toHaveAttribute('data-kind', 'danger');
  await shoot(page, info, 'settings-resources-restart');
  await ask.getByRole('button', { name: '稍后' }).click();
  await expect(ask).toHaveCount(0);
  expect(await named(page, 'restartLocal')).toEqual([]);

  await expect(cpus).toHaveValue('6');

  // No 恢复默认 of its own (BH18): both fields blank are the defaults, as a remote host's are; 重启本机 waits for the
  // reload, saying so, and nothing can be changed meanwhile.
  await expect(row.getByRole('button', { name: '恢复默认' })).toHaveCount(0);
  await cpus.fill('');
  await memory.fill('');
  await memory.press('Enter');
  await expect.poll(async () => (await named(page, 'setResources')).at(-1)).toEqual([null]);
  await ask.getByRole('button', { name: '重启本机' }).click();
  await expect(row.getByText(resources.restarting)).toBeVisible();
  expect(await named(page, 'restartLocal')).toEqual([[]]);
  await expect(cpus).toHaveAttribute('readonly', '');
});

test('Settings → 主机 on this Mac: a Kiri the user started is said and refuses the restart; unknown values only say 尚未生效 @host30', async ({ page }) => {
  const other = { ...localResources, effective: undefined, engine: 'other', saved: { cpus: 4, memoryMiB: 6144 } };
  await openSignedIn(page, { rows: [localRow(), office], local: other });
  await setResults(page, { restartLocal: { ok: false, message: resources.userKiri, engine: 'other' } });
  await openHostSettings(page, '此主机', '资源与安装');
  const row = settings(page).getByRole('region', { name: '资源上限' });
  await expect(row.getByText('CPU 4 核 · 内存 6 GiB（这台 Mac 10 核 / 16 GiB）')).toBeVisible();
  await expect(row.getByText(resources.notApplied)).toBeVisible();
  await expect(row.getByText(/当前生效/)).toHaveCount(0);
  await expect(row.getByText(resources.userKiri)).toBeVisible();
  await row.getByRole('group', { name: resources.limits }).getByLabel('CPU 上限（核）').fill('5');
  await page.keyboard.press('Enter');
  await expect.poll(() => named(page, 'setResources')).toEqual([[{ cpus: 5, memoryMiB: 6144 }]]);
  await page.getByRole('dialog', { name: resources.restartTitle }).getByRole('button', { name: '重启本机' }).click();
  await expect(row.getByRole('alert')).toHaveText(resources.userKiri);
  // Nothing stopped: no 打开主机.
  await expect(row.getByRole('button', { name: '打开主机' })).toHaveCount(0);
});

// How this Mac's host runs, saved for its next start; a new mode applies after a restart
// of the container, asked first (red), and opening at login is offered with the background mode only.
test('此主机 on this Mac: 运行方式 前台 by default; 后台持续运行 is saved, says 尚未生效 and asks before 立即重启 (red); open at login with it only', async ({ page }, info) => {
  const modeCopy = WORKSTATION_COPY.hostMode;
  await openSignedIn(page, { rows: [localRow(), office], local: localResources,
    localMode: { saved: 'foreground', effective: 'foreground', openAtLogin: false, loginApproval: false } });
  await openHostSettings(page, '此主机', '资源与安装');
  const row = settings(page).getByRole('region', { name: '运行方式' });
  await expect(row).toContainText('本设备');
  const choice = row.getByRole('group', { name: '运行方式' });
  await expect(choice.getByRole('radio', { name: '前台（默认）' })).toBeChecked();
  await expect(row.getByText(modeCopy.foregroundHelp)).toBeVisible();
  await expect(row.getByText(modeCopy.restartNote)).toBeVisible();
  await expect(row.getByRole('switch', { name: modeCopy.openAtLogin })).toHaveCount(0);
  await expect(row.getByText(modeCopy.notApplied)).toHaveCount(0);

  await choice.getByRole('radio', { name: '后台持续运行' }).click();
  await expect.poll(() => named(page, 'setHostMode')).toEqual([[{ mode: 'background', openAtLogin: false }]]);
  const ask = page.getByRole('dialog', { name: modeCopy.restartTitle });
  await expect(ask).toContainText(modeCopy.restartBody);
  await expect(ask.getByRole('button', { name: '立即重启' })).toHaveAttribute('data-kind', 'danger');
  await ask.getByRole('button', { name: '稍后' }).click();
  await expect(ask).toHaveCount(0);
  expect(await named(page, 'restartForMode')).toEqual([]);
  await expect(row.getByText(modeCopy.backgroundHelp)).toBeVisible();
  await expect(row.getByText(modeCopy.notApplied)).toBeVisible();
  await expect(row.getByText(modeCopy.sleep, { exact: false })).toBeVisible();
  await row.scrollIntoViewIfNeeded();
  await shoot(page, info, 'settings-host-mode-background');

  // Opening at login applies at once, with the mode; nothing asks.
  const login = row.getByRole('switch', { name: modeCopy.openAtLogin });
  await login.click();
  await expect.poll(async () => (await named(page, 'setHostMode')).at(-1)).toEqual([{ mode: 'background', openAtLogin: true }]);
  await expect(ask).toHaveCount(0);
  await expect(login).toBeChecked();

  // 立即重启 beside 尚未生效: asked, then the container restarts and the page waits for its reload.
  await row.getByRole('button', { name: '立即重启' }).click();
  await ask.getByRole('button', { name: '立即重启' }).click();
  await expect(row.getByText(modeCopy.restarting)).toBeVisible();
  expect(await named(page, 'restartForMode')).toEqual([[]]);
  expect(await named(page, 'restartLocal')).toEqual([]);
});

test('此主机 on this Mac: back to 前台 turns the login item off; a refused save says why; a failed restart offers 打开主机; macOS waiting for approval is said', async ({ page }) => {
  const modeCopy = WORKSTATION_COPY.hostMode;
  await openSignedIn(page, { rows: [localRow(), office], local: localResources,
    localMode: { saved: 'background', effective: 'background', openAtLogin: true, loginApproval: true } });
  await openHostSettings(page, '此主机', '资源与安装');
  const row = settings(page).getByRole('region', { name: '运行方式' });
  await expect(row.getByText(modeCopy.loginApproval)).toBeVisible();
  const choice = row.getByRole('group', { name: '运行方式' });
  await setResults(page, { setHostMode: [{ ok: false, message: modeCopy.saveFailed }] });
  await choice.getByRole('radio', { name: '前台（默认）' }).click();
  await expect(row.getByText(modeCopy.saveFailed)).toBeVisible();
  await expect(choice.getByRole('radio', { name: '后台持续运行' })).toBeChecked();
  await choice.getByRole('radio', { name: '前台（默认）' }).click();
  await expect.poll(async () => (await named(page, 'setHostMode')).at(-1)).toEqual([{ mode: 'foreground', openAtLogin: false }]);
  await expect(row.getByRole('switch', { name: modeCopy.openAtLogin })).toHaveCount(0);
  await setResults(page, { restartForMode: { ok: false, message: '无法重启本机，请检查本地运行环境后重试。' } });
  await page.getByRole('dialog', { name: modeCopy.restartTitle }).getByRole('button', { name: '立即重启' }).click();
  await expect(row.getByRole('alert')).toHaveText('无法重启本机，请检查本地运行环境后重试。');
  await expect(row.getByRole('button', { name: '打开主机' })).toBeVisible();
});

test('此主机 on this Mac: an older Mac app without the run mode shows no 运行方式', async ({ page }) => {
  await openSignedIn(page, { rows: [localRow(), office], local: localResources });
  await openHostSettings(page, '此主机', '资源与安装');
  await expect(settings(page).getByRole('region', { name: '资源上限' })).toBeVisible();
  await expect(settings(page).getByRole('region', { name: '运行方式' })).toHaveCount(0);
});

const remoteHost = (limits: { cpus?: number; memoryMiB?: number }) => ({ container: 'c-1', origin: office.origin, dataDir: '/root/polyforge/data',
  workspaceDir: '/root/polyforge/workspace', storage: 'directories', state: 'running', health: 'healthy', compare: 'same', version: 'v0.3.0-dev.19', ...limits });
const officeTarget = { [office.id]: { host: 'office.example.com', port: 22, user: 'root' } };

/** What 「复制详情」 copies: navigator.clipboard.writeText is recorded on the page. */
async function recordCopies(page: Page) {
  await page.evaluate(() => {
    const copies: string[] = [];
    (window as unknown as { copies: string[] }).copies = copies;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copies.push(text); } } });
  });
  return () => page.evaluate(() => (window as unknown as { copies: string[] }).copies);
}

test('Settings → 主机 on a remote host installed over SSH: its limits in place, checked as the add dialog checks them @host30', async ({ page }, info) => {
  const shown = { ...office, current: true };
  await openSignedIn(page, { rows: [localRow(false), shown, lab] });
  await setResults(page, { targets: officeTarget, hosts: { ok: true, facts, hosts: [remoteHost({ cpus: 5, memoryMiB: 22937 })] } });
  await openHostSettings(page, '此主机', '资源与安装');
  const row = settings(page).getByRole('region', { name: '资源上限' });
  await expect(row.getByText('CPU 5 核 · 内存 22.4 GiB（服务器 8 核 / 32 GiB）')).toBeVisible();
  const limits = row.getByRole('group', { name: resources.limits });
  const cpus = limits.getByLabel('CPU 上限（核）');
  const memory = limits.getByLabel('内存上限（MiB）');
  await expect(cpus).toHaveValue('5');
  await expect(memory).toHaveValue('22937');
  await expect(cpus).toHaveAttribute('placeholder', resources.placeholder);
  // In place, as every setting: no edit, apply or cancel button until something changes.
  await expect(row.getByRole('button')).toHaveCount(0);
  expect(await named(page, 'connect')).toEqual([[{ host: 'office.example.com', port: 22, user: 'root', auth: { method: 'key' } }]]);
  await expect.poll(() => named(page, 'close')).toEqual([['s-1']]);
  await row.scrollIntoViewIfNeeded();
  await shoot(page, info, 'settings-resources-remote');

  // The add dialog's rules, within the server's totals: nothing is sent while a field is wrong.
  await cpus.fill('9');
  await expect(limits.getByText(resources.applyHint)).toBeVisible();
  await memory.fill('1000');
  await memory.press('Enter');
  await expect(limits.getByText('CPU 上限须为 1 到 8 之间的整数。')).toBeVisible();
  await expect(limits.getByText('内存上限须为 2048 到 32768 之间的整数（MiB）。')).toBeVisible();
  await cpus.fill('2.5');
  await memory.fill('4096');
  await memory.press('Enter');
  await expect(limits.getByText('CPU 上限须为 1 到 8 之间的整数。')).toBeVisible();
  await shoot(page, info, 'settings-resources-remote-invalid');
  expect(await named(page, 'updateResources')).toEqual([]);
  expect(await named(page, 'connect')).toHaveLength(1);

  // A blank field is the server's 70 %, as in the add dialog; the question says nothing restarts when memory is not lowered.
  await cpus.fill('6');
  await memory.fill('');
  await memory.press('Enter');
  const ask = page.getByRole('dialog', { name: resources.applyTitle });
  await expect(ask).toContainText('改为 CPU 6 核、内存 22.4 GiB，立即生效。不会重启主机容器，会话和终端不受影响。');
  await expect(ask).not.toContainText('容器会重启');
  // 取消 sends nothing and puts the saved values back.
  await ask.getByRole('button', { name: '取消' }).click();
  await expect(ask).toHaveCount(0);
  await expect(cpus).toHaveValue('5');
  await expect(memory).toHaveValue('22937');
  expect(await named(page, 'updateResources')).toEqual([]);
});

test('Settings → 主机 on a remote host: applying says what restarts, shows progress, reads the limits back; a failure keeps the change with its detail @host30', async ({ page }, info) => {
  const shown = { ...office, current: true };
  await openSignedIn(page, { rows: [localRow(false), shown] });
  await setResults(page, {
    targets: officeTarget,
    hosts: [{ ok: true, facts, hosts: [remoteHost({ cpus: 5, memoryMiB: 22937 })] }, { ok: true, facts, hosts: [remoteHost({ cpus: 6, memoryMiB: 16384 })] }],
    updateResources: ['hold'],
  });
  await openHostSettings(page, '此主机', '资源与安装');
  const row = settings(page).getByRole('region', { name: '资源上限' });
  const limits = row.getByRole('group', { name: resources.limits });
  const cpus = limits.getByLabel('CPU 上限（核）');
  const memory = limits.getByLabel('内存上限（MiB）');
  await expect(cpus).toHaveValue('5');
  await row.scrollIntoViewIfNeeded();

  // Lower memory: the kernel may kill the host's processes, and Docker restarts its container; the question says so.
  await cpus.fill('6');
  await memory.fill('16384');
  await memory.press('Enter');
  const ask = page.getByRole('dialog', { name: resources.applyTitle });
  await expect(ask).toContainText('改为 CPU 6 核、内存 16 GiB，立即生效。');
  // T-H14: what a lower memory limit may restart, in one point.
  await expect(ask).toContainText('用量超过 16 GiB 时容器会重启，会话中断。');
  await expect(ask).not.toContainText(resources.applyLive);
  await shoot(page, info, 'settings-resources-remote-confirm');
  await ask.getByRole('button', { name: resources.apply }).click();
  await expect(ask).toHaveCount(0);
  await expect(row.getByText(resources.applying)).toBeVisible();
  await expect(cpus).toHaveAttribute('readonly', '');
  await shoot(page, info, 'settings-resources-remote-applying');
  await page.evaluate(() => (window as unknown as { __release: () => void }).__release());
  // Read back from the server after docker update, in the same login, which then ends.
  await expect(row.getByText('CPU 6 核 · 内存 16 GiB（服务器 8 核 / 32 GiB）')).toBeVisible();
  await expect(row.getByText(resources.applied)).toBeVisible();
  await expect(row.getByText(resources.applying)).toHaveCount(0);
  await expect(cpus).toHaveValue('6');
  await expect(memory).toHaveValue('16384');
  expect(await named(page, 'updateResources')).toEqual([['s-1', { container: 'c-1', cpus: 6, memoryMiB: 16384 }]]);
  expect((await named(page, 'hosts'))).toHaveLength(2);
  await expect.poll(async () => (await named(page, 'close')).length).toBe(2);
  await shoot(page, info, 'settings-resources-remote-applied');

  // Docker refuses: the sentence with its last line, 「详情」 with all of it and 「复制」 (C5); the change stays for another Enter.
  const copies = await recordCopies(page);
  const refused = { ok: false, code: 'remote-failed', message: '服务器上的命令执行失败。failed to write memory.max: device or resource busy',
    detail: 'Error response from daemon: Cannot update container\nfailed to write memory.max: device or resource busy' };
  await setResults(page, { updateResources: [refused] });
  await cpus.fill('4');
  await cpus.press('Enter');
  await expect(ask).toContainText(resources.applyLive);
  await ask.getByRole('button', { name: resources.apply }).click();
  await expect(row.getByRole('alert').locator('p')).toHaveText(refused.message);
  await expect(row.getByText(resources.applied)).toHaveCount(0);
  await expect(cpus).toHaveValue('4');
  await row.getByRole('alert').getByText('详情', { exact: true }).click();
  await row.getByRole('button', { name: '复制', exact: true }).click();
  await expect(row.getByText('已复制', { exact: true })).toBeVisible();
  expect(await copies()).toEqual([`${refused.message}\n${refused.detail}`]);
  // Copying keeps the focus in the group, so the change is still there.
  await expect(cpus).toHaveValue('4');
  await shoot(page, info, 'settings-resources-remote-failed');

  // A refusal naming a field shows under it; the login the page cannot make says why.
  await setResults(page, { updateResources: [{ ok: false, code: 'invalid', field: 'cpus', message: 'CPU 上限须为 1 到 8 之间的整数。' }] });
  await cpus.press('Enter');
  await ask.getByRole('button', { name: resources.apply }).click();
  await expect(limits.getByText('CPU 上限须为 1 到 8 之间的整数。')).toBeVisible();
  await expect(row.getByText('详情', { exact: true })).toHaveCount(0);
  await setResults(page, { connect: [{ ok: false, code: 'auth-rejected', message: ssh.keyNotOnServer }] });
  await cpus.press('Enter');
  await ask.getByRole('button', { name: resources.apply }).click();
  await expect(row.getByRole('alert')).toHaveText(ssh.keyNotOnServer);
  expect(await named(page, 'updateResources')).toHaveLength(3);
});

test('another remote host\'s page (the host menu\'s 「管理…」): its limits are edited the same way; one added by hand shows none @host30', async ({ page }) => {
  await openSignedIn(page, { rows: [localRow(), office, lab] });
  await setResults(page, {
    targets: officeTarget,
    hosts: [{ ok: true, facts, hosts: [remoteHost({})] }, { ok: true, facts, hosts: [remoteHost({ cpus: 3, memoryMiB: 8192 })] }],
  });
  await manageHost(page, '办公室 Linux');
  // A saved remote host's limits are under its 资源与安装.
  await hostTab(page, '资源与安装').click();
  const row = settings(page).getByRole('region', { name: '办公室 Linux' }).getByRole('region', { name: '资源上限' });
  // No limit yet (a container started without one): blank fields, the server's 70 % if applied as they are.
  await expect(row.getByText(resources.unlimited)).toBeVisible();
  const limits = row.getByRole('group', { name: resources.limits });
  await expect(limits.getByLabel('CPU 上限（核）')).toHaveValue('');
  await limits.getByLabel('CPU 上限（核）').fill('3');
  await limits.getByLabel('内存上限（MiB）').fill('8192');
  await page.keyboard.press('Enter');
  const ask = page.getByRole('dialog', { name: resources.applyTitle });
  // From no limit any memory limit is lower.
  await expect(ask).toContainText(resources.applyLower('8 GiB'));
  await ask.getByRole('button', { name: resources.apply }).click();
  await expect(row.getByText('CPU 3 核 · 内存 8 GiB（服务器 8 核 / 32 GiB）')).toBeVisible();
  expect(await named(page, 'updateResources')).toEqual([['s-1', { container: 'c-1', cpus: 3, memoryMiB: 8192 }]]);

  // A host added by hand has no saved SSH target, so no row; nothing logs in for it.
  await settings(page).getByRole('button', { name: '返回此主机', exact: true }).click();
  await manageHost(page, '实验室');
  await expect(settings(page).getByRole('region', { name: '实验室' })).toBeVisible();
  await expect.poll(async () => (await named(page, 'targets')).length).toBe(2);
  await hostTab(page, '资源与安装').click();
  await expect(settings(page).getByRole('region', { name: '资源上限' })).toHaveCount(0);
  expect(await named(page, 'connect')).toHaveLength(2);
});

test('Settings → 主机: a remote host\'s 网络, 直连 applied at once; an HTTPS host\'s CA trusted by its page only, 重新取回证书 over SSH @host30', async ({ page }, info) => {
  const fingerprint = Array.from({ length: 32 }, (_, index) => (index * 7 + 16).toString(16).toUpperCase().padStart(2, '0')).join(':');
  const shown = { ...office, current: true, proxy: 'system', ca: { fingerprint } };
  await openSignedIn(page, { rows: [localRow(false), shown, { ...lab, proxy: 'direct' }] });
  await setResults(page, { targets: officeTarget });
  await openHostSettings(page);
  const network = settings(page).getByRole('region', { name: settingsCopy.network, exact: true });
  const direct = network.getByRole('switch', { name: settingsCopy.proxy });
  await expect(direct).not.toBeChecked();
  await expect(network.getByText(settingsCopy.proxyHint)).toBeVisible();
  await expect(network.getByText(settingsCopy.caTrusted(fingerprint))).toBeVisible();
  expect(settingsCopy.caTrusted(fingerprint)).toContain(`SHA-256 ${fingerprint.slice(0, 23)}…`);
  await info.attach('host-network', { body: await network.screenshot(), contentType: 'image/png' });
  // 直连 on: one update with the mode alone, no sign-in; refused, the switch goes back with the reason.
  await setResults(page, { update: [{ ok: false, code: 'invalid', field: 'origin', message: WORKSTATION_COPY.err.network }] });
  await direct.click();
  await expect(network.getByText(WORKSTATION_COPY.err.network)).toBeVisible();
  await expect(direct).not.toBeChecked();
  await direct.click();
  await expect(direct).toBeChecked();
  expect(await named(page, 'update')).toEqual([[office.id, { proxy: 'direct' }], [office.id, { proxy: 'direct' }]]);
  expect(await named(page, 'signInAgain')).toEqual([]);
  // 重新取回证书: read over the saved SSH target; a failure says why.
  await network.getByRole('button', { name: settingsCopy.caRefetch }).click();
  await expect(network.getByText(settingsCopy.caFetched)).toBeVisible();
  expect(await named(page, 'fetchHostCa')).toEqual([[office.id]]);
  await setResults(page, { fetchHostCa: [{ ok: false, code: 'remote-failed', message: installerCopy.noCa }] });
  await network.getByRole('button', { name: settingsCopy.caRefetch }).click();
  await expect(network.getByText(installerCopy.noCa)).toBeVisible();
  // Another host, over HTTP and direct: the switch on, no certificate and nothing to read again.
  await manageHost(page, '实验室');
  const labNetwork = settings(page).getByRole('region', { name: '实验室' }).getByRole('region', { name: settingsCopy.network, exact: true });
  await expect(labNetwork.getByRole('switch', { name: settingsCopy.proxy })).toBeChecked();
  await expect(labNetwork.getByText(settingsCopy.certificate)).toHaveCount(0);
  await expect(labNetwork.getByRole('button', { name: settingsCopy.caRefetch })).toHaveCount(0);
});

test('HTTPS certificate label stays on one line at desktop and 390px', async ({ page }, info) => {
  test.setTimeout(60_000);
  const fingerprint = 'AA:'.repeat(31) + 'AA';
  await openSignedIn(page, { rows: [localRow(false), { ...office, current: true, proxy: 'system', ca: { fingerprint } }] });
  await setResults(page, { targets: officeTarget });
  await openHostSettings(page);
  const network = settings(page).getByRole('region', { name: settingsCopy.network, exact: true });
  await expect(network.getByRole('button', { name: settingsCopy.caRefetch })).toBeVisible();
  const label = network.getByText(settingsCopy.certificate, { exact: true });
  const layouts = [];
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await network.screenshot({ path: info.outputPath(`https-${width}.png`) });
    layouts.push(await label.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set([...range.getClientRects()].map(rect => rect.y)).size;
    }));
  }
  expect(layouts).toEqual([1, 1]);
});

test('Settings → 主机: an HTTPS host without a saved CA or SSH target says the system must trust it; a Mac app without the proxy field shows no 网络 @host30', async ({ page }) => {
  await openSignedIn(page, { rows: [localRow(false), { ...office, current: true, proxy: 'system' }] });
  await openHostSettings(page);
  const network = settings(page).getByRole('region', { name: settingsCopy.network, exact: true });
  await expect(network.getByText(settingsCopy.caMissing)).toBeVisible();
  await expect.poll(async () => (await named(page, 'targets')).length).toBeGreaterThan(0);
  await expect(network.getByRole('button', { name: settingsCopy.caRefetch })).toHaveCount(0);
  await page.goto('about:blank');
  await openSignedIn(page, { rows: [localRow(false), { ...office, current: true }] });
  await openHostSettings(page);
  // 网络 would be on 连接, the tab shown first.
  await expect(settings(page).getByRole('region', { name: '连接', exact: true })).toBeVisible();
  await expect(settings(page).getByRole('region', { name: settingsCopy.network, exact: true })).toHaveCount(0);
  await hostTab(page, '资源与安装').click();
  await expect(settings(page).getByRole('region', { name: '版本', exact: true })).toBeVisible();
});
