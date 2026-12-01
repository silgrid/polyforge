// carries: v0.3.0/client/src/main/**, v0.3.0/client/src/preload/**, v0.3.0/client/src/launcher/**, v0.3.0/client/electron.vite.config.ts, v0.3.0/client/package.json
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect } from '@playwright/test';

const scratchRoot = resolve(process.env.CLIENT_SESSION_SCRATCH ?? '.cache');
await mkdir(scratchRoot, { recursive: true });
const scratch = await mkdtemp(join(scratchRoot, 'desktop-'));
const xdgData = join(scratch, 'data');
const trust = `sql:${join(xdgData, 'pki', 'nssdb')}`;
await mkdir(join(xdgData, 'pki', 'nssdb'), { recursive: true });
const ca = join(scratch, 'ca.pem');
const caKey = join(scratch, 'ca-key.pem');
const key = join(scratch, 'key.pem');
const csr = join(scratch, 'req.pem');
const cert = join(scratch, 'cert.pem');
const extensions = join(scratch, 'extensions.cnf');
await writeFile(extensions, 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n');
const openssl = (...args) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Desktop Smoke Test CA',
  '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', caKey, '-out', ca);
openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', csr);
openssl('x509', '-req', '-in', csr, '-CA', ca, '-CAkey', caKey, '-CAcreateserial', '-days', '1', '-extfile', extensions, '-out', cert);
const untrusted = join(scratch, 'untrusted.pem');
openssl('req', '-x509', '-key', key, '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1', '-out', untrusted);
// Chromium's Linux trust lookup uses XDG_DATA_HOME when ~/.pki/nssdb has not been created.
// Import only into the temporary profile, with no certificate exceptions in the application or its launch flags.
const certutil = process.env.CLIENT_SMOKE_CERTUTIL ?? 'certutil';
execFileSync(certutil, ['-N', '-d', trust, '--empty-password']);
execFileSync(certutil, ['-A', '-d', trust, '-n', 'Desktop Smoke Test CA', '-t', 'C,,', '-i', ca]);

const appDir = process.env.CLIENT_SMOKE_APP_DIR;
const unpacked = join(scratch, 'deb');
if (!appDir) execFileSync('dpkg-deb', ['-x', resolve('release/polyforge-client_0.3.0_amd64.deb'), unpacked]);
const executablePath = appDir ? resolve('node_modules/electron/dist/electron') : join(unpacked, 'opt', 'Polyforge', 'polyforge-client');
const launchOptions = {
  executablePath,
  args: [process.getuid?.() === 0 ? '--no-sandbox' : '--disable-gpu', `--user-data-dir=${join(scratch, 'userdata')}`,
    ...(appDir ? [resolve(appDir)] : [])],
  env: { ...process.env, XDG_CACHE_HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: xdgData },
};

