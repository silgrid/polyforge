// carries: v0.3.0/client/src/main/**, v0.3.0/client/src/preload/**, v0.3.0/client/src/launcher/**, v0.3.0/client/src/renderer/browser-transport.ts, v0.3.0/client/src/renderer/main.tsx, v0.3.0/client/test/fixtures/kiri-runtime-fixture.mjs, v0.3.0/workstation/kiri/{start.mjs,fixtures/docker.mjs}
// Run from client/ after build and build:web. Linux CI can use xvfb-run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron, expect } from '@playwright/test';
import { credentialName, fakeAppleRuntime, kiriEndpoint, sessionCookie, writeRuntimeFixture } from './fixtures/kiri-runtime-fixture.mjs';

const scratch = await mkdtemp(join(process.env.CLIENT_SESSION_SCRATCH ?? tmpdir(), 'kiri desktop '));
const resources = join(scratch, 'resources');
const kiri = join(resources, 'kiri');
const appPath = join(scratch, 'app');
const callsFile = join(scratch, 'calls.jsonl');
const config = join(scratch, 'docker.json');
const origin = 'http://127.0.0.1:30143';
const container = 'b'.repeat(64);
const imageId = `sha256:${'a'.repeat(64)}`;
const passwordFile = join(scratch, 'user-data', credentialName);
const appEvents = join(scratch, 'app-events.jsonl');
const contextState = join(scratch, 'context-endpoint');
const engineState = join(scratch, 'engine-state');
const installedBundle = join(scratch, 'user-data', 'kiri-runtime', 'Kiri.app');
const engine = join(installedBundle, 'Contents', 'MacOS', 'kiri');
const token = 'k'.repeat(43);
const cookie = `pi_web_session=${token}`;
let password;
const archive = join(kiri, 'seed.tar');
// A `docker image save` archive in miniature: one uncompressed layer with the image's channel and its seed's Bundle
// version, which is where 「新建 Docker 主机」 reads its installer from (installer-source.ts); no update-config.json.
const installerOrigin = 'https://releases.example.com';
async function seedArchive() {
  const image = join(scratch, 'seed image');
  const bootstrap = join(image, 'layer', 'opt/polyforge/bootstrap');
  await mkdir(join(bootstrap, 'seed'), { recursive: true });
  await mkdir(join(image, 'out', 'blobs', 'sha256'), { recursive: true });
  await writeFile(join(bootstrap, 'channel.json'), JSON.stringify({ origin: installerOrigin, path: '/bundle/dev2', publicKeyPem: 'fixture' }));
  await writeFile(join(bootstrap, 'seed', 'bundle-version'), '0.3.0-dev.21\n');
  const blob = `blobs/sha256/${'1'.repeat(64)}`;
  execFileSync('tar', ['-cf', join(image, 'out', blob), '-C', join(image, 'layer'), '.']);
  await writeFile(join(image, 'out', 'manifest.json'), JSON.stringify([{ Config: 'blobs/sha256/config', Layers: [blob] }]));
  execFileSync('tar', ['-cf', join(image, 'seed.tar'), '-C', join(image, 'out'), 'blobs', 'manifest.json']);
  return readFile(join(image, 'seed.tar'));
}
const overrides = ['DOCKER_CONFIG', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_API_VERSION', 'DOCKER_DEFAULT_PLATFORM', 'KIRI_SOCKET'];
const fixtureScript = resolve('../workstation/kiri/fixtures/docker.mjs');
const startScript = resolve('../workstation/kiri/start.mjs');
const serverRequests = [];
let authReady = true;
let mode = 'application';
let app;

async function respond(req, res) {
  serverRequests.push([req.method, req.url, req.headers.cookie]);
  if (req.url === '/api/web-auth' && req.method === 'GET') {
    res.writeHead(authReady ? 200 : 503, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ enabled: true, authenticated: req.headers.cookie === cookie }));
  }
  if (req.url === '/api/web-auth' && req.method === 'POST') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.headers.origin, origin);
    assert.equal(req.headers.cookie, undefined);
    const stored = await readFile(passwordFile);
    assert.equal(stored[0], 0);
    const secret = stored.subarray(1).toString();
    assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { password: secret });
    password ??= secret;
    assert.equal(secret, password);
    if (mode === 'auth-redirect') return res.writeHead(302, { Location: `${origin}/outside` }).end();
    return res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': sessionCookie(token) }).end('{"ok":true}');
  }
  if (req.url === '/app/' && mode === 'redirect') return res.writeHead(302, { Location: `${origin}/outside` }).end();
  if (req.url === '/app/' || /^\/app\/assets\/[\w.-]+$/.test(req.url)) {
    const file = req.url === '/app/' ? 'index.html' : req.url.slice('/app/'.length);
    const type = file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
    return res.end(await readFile(resolve('out/web', file)));
  }
  res.writeHead(404).end();
}
const loopback = createServer((req, res) => { void respond(req, res).catch(() => res.destroy()); });
const wrongPort = createServer((req, res) => { void respond(req, res).catch(() => res.destroy()); });

