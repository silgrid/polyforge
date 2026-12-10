// carries: apps/client/src/main/**, apps/client/src/preload/**, apps/client/src/launcher/**, apps/client/src/renderer/browser-transport.ts, apps/client/src/renderer/main.tsx, apps/client/test/fixtures/kiri-runtime-fixture.mjs, apps/workstation/kiri/{start.mjs,fixtures/docker.mjs}
// Run from client/ after build and build:web. Linux CI can use xvfb-run.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as playwrightElectron, expect } from '@playwright/test';
import { expectBooted } from './boot-marker.mjs';
import { smokeEvidence } from './smoke-evidence.mjs';
import { credentialName, fakeAppleRuntime, kiriEndpoint, sessionCookie, writeRuntimeFixture } from './fixtures/kiri-runtime-fixture.mjs';
// The stored host image is at the app's lowest base level: a lower one asks to upgrade first (host-base.ts).
import { MIN_BASE_LEVEL } from '../src/main/kiri-pin.mjs';

const scratch = await mkdtemp(join(process.env.CLIENT_SESSION_SCRATCH ?? tmpdir(), 'kiri desktop '));
// A failure leaves screenshots and logs in evidence/local-workstation-smoke/ (smoke-evidence.mjs, README「失败证据」).
const evidence = smokeEvidence('local-workstation-smoke');
const electron = evidence.electron(playwrightElectron);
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
const engineEnvFile = join(scratch, 'engine-env.jsonl');
const contextState = join(scratch, 'context-endpoint');
const engineState = join(scratch, 'engine-state');
const installedBundle = join(scratch, 'user-data', 'kiri-runtime', 'Kiri.app');
const engine = join(installedBundle, 'Contents', 'MacOS', 'kiri');
const token = 'k'.repeat(43);
const cookie = `pi_web_session=${token}`;
let password;
// This package's release (Resources/kiri/release.json): 「检查更新…」 compares it and 「新建 Docker 主机」 asks the channel
// for that release's installer (installer-source.ts). The app carries no host image (MACSPLIT, dev.31): the image it
// downloaded earlier is userData/host-base (main/host-base.ts: base.json and <sha256>.tar.zst); the fixture Docker
// already has it, so start.mjs never reads the archive.
const release = '0.3.0-dev.26';
const hostBaseDir = join(scratch, 'user-data', 'host-base');
const baseRaw = Buffer.from('synthetic docker save');
const baseArchive = zstdCompressSync(baseRaw);
const baseSha = createHash('sha256').update(baseArchive).digest('hex');
const archive = join(hostBaseDir, `${baseSha}.tar.zst`);
async function writeBase() {
  await writeFile(join(kiri, 'release.json'), JSON.stringify({ version: release, minBaseLevel: MIN_BASE_LEVEL }));
  await mkdir(hostBaseDir, { recursive: true });
  await writeFile(archive, baseArchive);
  await writeFile(join(hostBaseDir, 'base.json'), JSON.stringify({
    schema: 1, platform: 'linux/arm64', version: '0.3.0-dev.30', level: MIN_BASE_LEVEL, imageId, sha256: baseSha, size: baseArchive.length,
    rawSize: baseRaw.length, stage0: 3,
  }));
}
// The channel the app downloads its host image from, as files under FIXTURE_CHANNEL (fixture.cjs serves them for
// dl.polyforge.silgrid.ai, ranges included; without FIXTURE_CHANNEL that host does not answer: no network). Its
// envelopes are signed with a throwaway key under the embedded key's id, which fixture.cjs lets verify: the real
// verification and its refusals are unit-tested (test/host-base.test.ts).
const channelKey = (await import('node:crypto')).generateKeyPairSync('ed25519');
const channelFixture = `
  {
    const crypto = require('node:crypto');
    const realVerify = crypto.verify;
    const testKey = crypto.createPublicKey(${JSON.stringify(channelKey.publicKey.export({ type: 'spki', format: 'pem' }))});
    crypto.verify = (algorithm, data, key, signature) => realVerify(algorithm, data, key, signature) || realVerify(algorithm, data, testKey, signature);
    const { protocol, net } = require('electron');
    const { existsSync, readFileSync } = require('node:fs');
    globalThis.fixtureChannel = [];
    globalThis.fixtureRanges = [];
    app.whenReady().then(() => protocol.handle('https', request => {
      const url = new URL(request.url);
      if (url.host !== 'dl.polyforge.silgrid.ai') return net.fetch(request, { bypassCustomProtocolHandlers: true });
      globalThis.fixtureChannel.push(url.pathname);
      if (!process.env.FIXTURE_CHANNEL) throw new Error('no network');
      const file = path.join(process.env.FIXTURE_CHANNEL, url.pathname);
      if (!existsSync(file)) return new Response('not found', { status: 404 });
      const bytes = readFileSync(file);
      const range = /^bytes=(\\d+)-(\\d+)$/.exec(request.headers.get('range') ?? '');
      if (!range) return new Response(bytes);
      globalThis.fixtureRanges.push(range[0]);
      const from = Number(range[1]), to = Math.min(Number(range[2]), bytes.length - 1);
      return new Response(bytes.subarray(from, to + 1), { status: 206, headers: { 'content-range': 'bytes ' + from + '-' + to + '/' + bytes.length } });
    }));
  }
`;
const overrides = ['DOCKER_CONFIG', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_API_VERSION', 'DOCKER_DEFAULT_PLATFORM', 'KIRI_SOCKET'];
const fixtureScript = resolve('../workstation/kiri/fixtures/docker.mjs');
const startScript = resolve('../workstation/kiri/start.mjs');
const serverRequests = [];
let authReady = true;
let mode = 'application';
let app;
// Stand-in Kiri daemons this smoke started (directly or through the engine start below); killed at the end.
const daemonPids = [];
// The bundled kiri's engine start (fakeAppleRuntime) also records the KIRI_CPUS and KIRI_MEMORY_MIB it gets. With
// KIRI_FIXTURE_DAEMON it spawns a stand-in daemon, argv "<bundled kiri> daemon", with the start's environment when
// none runs, as Kiri's spawn_daemon does.
const engineEnvRecorder = `
  {
    const { existsSync } = require('node:fs');
    const fixtureExec = childProcess.execFile;
    const recording = (file, args, options, callback) => {
      if (file !== path.join(app.getPath('userData'), 'kiri-runtime', 'Kiri.app', 'Contents', 'MacOS', 'kiri') || args[0] !== 'engine') {
        return fixtureExec(file, args, options, callback);
      }
      if (process.env.KIRI_FIXTURE_ENGINE_ENV) {
        appendFileSync(process.env.KIRI_FIXTURE_ENGINE_ENV,
          JSON.stringify({ KIRI_CPUS: options.env.KIRI_CPUS, KIRI_MEMORY_MIB: options.env.KIRI_MEMORY_MIB }) + '\\n');
      }
      const dir = process.env.KIRI_FIXTURE_DAEMON;
      const state = dir && path.join(dir, 'state.json');
      const alive = () => {
        try { process.kill(JSON.parse(readFileSync(state, 'utf8')).pid, 0); return true; } catch { return false; }
      };
      if (!dir || alive()) return fixtureExec(file, args, options, callback);
      childProcess.spawn(process.env.KIRI_FIXTURE_NODE, ['daemon'], { argv0: file, cwd: dir, env: options.env, detached: true, stdio: 'ignore' }).unref();
      const deadline = Date.now() + 5000;
      return fixtureExec(file, args, options, (...result) => {
        const ready = () => alive() || Date.now() > deadline ? callback(...result) : setTimeout(ready, 20);
        ready();
      });
    };
    recording[require('node:util').promisify.custom] = fixtureExec[require('node:util').promisify.custom];
    childProcess.execFile = recording;
  }
`;
// The stand-in daemon: keeps its KIRI_CPUS and KIRI_MEMORY_MIB (Kiri's defaults without them; 2 CPUs and 8 GiB here)
// in state.json for docker info, and logs its start and SIGTERM.
const daemonScript = `
const { appendFileSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const state = join(__dirname, 'state.json');
const env = { KIRI_CPUS: process.env.KIRI_CPUS, KIRI_MEMORY_MIB: process.env.KIRI_MEMORY_MIB };
const log = event => appendFileSync(join(__dirname, 'daemon.jsonl'), JSON.stringify({ event, pid: process.pid, ...env }) + '\\n');
writeFileSync(state, JSON.stringify({ pid: process.pid, cpus: Number(env.KIRI_CPUS ?? 2), memoryMiB: Number(env.KIRI_MEMORY_MIB ?? 8192) }));
log('start');
process.on('SIGTERM', () => {
  log('term');
  try { if (JSON.parse(readFileSync(state, 'utf8')).pid === process.pid) rmSync(state); } catch {}
  process.exit(0);
});
setInterval(() => {}, 1e9);
`;
// Kiri answers docker info itself: NCPU is the VM's CPUs, MemTotal the guest's, 3 % under the ceiling here. docker ps -q
// lists the file "running". Every other command goes to the shared fixture.
const dockerWrapper = `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [flag, context, command, ...rest] = process.argv.slice(2);
const dir = process.env.KIRI_FIXTURE_DAEMON;
if (flag === '--context' && context === 'kiri' && command === 'info') {
  if (rest.join(' ') !== '--format {{.NCPU}} {{.MemTotal}}') process.exit(2);
  let state;
  try { state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')); } catch { process.exit(1); }
  console.log(state.cpus + ' ' + Math.floor(state.memoryMiB * 0.97) * 1048576);
} else if (flag === '--context' && context === 'kiri' && command === 'ps' && rest.join(' ') === '-q') {
  try { process.stdout.write(readFileSync(join(dir, 'running'), 'utf8')); } catch {}
} else await import(pathToFileURL(process.env.KIRI_FIXTURE_REAL_DOCKER).href);
`;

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
const engineEnvs = async () => (await readFile(engineEnvFile, 'utf8')).trim().split('\n').map(JSON.parse);
const stops = async () => (await calls()).filter(call => call.args[1] === 'stop');
// Every page of the app, shown or not: a host page detached from the window is still one (webContents).
const windows = () => app.evaluate(({ webContents }) => webContents.getAllWebContents().filter(contents => !contents.isDestroyed())
  .map(contents => contents.getURL()));
// The main process reports a window's URL before Playwright's page for that window does: wait for the page itself.
const pageWhere = async test => {
  await expect.poll(() => app.windows().some(window => test(window.url()))).toBe(true);
  return app.windows().find(window => test(window.url()));
};
// A host page shows only once it has loaded (index.ts present), well after its URL commits: a step that needs the shown
// page waits for this, not for windows(). The page on screen in each visible window: its top visible view.
const channelRequests = () => app.evaluate(() => globalThis.fixtureChannel ?? []);
const shownWindows = () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().filter(window => window.isVisible())
  .flatMap(window => window.contentView.children.filter(view => view.webContents && view.getVisible()).slice(-1)
    .map(view => view.webContents.getURL())));