const servers = [];
const requests = [];
const tlsKey = await readFile(key);
const tlsCert = await readFile(cert);
async function serve(listener, certificate = tlsCert) {
  const server = createServer({ key: tlsKey, cert: certificate }, listener).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `https://127.0.0.1:${server.address().port}`;
}
function html(res, body) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>远端页面</title></head><body>${body}</body></html>`);
}

const addressKey = 'polyforge.workstation.address';
const addressInput = launcher => launcher.getByLabel('工作站地址');
const connectButton = launcher => launcher.getByRole('button', { name: '连接', exact: true });
async function connect(launcher, origin) {
  if (origin) await addressInput(launcher).fill(origin);
  await connectButton(launcher).click();
}
async function quit(app) {
  const exited = once(app.process(), 'exit');
  await app.evaluate(({ app: mainApp }) => { setTimeout(() => mainApp.quit(), 10); });
  const [code, signal] = await Promise.race([exited, delay(5000, [-1, 'timeout'], { ref: false })]);
  assert.deepEqual([code, signal], [0, null]);
}
async function menu(app, id) {
  await app.evaluate(({ Menu }, itemId) => Menu.getApplicationMenu().getMenuItemById(itemId).click(), id);
}
async function windowChrome(app) {
  return app.evaluate(({ BrowserWindow, nativeTheme }) => ({
    dark: nativeTheme.shouldUseDarkColors,
    windows: BrowserWindow.getAllWindows().map(window => [window.getTitle(), window.getBackgroundColor().toLowerCase()]),
  }));
}
async function windowState(app) {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().flatMap(window => {
    if (window.isDestroyed() || !window.webContents || window.webContents.isDestroyed()) return [];
    const contents = window.webContents;
    return [{ url: contents.getURL(), visible: window.isVisible(), prefs: contents.getLastWebPreferences() }];
  }));
}

let app;
try {
  const other = await serve((req, res) => {
    if (req.url.startsWith('/app/')) requests.push({ workstation: 'other', cookie: req.headers.cookie });
    html(res, '<h1>另一台工作站</h1>');
  });
  const invalidTls = await serve((_req, res) => html(res, '<h1>不可信工作站</h1>'), await readFile(untrusted));
  const stalled = await serve(() => {});
  const redirectsAway = await serve((_req, res) => res.writeHead(302, { Location: `${other}/app/` }).end());
  let version = 1;
  let unavailable = false;
  const origin = await serve((req, res) => {
    requests.push({ workstation: 'primary', url: req.url, cookie: req.headers.cookie });
    if (req.url === '/app/login' && req.method === 'POST') {
      req.resume();
      res.writeHead(303, { Location: '/app/', 'Set-Cookie': 'session=fixture; Path=/; Secure; HttpOnly' }).end();
    } else if (req.url === '/app/redirect') {
      res.writeHead(302, { Location: `${other}/app/` }).end();
    } else if (req.url === '/app/details') {
      html(res, '<h1>远端详情</h1><a href="/app/">返回</a>');
    } else if (req.url !== '/app/' || unavailable) {
      res.writeHead(unavailable ? 503 : 404).end();
    } else {
      html(res, `<h1>远端界面 v${version}</h1>
        ${req.headers.cookie === 'session=fixture' ? '<p>已在工作站登录</p>' :
          '<form method="post" action="/app/login"><label>工作站密码 <input name="password" type="password"></label><button>登录</button></form>'}
        <a href="/app/details">远端详情</a>
        <a href="/outside">离开应用路径</a>
        <a href="${other}/app/">跨源导航</a>
        <a href="/app/redirect">跨源重定向</a>`);
    }
  });

  app = await electron.launch(launchOptions);
  let launcher = await app.firstWindow();
  await expect(launcher.getByRole('heading', { name: '连接工作站' })).toBeVisible();
  assert.match(launcher.url(), appDir ? /^file:.*\/out\/renderer\/index\.html$/ : /^file:.*\/app\.asar\/out\/renderer\/index\.html$/);
  // Off macOS the app keeps package.json's name and there is no app menu; userData is the profile given.
  assert.deepEqual(await app.evaluate(({ app: main, Menu }) => [main.name, main.getPath('userData'),
    Menu.getApplicationMenu().items.map(item => item.label)]), ['polyforge-client', join(scratch, 'userdata'), ['编辑', '工作站']]);
  // The launcher's footer names this build.
  assert.deepEqual(await launcher.evaluate(() => ({ node: typeof window.require, api: Object.keys(window.polyforgeLauncher).sort(),
    footer: document.querySelector('footer').textContent })),
  { node: 'undefined', api: ['cancel', 'connect', 'dark', 'localAvailability', 'onStatus', 'onTheme', 'startLocal'],
    footer: `Polyforge Client v${JSON.parse(await readFile(resolve('package.json'), 'utf8')).version}` });
  await expect(launcher.getByRole('button', { name: '本地工作站', exact: true })).toBeDisabled();
  // Seed the previous release's file-origin storage and restart with the same package path and user data.
  await launcher.evaluate(([name, value]) => localStorage.setItem(name, value), [addressKey, origin]);
  await quit(app);
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect(addressInput(launcher)).toHaveValue(origin);
  await expect(launcher.locator('input[type=password]')).toHaveCount(0);
  // The launcher page follows the app's theme on the client's --canvas token.
  const launcherCanvas = () => launcher.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const canvas = { dark: 'rgb(30, 30, 32)', light: 'rgb(247, 247, 248)' };
  for (const themeSource of ['dark', 'light']) {
    await app.evaluate(({ nativeTheme }, value) => { nativeTheme.themeSource = value; }, themeSource);
    await expect.poll(launcherCanvas).toBe(canvas[themeSource]);
  }
  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'system'; });
  const preloadPath = fileURLToPath(new URL('../preload/index.js', launcher.url()));
  const rejectedSender = await app.evaluate(async ({ BrowserWindow }, { launcherUrl, origin, preload }) => {
    const otherWindow = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true } });
    try {
      await otherWindow.loadURL(launcherUrl);
      return await otherWindow.webContents.executeJavaScript(`window.polyforgeLauncher.connect(${JSON.stringify(origin)})`);
    } finally {
      otherWindow.destroy();
    }
  }, { launcherUrl: launcher.url(), origin, preload: preloadPath });
  assert.match(rejectedSender.error, /无权设置工作站/);

  for (const bad of ['http://127.0.0.1', 'http://127.0.0.1:30143', `${origin}/app/`, 'https://user@example.com', `${origin}/?`, `${origin}/a/..`]) {
    const rejected = await launcher.evaluate(address => window.polyforgeLauncher.connect(address), bad);
    assert.match(rejected.error, /仅接受 HTTPS/);
  }
  await connect(launcher, invalidTls);
  await expect(launcher.getByRole('status')).toContainText('ERR_CERT_AUTHORITY_INVALID', { timeout: 15_000 });
  await expect(connectButton(launcher)).toBeEnabled();
  await connect(launcher, redirectsAway);
  await expect(launcher.getByRole('status')).toContainText('重定向到了不允许的地址');
  await connect(launcher, stalled);
  await launcher.getByRole('button', { name: '取消连接' }).click();
  await expect(connectButton(launcher)).toBeEnabled();
  await expect.poll(async () => (await windowState(app)).length).toBe(1);

  const opening = app.waitForEvent('window');
  await connect(launcher, `${origin}/`);
  const remote = await opening;
  await expect(remote.getByRole('heading', { name: '远端界面 v1' })).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await windowState(app)).filter(window => window.visible).map(window => window.url)).toEqual([`${origin}/app/`]);
  assert.deepEqual(await launcher.evaluate(() => Object.entries(localStorage)), [[addressKey, origin]]);
  assert.deepEqual(await remote.evaluate(() => Object.fromEntries(
    ['require', 'process', 'module', 'Buffer', 'electron', 'ipcRenderer', 'workstation', 'polyforgeLauncher'].map(key => [key, typeof window[key]]),
  )), Object.fromEntries(['require', 'process', 'module', 'Buffer', 'electron', 'ipcRenderer', 'workstation', 'polyforgeLauncher']
    .map(key => [key, 'undefined'])));
  const remoteWindow = (await windowState(app)).find(window => window.url === `${origin}/app/`);
  const { sandbox, contextIsolation, nodeIntegration, nodeIntegrationInSubFrames, nodeIntegrationInWorker, preload, webviewTag, webSecurity } = remoteWindow.prefs;
  assert.deepEqual({ sandbox, contextIsolation, nodeIntegration, nodeIntegrationInSubFrames, nodeIntegrationInWorker, preload, webviewTag, webSecurity },
    { sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      preload: undefined, webviewTag: false, webSecurity: true });
  // Off macOS the workstation keeps the system title bar: the bridge has no windowChrome, and no window title shows
  // the page title or the address. The window background follows the system theme.
  assert.deepEqual(await remote.evaluate(() => [typeof window.polyforgeClient, 'windowChrome' in window.polyforgeClient]), ['object', false]);
  const chrome = await windowChrome(app);
  const background = chrome.dark ? '#1e1e20' : '#f7f7f8';
  assert.deepEqual(chrome.windows, [['Polyforge', background], ['Polyforge', background]]);
  for (const [themeSource, color] of [['dark', '#1e1e20'], ['light', '#f7f7f8']]) {
    await app.evaluate(({ nativeTheme }, value) => { nativeTheme.themeSource = value; }, themeSource);
    await expect.poll(async () => (await windowChrome(app)).windows.map(([, shown]) => shown)).toEqual([color, color]);
  }
  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'system'; });
  // The page's theme choice reaches nativeTheme and the window background on every platform; bad values and other
  // windows change nothing. With no windowChrome the bridge has no full-screen members to call.
  const themeSource = () => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource);
  assert.deepEqual(await remote.evaluate(() => [typeof window.polyforgeClient.setThemeSource, window.polyforgeClient.windowChrome?.fullScreen,
    typeof window.polyforgeClient.windowChrome?.onFullScreenChange]), ['function', undefined, 'undefined']);
  for (const [value, color] of [['dark', '#1e1e20'], ['light', '#f7f7f8']]) {
    await remote.evaluate(theme => window.polyforgeClient.setThemeSource(theme), value);
    await expect.poll(themeSource).toBe(value);
    await expect.poll(async () => (await windowChrome(app)).windows.map(([, shown]) => shown)).toEqual([color, color]);
  }
  for (const bad of ['blue', 'System', '', null, 1, {}]) {
    assert.match(await remote.evaluate(theme => {
      try { window.polyforgeClient.setThemeSource(theme); return 'accepted'; } catch (error) { return error.message; }
    }, bad), /accepts only 'system', 'light' or 'dark'/);
  }
  const workstationPreload = fileURLToPath(new URL('../preload/local-workstation.js', launcher.url()));
  const otherWindowCall = await app.evaluate(async ({ BrowserWindow, ipcMain }, { url, preload }) => {
    const otherWindow = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true } });
    try {
      await otherWindow.loadURL(url);
      // Added after the client's own listener, this one runs right after it in the same emit.
      const seen = new Promise(resolve => ipcMain.once('window-chrome:theme-source', (_event, theme) => resolve(theme)));
      await otherWindow.webContents.executeJavaScript(`window.polyforgeClient.setThemeSource('dark')`);
      return await seen;
    } finally {
      otherWindow.destroy();
    }
  }, { url: `${origin}/app/`, preload: workstationPreload });
  assert.equal(otherWindowCall, 'dark');
  assert.equal(await themeSource(), 'light');
  // The page bridge carries only the window chrome and the theme: client updates live in the app menu.
  assert.deepEqual(await remote.evaluate(() => Object.keys(window.polyforgeClient)), ['setThemeSource']);
  await remote.evaluate(() => window.polyforgeClient.setThemeSource('system'));
  await expect.poll(themeSource).toBe('system');

  await remote.getByLabel('工作站密码').fill('fixture-secret');
  await remote.getByRole('button', { name: '登录' }).click();
  await expect(remote.getByText('已在工作站登录')).toBeVisible();
  const pid = app.process().pid;
  version = 2;
  await menu(app, 'reload-workstation');
  await expect(remote.getByRole('heading', { name: '远端界面 v2' })).toBeVisible();
  await expect(remote.getByText('已在工作站登录')).toBeVisible();
  assert.equal(app.process().pid, pid);

  const settings = launcher.url();
  await remote.getByRole('link', { name: '远端详情' }).click();
  await expect(remote).toHaveURL(`${origin}/app/details`);
  await remote.getByRole('link', { name: '返回' }).click();
  await expect(remote).toHaveURL(`${origin}/app/`);
  await app.evaluate(({ BrowserWindow }, url) => {
    const contents = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === url).webContents;
    globalThis.desktopSmokeNavigations = [];
    for (const name of ['will-frame-navigate', 'will-redirect']) {
      contents.on(name, event => globalThis.desktopSmokeNavigations.push([name, event.url, event.defaultPrevented]));
    }
  }, `${origin}/app/`);
  for (const [name, event, target] of [
    ['离开应用路径', 'will-frame-navigate', `${origin}/outside`],
    ['跨源导航', 'will-frame-navigate', `${other}/app/`],
    ['跨源重定向', 'will-redirect', `${other}/app/`],
  ]) {
    await app.evaluate(({ BrowserWindow }, [url, label]) => {
      const contents = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === url).webContents;
      void contents.executeJavaScript(`Array.from(document.links).find(link => link.textContent === ${JSON.stringify(label)}).click()`);
    }, [`${origin}/app/`, name]);
    await expect.poll(() => app.evaluate(() => globalThis.desktopSmokeNavigations)).toContainEqual([event, target, true]);
    assert.equal((await windowState(app)).find(window => window.visible).url, `${origin}/app/`);
  }
  const popupResults = await app.evaluate(({ BrowserWindow }, [source, ...targets]) => {
    const contents = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === source).webContents;
    return contents.executeJavaScript(`${JSON.stringify(targets)}.map(url => window.open(url) === null)`);
  }, [`${origin}/app/`, `${origin}/app/details`, `${other}/app/`]);
  assert.deepEqual(popupResults, [true, true]);
  assert.equal(requests.some(request => request.workstation === 'other' || request.url === '/outside'), false);
  assert.equal(requests.some(request => request.url === '/app/redirect'), true);
  assert.equal((await windowState(app)).length, 2);

  // A theme chosen while the launcher was hidden shows once it is back.
  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'dark'; });
  await menu(app, 'connection-settings');
  await expect.poll(async () => (await windowState(app)).filter(window => window.visible).map(window => window.url)).toEqual([settings]);
  await expect.poll(launcherCanvas).toBe(canvas.dark);
  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'system'; });
  const switching = app.waitForEvent('window');
  await connect(launcher, other);
  const switched = await switching;
  await expect(switched.getByRole('heading', { name: '另一台工作站' })).toBeVisible();
  assert.deepEqual(requests.filter(request => request.workstation === 'other').map(request => request.cookie), [undefined]);
  await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === url).close(), `${other}/app/`);
  await expect.poll(async () => (await windowState(app)).filter(window => window.visible).map(window => window.url)).toEqual([settings]);
  await expect(addressInput(launcher)).toHaveValue(other);

  unavailable = true;
  await connect(launcher, origin);
  await expect(launcher.getByRole('status')).toContainText('HTTP 503');
  await expect(connectButton(launcher)).toBeEnabled();
  unavailable = false;
  const reopening = app.waitForEvent('window');
  await connect(launcher);
  const reopened = await reopening;
  await expect(reopened.getByRole('heading', { name: '远端界面 v2' })).toBeVisible();
  // The last theme the page chose colours the first window of the next start, before any page has loaded;
  // a damaged cache starts with the system theme.
  await reopened.evaluate(() => window.polyforgeClient.setThemeSource('dark'));
  await expect.poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('dark');
  await quit(app);
  const themeCache = join(scratch, 'userdata', 'theme-source');
  assert.equal(await readFile(themeCache, 'utf8'), 'dark');
  const firstWindow = () => app.evaluate(({ BrowserWindow, nativeTheme }) => ({ themeSource: nativeTheme.themeSource,
    dark: nativeTheme.shouldUseDarkColors, backgrounds: BrowserWindow.getAllWindows().map(window => window.getBackgroundColor().toLowerCase()) }));
  app = await electron.launch(launchOptions);
  await app.firstWindow();
  assert.deepEqual(await firstWindow(), { themeSource: 'dark', dark: true, backgrounds: ['#1e1e20'] });
  await quit(app);
  await writeFile(themeCache, 'blue');
  app = await electron.launch(launchOptions);
  await app.firstWindow();
  const fallback = await firstWindow();
  assert.deepEqual(fallback, { themeSource: 'system', dark: fallback.dark, backgrounds: [fallback.dark ? '#1e1e20' : '#f7f7f8'] });
  await quit(app);
  console.log('PASS: Electron launcher, migrated URL, OS TLS trust and rejection, live remote UI refresh, isolated login and navigation, switch/cancel/close/retry, system title bar, themed background and launcher page, setThemeSource and its first-paint cache');
} finally {
  await app?.close();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
}