const localButton = launcher => launcher.getByRole('button', { name: '本机', exact: true });
const retryButton = launcher => launcher.getByRole('button', { name: '重试', exact: true });
const status = launcher => launcher.getByRole('status');
const calls = async () => (await readFile(callsFile, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
const runtimeEvents = async () => (await readFile(appEvents, 'utf8')).trim().split('\n').map(JSON.parse);
const stops = async () => (await calls()).filter(call => call.args[1] === 'stop');
const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(window => window.webContents.getURL()));
const launchOptions = {
  ...(process.env.CLIENT_FIXTURE_ELECTRON ? { executablePath: process.env.CLIENT_FIXTURE_ELECTRON } : {}),
  args: [appPath, `--user-data-dir=${join(scratch, 'user-data')}`, ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])],
  env: { ...process.env, PATH: `${scratch}:${process.env.PATH}`, KIRI_FIXTURE: config, KIRI_FIXTURE_NODE: process.execPath,
    KIRI_FIXTURE_DOCKER: fixtureScript, KIRI_FIXTURE_APP_EVENTS: appEvents, PF_STATION_PASSWORD: 'must not inherit',
    ...Object.fromEntries(overrides.map(key => [key, 'fixture override'])) },
};
async function configure(changes = {}) {
  await writeFile(callsFile, '');
  await writeFile(config, JSON.stringify({ archive, calls: callsFile, secretFile: passwordFile, overrides, platform: 'linux/arm64', imageId, container,
    endpoint: kiriEndpoint, contextState, engineState, ports: { '30141/tcp': [{ HostIp: '127.0.0.1', HostPort: '30143' }] }, ...changes }));
}
// The only password field is the key of 「连接已有主机」: the local start never asks for one.
const passwordPrompts = launcher => launcher.locator('input[type=password]:not(#host-key)');
async function start(launcher) {
  await localButton(launcher).click();
  await expect(passwordPrompts(launcher)).toHaveCount(0);
}
async function quit() {
  const exited = once(app.process(), 'exit');
  await app.evaluate(({ app: main }) => { setTimeout(() => main.quit(), 10); });
  assert.deepEqual(await exited, [0, null]);
  app = undefined;
}

