// carries: v0.3.0/client/electron.vite.config.ts, v0.3.0/client/src/{main,preload,launcher}/**, v0.3.0/client/src/shared/local-workstation-bridge.ts, v0.3.0/workstation/kiri/{start,switch,update}.mjs
// Run from client/ after npm run build. Linux CI can use xvfb-run and OpenSSL.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { _electron as electron, expect } from '@playwright/test';
import { credentialName, fakeAppleRuntime, kiriEndpoint, sessionCookie, writeRuntimeFixture } from './fixtures/kiri-runtime-fixture.mjs';

const scratch = await mkdtemp(join(process.env.CLIENT_SESSION_SCRATCH ?? tmpdir(), 'kiri update '));
const resources = join(scratch, 'resources');
const kiri = join(resources, 'kiri');
const appPath = join(scratch, 'app');
const origin = 'http://127.0.0.1:30143';
const password = Buffer.alloc(32, 17).toString('base64url');
const token = 'k'.repeat(43);
const cookie = `pi_web_session=${token}`;
const old = 'a'.repeat(64), candidate = 'b'.repeat(64), rollback = 'c'.repeat(64), restarted = 'd'.repeat(64);
const previousId = `sha256:${'e'.repeat(64)}`, candidateId = `sha256:${'f'.repeat(64)}`;
const volumes = { state: 'polyforge-kiri-state', workspace: 'polyforge-kiri-workspace' };
const seed = Buffer.from('synthetic bundled save');
const update = Buffer.from('synthetic release save');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const seedHash = digest(seed), sha256 = digest(update);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const overrides = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_API_VERSION', 'DOCKER_DEFAULT_PLATFORM'];
const requests = [];
const errors = [];
let channel, scenario, app, profile, root, dockerConfig, eventsFile, db;
let release = {};
let confirm = true;
let archiveWait;
let holdCandidate = false;
let pageLoads = 0;
let logins = 0;
// The local host's terminals (station.ts GET/DELETE /api/workstation/terminals); `status` other than 200 fails the count.
const terminals = { running: 0, status: 200, requests: [] };
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const events = async () => (await readFile(eventsFile, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
const stops = async () => (await events()).filter(x => x.args?.slice(0, 2).join(' ') === 'container stop').map(x => x.args.at(-1));
const record = () => readJson(join(root, 'deployment.json'));
const pending = () => readJson(join(root, 'pending.json'));
const rejectFile = path => assert.rejects(stat(path), { code: 'ENOENT' });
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
  const active = Object.values(state.containers)[0];
  // A reload keeps the page's deep link in the query.
  if (req.url.split('?')[0] === '/app/') {
    assert.equal(req.headers.cookie, cookie);
    pageLoads++;
    return res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
      .end(state.bundleVersion ? `${page}<p>Bundle ${state.bundleVersion}</p>` : page);
  }
  if (req.method === 'GET' && req.url === '/api/web-auth') {
    return json(res, !active || (active.role === 'candidate' && holdCandidate) ? 503 : 200,
      { enabled: true, authenticated: false });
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
  if (req.url === '/api/web-auth') {
    assert.ok(active);
    assert.deepEqual(body, { password });
    logins++;
    return json(res, 200, { ok: true }, { 'set-cookie': sessionCookie(token) });
  }
  assert.equal(active.role, 'old');
  assert.equal(req.url, '/api/workstation/maintenance');
  assert.equal(req.headers.cookie, cookie);
  assert.ok(['enter', 'leave'].includes(body.action));
  state.lease = body.action === 'enter';
  await writeFile(db, JSON.stringify(state));
  json(res, 200, { maintenance: state.lease });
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
const menuId = 'update-local-workstation';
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
const ownedWindowId = () => app.evaluate(({ BrowserWindow }, origin) => BrowserWindow.getAllWindows()
  .find(window => window.webContents.getURL().split(/[?#]/, 1)[0] === `${origin}/app/`)?.id, origin);
const updateFromPage = page => page.evaluate(() => window.polyforgeLocalWorkstation.update());
const windowUrls = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => w.webContents.getURL()));
// A host window shows only once its page has loaded (index.ts present), well after its URL commits.
const shownUrls = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(w => w.isVisible()).map(w => w.webContents.getURL()));

async function prepare(name, docker = {}) {
  scenario = join(scratch, name);
  profile = join(scenario, 'profile');
  root = join(profile, 'kiri-deployment');
  db = join(scenario, 'db.json');
  eventsFile = join(scenario, 'events.jsonl');
  dockerConfig = join(scenario, 'docker.json');
  await mkdir(scenario);
  await mkdir(profile);
  await writeFile(join(profile, credentialName), Buffer.concat([Buffer.from([0]), Buffer.from(password)]), { mode: 0o600 });
  await writeFile(db, JSON.stringify({ containers: {}, volumes: {} }));
  await writeFile(eventsFile, '');
  await writeFile(dockerConfig, JSON.stringify({ dir: scenario, db, events: eventsFile, previousId, candidateId,
    seedHash, sha256, volumes, old, candidate, rollback, restarted, password, overrides, endpoint: kiriEndpoint, ...docker }));
  release = {};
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
    const bytes = Buffer.from(JSON.stringify({ platform: 'linux/arm64', imageId: candidateId, sha256,
      version: '0.4.0', archiveSize: update.length, archiveUrl: `${channel}/seed.tar`, ...release }));
    if (req.url === '/seed.json') return res.end(bytes);
    if (req.url === '/seed.json.sig') return res.end(release.corrupt ? Buffer.alloc(64) : sign(null, bytes, privateKey));
    if (req.url === '/seed.tar') {
      if (release.delayArchive) await new Promise(resolve => { archiveWait = resolve; });
      return res.end(update);
    }
    return res.writeHead(404).end();
  }));
  await once(secure.listen(0, '127.0.0.1'), 'listening');
  await once(local.listen(30143, '127.0.0.1'), 'listening');
  await once(remoteHost.listen(0, '127.0.0.1'), 'listening');
  channel = `https://127.0.0.1:${secure.address().port}`;
  for (const name of ['main', 'preload', 'renderer']) await cp(resolve(`out/${name}`), join(appPath, `out/${name}`), { recursive: true });
  for (const name of ['start.mjs', 'switch.mjs', 'update.mjs']) await cp(resolve(`../workstation/kiri/${name}`), join(kiri, name));
  await writeFile(join(kiri, 'seed.tar'), seed);
  await writeFile(join(kiri, 'seed-manifest.json'), JSON.stringify({ imageId: previousId, platform: 'linux/arm64', sha256: seedHash }));
  const configFile = join(kiri, 'update-config.json');
  await writeFile(join(appPath, 'package.json'), JSON.stringify({ name: 'kiri-update-fixture', main: 'fixture.cjs' }));
  await writeFile(join(appPath, 'fixture.cjs'), `
    ${fakeAppleRuntime}
    const { autoUpdater, dialog } = require('electron');
    autoUpdater.setFeedURL = () => {};
    autoUpdater.checkForUpdates = () => { globalThis.fixtureAppChecks = (globalThis.fixtureAppChecks ?? 0) + 1; };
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

  await prepare('seed only');
  await start(await launch());
  await click();
  await notice('此安装包不支持更新本机');
  assert.deepEqual(requests, []);
  await exit();

  await writeFile(configFile, JSON.stringify({ origin: channel, manifestPath: '/seed.json', signaturePath: '/seed.json.sig',
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }), seedVersion: '0.3.0' }));
  const clientUpdateFile = join(resources, 'client-update.json');
  await writeFile(clientUpdateFile, JSON.stringify({ feedUrl: `${channel}/releases.json` }));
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
  }, menuId), { label: '检查本机更新…', visible: true, enabled: true, accelerator: 'CommandOrControl+Shift+U' });
  assert.equal(await launcher.evaluate(() => typeof window.polyforgeLocalWorkstation), 'undefined');
  assert.deepEqual(await ownedPage.evaluate(() => Object.keys(window.polyforgeLocalWorkstation).sort()),
    ['exportData', 'onExportProgress', 'onUpdatePhase', 'onUpdateResult', 'resources', 'restartLocal', 'revealExport',
      'revealWorkspace', 'setResources', 'update']);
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
  await writeFile(db, JSON.stringify(state));
  const baseline = (await events()).length;

  const probeWindow = (preload) => app.evaluate(async ({ BrowserWindow }, { url, preload }) => {
    const owner = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === url);
    const other = new BrowserWindow({ show: false, webPreferences: {
      session: owner.webContents.session, preload, sandbox: true, contextIsolation: true,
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
  await ownedPage.evaluate(() => history.replaceState(null, '', '/app/?work-item=fixture#version'));
  assert.equal((await events()).length, baseline);
  assert.deepEqual(await dialogs(), []);

  // macOS names the app Polyforge in Chinese, with the client update check after 「关于」; userData stays the profile.
  assert.deepEqual(await app.evaluate(({ app: main, Menu }) => ({ name: main.name, userData: main.getPath('userData'),
    appMenu: [Menu.getApplicationMenu().items[0].label,
      ...Menu.getApplicationMenu().items[0].submenu.items.map(item => item.type === 'separator' ? '—' : item.label)] })),
  { name: 'Polyforge', userData: profile,
    appMenu: ['Polyforge', '关于 Polyforge', '检查更新…', '—', '隐藏 Polyforge', '隐藏其他', '全部显示', '—', '退出 Polyforge'] });
  assert.equal(await menu(appMenu), true);
  await click(appMenu);
  assert.equal(await menu(), false);
  await updateFromPage(ownedPage);
  assert.equal((await execs('check')).length, 0);
  await app.evaluate(({ autoUpdater }) => autoUpdater.emit('update-not-available'));
  await expect.poll(menu).toBe(true);
  await asked('已是最新版本');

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
  assert.deepEqual(await dialogs(), ['已是最新版本']);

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
  assert.equal(await menu(appMenu), false);
  await click(cancelMenu);
  await click(appMenu);
  await click();
  assert.equal(await app.evaluate(() => globalThis.fixtureAppChecks), 1);
  assert.equal((await execs('upgrade')).length, 1);
  await rm(upgradeGate);
  await notice('已更新到 v0.4.0');
  // A Bundle update keeps the window: one sign-in, one reload of the same page at its deep link, then the outcome there.
  assert.equal(await ownedWindowId(), bundleWindow);
  assert.equal(ownedTab(), ownedPage);
  assert.equal(ownedPage.url(), `${origin}/app/?work-item=fixture#version`);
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

  // Terminals run: the menu's 「检查本机更新…」 asks as the page does; 「取消」 leaves them running and updates nothing.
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
  await rejectFile(join(root, 'deployment.json'));
  await rejectFile(join(root, 'pending.json'));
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
  await expect(launcher.getByRole('status')).toContainText('等待本机清理后退出');
  assert.deepEqual(await stops(), []);
  await rm(upgradeGate);
  await bundleShutdown;
  assert.deepEqual(await stops(), [old]);
  assert.deepEqual(Object.keys((await readJson(db)).containers), [foreignId]);
  assert.equal((await readJson(db)).bundleVersion, 'v0.5.0');
  console.log('PASS: native menu and accelerator, owned IPC and sender isolation, Bundle preview and cancellation, UI refresh, client updater exclusion, and shutdown');

  await rm(clientUpdateFile);
  for (const bundle of [{ status: 'recovery-required', supervisorUnavailable: true }, { lostReceipt: true }]) {
    await prepare(bundle.status ?? 'bundle receipt lost', { bundle });
    launcher = await launch();
    await start(launcher);
    assert.equal(await menu(appMenu), true);
    await click(appMenu);
    await asked('此版本未配置自动更新');
    await click();
    await expect(launcher.getByRole('status')).toContainText('本机更新结果无法确认');
    await exit();
    assert.deepEqual(await stops(), []);
    assert.deepEqual(Object.keys((await readJson(db)).containers), [old]);
    assert.deepEqual(requests, []);
  }

  await prepare('success');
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
  assert.deepEqual(requests.filter(path => path.startsWith('/seed')), []);
  await rename(`${runtimeManifest}.disabled`, runtimeManifest);
  await click('connection-settings');
  await start(launcher, true);
  assert.deepEqual(requests.filter(path => path.startsWith('/seed')), []);

  release = { corrupt: true };
  await click();
  await notice('无法检查或下载');
  release = { archiveUrl: 'https://example.invalid/seed.tar' };
  await click();
  await expect.poll(async () => (await results()).length).toBe(2);
  await notice('无法检查或下载');
  release = { version: '0.3.0+ignored' };
  await click();
  await notice('版本不高于');
  assert.ok(!requests.includes('/seed.tar'));
  assert.ok(!(await dialogs()).some(text => text.includes('0.4.0')));

  release = {};
  await app.evaluate(() => { globalThis.fixtureConfirm = false; });
  await click();
  await asked('更新本机到 0.4.0');
  assert.equal(await app.evaluate(() => globalThis.fixtureDetails.at(-1)), '会先下载更新并复制当前数据；切换时本机短暂中断，完成后重新打开窗口。');
  await expect.poll(menu).toBe(true);
  assert.ok(!requests.includes('/seed.tar'));
  await rejectFile(join(root, 'pending.json'));

  release = { delayArchive: true };
  await app.evaluate(() => { globalThis.fixtureConfirm = true; });
  await click();
  await expect.poll(() => !!archiveWait).toBe(true);
  await click('cancel-local-update');
  await expect.poll(menu).toBe(true);
  archiveWait();
  await rejectFile(join(root, 'pending.json'));
  assert.deepEqual(await stops(), []);

  release = {};
  const imageWindow = await ownedWindowId();
  await click();
  await notice('已更新到 0.4.0');
  // An image switch replaces the container: the client opens a new window, and that page shows the outcome.
  assert.notEqual(await ownedWindowId(), imageWindow);
  assert.deepEqual((await updates()).map(entry => entry.status), ['switched']);
  const { deployment } = await record();
  assert.equal(deployment.imageId, candidateId);
  assert.equal(deployment.version, '0.4.0');
  assert.notDeepEqual(deployment.volumes, volumes);
  assert.equal(await readFile(join(root, deployment.source, 'seed.tar'), 'utf8'), update.toString());
  for (const [key, name] of Object.entries(deployment.volumes)) {
    assert.equal(await readFile(join(scenario, name, 'schema'), 'utf8'), `migrated ${key}`);
    assert.equal(await readFile(join(scenario, volumes[key], 'schema'), 'utf8'), `old ${key}`);
  }
  await rejectFile(join(root, 'pending.json'));
  await exit();
  assert.deepEqual(await stops(), [old, candidate]);
  launcher = await launch();
  const count = requests.length;
  await start(launcher);
  assert.equal(requests.length, count);
  const fresh = (await events()).find(x => x.id === restarted);
  assert.equal(fresh.args.at(-1), candidateId);
  for (const name of Object.values(deployment.volumes)) assert.ok(fresh.args.some(arg => arg.includes(`src=${name},`) && arg.endsWith(',volume-nocopy')));
  assert.equal((await events()).filter(x => x.hash).at(-1).hash, sha256);
  release = { version: '0.3.9' };
  await click();
  await notice('版本不高于');
  await exit();
  assert.deepEqual(await stops(), [old, candidate, restarted]);
  assert.ok(!(await readFile(eventsFile, 'utf8')).includes(password));
  assert.ok(!(await readFile(join(root, 'deployment.json'), 'utf8')).includes(password));
  const savedSignature = join(root, deployment.source, 'signature');
  await writeFile(savedSignature, Buffer.alloc(64));
  launcher = await launch();
  await expect(launcher.getByText(/数据和恢复记录已保留/)).toBeVisible();
  await expect(retryButton(launcher)).toBeEnabled();
  await exit();
  assert.deepEqual(await stops(), [old, candidate, restarted]);
  console.log('PASS: explicit local menu, remote isolation, verified discovery, downgrade and cross-origin rejection, confirmation/cancel, switch and persisted mapping');

  await prepare('rollback', { badMapping: true });
  await start(await launch());
  await click();
  await notice('已恢复原镜像与卷');
  assert.deepEqual((await record()).deployment.volumes, volumes);
  await rejectFile(join(root, 'pending.json'));
  assert.deepEqual(await readdir(root), ['deployment.json']);
  await exit();
  assert.deepEqual(await stops(), [old, candidate, rollback]);
  await start(await launch());
  assert.equal((await events()).find(x => x.id === restarted).args.at(-1), previousId);
  await exit();

  await prepare('recovery', { badMapping: true, candidateStopFailure: 'running' });
  launcher = await launch();
  await start(launcher);
  await click();
  // The candidate never stops: the switch waits its full 3 s for the removal (switch.mjs waitRemoved) on top of some
  // 60 fixture docker processes, 4.3 s on an idle machine and 6 s under load, past the default 5 s.
  await expect(launcher.getByRole('status')).toContainText('更新结果无法确认', { timeout: 20_000 });
  await retryButton(launcher).click();
  await expect(launcher.getByRole('status')).toContainText('更新结果无法确认');
  const evidence = await pending();
  assert.equal(evidence.previousContainer, old);
  assert.equal(evidence.outcome.status, 'recovery-required');
  assert.equal(evidence.outcome.candidateContainer, candidate);
  for (const name of [...Object.values(evidence.previous.volumes), ...Object.values(evidence.outcome.candidate.volumes)]) {
    assert.ok((await stat(join(scenario, name))).isDirectory());
  }
  assert.ok((await stat(join(root, evidence.target.source, 'seed.tar'))).isFile());
  await exit();
  assert.deepEqual(await stops(), [old, candidate]);
  launcher = await launch();
  await expect(launcher.getByText(/数据和恢复记录已保留/)).toBeVisible();
  assert.match((await launcher.evaluate(() => window.polyforgeLauncher.startLocal())).error, /结果无法确认/);
  await exit();
  assert.deepEqual(await stops(), [old, candidate]);
  console.log('PASS: owned rollback ID, saved old mapping, and unconfirmed recovery blocks restart and preserves both volume sets');

  await prepare('shutdown');
  launcher = await launch();
  await start(launcher);
  holdCandidate = true;
  await click();
  await expect.poll(async () => Object.keys((await readJson(db)).containers)).toEqual([candidate]);
  assert.equal(await menu('cancel-local-update'), false);
  assert.equal((await pending()).previousContainer, old);
  const shutdown = exit({ shutdown: true });
  await expect(launcher.getByRole('status')).toContainText('等待本机清理后退出');
  assert.deepEqual(await stops(), [old]);
  holdCandidate = false;
  await shutdown;
  assert.equal((await record()).deployment.imageId, candidateId);
  assert.deepEqual(await stops(), [old, candidate]);

  await prepare('process interrupted');
  await start(await launch());
  holdCandidate = true;
  await click();
  await expect.poll(async () => Object.keys((await readJson(db)).containers)).toEqual([candidate]);
  const interrupted = await pending();
  assert.equal(interrupted.outcome, undefined);
  await exit({ kill: true });
  holdCandidate = false;
  // The Kiri child can finish after its parent loses the result. Wait for its
  // verification call before attempting to open the same Electron profile.
  await expect.poll(async () => (await events()).filter(x => x.args?.at(-1) === candidate && x.args?.[1] === 'inspect').length).toBe(2);
  launcher = await launch();
  await expect(launcher.getByText(/数据和恢复记录已保留/)).toBeVisible();
  await expect(retryButton(launcher)).toBeEnabled();
  await exit();
  assert.deepEqual(await pending(), interrupted);
  assert.deepEqual(await stops(), [old]);
  assert.equal(Object.keys((await readJson(db)).volumes).length, 4);
  assert.ok((await stat(join(root, interrupted.target.source, 'seed.tar'))).isFile());
  assert.deepEqual(errors, []);
  console.log('PASS: shutdown waits for the confirmed ID and forced interruption leaves a pending guard');
} finally {
  holdCandidate = false;
  archiveWait?.();
  await app?.close().catch(() => {});
  for (const server of [local, secure, remoteHost].filter(Boolean)) {
    server.closeAllConnections();
    server.close();
  }
  await rm(scratch, { recursive: true, force: true });
}
