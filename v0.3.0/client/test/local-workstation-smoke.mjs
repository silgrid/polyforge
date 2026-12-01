// carries: v0.3.0/client/src/main/**, v0.3.0/client/src/preload/**, v0.3.0/client/src/launcher/**, v0.3.0/client/src/renderer/browser-transport.ts, v0.3.0/client/src/renderer/main.tsx, v0.3.0/client/test/fixtures/kiri-runtime-fixture.mjs, v0.3.0/workstation/kiri/{start.mjs,fixtures/docker.mjs}
// Run from client/ after build and build:web. Linux CI can use xvfb-run.
import assert from 'node:assert/strict';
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
const seed = 'synthetic Docker save archive\n';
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

const localButton = launcher => launcher.getByRole('button', { name: '本地工作站', exact: true });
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
async function start(launcher) {
  await localButton(launcher).click();
  await expect(launcher.locator('input[type=password]')).toHaveCount(0);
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
  await expect(launcher.getByRole('heading', { name: '连接工作站' })).toBeVisible();
  await expect(launcher.getByLabel('工作站地址')).toBeVisible();
  await quit();

  await mkdir(kiri);
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect(launcher.getByRole('heading', { name: '无法打开本地工作站' })).toBeVisible();
  await expect(launcher.getByLabel('工作站地址')).toBeHidden();
  await expect(retryButton(launcher)).toBeEnabled();
  await expect(status(launcher)).toContainText('此安装包缺少可用的 Kiri 种子资源。');
  assert.match((await launcher.evaluate(() => window.polyforgeLauncher.startLocal())).error, /缺少可用/);
  assert.match((await launcher.evaluate(address => window.polyforgeLauncher.connect(address), origin)).error, /仅接受 HTTPS/);
  await quit();

  await cp(startScript, join(kiri, 'start.mjs'));
  await writeFile(archive, seed);
  await writeFile(join(kiri, 'seed-manifest.json'), JSON.stringify({
    sha256: createHash('sha256').update(seed).digest('hex'), imageId, platform: 'linux/arm64',
  }));
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect(launcher.getByText('此安装包缺少可用的 Kiri 运行时资源。')).toBeVisible();
  assert.deepEqual(await calls(), []);
  await quit();
  await writeRuntimeFixture(scratch, kiri);
  const runtimeManifest = join(kiri, 'runtime.json');
  const trustedRuntime = await readFile(runtimeManifest);
  await writeFile(runtimeManifest, JSON.stringify({ ...JSON.parse(trustedRuntime), sha256: '0'.repeat(64) }));
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect(status(launcher)).toContainText('无法启动本地工作站');
  assert.deepEqual(await calls(), []);
  await assert.rejects(stat(appEvents), { code: 'ENOENT' });
  await writeFile(runtimeManifest, trustedRuntime);
  await quit();

  // An earlier v0.3.0 build left the keychain-encrypted password (format 1): it is replaced, never decrypted.
  await writeFile(passwordFile, Buffer.concat([Buffer.from([1]), Buffer.alloc(40, 9)]), { mode: 0o600 });
  authReady = false;
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect(launcher.getByRole('heading', { name: '正在启动本地工作站' })).toBeVisible();
  // start.mjs waits for the service to answer: the launcher shows the second of three steps.
  const progress = launcher.getByRole('progressbar', { name: '正在启动本地工作站' });
  await expect(progress).toHaveAttribute('aria-valuetext', '第 2 步，共 3 步：启动工作站容器');
  await expect(launcher.getByText('第 2 步，共 3 步 · 启动工作站容器')).toBeVisible();
  await expect(launcher.getByLabel('工作站地址')).toBeHidden();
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
  await expect(launcher.locator('input[type=password]')).toHaveCount(0);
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
  const forbidden = `http://127.0.0.1:${wrongPort.address().port}/app/`;
  // A browser can see the same build elsewhere, but plain HTTP on a different port cannot start the transport.
  const probe = await app.evaluate(async ({ BrowserWindow }, url) => {
    const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    try {
      await window.loadURL(url);
      return await window.webContents.executeJavaScript('document.body.innerText');
    } finally { window.destroy(); }
  }, forbidden);
  assert.match(probe, /请使用工作站的 HTTPS 地址/);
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
  const startButton = launcher.getByRole('button', { name: '启动本地工作站' });
  await expect(startButton).toBeEnabled();
  await expect(launcher.getByLabel('工作站地址')).toBeHidden();
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', container]]);

  await configure({ fail: 'run' });
  await startButton.click();
  await expect(status(launcher)).toContainText('无法启动本地工作站');
  await expect(launcher.getByLabel('工作站地址')).toBeHidden();
  await configure();
  await retryButton(launcher).click();
  await expect.poll(windows).toContain(`${origin}/app/`);
  assert.equal((await calls()).filter(call => call.args[0] === 'run').length, 1);
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('connection-settings').click());
  await expect(launcher.getByLabel('工作站地址')).toBeVisible();
  await expect(localButton(launcher)).toBeEnabled();
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', container]]);

  const eventsBeforeConflict = (await runtimeEvents()).length;
  const conflictingEndpoint = 'ssh://docker.example.invalid';
  await configure();
  await writeFile(contextState, conflictingEndpoint);
  await start(launcher);
  await expect(status(launcher)).toContainText('无法启动本地工作站');
  assert.deepEqual((await calls()).map(call => call.args), [inspect]);
  assert.equal(await readFile(contextState, 'utf8'), conflictingEndpoint);
  assert.ok((await runtimeEvents()).slice(eventsBeforeConflict).every(event => event.file === '/usr/bin/codesign'));
  await writeFile(contextState, kiriEndpoint);

  await configure();
  await writeFile(engineState, 'failed');
  await start(launcher);
  await expect(status(launcher)).toContainText('无法启动本地工作站');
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
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('connection-settings').click());
  await expect(localButton(launcher)).toBeEnabled();

  await configure({ fail: 'run' });
  await start(launcher);
  await expect(status(launcher)).toContainText('无法启动本地工作站');
  assert.ok(!(await status(launcher).textContent()).includes(password));
  assert.deepEqual(await stops(), []);
  assert.deepEqual(await windows(), [launcher.url()]);

  await configure({ ports: { '30141/tcp': [{ HostIp: '0.0.0.0', HostPort: '30143' }] } });
  await start(launcher);
  await expect(status(launcher)).toContainText('无法启动本地工作站');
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
    await expect(status(launcher)).toContainText('无法启动本地工作站');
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
  await expect(status(launcher)).toContainText('正在等待本地工作站清理');
  await expect(localButton(launcher)).toBeDisabled();
  authReady = true;
  await expect(localButton(launcher)).toBeEnabled();
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', container]]);
  assert.deepEqual(await windows(), [launcher.url()]);

  await configure();
  mode = 'auth-redirect';
  await start(launcher);
  await expect(status(launcher)).toContainText('无法打开本地工作站界面');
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
  await expect(status(launcher)).toContainText('等待本地工作站清理后退出');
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
  await expect(launcher.getByLabel('工作站地址')).toBeHidden();
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('connection-settings').click());
  await expect(launcher.getByLabel('工作站地址')).toHaveValue('https://saved-workstation.example.invalid');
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
