// carries: apps/client/electron.vite.config.ts, apps/client/src/{main,preload,launcher}/**, apps/client/src/shared/local-workstation-bridge.ts, apps/workstation/kiri/start.mjs, apps/client/test/fixtures/kiri-update-docker.mjs
// Run from client/ after npm run build. Linux CI can use xvfb-run and OpenSSL.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { _electron as playwrightElectron, expect } from '@playwright/test';
import { smokeEvidence } from './smoke-evidence.mjs';
import { credentialName, fakeAppleRuntime, kiriEndpoint, sessionCookie, writeRuntimeFixture } from './fixtures/kiri-runtime-fixture.mjs';

const scratch = await mkdtemp(join(process.env.CLIENT_SESSION_SCRATCH ?? tmpdir(), 'kiri update '));
// A failure leaves screenshots and logs in evidence/local-workstation-update-smoke/ (smoke-evidence.mjs, README「失败证据」).
const evidence = smokeEvidence('local-workstation-update-smoke');
const electron = evidence.electron(playwrightElectron);
const resources = join(scratch, 'resources');
const kiri = join(resources, 'kiri');
const appPath = join(scratch, 'app');
const origin = 'http://127.0.0.1:30143';
const password = Buffer.alloc(32, 17).toString('base64url');
const token = 'k'.repeat(43);
const cookie = `pi_web_session=${token}`;
const old = 'a'.repeat(64);
const previousId = `sha256:${'e'.repeat(64)}`;
const volumes = { state: 'polyforge-kiri-state', workspace: 'polyforge-kiri-workspace' };
// This package's release (Resources/kiri/release.json, 「检查更新…」); the host image the app downloaded earlier is
// userData/host-base (MACSPLIT, dev.31: main/host-base.ts, base.json and <sha256>.tar.zst).
const release = '0.3.0-dev.24';
const seedRaw = Buffer.from('synthetic bundled save');
const seed = zstdCompressSync(seedRaw);
const seedHash = createHash('sha256').update(seed).digest('hex');
const overrides = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_API_VERSION', 'DOCKER_DEFAULT_PLATFORM'];
const requests = [];
const errors = [];
let channel, scenario, app, profile, dockerConfig, eventsFile, db;
let confirm = true;
let pageLoads = 0;
let logins = 0;
// The local host's terminals (station.ts GET/DELETE /api/workstation/terminals); `status` other than 200 fails the count.
const terminals = { running: 0, status: 200, requests: [] };
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const writeDb = async state => {
  const temp = `${db}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(state));
    await rename(temp, db);
  } finally {
    await rm(temp, { force: true });
  }
};
const events = async () => (await readFile(eventsFile, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
const stops = async () => (await events()).filter(x => x.args?.slice(0, 2).join(' ') === 'container stop').map(x => x.args.at(-1));
const json = (res, status, body, headers) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
// The fixture page logs each update step and outcome it hears in its tab's sessionStorage, which a reload keeps.
const page = `<!DOCTYPE html><title>Fixture</title><p>Fixture workstation</p><script>
  const log = entry => sessionStorage.setItem('updates', JSON.stringify([...JSON.parse(sessionStorage.getItem('updates') ?? '[]'), entry]));
  window.polyforgeLocalWorkstation?.onUpdatePhase(({ step }) => log({ step }));
  window.polyforgeLocalWorkstation?.onUpdateResult(result => log(result));
</script>`;
const route = handler => (req, res) => { void handler(req, res).catch(error => { errors.push(error); res.destroy(); }); };
const local = createServer(route(async (req, res) => {
  const state = await readJson(db);
  // The host container that runs (a stopped one is kept since dev.31, kiri/start.mjs).
  const active = Object.values(state.containers).find(container => container.running);
  // A reload keeps the page's deep link in the query.
  if (req.url.split('?')[0] === '/app/') {
    assert.equal(req.headers.cookie, cookie);
    pageLoads++;
    return res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
      .end(state.bundleVersion ? `${page}<p>Bundle ${state.bundleVersion}</p>` : page);
  }
  if (req.method === 'GET' && req.url === '/api/web-auth') {
    return json(res, active ? 200 : 503, { enabled: true, authenticated: false });
  }
  if (req.url === '/api/workstation/terminals') {
    // The main process asks with the local window's own login, as a same-origin request (a DELETE is a write).
    terminals.requests.push(req.method);
    assert.equal(req.headers.cookie, cookie);
    // workstation/service/auth.ts sameOrigin.
    const read = req.method === 'GET', site = req.headers['sec-fetch-site'];
    assert.ok(req.headers.origin === undefined || req.headers.origin === origin);
    assert.ok(site === undefined || (read ? ['same-origin', 'none'].includes(site) : site === 'same-origin' && req.headers.origin === origin));
    if (read) return json(res, terminals.status, terminals.status === 200 ? { running: terminals.running } : { error: 'down' });
    assert.equal(req.method, 'DELETE');
    const closed = terminals.running;
    terminals.running = 0;
    return json(res, 200, { ok: true, closed });
  }
  const body = JSON.parse(await new Promise(resolve => {
    let raw = '';
    req.setEncoding('utf8').on('data', chunk => { raw += chunk; }).on('end', () => resolve(raw));
  }));
  assert.equal(req.headers.origin, origin);
  assert.equal(req.url, '/api/web-auth');
  assert.ok(active);
  assert.deepEqual(body, { password });
  logins++;
  json(res, 200, { ok: true }, { 'set-cookie': sessionCookie(token) });
}));
let secure;
// A remote host over plain HTTP with its own login (workstation/service auth.ts), added from the launcher's list.
const remoteKey = 'remote host key';
const remoteHost = createServer(route(async (req, res) => {
  const signedIn = req.headers.cookie === 'pi_web_session=remote-token';
  if (req.url === '/api/web-auth' && req.method === 'GET') return json(res, 200, { enabled: true, authenticated: signedIn });
  if (req.url === '/api/web-auth' && req.method === 'POST') {
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) raw += chunk;
    if (JSON.parse(raw).password !== remoteKey) return json(res, 401, { error: 'Incorrect workstation password.' });
    return json(res, 200, { ok: true }, { 'set-cookie': 'pi_web_session=remote-token; HttpOnly; SameSite=Strict; Path=/' });
  }
  if (req.url === '/app/') return res.writeHead(200, { 'content-type': 'text/html' }).end('<p>Remote host</p>');
  res.writeHead(404).end();
}));

const localButton = launcher => launcher.getByRole('button', { name: '本机', exact: true });
const retryButton = launcher => launcher.getByRole('button', { name: '重试', exact: true });
const menuId = 'update-workstation';
const menu = (id = menuId) => app.evaluate(({ Menu }, id) => Menu.getApplicationMenu().getMenuItemById(id).enabled, id);
const click = (id = menuId) => app.evaluate(({ Menu }, id) => {
  const item = Menu.getApplicationMenu().getMenuItemById(id);
  item.click(item, null, {});
}, id);
// Native dialogs now only ask for confirmation; outcomes reach the page.
const dialogs = () => app.evaluate(() => globalThis.fixtureDialogs);
const asked = text => expect.poll(async () => (await dialogs()).at(-1)).toContain(text);
const isEntry = url => url.split(/[?#]/, 1)[0] === `${origin}/app/`;
const ownedTab = () => app.windows().find(window => isEntry(window.url()));
const updates = async () => {
  try { return JSON.parse(await ownedTab()?.evaluate(() => sessionStorage.getItem('updates')) ?? '[]'); }
  catch { return []; } // The page is reloading or being replaced.
};
const results = async () => (await updates()).filter(entry => 'status' in entry);
const notice = text => expect.poll(async () => (await results()).at(-1)?.message ?? '').toContain(text);
// The local page's webContents: the same one after a reload.
const ownedWindowId = () => app.evaluate(({ webContents }, origin) => webContents.getAllWebContents()
  .find(contents => !contents.isDestroyed() && contents.getURL().split(/[?#]/, 1)[0] === `${origin}/app/`)?.id, origin);
const updateFromPage = page => page.evaluate(() => window.polyforgeLocalWorkstation.update());
// Every page of the app, shown or not: a host page detached from the window is still one (webContents).
const windowUrls = () => app.evaluate(({ webContents }) => webContents.getAllWebContents().filter(contents => !contents.isDestroyed())
  .map(contents => contents.getURL()));
// A host page shows only once it has loaded (index.ts present), well after its URL commits. The page on screen in each
// visible window: its top visible view.
const shownUrls = () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().filter(window => window.isVisible())
  .flatMap(window => window.contentView.children.filter(view => view.webContents && view.getVisible()).slice(-1)
    .map(view => view.webContents.getURL())));

async function prepare(name, docker = {}) {
  scenario = join(scratch, name);
  profile = join(scenario, 'profile');
  db = join(scenario, 'db.json');
  eventsFile = join(scenario, 'events.jsonl');
  dockerConfig = join(scenario, 'docker.json');
  await mkdir(scenario);
  await mkdir(profile);
  await writeFile(join(profile, credentialName), Buffer.concat([Buffer.from([0]), Buffer.from(password)]), { mode: 0o600 });
  // The app follows the dev channel (main/channel.ts CHANNEL_FILE): the live envelope below is that channel's.
  await writeFile(join(profile, 'update-channel.json'), '{"schema":1,"channel":"dev"}\n', { mode: 0o600 });
  const hostBase = join(profile, 'host-base');
  await mkdir(hostBase);
  await writeFile(join(hostBase, `${seedHash}.tar.zst`), seed);
  await writeFile(join(hostBase, 'base.json'), JSON.stringify({ schema: 1, platform: 'linux/arm64', version: release, level: 1,
    imageId: previousId, sha256: seedHash, size: seed.length, rawSize: seedRaw.length }));
  await writeDb({ containers: {} });
  await writeFile(eventsFile, '');
  await writeFile(dockerConfig, JSON.stringify({ dir: scenario, db, events: eventsFile, previousId, seedHash, volumes, old, password,
    overrides, endpoint: kiriEndpoint, ...docker }));
  confirm = true;
  requests.length = 0;
  Object.assign(terminals, { running: 0, status: 200, requests: [] });
}

async function launch() {
  app = await electron.launch({
    ...(process.env.CLIENT_FIXTURE_ELECTRON ? { executablePath: process.env.CLIENT_FIXTURE_ELECTRON } : {}),
    args: [appPath, `--user-data-dir=${profile}`, ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])],
    env: { ...process.env, PATH: `${scratch}:${process.env.PATH}`, KIRI_FIXTURE: dockerConfig, KIRI_FIXTURE_NODE: process.execPath,
      KIRI_FIXTURE_DOCKER: resolve('test/fixtures/kiri-update-docker.mjs'), NODE_EXTRA_CA_CERTS: join(scratch, 'cert.pem'),
      PF_STATION_PASSWORD: 'discard inherited password', ...Object.fromEntries(overrides.map(key => [key, 'fixture override'])) },
  });
  await app.evaluate((_electron, choice) => { globalThis.fixtureConfirm = choice; }, confirm);
  return app.firstWindow();
}

async function start(launcher, manual = false) {
  if (manual) await localButton(launcher).click();
  await expect.poll(windowUrls).toContain(`${origin}/app/`);
  await expect.poll(menu).toBe(true);
}

async function exit({ shutdown = false, kill = false } = {}) {
  const exited = once(app.process(), 'exit');
  if (kill) app.process().kill('SIGKILL');
  else await app.evaluate(({ app: main, powerMonitor }, shutdown) => {
    setTimeout(() => shutdown ? powerMonitor.emit('shutdown', { preventDefault() { /* Simulated power event. */ } }) : main.quit(), 10);
  }, shutdown);
  assert.deepEqual(await exited, kill ? [null, 'SIGKILL'] : [0, null]);
  app = undefined;
}

try {
  await mkdir(kiri, { recursive: true });
  await mkdir(appPath);
  await execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Kiri fixture',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(scratch, 'key.pem'), '-out', join(scratch, 'cert.pem')], { stdio: 'ignore' });
  secure = createSecureServer({ key: await readFile(join(scratch, 'key.pem')), cert: await readFile(join(scratch, 'cert.pem')) }, route(async (req, res) => {
    requests.push(req.url);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.authorization, undefined);
    if (req.url === '/app/') return res.writeHead(200, { 'content-type': 'text/html' }).end(page);
    return res.writeHead(404).end();
  }));
  await once(secure.listen(0, '127.0.0.1'), 'listening');
  await once(local.listen(30143, '127.0.0.1'), 'listening');
  await once(remoteHost.listen(0, '127.0.0.1'), 'listening');
  channel = `https://127.0.0.1:${secure.address().port}`;
  for (const name of ['main', 'preload', 'renderer']) await cp(resolve(`out/${name}`), join(appPath, `out/${name}`), { recursive: true });
  await cp(resolve('../workstation/kiri/start.mjs'), join(kiri, 'start.mjs'));
  await writeFile(join(kiri, 'release.json'), JSON.stringify({ version: release, minBaseLevel: 1 }));
  await writeFile(join(appPath, 'package.json'), JSON.stringify({ name: 'kiri-update-fixture', main: 'fixture.cjs' }));
  await writeFile(join(appPath, 'fixture.cjs'), `
    ${fakeAppleRuntime}
    const { clipboard, dialog, net, protocol, shell } = require('electron');
    // 「检查更新…」 reads the channel's signed mac manifest through the main process's net: the live dev.25 envelope
    // (signed with the dev key the app embeds) answers it here; anything else on the channel host is missing.
    globalThis.fixtureChannel = [];
    app.whenReady().then(() => protocol.handle('https', request => {
      const url = new URL(request.url);
      if (url.host !== 'dl.polyforge.silgrid.ai') return net.fetch(request, { bypassCustomProtocolHandlers: true });
      globalThis.fixtureChannel.push(url.pathname);
      return url.pathname === '/channels/dev/mac/manifest.json'
        ? new Response(require('node:fs').readFileSync(${JSON.stringify(resolve('test/fixtures/channel-dev-mac-0.3.0-dev.25.json'))}))
        : new Response('not found', { status: 404 });
    }));
    globalThis.fixtureOpened = [];
    shell.openExternal = async url => { globalThis.fixtureOpened.push(url); };
    shell.openPath = async path => { globalThis.fixtureOpened.push(path); return ''; };
    clipboard.writeText = text => { globalThis.fixtureOpened.push(text); };
    Object.defineProperty(app, 'isPackaged', { value: true });
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    Object.defineProperty(process, 'arch', { value: 'arm64' });
    Object.defineProperty(process, 'resourcesPath', { value: ${JSON.stringify(resources)} });
    globalThis.fixtureDialogs = [];
    globalThis.fixtureDetails = [];
    globalThis.fixtureButtons = [];
    dialog.showMessageBox = async (_owner, options) => {
      globalThis.fixtureDialogs.push(options.message);
      globalThis.fixtureDetails.push(options.detail);
      globalThis.fixtureButtons.push(options.buttons);
      return { response: options.type === 'question' && globalThis.fixtureConfirm ? 1 : 0 };
    };
    app.on('certificate-error', (event, _contents, url, _error, _cert, answer) => {
      if (new URL(url).origin === ${JSON.stringify(channel)}) { event.preventDefault(); answer(true); }
      else answer(false);
    });
    require('./out/main/index.js');
  `);
  await writeRuntimeFixture(scratch, kiri);
  const runtimeManifest = join(kiri, 'runtime.json');

  await prepare('bundle', { bundle: {} });
  let launcher = await launch();
  await start(launcher);
  await expect.poll(() => app.windows().some(window => window.url() === `${origin}/app/`)).toBe(true);
  const ownedPage = app.windows().find(window => window.url() === `${origin}/app/`);
  await expect(ownedPage.getByText('Fixture workstation')).toBeVisible();
  assert.equal(await app.evaluate(({ Menu }) => {
    const editMenu = Menu.getApplicationMenu().items.find(item => item.label === '编辑');
    return editMenu?.submenu?.items.find(item => item.role === 'copy')?.label;
  }), '复制');
  await app.evaluate(({ clipboard }) => clipboard.clear());
  await ownedPage.bringToFront();
  await ownedPage.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('p'));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await ownedPage.keyboard.press(process.platform === 'darwin' ? 'Meta+c' : 'Control+c');
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('Fixture workstation');
  console.log('PASS: selected workstation text copies through the standard shortcut');
  assert.deepEqual(await app.evaluate(({ Menu }, id) => {
    const workstationMenu = Menu.getApplicationMenu().items.find(item => item.label === '主机');
    const item = workstationMenu.submenu.getMenuItemById(id);
    return { label: item.label, visible: workstationMenu.visible && item.visible, enabled: item.enabled, accelerator: item.accelerator };
  }, menuId), { label: '检查主机更新…', visible: true, enabled: true, accelerator: 'CommandOrControl+Shift+U' });
  assert.equal(await launcher.evaluate(() => typeof window.polyforgeLocalWorkstation), 'undefined');
  assert.deepEqual(await ownedPage.evaluate(() => Object.keys(window.polyforgeLocalWorkstation).sort()),
    ['checkAppUpdate', 'copyHostKey', 'exportData', 'hostKey', 'hostMode', 'onExportProgress', 'onUpdatePhase', 'onUpdateResult', 'resources',
      'restartForMode', 'restartLocal', 'revealExport', 'revealWorkspace', 'setHostMode', 'setResources', 'update', 'upgradeImage']);
  assert.equal(await ownedPage.evaluate(() => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    try { return typeof frame.contentWindow.polyforgeLocalWorkstation; }
    finally { frame.remove(); }
  }), 'undefined');
  const originalConfig = await readJson(dockerConfig);
  const configureBundle = (bundle, endpoint = kiriEndpoint) => writeFile(dockerConfig, JSON.stringify({ ...originalConfig, endpoint, bundle }));
  const execs = async (action) => (await events()).filter(({ args }) => args?.[0] === 'exec' && args[4] === action);
  const appMenu = 'update-mac-client';
  const cancelMenu = 'cancel-local-update';
  const foreignId = '1'.repeat(64);
  const state = await readJson(db);
  state.containers[foreignId] = { role: 'foreign' };
  await writeDb(state);
  const baseline = (await events()).length;

  const probeWindow = (preload) => app.evaluate(async ({ BrowserWindow, webContents }, { url, preload }) => {
    const owner = webContents.getAllWebContents().find(contents => contents.getURL() === url);
    const other = new BrowserWindow({ show: false, webPreferences: {
      session: owner.session, preload, sandbox: true, contextIsolation: true,
    } });
    try {
      await other.loadURL(url);
      return await other.webContents.executeJavaScript(`window.polyforgeLocalWorkstation
        ? window.polyforgeLocalWorkstation.update().catch(error => error.message)
        : 'undefined'`);
    } finally { other.destroy(); }
  }, { url: `${origin}/app/`, preload });
  assert.equal(await probeWindow(), 'undefined');
  assert.match(await probeWindow(join(appPath, 'out/preload/local-workstation.js')), /无权更新/);
  // A same-document navigation keeps the bridge but changes the main-frame URL.
  await ownedPage.evaluate(() => history.replaceState(null, '', '/app/other'));
  await assert.rejects(updateFromPage(ownedPage), /无权更新/);
  await ownedPage.evaluate(() => history.replaceState(null, '', '/app/?probe=fixture#version'));
  assert.equal((await events()).length, baseline);
  assert.deepEqual(await dialogs(), []);

  // macOS names the app Polyforge in Chinese, with the new-version check after 「关于」 and 「设置…」 (⌘,) after them;
  // userData stays the profile.
  assert.deepEqual(await app.evaluate(({ app: main, Menu }) => ({ name: main.name, userData: main.getPath('userData'),
    appMenu: [Menu.getApplicationMenu().items[0].label,
      ...Menu.getApplicationMenu().items[0].submenu.items.map(item => item.type === 'separator' ? '—' : item.label)] })),
  { name: 'Polyforge', userData: profile,
    appMenu: ['Polyforge', '关于 Polyforge', '检查更新…', '—', '设置…', '—', '隐藏 Polyforge', '隐藏其他', '全部显示', '—', '退出 Polyforge'] });
  assert.equal(await menu(appMenu), true);
  // This package is 0.3.0-dev.24 (its base.json); the channel's verified manifest names 0.3.0-dev.25: offered with
  // the home page's install command, 「稍后」 (the stand-in dialog's answer) changes nothing.
  // The saved dev channel is read only while the shown host is eligible: the fixture host has no such route, so the page
  // reports eligibility itself, as its check would on an eligible host.
  await expect.poll(() => ownedPage.evaluate(() => typeof window.polyforgeClient?.updateChannel?.eligible)).toBe('function');
  await ownedPage.evaluate(() => window.polyforgeClient.updateChannel.eligible(true));
  // The channel in use turned from rc to dev, so the app re-checks once on its own; the menu's checks are counted after it.
  await expect.poll(() => app.evaluate(() => globalThis.fixtureChannel.length)).toBeGreaterThan(0);
  await app.evaluate(() => { globalThis.fixtureChannel.length = 0; });
  const confirming = await app.evaluate(() => globalThis.fixtureConfirm);
  await app.evaluate(() => { globalThis.fixtureConfirm = false; });
  await click(appMenu);
  await asked('Polyforge 0.3.0-dev.25 可以安装了');
  assert.deepEqual(await app.evaluate(() => globalThis.fixtureButtons.at(-1)), ['稍后', '打开主页', '复制安装命令', '在终端中安装']);
  assert.match(await app.evaluate(() => globalThis.fixtureDetails.at(-1)), /^当前是 0\.3\.0-dev\.24。[^]*curl -fsSL https:\/\/polyforge\.silgrid\.ai\/install-mac-dev\.sh \| /);
  assert.deepEqual(await app.evaluate(() => [globalThis.fixtureChannel, globalThis.fixtureOpened]), [['/channels/dev/mac/manifest.json'], []]);
  await expect.poll(() => menu(appMenu)).toBe(true);
  // Opening the home page instead.
  await app.evaluate(() => { globalThis.fixtureConfirm = true; });
  await click(appMenu);
  await expect.poll(() => app.evaluate(() => globalThis.fixtureOpened)).toEqual(['https://polyforge.silgrid.ai']);
  // The local bridge's checkAppUpdate is the same check (the image ships inside the app): the same dialog, then its
  // outcome. The page no longer offers it (owner Q11: only the app menu checks this Mac's image); the bridge stays.
  await expect.poll(() => menu(appMenu)).toBe(true);
  await app.evaluate(() => { globalThis.fixtureConfirm = false; });
  assert.deepEqual(await ownedPage.evaluate(() => window.polyforgeLocalWorkstation.checkAppUpdate()),
    { status: 'offered', current: '0.3.0-dev.24', version: '0.3.0-dev.25' });
  assert.equal(await app.evaluate(() => globalThis.fixtureDialogs.at(-1)), 'Polyforge 0.3.0-dev.25 可以安装了');
  assert.deepEqual(await app.evaluate(() => globalThis.fixtureChannel.length), 3);
  await app.evaluate(value => { globalThis.fixtureConfirm = value; }, confirming);

  await configureBundle({}, 'unix:///unexpected/kiri.sock');
  await click();
  await notice('无法检查本机更新');
  assert.equal((await results()).at(-1).status, 'failed');
  assert.ok((await events()).slice(baseline).every(({ args }) => args[0] === 'context'));
  await configureBundle({ checkError: true });
  let resultCount = (await results()).length;
  await click();
  await expect.poll(async () => (await results()).length).toBe(resultCount + 1);
  await notice('无法检查本机更新');
  await configureBundle({ latest: '--invalid' });
  resultCount++;
  await click();
  await expect.poll(async () => (await results()).length).toBe(resultCount + 1);
  await notice('无法检查本机更新');
  await configureBundle({ latest: 'v0.3.0' });
  await click();
  await notice('没有可用的本机更新');
  assert.equal((await results()).at(-1).status, 'unchanged');
  // The menu twice, then the bridge's check once: the same new-version dialog each time.
  assert.deepEqual(await dialogs(), Array(3).fill('Polyforge 0.3.0-dev.25 可以安装了'));

  await configureBundle({});
  const checkGate = join(scenario, 'hold-check');
  await writeFile(checkGate, '');
  const checkCount = (await execs('check')).length;
  const dialogCount = (await dialogs()).length;
  const nativeCheck = updateFromPage(ownedPage);
  await expect.poll(async () => (await execs('check')).length).toBe(checkCount + 1);
  assert.equal(await menu(cancelMenu), true);
  await updateFromPage(ownedPage);
  assert.equal((await execs('check')).length, checkCount + 1);
  await click(cancelMenu);
  assert.equal(await nativeCheck, undefined);
  await expect.poll(menu).toBe(true);
  await rm(checkGate);
  assert.equal((await dialogs()).length, dialogCount);
  await expect.poll(async () => (await results()).at(-1)).toEqual({ status: 'cancelled', message: '' });
  await app.evaluate(() => { globalThis.fixtureConfirm = false; });
  await updateFromPage(ownedPage);
  await asked('更新本机到 v0.4.0');
  assert.equal(await app.evaluate(() => globalThis.fixtureDetails.at(-1)), '更新期间本机会短暂中断，完成后页面自动刷新并显示结果。');
  await expect.poll(menu).toBe(true);
  assert.equal((await execs('upgrade')).length, 0);

  await app.evaluate(() => { globalThis.fixtureConfirm = true; });
  const upgradeGate = join(scenario, 'hold-upgrade');
  await writeFile(upgradeGate, '');
  const bundleWindow = await ownedWindowId();
  const [loadsBeforeUpgrade, loginsBeforeUpgrade, logBeforeUpgrade] = [pageLoads, logins, (await updates()).length];
  await click();
  await expect.poll(async () => (await execs('upgrade')).length).toBe(1);
  assert.equal(await menu(cancelMenu), false);
  await click(cancelMenu);
  await click();
  assert.equal((await execs('upgrade')).length, 1);
  await rm(upgradeGate);
  await notice('已更新到 v0.4.0');
  // A Bundle update keeps the window: one sign-in, one reload of the same page at its deep link, then the outcome there.
  assert.equal(await ownedWindowId(), bundleWindow);
  assert.equal(ownedTab(), ownedPage);
  assert.equal(ownedPage.url(), `${origin}/app/?probe=fixture#version`);
  await expect(ownedPage.getByText('Bundle v0.4.0')).toBeVisible();
  assert.equal(pageLoads, loadsBeforeUpgrade + 1);
  assert.equal(logins, loginsBeforeUpgrade + 1);
  assert.deepEqual((await updates()).slice(logBeforeUpgrade), [{ step: 'checking' }, { step: 'installing' }, { step: 'reloading' },
    { status: 'switched', message: '本机已更新到 v0.4.0。' }]);
  assert.deepEqual((await windowUrls()).filter(isEntry), [ownedPage.url()]);

  // A refusal the client has no sentence for still never claims 「本机版本未变更」 nor shows the reason it got.
  await configureBundle({ latest: 'v0.5.0', status: 'unchanged' });
  const loadsBeforeUnchanged = pageLoads;
  await click();
  await notice('本机未更新，请稍后重试');
  assert.equal((await results()).at(-1).status, 'failed');
  assert.equal(pageLoads, loadsBeforeUnchanged);

  // Terminals run: the menu's 「检查主机更新…」 asks as the page does; 「取消」 leaves them running and updates nothing.
  const lastButtons = () => app.evaluate(() => globalThis.fixtureButtons.at(-1));
  terminals.running = 2;
  const upgradesBeforeTerminals = (await execs('upgrade')).length;
  await app.evaluate(() => { globalThis.fixtureConfirm = false; });
  await configureBundle({ latest: 'v0.5.0' });
  await click();
  await asked('有 2 个终端在运行，更新会关闭它们。');
  assert.equal(await app.evaluate(() => globalThis.fixtureDetails.at(-1)), '更新本机到 v0.5.0。更新期间本机会短暂中断，完成后页面自动刷新并显示结果。');
  assert.deepEqual(await lastButtons(), ['取消', '关闭终端并更新']);
  await expect.poll(menu).toBe(true);
  assert.equal(terminals.running, 2);
  assert.deepEqual(terminals.requests.slice(-1), ['GET']);
  assert.equal((await execs('upgrade')).length, upgradesBeforeTerminals);
  // 「关闭终端并更新」 closes them before the upgrade starts; a host still busy then says so.
  await app.evaluate(() => { globalThis.fixtureConfirm = true; });
  await configureBundle({ latest: 'v0.5.0', status: 'unchanged', reason: 'maintenance-busy' });
  await writeFile(upgradeGate, '');
  await click();
  await expect.poll(async () => (await execs('upgrade')).length).toBe(upgradesBeforeTerminals + 1);
  assert.equal(terminals.running, 0);
  assert.deepEqual(terminals.requests.slice(-2), ['GET', 'DELETE']);
  await rm(upgradeGate);
  await notice('本机未更新：主机正忙');
  assert.equal((await results()).at(-1).status, 'failed');
  // A count that fails leaves the update as it was: the plain question, and the host's real reason after.
  terminals.status = 500;
  terminals.running = 1;
  const resultsBeforeFailedCount = (await results()).length;
  await click();
  await expect.poll(async () => (await results()).length).toBe(resultsBeforeFailedCount + 1);
  assert.equal((await dialogs()).at(-1), '更新本机到 v0.5.0？');
  assert.deepEqual(await lastButtons(), ['取消', '下载并更新']);
  await notice('本机未更新：主机正忙');
  assert.deepEqual(terminals.requests.slice(-1), ['GET']);
  assert.equal(terminals.running, 1);
  Object.assign(terminals, { running: 0, status: 200 });

  await configureBundle({ latest: 'v0.5.0', status: 'rolled-back' });
  const loadsBeforeRollback = pageLoads;
  await click();
  await notice('已恢复更新前的版本');
  assert.equal((await results()).at(-1).status, 'rolled-back');
  assert.equal(pageLoads, loadsBeforeRollback + 1);
  assert.equal(await ownedWindowId(), bundleWindow);
  assert.deepEqual(await stops(), []);
  assert.deepEqual(requests, []);
  assert.ok(!(await dialogs()).some(text => text.includes(password)));
  assert.ok(!JSON.stringify(await updates()).includes(password));
  assert.ok((await events()).slice(baseline).every(({ args, passwordPresent }) =>
    !passwordPresent && (args[0] === 'context' || (args[0] === 'exec' && args[1] === old))));

  await configureBundle({ latest: 'v0.5.0' });
  await writeFile(upgradeGate, '');
  const upgradesBeforeShutdown = (await execs('upgrade')).length;
  await click();
  await expect.poll(async () => (await execs('upgrade')).length).toBe(upgradesBeforeShutdown + 1);
  const bundleShutdown = exit({ shutdown: true });
  // The quit's box (app-quit.ts) while the update finishes and the host stops.
  await expect(launcher.getByRole('heading', { name: '正在保存本机现场…' })).toBeVisible();
  assert.deepEqual(await stops(), []);
  await rm(upgradeGate);
  await bundleShutdown;
  assert.deepEqual(await stops(), [old]);
  // Stopped and kept (dev.31: no --rm); the next start of the same configuration starts it again.
  assert.deepEqual(Object.entries((await readJson(db)).containers).map(([id, { running }]) => [id, running ?? null]),
    [[old, false], [foreignId, null]]);
  assert.equal((await readJson(db)).bundleVersion, 'v0.5.0');
  console.log('PASS: native menu and accelerator, owned IPC and sender isolation, Bundle preview and cancellation, UI refresh, the new-version check, and shutdown');

  for (const bundle of [{ status: 'recovery-required', supervisorUnavailable: true }, { lostReceipt: true }]) {
    await prepare(bundle.status ?? 'bundle receipt lost', { bundle });
    launcher = await launch();
    await start(launcher);
    // A package with a release (its base.json) always has 「检查更新…」.
    assert.equal(await menu(appMenu), true);
    await click();
    await expect(launcher.getByRole('status')).toContainText('本机更新结果无法确认');
    await exit();
    assert.deepEqual(await stops(), []);
    assert.deepEqual(Object.keys((await readJson(db)).containers), [old]);
    assert.deepEqual(requests, []);
  }

  await prepare('remote');
  await rename(runtimeManifest, `${runtimeManifest}.disabled`);
  launcher = await launch();
  await expect(launcher.getByText('此安装包不含本地运行环境。')).toBeVisible();
  await expect(launcher.getByLabel('主机地址')).toBeHidden();
  await click('connection-settings');
  const remoteOrigin = `http://127.0.0.1:${remoteHost.address().port}`;
  await launcher.getByLabel('主机名称').fill('远程');
  await launcher.getByLabel('主机地址').fill(remoteOrigin);
  await launcher.getByLabel('密钥').fill(remoteKey);
  await launcher.getByRole('button', { name: '保存并连接' }).click();
  await expect.poll(shownUrls).toEqual([`${remoteOrigin}/app/`]);
  await expect.poll(() => app.windows().some(window => window.url() === `${remoteOrigin}/app/`)).toBe(true);
  const remotePage = app.windows().find(window => window.url() === `${remoteOrigin}/app/`);
  assert.equal(await remotePage.evaluate(() => typeof window.polyforgeLauncher), 'undefined');
  assert.equal(await remotePage.evaluate(() => typeof window.polyforgeLocalWorkstation), 'undefined');
  assert.equal(await menu(), false);
  await click();
  assert.deepEqual(await dialogs(), []);
  assert.deepEqual(await events(), []);
  await rename(`${runtimeManifest}.disabled`, runtimeManifest);
  await click('connection-settings');
  await start(launcher, true);
  await exit();
  assert.deepEqual(await stops(), [old]);
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
  console.log('PASS: a package without the runtime, explicit local menu and remote isolation');
} catch (error) {
  await evidence.fail(error);
  throw error;
} finally {
  await app?.close().catch(() => {});
  for (const server of [local, secure, remoteHost].filter(Boolean)) {
    server.closeAllConnections();
    server.close();
  }
  await rm(scratch, { recursive: true, force: true });
}