try {
  await mkdir(resources);
  await mkdir(appPath);
  await cp(resolve('out/main'), join(appPath, 'out/main'), { recursive: true });
  await cp(resolve('out/preload'), join(appPath, 'out/preload'), { recursive: true });
  await cp(resolve('out/renderer'), join(appPath, 'out/renderer'), { recursive: true });
  await writeFile(join(appPath, 'package.json'), JSON.stringify({ name: 'kiri-desktop-fixture', main: 'fixture.cjs' }));
  // Simulate the packaged Apple Silicon resource location without adding any test switch to production code.
  await writeFile(join(appPath, 'fixture.cjs'), `
    ${fakeAppleRuntime}
    Object.defineProperty(app, 'isPackaged', { value: true });
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    Object.defineProperty(process, 'arch', { value: 'arm64' });
    Object.defineProperty(process, 'resourcesPath', { value: ${JSON.stringify(resources)} });
    require('./out/main/index.js');
  `);
  // If the launcher uses PATH instead of the packaged CLI, the fixture fails.
  await writeFile(join(scratch, 'docker'), '#!/bin/sh\nexit 49\n', { mode: 0o700 });
  await writeFile(engineState, 'absent');
  await configure({ waitForVersion: true });
  await Promise.all([
    once(loopback.listen(30143, '127.0.0.1'), 'listening'),
    once(wrongPort.listen(0, '127.0.0.1'), 'listening'),
  ]);
  app = await electron.launch(launchOptions);
  let launcher = await app.firstWindow();
  await expect(launcher.getByRole('heading', { name: '连接主机' })).toBeVisible();
  await expect(launcher.getByLabel('主机地址')).toBeVisible();
  await quit();

  await mkdir(kiri);
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect(launcher.getByRole('heading', { name: '无法打开本机' })).toBeVisible();
  await expect(launcher.getByLabel('主机地址')).toBeHidden();
  await expect(retryButton(launcher)).toBeEnabled();
  await expect(status(launcher)).toContainText('此安装包不支持本机。');
  assert.match((await launcher.evaluate(() => window.polyforgeLauncher.startLocal())).error, /此安装包不支持本机。/);
  assert.equal((await launcher.evaluate(origin => window.polyforgeLauncher.addWorkstation({ name: '远程', origin, key: 'k' }), origin)).message,
    '这是本机的地址。');
  await quit();

  await cp(startScript, join(kiri, 'start.mjs'));
  const seed = await seedArchive();
  await writeFile(archive, seed);
  await writeFile(join(kiri, 'seed-manifest.json'), JSON.stringify({
    sha256: createHash('sha256').update(seed).digest('hex'), imageId, platform: 'linux/arm64',
  }));
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect(launcher.getByText('此安装包不含本地运行环境。')).toBeVisible();
  assert.deepEqual(await calls(), []);
  await quit();
  await writeRuntimeFixture(scratch, kiri);
  const runtimeManifest = join(kiri, 'runtime.json');
  const trustedRuntime = await readFile(runtimeManifest);
  await writeFile(runtimeManifest, JSON.stringify({ ...JSON.parse(trustedRuntime), sha256: '0'.repeat(64) }));
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect(status(launcher)).toContainText('无法启动本机');
  assert.deepEqual(await calls(), []);
  await assert.rejects(stat(appEvents), { code: 'ENOENT' });
  await writeFile(runtimeManifest, trustedRuntime);
  await quit();

  // An earlier v0.3.0 build left the keychain-encrypted password (format 1): it is replaced, never decrypted.
  await writeFile(passwordFile, Buffer.concat([Buffer.from([1]), Buffer.alloc(40, 9)]), { mode: 0o600 });
  authReady = false;
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect(launcher.getByRole('heading', { name: '正在启动本机' })).toBeVisible();
  // start.mjs waits for the service to answer: the launcher shows the second of three steps.
  const progress = launcher.getByRole('progressbar', { name: '正在启动本机' });
  await expect(progress).toHaveAttribute('aria-valuetext', '第 2 步，共 3 步：启动主机容器');
  await expect(launcher.getByText('第 2 步，共 3 步 · 启动主机容器')).toBeVisible();
  await expect(launcher.getByLabel('主机地址')).toBeHidden();
  await expect(launcher.getByRole('button')).toHaveCount(0);
  const unauthorized = await app.evaluate(async ({ BrowserWindow }, { url, preload }) => {
    const other = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true } });
    try {
      await other.loadURL(url);
      return await other.webContents.executeJavaScript('window.polyforgeLauncher.startLocal()');
    } finally { other.destroy(); }
  }, { url: launcher.url(), preload: join(appPath, 'out/preload/index.js') });
  assert.match(unauthorized.error, /无权启动/);
  authReady = true;
  await expect.poll(windows).toContain(`${origin}/app/`);
  const page = app.windows().find(window => window.url() === `${origin}/app/`);
  await expect(page).toHaveURL(`${origin}/app/`);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .filter(window => window.isVisible()).map(window => window.webContents.getURL()))).toEqual([`${origin}/app/`]);
  await expect(passwordPrompts(launcher)).toHaveCount(0);
  assert.ok(serverRequests.some(([method, path, value]) => method === 'POST' && path === '/api/web-auth' && value === undefined));
  assert.ok(serverRequests.some(([, path, value]) => path === '/app/' && value === cookie));
  await expect.poll(() => serverRequests.some(([method, path, value]) => method === 'GET' && path === '/api/web-auth' && value === cookie)).toBe(true);
  assert.equal(await page.evaluate(() => document.cookie), '');
  assert.equal((await stat(passwordFile)).mode & 0o777, 0o600);
  const firstLaunchEvents = await runtimeEvents();
  assert.deepEqual(firstLaunchEvents.map(event => event.file), ['/usr/bin/codesign', '/usr/bin/codesign', engine]);
  assert.ok(firstLaunchEvents[0].args.at(-1).includes('.install-'));
  assert.deepEqual(firstLaunchEvents[2], { file: engine, args: ['engine', 'start'], previous: 'absent' });
  assert.equal(await readFile(contextState, 'utf8'), kiriEndpoint);
  assert.equal(await readFile(engineState, 'utf8'), 'running');
  const inspect = ['context', 'inspect', 'kiri', '--format', '{{.Endpoints.docker.Host}}'];
  const version = ['version', '--format', '{{.Server.Version}}'];
  assert.deepEqual((await calls()).slice(0, 7).map(call => call.args), [
    inspect, ['context', 'create', 'kiri', '--docker', `host=${kiriEndpoint}`], inspect, inspect, version, inspect, version,
  ]);
  assert.equal(await page.evaluate(() => typeof window.polyforgeLauncher), 'undefined');
  assert.deepEqual(await launcher.evaluate(() => Object.entries(localStorage)), []);
  assert.ok((await calls()).every(call => call.context === 'kiri' && !call.overridesPresent && !JSON.stringify(call).includes(password)));
  assert.deepEqual((await calls()).filter(call => call.passwordPresent).map(call => call.args[0]), ['run']);
  const load = (await calls()).find(call => call.args[0] === 'load');
  await assert.rejects(stat(load.args[2]), { code: 'ENOENT' });

  // The owned page's file actions (local-ipc.ts): read-only workspaces through Kiri's ~/Kiri mount, and the data export.
  {
    const { readdir } = await import('node:fs/promises');
    const local = window => window.evaluate(() => Object.keys(window.polyforgeLocalWorkstation ?? {}).sort());
    assert.deepEqual(await local(page),
      ['exportData', 'onExportProgress', 'onUpdatePhase', 'onUpdateResult', 'revealExport', 'revealWorkspace', 'update']);
    assert.deepEqual(await local(launcher), []);
    const macHome = join(scratch, 'mac home');
    const kiriWorkspace = join(macHome, 'Kiri', 'polyforge-kiri-workstation', 'workspace');
    const backups = join(macHome, 'Backups');
    await mkdir(join(kiriWorkspace, 'demo'), { recursive: true });
    await mkdir(backups);
    const realHome = await app.evaluate(({ app: main, dialog, shell }, home) => {
      const previous = main.getPath('home');
      main.setPath('home', home);
      globalThis.fixtureOpened = [];
      shell.openPath = async path => { globalThis.fixtureOpened.push(path); return ''; };
      shell.showItemInFolder = path => { globalThis.fixtureOpened.push(['select', path]); };
      globalThis.fixtureFolderDialogs = [];
      dialog.showOpenDialog = async (_window, options) => {
        globalThis.fixtureFolderDialogs.push(options);
        return globalThis.fixtureFolder ? { canceled: false, filePaths: [globalThis.fixtureFolder] } : { canceled: true, filePaths: [] };
      };
      return previous;
    }, macHome);
    const reveal = name => page.evaluate(name => window.polyforgeLocalWorkstation.revealWorkspace(name), name);
    assert.equal(await reveal(null), true);
    assert.equal(await reveal('demo'), true);
    for (const name of ['missing', '.', '..', 'demo/..', 'x'.repeat(65), 42]) assert.equal(await reveal(name), false);
    assert.deepEqual(await app.evaluate(() => globalThis.fixtureOpened), [kiriWorkspace, join(kiriWorkspace, 'demo')]);
    const other = await app.evaluate(async ({ BrowserWindow }, { url, preload }) => {
      const window = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true } });
      try {
        await window.loadURL(url);
        return await window.webContents.executeJavaScript(`Promise.all([
          window.polyforgeLocalWorkstation.revealWorkspace(null).catch(error => error.message),
          window.polyforgeLocalWorkstation.exportData().catch(error => error.message)])`);
      } finally { window.destroy(); }
    }, { url: `${origin}/app/`, preload: join(appPath, 'out/preload/local-workstation.js') });
    assert.deepEqual(other.map(message => /无权访问本机/.test(message)), [true, true]);

    const exportData = () => page.evaluate(async () => {
      const phases = [];
      const stop = window.polyforgeLocalWorkstation.onExportProgress(phase => phases.push(phase));
      try { return { result: await window.polyforgeLocalWorkstation.exportData(), phases }; }
      finally { stop(); }
    });
    assert.deepEqual(await exportData(), { result: { ok: false, canceled: true }, phases: [] });
    const [dialogOptions] = await app.evaluate(() => globalThis.fixtureFolderDialogs);
    assert.equal(dialogOptions.defaultPath, await app.evaluate(({ app: main }) => main.getPath('documents')));
    assert.deepEqual(dialogOptions.properties, ['openDirectory', 'createDirectory']);
    await app.evaluate((_electron, folder) => { globalThis.fixtureFolder = folder; }, backups);
    const exported = await exportData();
    assert.deepEqual(exported.phases, ['preparing', 'pausing', 'copying', 'resuming', 'done']);
    assert.equal(exported.result.ok, true);
    assert.match(exported.result.file, /\/Backups\/polyforge-backup-\d{8}T\d{6}Z\.tar\.gz$/);
    assert.equal(exported.result.bytes, 'fixture archive'.length);
    assert.equal(await readFile(exported.result.file, 'utf8'), 'fixture archive');
    assert.equal((await stat(exported.result.file)).mode & 0o777, 0o600);
    const exportCalls = (await calls()).filter(call => ['pause', 'unpause'].includes(call.args[0]) || call.args[1] === '--rm');
    assert.deepEqual(exportCalls.map(call => call.args[0] === 'run' ? call.args.at(-2) : call.args.join(' ')),
      ['check', `pause ${container}`, 'copy', `unpause ${container}`]);
    assert.ok(exportCalls.every(call => !call.passwordPresent));
    const revealExport = file => page.evaluate(file => window.polyforgeLocalWorkstation.revealExport(file), file);
    assert.equal(await revealExport(exported.result.file), true);
    // Only the exact path the export returned.
    assert.equal(await revealExport(`${backups}/../Backups/${exported.result.file.split('/').at(-1)}`), false);
    assert.equal(await revealExport(passwordFile), false);
    assert.deepEqual((await app.evaluate(() => globalThis.fixtureOpened)).at(-1), ['select', exported.result.file]);

    for (const [exportFail, message] of [['copy', /导出失败，未完成的文件已删除/], ['pause', /无法暂停本机，未导出数据/]]) {
      await configure({ exportFail });
      // The archive name has one-second resolution.
      await new Promise(resolve => setTimeout(resolve, 1100));
      const failed = await exportData();
      assert.equal(failed.result.ok, false);
      assert.match(failed.result.message, message);
      assert.deepEqual(await readdir(backups), [exported.result.file.split('/').at(-1)]);
      assert.equal(await stat(`${callsFile}.paused`).then(() => true, () => false), false);
    }
    await configure();
    await app.evaluate(({ app: main }, home) => {
      main.setPath('home', home);
      globalThis.fixtureFolder = undefined;
    }, realHome);
  }
  // Switching to a remote host and back (index.ts host windows): the local window hides and its container keeps
  // running; back is the same window, not a reload. The update menu follows the shown window.
  {
    const remoteKey = 'remote host key';
    const remote = createServer((req, res) => {
      void (async () => {
        const signedIn = req.headers.cookie === 'pi_web_session=remote-token';
        if (req.url === '/api/web-auth' && req.method === 'GET') {
          return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ enabled: true, authenticated: signedIn }));
        }
        if (req.url === '/api/web-auth' && req.method === 'POST') {
          let raw = '';
          for await (const chunk of req.setEncoding('utf8')) raw += chunk;
          if (JSON.parse(raw).password !== remoteKey) return res.writeHead(401).end('{}');
          return res.writeHead(200, { 'Content-Type': 'application/json',
            'Set-Cookie': 'pi_web_session=remote-token; HttpOnly; SameSite=Strict; Path=/' }).end('{"ok":true}');
        }
        if (req.url === '/app/') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<p>远程${signedIn ? '已登录' : '未登录'}</p>`);
        res.writeHead(404).end();
      })().catch(() => res.destroy());
    });
    await once(remote.listen(0, '127.0.0.1'), 'listening');
    const remoteOrigin = `http://127.0.0.1:${remote.address().port}`;
    try {
      const shown = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
        .filter(window => window.isVisible()).map(window => window.webContents.getURL()));
      const updateMenu = () => app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('update-local-workstation').enabled);
      const hosts = target => target.evaluate('window.polyforgeClient.workstations.list()');
      await expect.poll(updateMenu).toBe(true);
      assert.deepEqual((await hosts(page)).map(row => [row.id, row.name, row.origin, row.current, row.status]),
        [['local', '本机', origin, true, 'online']]);
      // 「新建 Docker 主机」: the installer of the image's own Bundle version on its channel, with no update-config.json.
      await assert.rejects(stat(join(kiri, 'update-config.json')), { code: 'ENOENT' });
      assert.deepEqual(await page.evaluate('window.polyforgeClient.workstations.installerSource()'),
        { url: `${installerOrigin}/install/polyforge-host-installer-v0.3.0-dev.21.tar.gz`, version: 'v0.3.0-dev.21' });
      const added = await page.evaluate(`window.polyforgeClient.workstations.add(${JSON.stringify({ name: '远程', origin: remoteOrigin, key: remoteKey })})`);
      assert.equal(added.ok, true);
      await expect.poll(shown).toEqual([`${remoteOrigin}/app/`]);
      const remotePage = app.windows().find(window => window.url() === `${remoteOrigin}/app/`);
      await expect(remotePage.getByText('远程已登录')).toBeVisible();
      assert.equal(await remotePage.evaluate(() => typeof window.polyforgeLocalWorkstation), 'undefined');
      await expect.poll(updateMenu).toBe(false);
      assert.deepEqual(await stops(), []);
      const localLoads = serverRequests.filter(([, path]) => path === '/app/').length;
      assert.deepEqual(await remotePage.evaluate(`window.polyforgeClient.workstations.open('local')`), { ok: true });
      await expect.poll(shown).toEqual([`${origin}/app/`]);
      assert.equal(serverRequests.filter(([, path]) => path === '/app/').length, localLoads);
      await expect.poll(updateMenu).toBe(true);
      assert.deepEqual(await page.evaluate(`window.polyforgeClient.workstations.remove(${JSON.stringify(added.id)})`), { ok: true });
      assert.deepEqual((await hosts(page)).map(row => row.id), ['local']);
      assert.deepEqual(await stops(), []);
    } finally {
      remote.closeAllConnections();
      remote.close();
    }
  }

  const forbidden = `http://127.0.0.1:${wrongPort.address().port}/app/`;
  // The same build answers on another address too (a remote host may use plain HTTP, any address); the local window
  // still never opens or navigates there.
  assert.equal(await page.evaluate(url => window.open(url) === null, forbidden), true);
  await app.evaluate(({ BrowserWindow }, { origin, forbidden }) => {
    const contents = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === `${origin}/app/`).webContents;
    contents.once('will-frame-navigate', event => { globalThis.fixtureNavigation = [event.url, event.defaultPrevented]; });
    void contents.executeJavaScript(`document.body.append(Object.assign(document.createElement('a'), { href: ${JSON.stringify(forbidden)} })); document.body.lastChild.click();`);
  }, { origin, forbidden });
  await expect.poll(() => app.evaluate(() => globalThis.fixtureNavigation)).toEqual([forbidden, true]);
  assert.ok((await windows()).includes(`${origin}/app/`));
  await app.evaluate(({ BrowserWindow }, origin) => {
    BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === `${origin}/app/`).close();
  }, origin);
  const startButton = launcher.getByRole('button', { name: '启动本机' });
  await expect(startButton).toBeEnabled();
  await expect(launcher.getByLabel('主机地址')).toBeHidden();
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', container]]);

  await configure({ fail: 'run' });
  await startButton.click();
  await expect(status(launcher)).toContainText('无法启动本机');
  await expect(launcher.getByLabel('主机地址')).toBeHidden();
  await configure();
  await retryButton(launcher).click();
  await expect.poll(windows).toContain(`${origin}/app/`);
  assert.equal((await calls()).filter(call => call.args[0] === 'run').length, 1);
  // 「连接设置」 shows the host list over the hidden local window: the local host keeps running and its row brings the
  // same window back. Closing that window stops it, as before.
  const closeLocal = () => app.evaluate(({ BrowserWindow }, origin) => {
    BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === `${origin}/app/`).close();
  }, origin);
  const shownWindows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .filter(window => window.isVisible()).map(window => window.webContents.getURL()));
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('connection-settings').click());
  await expect(launcher.getByLabel('主机地址')).toBeVisible();
  await expect(localButton(launcher)).toBeEnabled();
  assert.deepEqual(await stops(), []);
  await localButton(launcher).click();
  await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
  assert.equal((await calls()).filter(call => call.args[0] === 'run').length, 1);
  await closeLocal();
  await expect(localButton(launcher)).toBeEnabled();
  await expect(launcher.getByLabel('主机地址')).toBeVisible();
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', container]]);

  const eventsBeforeConflict = (await runtimeEvents()).length;
  const conflictingEndpoint = 'ssh://docker.example.invalid';
  await configure();
  await writeFile(contextState, conflictingEndpoint);
  await start(launcher);
  await expect(status(launcher)).toContainText('无法启动本机');
  assert.deepEqual((await calls()).map(call => call.args), [inspect]);
  assert.equal(await readFile(contextState, 'utf8'), conflictingEndpoint);
  assert.ok((await runtimeEvents()).slice(eventsBeforeConflict).every(event => event.file === '/usr/bin/codesign'));
  await writeFile(contextState, kiriEndpoint);

  await configure();
  await writeFile(engineState, 'failed');
  await start(launcher);
  await expect(status(launcher)).toContainText('无法启动本机');
  assert.ok(!(await status(launcher).textContent()).includes('fixture-engine-diagnostic'));
  assert.deepEqual((await calls()).map(call => call.args), [inspect]);
  assert.deepEqual((await runtimeEvents()).at(-1), { file: engine, args: ['engine', 'start'], previous: 'failed' });
  await writeFile(engineState, 'running');

  await configure();
  await start(launcher);
  await expect.poll(windows).toContain(`${origin}/app/`);
  assert.deepEqual((await runtimeEvents()).slice(-3).map(event => event.file), ['/usr/bin/codesign', '/usr/bin/codesign', engine]);
  assert.equal((await runtimeEvents()).at(-1).previous, 'running');
  assert.ok((await calls()).every(call => call.args[1] !== 'create'));
  await closeLocal();
  await expect(localButton(launcher)).toBeEnabled();

  await configure({ fail: 'run' });
  await start(launcher);
  await expect(status(launcher)).toContainText('无法启动本机');
  assert.ok(!(await status(launcher).textContent()).includes(password));
  assert.deepEqual(await stops(), []);
  assert.deepEqual(await windows(), [launcher.url()]);

  await configure({ ports: { '30141/tcp': [{ HostIp: '0.0.0.0', HostPort: '30143' }] } });
  await start(launcher);
  await expect(status(launcher)).toContainText('无法启动本机');
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', container]]);
  assert.deepEqual(await windows(), [launcher.url()]);

  for (const source of [
    `export function startLocal() { return ${JSON.stringify({ container, origin: 'http://localhost:30143', url: `${origin}/app/` })}; }`,
    `export function startLocal() { return ${JSON.stringify({ container, origin, url: 'https://example.com/app/' })}; }`,
    `export function startLocal() { return ${JSON.stringify({ container: 'polyforge-kiri-workstation', origin, url: `${origin}/app/` })}; }`,
    `export function startLocal({ password }) { console.log(password); return ${JSON.stringify({ container, origin, url: `${origin}/app/` })}; }`,
    'export function startLocal({ password }) { throw new Error(password); }',
  ]) {
    await writeFile(join(kiri, 'start.mjs'), source);
    await configure();
    await start(launcher);
    await expect(status(launcher)).toContainText('无法启动本机');
    assert.ok(!(await status(launcher).textContent()).includes(password));
    assert.ok((await calls()).every(call => ['context', 'version'].includes(call.args[0])));
    assert.deepEqual(await windows(), [launcher.url()]);
  }
  await cp(startScript, join(kiri, 'start.mjs'));

  await configure();
  authReady = false;
  await start(launcher);
  await expect.poll(async () => (await calls()).some(call => call.args[1] === 'inspect' && call.args[0] === 'container')).toBe(true);
  await launcher.getByRole('button', { name: '取消连接' }).click();
  await expect(status(launcher)).toContainText('正在等待本机清理');
  await expect(localButton(launcher)).toBeDisabled();
  authReady = true;
  await expect(localButton(launcher)).toBeEnabled();
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', container]]);
  assert.deepEqual(await windows(), [launcher.url()]);

  await configure();
  mode = 'auth-redirect';
  await start(launcher);
  await expect(status(launcher)).toContainText('无法打开本机界面');
  assert.ok(!serverRequests.some(([, url]) => url === '/outside'));
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', container]]);

  await configure();
  mode = 'redirect';
  await start(launcher);
  await expect(status(launcher)).toContainText('重定向到了不允许的地址');
  assert.ok(!serverRequests.some(([, url]) => url === '/outside'));
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', container]]);

  await configure();
  mode = 'application';
  await launcher.evaluate(() => localStorage.setItem('polyforge.workstation.address', 'https://saved-workstation.example.invalid'));
  authReady = false;
  await start(launcher);
  await expect.poll(async () => (await calls()).some(call => call.args[0] === 'run')).toBe(true);
  const cleanup = quit();
  await expect(status(launcher)).toContainText('等待本机清理后退出');
  authReady = true;
  await cleanup;
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', container]]);
  await configure();
  await writeFile(engineState, 'stopped');
  app = await electron.launch(launchOptions);
  await expect.poll(windows).toContain(`${origin}/app/`);
  assert.equal((await readFile(passwordFile)).subarray(1).toString(), password);
  assert.equal((await runtimeEvents()).at(-1).previous, 'stopped');
  assert.equal(await readFile(engineState, 'utf8'), 'running');
  assert.ok((await calls()).some(call => call.args[0] === 'run'));
  assert.ok((await calls()).every(call => call.args[1] !== 'create'));
  launcher = await app.firstWindow();
  await expect(launcher.getByLabel('主机地址')).toBeHidden();
  // The previous release's saved address is not migrated; the local host keeps running behind the list.
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('connection-settings').click());
  await expect(launcher.getByLabel('主机地址')).toHaveValue('');
  assert.deepEqual(await stops(), []);
  await quit();
  console.log('PASS: bundled initialization and retry, explicit connection settings, signed runtime installation, headless Kiri start and resume, Docker context safety, automatic loopback login, and cleanup');
} finally {
  await app?.close();
  for (const server of [loopback, wrongPort]) {
    server.closeAllConnections();
    server.close();
  }
  await rm(scratch, { recursive: true, force: true });
}