// Closes the window showing the page at `url` (the red button, ⌘W): the app quits (app-quit.ts).
const closeWindowOf = url => app.evaluate(({ BaseWindow }, url) => BaseWindow.getAllWindows()
  .find(window => window.contentView.children.some(view => view.webContents?.getURL() === url)).close(), url);
const launchOptions = {
  ...(process.env.CLIENT_FIXTURE_ELECTRON ? { executablePath: process.env.CLIENT_FIXTURE_ELECTRON } : {}),
  args: [appPath, `--user-data-dir=${join(scratch, 'user-data')}`, ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])],
  env: { ...process.env, PATH: `${scratch}:${process.env.PATH}`, KIRI_FIXTURE: config, KIRI_FIXTURE_NODE: process.execPath,
    KIRI_FIXTURE_DOCKER: fixtureScript, KIRI_FIXTURE_APP_EVENTS: appEvents, KIRI_FIXTURE_ENGINE_ENV: engineEnvFile, PF_STATION_PASSWORD: 'must not inherit',
    ...Object.fromEntries(overrides.map(key => [key, 'fixture override'])) },
};
async function configure(changes = {}) {
  await writeFile(callsFile, '');
  await writeFile(config, JSON.stringify({ archive, calls: callsFile, secretFile: passwordFile, overrides, platform: 'linux/arm64', imageId, container,
    endpoint: kiriEndpoint, contextState, engineState, ports: { '30141/tcp': [{ HostIp: '127.0.0.1', HostPort: '30143' }, { HostIp: '127.0.0.1', HostPort: '30144' }] }, ...changes }));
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
    ${engineEnvRecorder}
    ${channelFixture}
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
  await writeBase();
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
  await expect(progress).toHaveAttribute('aria-valuetext', '第 3 步，共 4 步：启动主机容器');
  await expect(launcher.getByText('第 3 步，共 4 步 · 启动主机容器')).toBeVisible();
  await expect(launcher.getByLabel('主机地址')).toBeHidden();
  // While it starts the view's one button is 「取消」.
  await expect(launcher.getByRole('button')).toHaveText(['取消']);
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
  let page = await pageWhere(url => url === `${origin}/app/`);
  await expect(page).toHaveURL(`${origin}/app/`);
  // The built page (out/web) started: ready, never fatal (boot-marker.mjs, README「页面启动标记」).
  await expectBooted(page);
  await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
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
  // The engine start carries this Mac's default limits (70 %, checked against the app's own numbers below).
  const [firstEngineEnv, ...laterEngineEnvs] = await engineEnvs();
  assert.deepEqual(laterEngineEnvs, []);
  assert.match(firstEngineEnv.KIRI_CPUS, /^[1-9]\d*$/);
  assert.match(firstEngineEnv.KIRI_MEMORY_MIB, /^[1-9]\d*$/);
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
  // Kiri has base.json's image already (the fixture reports it): start.mjs never loads the archive (plan-v2 F12).
  assert.ok((await calls()).some(call => call.args.slice(0, 2).join(' ') === 'image inspect' && call.args.at(-1) === imageId));
  assert.ok(!(await calls()).some(call => call.args[0] === 'load'));

  // The owned page's file actions (local-ipc.ts): read-only workspaces through Kiri's ~/Kiri mount, and the data export.
  {
    const { readdir } = await import('node:fs/promises');
    const local = window => window.evaluate(() => Object.keys(window.polyforgeLocalWorkstation ?? {}).sort());
    assert.deepEqual(await local(page),
      ['checkAppUpdate', 'copyHostKey', 'exportData', 'hostKey', 'hostMode', 'onExportProgress', 'onUpdatePhase', 'onUpdateResult', 'resources',
        'restartForMode', 'restartLocal', 'revealExport', 'revealWorkspace', 'setHostMode', 'setResources', 'update', 'upgradeImage']);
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

    // 本机's host key (local-host-key.ts): the password the host signed in with, read by localSecret; only to this page.
    // The main process copies it; its 60 s clearing is unit-tested (test/local-host-key.test.ts).
    assert.equal(await page.evaluate(() => window.polyforgeLocalWorkstation.hostKey()), password);
    assert.deepEqual(await page.evaluate(() => window.polyforgeLocalWorkstation.copyHostKey()), { clearAfterSeconds: 60 });
    assert.equal(await app.evaluate(async ({ clipboard }) => await clipboard.readText()), password);
    await app.evaluate(async ({ clipboard }) => { await clipboard.writeText(''); });
    const keyRefused = await app.evaluate(async ({ BrowserWindow }, { url, preload }) => {
      const window = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true } });
      try {
        await window.loadURL(url);
        return await window.webContents.executeJavaScript(`Promise.all(['hostKey', 'copyHostKey']
          .map(name => window.polyforgeLocalWorkstation[name]().then(() => 'allowed', error => error.message)))`);
      } finally { window.destroy(); }
    }, { url: `${origin}/app/`, preload: join(appPath, 'out/preload/local-workstation.js') });
    assert.deepEqual(keyRefused.map(message => /无权查看本机的主机密钥/.test(message) && !message.includes(password)), [true, true]);
    assert.equal(await app.evaluate(async ({ clipboard }) => await clipboard.readText()), '');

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
    // start.mjs's one-shot stage 0 `status` and its volume handover check are --rm runs too, not the export's.
    const exportCalls = (await calls()).filter(call => ['pause', 'unpause'].includes(call.args[0]) ||
      (call.args[1] === '--rm' && !call.args.includes('/opt/polyforge/bootstrap/bootloader') && !call.args.includes('/bin/sh')));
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
  // Switching to a remote host and back (index.ts host pages): the local page is detached and its container keeps
  // running; back is the same page, not a reload. The update menu follows the shown page.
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
      const updateMenu = () => app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('update-workstation').enabled);
      const hosts = target => target.evaluate('window.polyforgeClient.workstations.list()');
      await expect.poll(updateMenu).toBe(true);
      assert.deepEqual((await hosts(page)).map(row => [row.id, row.name, row.origin, row.current, row.status]),
        [['local', '本机', origin, true, 'online']]);
      // 「新建 Docker 主机」: the channel's signed installer manifest of this release, asked once through the main
      // process's net (no network here: it fails, and the page offers no new Docker host). Its verification is unit-tested.
      await app.evaluate(({ protocol }) => {
        globalThis.fixtureChannel = [];
        protocol.unhandle('https');
        protocol.handle('https', request => {
          globalThis.fixtureChannel.push(new URL(request.url).pathname);
          return new Response('not found', { status: 404 });
        });
      });
      // The page asked once already on load (no network: a failure, which is read again next time).
      await expect.poll(async () => [await page.evaluate('window.polyforgeClient.workstations.installerSource()'),
        (await channelRequests()).includes(`/channels/rc/installer/manifest-${release}.json`)]).toEqual([null, true]);
      const added = await page.evaluate(`window.polyforgeClient.workstations.add(${JSON.stringify({ name: '远程', origin: remoteOrigin, key: remoteKey })})`);
      assert.equal(added.ok, true);
      await expect.poll(shownWindows).toEqual([`${remoteOrigin}/app/`]);
      const remotePage = await pageWhere(url => url === `${remoteOrigin}/app/`);
      await expect(remotePage.getByText('远程已登录')).toBeVisible();
      assert.equal(await remotePage.evaluate(() => typeof window.polyforgeLocalWorkstation), 'undefined');
      await expect.poll(updateMenu).toBe(false);
      assert.deepEqual(await stops(), []);
      // The detached local page's renderer dies (index.ts hostFailed): only that page closes. The remote page stays on
      // screen and the local host keeps running; 「本机」 then opens a new page on it, without a new start.
      const runs = (await calls()).filter(call => call.args[0] === 'run').length;
      await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(contents => contents.getURL() === url)
        .forcefullyCrashRenderer(), `${origin}/app/`);
      await expect.poll(windows).not.toContain(`${origin}/app/`);
      assert.deepEqual(await shownWindows(), [`${remoteOrigin}/app/`]);
      await expect(remotePage.getByText('远程已登录')).toBeVisible();
      assert.deepEqual(await stops(), []);
      assert.deepEqual((await hosts(remotePage)).map(row => [row.id, row.status]), [['local', 'online'], [added.id, 'online']]);
      assert.deepEqual(await remotePage.evaluate(`window.polyforgeClient.workstations.open('local')`), { ok: true });
      await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
      assert.equal((await calls()).filter(call => call.args[0] === 'run').length, runs);
      assert.deepEqual(await stops(), []);
      await expect.poll(() => app.windows().filter(window => window.url() === `${origin}/app/`).length).toBe(1);
      page = await pageWhere(url => url === `${origin}/app/`);
      assert.deepEqual(await page.evaluate(`window.polyforgeClient.workstations.open(${JSON.stringify(added.id)})`), { ok: true });
      await expect.poll(shownWindows).toEqual([`${remoteOrigin}/app/`]);
      const localLoads = serverRequests.filter(([, path]) => path === '/app/').length;
      assert.deepEqual(await remotePage.evaluate(`window.polyforgeClient.workstations.open('local')`), { ok: true });
      await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
      assert.equal(serverRequests.filter(([, path]) => path === '/app/').length, localLoads);
      await expect.poll(updateMenu).toBe(true);
      assert.deepEqual(await page.evaluate(`window.polyforgeClient.workstations.remove(${JSON.stringify(added.id)})`), { ok: true });
      assert.deepEqual((await hosts(page)).map(row => row.id), ['local']);
      assert.deepEqual(await stops(), []);

      // 「移除」 on the shown remote host's own card (removeCurrent): the window shows 本机 first, then the record goes and
      // the remote page closes. Only the shown page may ask, only for its own host.
      const savedNames = async () => JSON.parse(await readFile(join(scratch, 'user-data', 'remote-workstations.json'), 'utf8'))
        .workstations.map(row => row.name);
      const addRemote = async () => {
        const result = await page.evaluate(`window.polyforgeClient.workstations.add(${JSON.stringify({ name: '远程', origin: remoteOrigin, key: remoteKey })})`);
        assert.equal(result.ok, true);
        await expect.poll(shownWindows).toEqual([`${remoteOrigin}/app/`]);
        return [result.id, await pageWhere(url => url === `${remoteOrigin}/app/`)];
      };
      const removeCurrent = (target, id) => target.evaluate(`window.polyforgeClient.workstations.removeCurrent(${JSON.stringify(id)})`);
      const localUrl = `${origin}/app/`;
      const appLoads = () => serverRequests.filter(([, path]) => path === '/app/').length;
      // Containers the local start ran (`run --detach`). start.mjs runs one more `docker run --rm` before each new
      // container, its volume handover check (kiri/start.mjs handArgs, `/bin/sh … hand … check`); this non-stateful
      // fixture keeps no container, so every start here is a new one: a check, then the container.
      const runCount = async () => (await calls()).filter(call => call.args[0] === 'run' && call.args[1] === '--detach').length;
      const handChecks = async () => (await calls()).filter(call => call.args[0] === 'run' && call.args.includes('/bin/sh') &&
        call.args.at(-1) === 'check').length;
      // A: 本机 runs with its kept page: that page shows again (no new start, no reload), then the record goes.
      {
        const [id, shownRemote] = await addRemote();
        assert.deepEqual(await removeCurrent(shownRemote, 'local'), { ok: false, code: 'not-found', message: '找不到这个主机，它可能已被移除。' });
        await assert.rejects(removeCurrent(page, id), /此页面无权管理主机/);
        const [loads, runCount0] = [appLoads(), await runCount()];
        assert.deepEqual(await removeCurrent(shownRemote, id), { ok: true });
        await expect.poll(shownWindows).toEqual([localUrl]);
        assert.deepEqual((await hosts(page)).map(row => row.id), ['local']);
        assert.deepEqual(await savedNames(), []);
        await expect.poll(windows).not.toContain(`${remoteOrigin}/app/`);
        assert.equal(appLoads(), loads);
        assert.equal(await runCount(), runCount0);
        assert.deepEqual(await stops(), []);
      }
      // B: 本机 runs without a page and its new page fails to load: the app resets to the launcher as any failed open of
      // 本机 does (the remote page closes with it); the record stays.
      {
        const [id] = await addRemote();
        await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find(contents => contents.getURL() === url)
          .forcefullyCrashRenderer(), localUrl);
        await expect.poll(windows).not.toContain(localUrl);
        const shownRemote = await pageWhere(url => url === `${remoteOrigin}/app/`);
        mode = 'redirect';
        await assert.rejects(removeCurrent(shownRemote, id));
        await expect(status(launcher)).toContainText('主机将页面重定向到了不允许的地址。');
        mode = 'application';
        assert.deepEqual(await savedNames(), ['远程']);
        await expect.poll(async () => (await stops()).length).toBe(1);
        // C: 本机 is stopped and its start fails: the remote page (detached meanwhile) learns why; nothing is deleted.
        await configure({ fail: 'run' });
        assert.deepEqual(await launcher.evaluate(target => window.polyforgeLauncher.openWorkstation(target), id), { ok: true });
        await expect.poll(shownWindows).toEqual([`${remoteOrigin}/app/`]);
        const reopened = await pageWhere(url => url === `${remoteOrigin}/app/`);
        const failed = await removeCurrent(reopened, id);
        assert.equal(failed.ok, false);
        assert.match(failed.message, /^没能切换到本机，「远程」没有移除：无法启动本机/);
        await expect(status(launcher)).toContainText('无法启动本机');
        assert.deepEqual(await savedNames(), ['远程']);
        // D: 本机 is stopped and starts: the record goes once its page shows.
        await configure();
        assert.deepEqual(await launcher.evaluate(target => window.polyforgeLauncher.openWorkstation(target), id), { ok: true });
        await expect.poll(shownWindows).toEqual([`${remoteOrigin}/app/`]);
        assert.deepEqual(await removeCurrent(reopened, id), { ok: true });
        await expect.poll(shownWindows).toEqual([localUrl]);
        assert.deepEqual(await savedNames(), []);
        await expect.poll(windows).not.toContain(`${remoteOrigin}/app/`);
        page = await pageWhere(url => url === localUrl);
        assert.deepEqual((await hosts(page)).map(row => row.id), ['local']);
        assert.deepEqual([await runCount(), await handChecks()], [1, 1]);
        await configure();
      }
    } finally {
      remote.closeAllConnections();
      remote.close();
    }
  }

  const forbidden = `http://127.0.0.1:${wrongPort.address().port}/app/`;
  // The same build answers on another address too (a remote host may use plain HTTP, any address); the local window
  // still never opens or navigates there.
  assert.equal(await page.evaluate(url => window.open(url) === null, forbidden), true);
  await app.evaluate(({ webContents }, { origin, forbidden }) => {
    const contents = webContents.getAllWebContents().find(item => item.getURL() === `${origin}/app/`);
    contents.once('will-frame-navigate', event => { globalThis.fixtureNavigation = [event.url, event.defaultPrevented]; });
    void contents.executeJavaScript(`document.body.append(Object.assign(document.createElement('a'), { href: ${JSON.stringify(forbidden)} })); document.body.lastChild.click();`);
  }, { origin, forbidden });
  await expect.poll(() => app.evaluate(() => globalThis.fixtureNavigation)).toEqual([forbidden, true]);
  assert.ok((await windows()).includes(`${origin}/app/`));
  // Closing the window quits the app now (CLOSE-QUIT, tested below): the launcher's 「取消」 is what still stops the local
  // host and shows 「本机已停止」 in the same window, the reset the steps below start from.
  const stopLocal = () => launcher.evaluate(() => window.polyforgeLauncher.cancel());
  await stopLocal();
  const startButton = launcher.getByRole('button', { name: '启动本机' });
  await expect(startButton).toBeEnabled();
  await expect(launcher.getByLabel('主机地址')).toBeHidden();
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', '--time', '90', container]]);

  await configure({ fail: 'run' });
  await startButton.click();
  await expect(status(launcher)).toContainText('无法启动本机');
  await expect(launcher.getByLabel('主机地址')).toBeHidden();
  await configure();
  await retryButton(launcher).click();
  await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
  assert.equal((await calls()).filter(call => call.args[0] === 'run' && call.args[1] === '--detach').length, 1);
  // 「切换主机」 shows the host list over the hidden local window: the local host keeps running and its row brings the
  // same window back.
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('connection-settings').click());
  await expect(launcher.getByLabel('主机地址')).toBeVisible();
  await expect(localButton(launcher)).toBeEnabled();
  assert.deepEqual(await stops(), []);
  await localButton(launcher).click();
  await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
  assert.equal((await calls()).filter(call => call.args[0] === 'run' && call.args[1] === '--detach').length, 1);
  await stopLocal();
  await expect(localButton(launcher)).toBeEnabled();
  await expect(launcher.getByLabel('主机地址')).toBeVisible();
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', '--time', '90', container]]);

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
  await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
  assert.deepEqual((await runtimeEvents()).slice(-3).map(event => event.file), ['/usr/bin/codesign', '/usr/bin/codesign', engine]);
  assert.equal((await runtimeEvents()).at(-1).previous, 'running');
  // The context is there: never made again. (Each start here makes a new host container, the fixture Docker reporting
  // none, and a new container's `volume create` of the state volume, a no-op when it is there, stays: polyforge#321.)
  assert.ok((await calls()).every(call => call.args.slice(0, 2).join(' ') !== 'context create'));
  await stopLocal();
  await expect(localButton(launcher)).toBeEnabled();

  await configure({ fail: 'run' });
  await start(launcher);
  await expect(status(launcher)).toContainText('无法启动本机');
  assert.ok(!(await status(launcher).textContent()).includes(password));
  assert.deepEqual(await stops(), []);
  assert.deepEqual(await windows(), [launcher.url()]);

  await configure({ ports: { '30141/tcp': [{ HostIp: '0.0.0.0', HostPort: '30143' }, { HostIp: '127.0.0.1', HostPort: '30144' }] } });
  await start(launcher);
  await expect(status(launcher)).toContainText('无法启动本机');
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', '--time', '90', container]]);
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
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', '--time', '90', container]]);
  assert.deepEqual(await windows(), [launcher.url()]);

  await configure();
  mode = 'auth-redirect';
  await start(launcher);
  await expect(status(launcher)).toContainText('无法打开本机界面');
  assert.ok(!serverRequests.some(([, url]) => url === '/outside'));
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', '--time', '90', container]]);

  await configure();
  mode = 'redirect';
  await start(launcher);
  await expect(status(launcher)).toContainText('重定向到了不允许的地址');
  assert.ok(!serverRequests.some(([, url]) => url === '/outside'));
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', '--time', '90', container]]);

  await configure();
  mode = 'application';
  await launcher.evaluate(() => localStorage.setItem('polyforge.workstation.address', 'https://saved-workstation.example.invalid'));
  authReady = false;
  await start(launcher);
  await expect.poll(async () => (await calls()).some(call => call.args[0] === 'run' && call.args[1] === '--detach')).toBe(true);
  // ⌘Q while the local host starts: the quit's box (app-quit.ts) until it has stopped, then the app quits by itself.
  const cleanup = quit();
  await expect(launcher.getByRole('heading', { name: '正在保存本机现场…' })).toBeVisible();
  await expect(launcher.getByText(/^已等待 \d+ 秒$/)).toBeVisible();
  await expect(launcher.getByRole('button', { name: '强制退出' })).toBeHidden();
  authReady = true;
  await cleanup;
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', '--time', '90', container]]);

  // The start view's 「取消」: the start ends as 「取消连接」 ends it, and the local host stops.
  await configure();
  authReady = false;
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect(launcher.getByRole('heading', { name: '正在启动本机' })).toBeVisible();
  await expect.poll(async () => (await calls()).some(call => call.args[0] === 'run' && call.args[1] === '--detach')).toBe(true);
  await launcher.getByRole('button', { name: '取消', exact: true }).click();
  await expect(status(launcher)).toContainText('正在等待本机清理');
  await expect(launcher.getByRole('button', { name: '取消', exact: true })).toBeHidden();
  authReady = true;
  await expect(launcher.getByRole('heading', { name: '本机已停止' })).toBeVisible();
  await expect(launcher.getByRole('button', { name: '启动本机' })).toBeEnabled();
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', '--time', '90', container]]);
  assert.deepEqual(await windows(), [launcher.url()]);
  await quit();

  await configure();
  await writeFile(engineState, 'stopped');
  app = await electron.launch(launchOptions);
  await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
  assert.equal((await readFile(passwordFile)).subarray(1).toString(), password);
  assert.equal((await runtimeEvents()).at(-1).previous, 'stopped');
  assert.equal(await readFile(engineState, 'utf8'), 'running');
  assert.ok((await calls()).some(call => call.args[0] === 'run' && call.args[1] === '--detach'));
  assert.ok((await calls()).every(call => call.args.slice(0, 2).join(' ') !== 'context create'));
  launcher = await app.firstWindow();
  await expect(launcher.getByLabel('主机地址')).toBeHidden();
  // The previous release's saved address is not migrated; the local host keeps running behind the list.
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('connection-settings').click());
  await expect(launcher.getByLabel('主机地址')).toHaveValue('');
  assert.deepEqual(await stops(), []);
  await quit();

  // CLOSE-QUIT (app-quit.ts): the red button — ⌘W is the same window 'close' — quits the app as ⌘Q does. While the
  // local host starts or stops the window shows 「正在保存本机现场…」; the host is stopped, never removed, and the app
  // then exits by itself.
  await configure();
  authReady = false;
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect.poll(async () => (await calls()).some(call => call.args[0] === 'run' && call.args[1] === '--detach')).toBe(true);
  {
    const exited = once(app.process(), 'exit');
    await closeWindowOf(launcher.url());
    await expect(launcher.getByRole('heading', { name: '正在保存本机现场…' })).toBeVisible();
    authReady = true;
    assert.deepEqual(await exited, [0, null]);
    app = undefined;
    assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', '--time', '90', container]]);
    // Nothing removes or kills the container after its stop.
    const quitCalls = (await calls()).slice((await calls()).findIndex(call => call.args[1] === 'stop'));
    assert.ok(quitCalls.every(call => !['rm', 'kill'].includes(call.args[0]) && !['rm', 'kill'].includes(call.args[1])));
  }
  // A stop that fails: the box says why and offers 「强制退出」; the app waits for it and quits at once on it.
  await configure();
  app = await electron.launch(launchOptions);
  await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
  launcher = await app.firstWindow();
  await configure({ fail: 'container' });
  await closeWindowOf(`${origin}/app/`);
  await expect(launcher.getByRole('heading', { name: '没能停止本机' })).toBeVisible();
  await expect(status(launcher)).toHaveText('无法停止本机，请检查本地运行环境。');
  await expect(launcher.getByText('强制退出后本机可能仍在运行，下次打开 Polyforge 时会接管它。')).toBeVisible();
  {
    const forced = once(app.process(), 'exit');
    await launcher.getByRole('button', { name: '强制退出' }).click();
    assert.deepEqual(await forced, [0, null]);
    app = undefined;
  }
  assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', '--time', '90', container]]);

  // This Mac's Kiri limits (local-resources.ts), with a stand-in daemon that keeps its start's KIRI_CPUS and
  // KIRI_MEMORY_MIB and a docker info that reports them. An engine left with other limits is restarted at a start only
  // while its VM runs no container; setResources saves 0600; restartLocal stops the bundled daemon, and the next engine
  // start gets the new values; a daemon another Kiri started is never signalled.
  {
    const daemonDir = join(scratch, 'kiri daemon');
    const daemonState = join(daemonDir, 'state.json');
    const daemonLog = async () => (await readFile(join(daemonDir, 'daemon.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    await mkdir(daemonDir);
    await writeFile(join(daemonDir, 'package.json'), '{"type":"commonjs"}');
    await writeFile(join(daemonDir, 'daemon'), daemonScript);
    const wrapper = join(scratch, 'docker-resources.mjs');
    await writeFile(wrapper, dockerWrapper);
    const startDaemon = async (argv0, env) => {
      const child = spawn(process.execPath, ['daemon'], { argv0, cwd: daemonDir, env: { ...process.env, ...env }, detached: true, stdio: 'ignore' });
      child.unref();
      daemonPids.push(child.pid);
      await expect.poll(async () => JSON.parse(await readFile(daemonState, 'utf8').catch(() => '{}')).pid).toBe(child.pid);
      return child.pid;
    };
    const limitsOptions = { ...launchOptions, env: { ...launchOptions.env, KIRI_FIXTURE_DOCKER: wrapper,
      KIRI_FIXTURE_REAL_DOCKER: fixtureScript, KIRI_FIXTURE_DAEMON: daemonDir } };
    const localPage = () => pageWhere(url => url.startsWith(`${origin}/app/`));
    const bridge = async (method, ...args) => (await localPage()).evaluate(([name, values]) => window.polyforgeLocalWorkstation[name](...values), [method, args]);
    const shownLocal = () => expect.poll(shownWindows).toEqual([`${origin}/app/`]);
    const reported = limits => ({ cpus: limits.cpus, memoryMiB: Math.floor(limits.memoryMiB * 0.97) });
    const defaultEnv = env => ({ KIRI_CPUS: String(env.cpus), KIRI_MEMORY_MIB: String(env.memoryMiB) });

    // An engine left with 1 CPU and 1024 MiB, and a container of the user's running in its VM: the start keeps it.
    const stale = await startDaemon(engine, { KIRI_CPUS: '1', KIRI_MEMORY_MIB: '1024' });
    await writeFile(join(daemonDir, 'running'), `${'c'.repeat(64)}\n`);
    await configure();
    const envsBefore = (await engineEnvs()).length;
    app = await electron.launch(limitsOptions);
    await shownLocal();
    let resources = await bridge('resources');
    const { machine, defaults } = resources;
    // 70 % of the Mac in integer arithmetic, at least 1 CPU; the same values every engine start so far received.
    assert.deepEqual(defaults, { cpus: Math.max(1, Math.floor(machine.cpus * 7 / 10)), memoryMiB: Math.floor(machine.memoryMiB * 7 / 10) });
    assert.deepEqual(defaultEnv(defaults), firstEngineEnv);
    assert.ok((await engineEnvs()).every(env => JSON.stringify(env) === JSON.stringify(firstEngineEnv)));
    assert.equal((await engineEnvs()).length, envsBefore + 1);
    assert.deepEqual(resources, { machine, defaults, saved: null,
      range: { cpus: { min: 1, max: machine.cpus }, memoryMiB: { min: 2048, max: Math.floor(machine.memoryMiB * 9 / 10) } },
      effective: { cpus: 1, memoryMiB: 993 }, engine: 'bundled', applied: false });
    assert.deepEqual((await daemonLog()).map(({ event, pid }) => [event, pid]), [['start', stale]]);
    await quit();

    // With no container in its VM, the next start stops that daemon; the engine start spawns one with the defaults.
    await rm(join(daemonDir, 'running'));
    await configure();
    app = await electron.launch(limitsOptions);
    await shownLocal();
    const afterStart = await daemonLog();
    assert.deepEqual(afterStart.map(({ event, pid }) => [event, pid === stale]), [['start', true], ['term', true], ['start', false]]);
    const fresh = afterStart.at(-1).pid;
    daemonPids.push(fresh);
    assert.deepEqual(afterStart.at(-1), { event: 'start', pid: fresh, ...firstEngineEnv });
    assert.deepEqual((await engineEnvs()).slice(-2), [firstEngineEnv, firstEngineEnv]);
    resources = await bridge('resources');
    assert.deepEqual([resources.effective, resources.engine, resources.applied, resources.saved], [reported(defaults), 'bundled', true, null]);

    // Only the owned local page may read, save or restart.
    const refused = await app.evaluate(async ({ BrowserWindow }, { url, preload }) => {
      const window = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true } });
      try {
        await window.loadURL(url);
        return await window.webContents.executeJavaScript(`Promise.all(['resources', 'setResources', 'restartLocal']
          .map(name => window.polyforgeLocalWorkstation[name](null).then(() => 'allowed', error => error.message)))`);
      } finally { window.destroy(); }
    }, { url: `${origin}/app/`, preload: join(appPath, 'out/preload/local-workstation.js') });
    assert.deepEqual(refused.map(message => /无权访问本机/.test(message)), [true, true, true]);

    const saved = join(scratch, 'user-data', 'local-resources.json');
    assert.match((await bridge('setResources', { cpus: 0, memoryMiB: 4096 })).message, /^CPU 上限需为 1–/);
    assert.match((await bridge('setResources', { cpus: 1, memoryMiB: 1024 })).message, /^内存上限需为 2048–/);
    await assert.rejects(stat(saved), { code: 'ENOENT' });
    const wanted = { cpus: 1, memoryMiB: 2048 };
    assert.notDeepEqual(wanted, defaults);
    assert.deepEqual(await bridge('setResources', wanted), { ok: true });
    assert.equal((await stat(saved)).mode & 0o777, 0o600);
    resources = await bridge('resources');
    assert.deepEqual([resources.saved, resources.effective, resources.applied], [wanted, reported(defaults), false]);

    // Restart: the container stops, the bundled daemon gets SIGTERM, the engine start spawns one with the saved values,
    // the container starts again and the page reloads, signed in.
    const loads = serverRequests.filter(([, path]) => path === '/app/').length;
    assert.equal((await calls()).filter(call => call.args[0] === 'run' && call.args[1] === '--detach').length, 1);
    void localPage().then(local => local.evaluate(() => window.polyforgeLocalWorkstation.restartLocal())).catch(() => {});
    await expect.poll(async () => (await daemonLog()).at(-1)).toMatchObject({ event: 'start', KIRI_CPUS: '1', KIRI_MEMORY_MIB: '2048' });
    await expect.poll(() => serverRequests.filter(([, path]) => path === '/app/').length).toBeGreaterThan(loads);
    const afterRestart = await daemonLog();
    daemonPids.push(afterRestart.at(-1).pid);
    assert.deepEqual(afterRestart.slice(-2).map(({ event, pid }) => [event, pid === fresh]), [['term', true], ['start', false]]);
    assert.deepEqual((await engineEnvs()).at(-1), { KIRI_CPUS: '1', KIRI_MEMORY_MIB: '2048' });
    assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', '--time', '90', container]]);
    // Two containers run: this non-stateful fixture keeps none, so the restart's start runs a new one (on Kiri it starts
    // the kept container); each new one also had its `docker run --rm` volume check, not counted here.
    assert.equal((await calls()).filter(call => call.args[0] === 'run' && call.args[1] === '--detach').length, 2);
    await expect.poll(() => bridge('resources').then(value => [value.effective, value.applied], () => undefined))
      .toEqual([reported(wanted), true]);

    // The user's own Kiri runs the engine now: restartLocal stops nothing and says so.
    process.kill(afterRestart.at(-1).pid, 'SIGTERM');
    await expect.poll(async () => (await daemonLog()).at(-1).event).toBe('term');
    const theirs = await startDaemon('/Applications/Kiri.app/Contents/MacOS/kiri', {});
    resources = await bridge('resources');
    assert.deepEqual([resources.engine, resources.effective, resources.applied], ['other', { cpus: 2, memoryMiB: 7946 }, false]);
    const other = await bridge('restartLocal');
    assert.equal(other.ok, false);
    assert.equal(other.engine, 'other');
    assert.match(other.message, /你自己的 Kiri 应用/);
    assert.deepEqual((await stops()).length, 1);
    assert.deepEqual((await daemonLog()).at(-1), { event: 'start', pid: theirs });
    process.kill(theirs, 0);
    await quit();
    process.kill(theirs, 'SIGTERM');
  }
  // HOST-BACKGROUND (app-quit.ts, menu-bar.ts): with userData/local-mode.json saying background, closing the window leaves
  // the app (in the menu bar) and the host running; opening it again shows the running host's page without a new start;
  // ⌘Q leaves the host running and the next launch takes it over; back to 前台 and 立即重启 restart the container only
  // (no engine start), and closing then quits and stops the host. Kiri keeps its containers here (stateful fixture).
  {
    const modeFile = join(scratch, 'user-data', 'local-mode.json');
    const kiriState = async () => JSON.parse(await readFile(`${callsFile}.state`, 'utf8'));
    const runsOf = async () => (await calls()).filter(call => call.args[0] === 'run' && call.args[1] === '--detach').length;
    const engineStarts = async () => (await runtimeEvents()).filter(event => event.file === engine).length;
    const hostMode = page => page.evaluate(() => window.polyforgeLocalWorkstation.hostMode());
    await writeFile(modeFile, JSON.stringify({ schema: 1, mode: 'background' }), { mode: 0o600 });
    await configure({ images: [{ id: imageId }], password });
    app = await electron.launch(launchOptions);
    await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
    let page = await pageWhere(url => url === `${origin}/app/`);
    assert.deepEqual(await hostMode(page), { saved: 'background', effective: 'background', openAtLogin: false, loginApproval: false });
    assert.equal(await runsOf(), 1);
    // The red button: the window and its pages go; the app and the host stay.
    await closeWindowOf(`${origin}/app/`);
    await expect.poll(() => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length)).toBe(0);
    assert.ok(!(await windows()).includes(`${origin}/app/`));
    assert.deepEqual(await stops(), []);
    assert.equal((await kiriState()).containers[container].running, true);
    // The Dock (or the menu bar's 「打开 Polyforge」): the running host's page again, no new start.
    await app.evaluate(({ app: main }) => { main.emit('activate'); });
    await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
    assert.equal(await runsOf(), 1);
    assert.deepEqual(await stops(), []);
    // ⌘Q: the app quits at once; the host runs on.
    await quit();
    assert.deepEqual(await stops(), []);
    assert.equal((await kiriState()).containers[container].running, true);
    // The next launch takes it over: no new container, nothing stopped.
    app = await electron.launch(launchOptions);
    await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
    assert.equal(await runsOf(), 1);
    assert.deepEqual(await stops(), []);
    // Back to 前台 (the file goes) and 立即重启: the container stops and starts again, the engine is left alone, the page
    // reloads signed in and the host runs in the foreground mode.
    page = await pageWhere(url => url === `${origin}/app/`);
    assert.deepEqual(await page.evaluate(() => window.polyforgeLocalWorkstation.setHostMode({ mode: 'foreground', openAtLogin: false })), { ok: true });
    await assert.rejects(stat(modeFile), { code: 'ENOENT' });
    assert.deepEqual(await hostMode(page), { saved: 'foreground', effective: 'background', openAtLogin: false, loginApproval: false });
    const starts = await engineStarts();
    const loads = serverRequests.filter(([, path]) => path === '/app/').length;
    void page.evaluate(() => window.polyforgeLocalWorkstation.restartForMode()).catch(() => {});
    await expect.poll(() => serverRequests.filter(([, path]) => path === '/app/').length, { timeout: 30_000 }).toBeGreaterThan(loads);
    assert.deepEqual((await stops()).map(call => call.args), [['container', 'stop', '--time', '90', container]]);
    assert.ok((await calls()).some(call => call.args.slice(0, 2).join(' ') === 'container start'));
    assert.equal(await runsOf(), 1);
    assert.equal(await engineStarts(), starts);
    page = await pageWhere(url => url === `${origin}/app/`);
    await expect.poll(() => hostMode(page).then(mode => mode.effective, () => undefined)).toBe('foreground');
    // Closing quits now and stops the host.
    const exited = once(app.process(), 'exit');
    await closeWindowOf(`${origin}/app/`);
    assert.deepEqual(await exited, [0, null]);
    app = undefined;
    assert.equal((await stops()).length, 2);
    assert.equal((await kiriState()).containers[container].running, false);
    await rm(`${callsFile}.state`, { force: true });
  }
  // MACSPLIT (dev.31): Settings → 主机 →「升级镜像」 on this Mac. The channel's base/arm64 pointer names a new image; the
  // app downloads it by ranges, checks it, stops the host and starts it on the new image (start.mjs: a trial, loaded into
  // Kiri, committed in host-image.json), and the stored base is the new one. Kiri keeps its images here (stateful fixture).
  {
    const { sign } = await import('node:crypto');
    const channelDir = join(scratch, 'channel');
    const nextImage = `sha256:${'c'.repeat(64)}`;
    const nextRaw = Buffer.from('synthetic docker save of the next image'.repeat(40));
    const nextArchive = zstdCompressSync(nextRaw);
    const nextSha = createHash('sha256').update(nextArchive).digest('hex');
    const dir = join(channelDir, 'channels', 'rc', 'base', 'arm64');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'polyforge-base-0.3.0-dev.31-arm64.tar.zst'), nextArchive);
    const payload = Buffer.from(JSON.stringify({ schema: 2, kind: 'base', channel: 'rc', version: '0.3.0-dev.31', published: '2026-12-05T00:00:00Z',
      platform: 'linux/arm64', level: MIN_BASE_LEVEL, stage0: 3, security: false, imageId: nextImage, rawSize: nextRaw.length,
      file: 'polyforge-base-0.3.0-dev.31-arm64.tar.zst', size: nextArchive.length, sha256: nextSha }));
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ key: 'dev-1a312310322d2bf5', payload: payload.toString('base64'),
      signature: sign(null, payload, channelKey.privateKey).toString('base64') }));
    await configure({ images: [{ id: imageId }], loadImage: nextImage, password });
    app = await electron.launch({ ...launchOptions, env: { ...launchOptions.env, FIXTURE_CHANNEL: channelDir } });
    await app.firstWindow();
    await expect.poll(shownWindows).toEqual([`${origin}/app/`]);
    const local = await pageWhere(url => url === `${origin}/app/`);
    // The stored image runs: this start reads nothing of base/arm64 (the page asks for its installer, as before).
    const baseReads = () => app.evaluate(() => globalThis.fixtureChannel.filter(path => path.includes('/base/')));
    assert.deepEqual(await baseReads(), []);
    const loads = serverRequests.filter(([, path]) => path === '/app/').length;
    void local.evaluate(() => window.polyforgeLocalWorkstation.upgradeImage()).catch(() => {});
    await expect.poll(async () => JSON.parse(await readFile(join(scratch, 'user-data', 'host-image.json'), 'utf8')).current, { timeout: 60_000 })
      .toBe(nextImage);
    await expect.poll(() => serverRequests.filter(([, path]) => path === '/app/').length, { timeout: 30_000 }).toBeGreaterThan(loads);
    assert.deepEqual(await baseReads(),
      ['/channels/rc/base/arm64/manifest.json', '/channels/rc/base/arm64/polyforge-base-0.3.0-dev.31-arm64.tar.zst']);
    assert.deepEqual(await app.evaluate(() => globalThis.fixtureRanges), [`bytes=0-${nextArchive.length - 1}`]);
    const upgradeCalls = await calls();
    // After the start's own run: the host stops, Kiri loads the new image, and it runs.
    let at = upgradeCalls.findIndex(call => call.args.slice(0, 2).join(' ') === 'run --detach');
    for (const verb of ['container stop', 'load --input', 'run --detach']) {
      at = upgradeCalls.findIndex((call, i) => i > at && call.args.slice(0, 2).join(' ') === verb);
      assert.ok(at > 0, `${verb} after the previous step`);
    }
    assert.equal(upgradeCalls.find(call => call.args[0] === 'load').hash, createHash('sha256').update(nextRaw).digest('hex'));
    assert.equal(upgradeCalls.filter(call => call.args[0] === 'run' && call.args[1] === '--detach').at(-1).args.at(-1), nextImage);
    assert.deepEqual(JSON.parse(await readFile(join(hostBaseDir, 'base.json'), 'utf8')), { schema: 1, platform: 'linux/arm64',
      version: '0.3.0-dev.31', level: MIN_BASE_LEVEL, imageId: nextImage, sha256: nextSha, size: nextArchive.length, rawSize: nextRaw.length, stage0: 3 });
    assert.deepEqual((await (await import('node:fs/promises')).readdir(hostBaseDir)).sort(), ['base.json', `${nextSha}.tar.zst`].sort());
    await quit();

    // A first start (nothing stored) without network: it says the first start needs the network and to retry.
    await rm(hostBaseDir, { recursive: true, force: true });
    await configure();
    app = await electron.launch(launchOptions);
    const offline = await app.firstWindow();
    await expect(status(offline)).toContainText('首次启动需要联网', { timeout: 30_000 });
    await expect(status(offline)).toContainText('重试');
    await expect(retryButton(offline)).toBeEnabled();
    assert.deepEqual(await app.evaluate(() => globalThis.fixtureChannel.filter(path => path.includes('/base/'))),
      ['/channels/rc/base/arm64/manifest.json']);
    assert.ok(!(await calls()).some(call => call.args[0] === 'run'));
    await quit();
  }
  console.log('PASS: bundled initialization and retry, explicit connection settings, signed runtime installation, headless Kiri start and resume, Docker context safety, automatic loopback login, Kiri limits and engine restart, the background mode (close keeps the host, reopen, take over, restart for a new mode), the host image from the channel (upgrade, offline first start), and cleanup');
} catch (error) {
  await evidence.fail(error);
  throw error;
} finally {
  await app?.close();
  for (const pid of daemonPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  for (const server of [loopback, wrongPort]) {
    server.closeAllConnections();
    server.close();
  }
  await rm(scratch, { recursive: true, force: true });
}
