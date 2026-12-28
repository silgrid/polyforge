// carries: apps/desktop/src/main/**, apps/desktop/src/preload/**, apps/desktop/src/launcher/**, apps/desktop/src/shared/client-app-bridge.ts, apps/desktop/src/shared/window-chrome.ts, apps/desktop/src/shared/workstation-install.ts, packages/ui/src/kit/page-bridge.ts, apps/desktop/src/shared/workstation-copy.ts, apps/desktop/electron.vite.config.ts, apps/desktop/package.json, apps/desktop/scripts/package-linux.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer } from 'node:https';
import { connect as netConnect } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron as playwrightElectron, expect } from '@playwright/test';
import { smokeEvidence } from './smoke-evidence.mjs';
import { bridgeCalls, pageCalls } from './host-page-calls.ts';
import ssh2 from 'ssh2';

const appDir = process.env.CLIENT_SMOKE_APP_DIR;
if (!appDir && (process.platform !== 'linux' || process.arch !== 'x64' || process.getuid() === 0)) {
  throw new Error('Packaged desktop smoke requires non-root Linux amd64 with a working Chromium sandbox.');
}
const { version } = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
const scratchRoot = resolve(process.env.CLIENT_SESSION_SCRATCH ?? '.cache');
await mkdir(scratchRoot, { recursive: true });
const evidence = smokeEvidence('desktop-smoke', { root: scratchRoot });
const electron = evidence.electron(playwrightElectron);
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
// An HTTPS host's own internal CA as Caddy makes it: a root and an intermediate the system does not trust, the server's
// certificate for 127.0.0.1 under the intermediate.
const own = name => join(scratch, `own-${name}`);
await writeFile(own('ca.cnf'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
await writeFile(own('leaf.cnf'), 'basicConstraints=critical,CA:FALSE\nsubjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n');
for (const [name, subject, signer, ext] of [['root', 'Smoke Local Authority - Root', '', 'ca'], ['int', 'Smoke Local Authority - Intermediate', 'root', 'ca'],
  ['leaf', '127.0.0.1', 'int', 'leaf']]) {
  openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', own(`${name}.key`));
  openssl('req', '-new', '-key', own(`${name}.key`), '-subj', `/CN=${subject}`, '-out', own(`${name}.csr`));
  openssl('x509', '-req', '-in', own(`${name}.csr`), '-days', '1', '-extfile', own(`${ext}.cnf`), '-out', own(`${name}.pem`),
    ...(signer ? ['-CA', own(`${signer}.pem`), '-CAkey', own(`${signer}.key`), '-CAcreateserial'] : ['-signkey', own(`${name}.key`)]));
}
// Chromium's Linux trust lookup uses XDG_DATA_HOME while ~/.pki/nssdb does not exist: only the temporary profile trusts
// the certificate, with no exception in the application or its launch flags.
const certutil = process.env.CLIENT_SMOKE_CERTUTIL ?? 'certutil';
execFileSync(certutil, ['-N', '-d', trust, '--empty-password']);
execFileSync(certutil, ['-A', '-d', trust, '-n', 'Desktop Smoke Test CA', '-t', 'C,,', '-i', ca]);

if (!appDir) execFileSync('tar', ['-xzf', resolve(`release/polyforge-client_${version}_amd64.tar.gz`), '-C', scratch]);
const executablePath = appDir ? resolve('node_modules/electron/dist/electron') : join(scratch, version, 'polyforge-client');
const launchOptions = {
  executablePath,
  ...(appDir ? {} : { chromiumSandbox: true }),
  args: [appDir && process.getuid?.() === 0 ? '--no-sandbox' : '--disable-gpu', `--user-data-dir=${join(scratch, 'userdata')}`,
    ...(appDir ? [resolve(appDir)] : [])],
  env: { ...process.env, XDG_CACHE_HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: xdgData },
};

const servers = [];
const tlsKey = await readFile(key);
const tlsCert = await readFile(cert);
async function serve(listener, { tls = true, certificate = tlsCert, key: privateKey = tlsKey, port = 0 } = {}) {
  const server = (tls ? createServer({ key: privateKey, cert: certificate }, listener) : createHttpServer(listener)).listen(port, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return { server, origin: `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}` };
}
function html(res, body) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>远端页面</title></head><body>${body}</body></html>`);
}
function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(value));
}
// packages/identity/src/auth.ts sameOrigin, as is.
function sameOrigin(req, origin) {
  const origins = req.headersDistinct.origin;
  if (origins && (origins.length !== 1 || origins[0] !== origin)) return false;
  const site = req.headers['sec-fetch-site'];
  if (site === undefined) return true;
  const read = req.method === 'GET' || req.method === 'HEAD';
  return read ? site === 'same-origin' || site === 'none' : site === 'same-origin' && !!origins;
}

/**
 * A Polyforge host by the station's rules (station.ts, auth.ts): Host check before anything, /app/ before the origin
 * check, then /api/web-auth (an old token revoked, 429 after 8 failures a minute) and /api/whoami for a login check.
 * `body` renders /app/ pages.
 */
async function fakeHost(label, hostKey, { tls = false, hostName = '127.0.0.1', body, port, certificate, key } = {}) {
  const host = { label, key: hostKey, tokens: new Set(), posts: [], pages: [], failures: 0, resetAt: 0, version: 1 };
  const listener = async (req, res) => {
    if (req.headers.host !== host.authority) return json(res, 403, { error: '请求的 Host 地址不属于此主机。' });
    const url = new URL(req.url, host.origin);
    const token = /(?:^|;\s*)pi_web_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const authenticated = !!token && host.tokens.has(token);
    if (url.pathname === '/app' || url.pathname.startsWith('/app/')) {
      // A test may hold the host's pages until it lets them go (host.hold, a promise).
      await host.hold;
      host.pages.push({ url: req.url, authenticated });
      if (body) return body(req, res, { authenticated, host });
      return html(res, `<h1>${label} v${host.version}</h1><p>${authenticated ? '已登录' : '未登录'}</p>`);
    }
    if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'Not found.' });
    if (!sameOrigin(req, host.origin)) return json(res, 403, { error: '请求来源不被允许。' });
    // openRemote reads the host's version before a saved host's page loads.
    if (url.pathname === '/api/version') return json(res, 200, { version: '0.3.0-rc.5', minClient: '0.3.0-rc.5' });
    if (url.pathname === '/api/whoami') return authenticated ? json(res, 200, { ok: true }) : json(res, 401, { error: '需要登录。' });
    if (url.pathname !== '/api/web-auth') return json(res, 404, { error: 'Not found.' });
    if (req.method === 'GET') return json(res, 200, { enabled: true, authenticated });
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed.' });
    host.posts.push({ origin: req.headers.origin, site: req.headers['sec-fetch-site'], cookie: !!token });
    const now = Date.now();
    if (now >= host.resetAt) {
      host.failures = 0;
      host.resetAt = now + 60_000;
    }
    if (host.failures >= 8) return json(res, 429, { error: 'Too many login attempts.' }, { 'Retry-After': String(Math.ceil((host.resetAt - now) / 1000)) });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { password } = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (password !== host.key) {
      host.failures++;
      return json(res, 401, { error: 'Incorrect workstation password.' });
    }
    if (token) host.tokens.delete(token);
    const next = randomBytes(32).toString('base64url');
    host.tokens.add(next);
    json(res, 200, { ok: true }, { 'Set-Cookie': `pi_web_session=${next}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${tls ? '; Secure' : ''}` });
  };
  const { server, origin } = await serve((req, res) => { void listener(req, res).catch(() => res.destroy()); },
    { tls, port, ...(certificate && { certificate }), ...(key && { key }) });
  host.server = server;
  host.origin = origin;
  host.port = server.address().port;
  host.authority = `${hostName}:${host.port}`;
  return host;
}

const launcherApi = ['abortWorkstation', 'addWorkstation', 'dark', 'editWorkstation', 'forceQuit', 'importOffer', 'importRun', 'importSkip', 'localAction', 'manageWorkstation',
  'nativeSetup', 'onLocalOp', 'onQuit', 'onStatus', 'onTheme', 'onWorkstations', 'openWorkstation', 'refreshWorkstations', 'removeWorkstation', 'testWorkstation',
  'workstations'];
const partition = origin => `workstation-${createHash('sha256').update(origin).digest('hex')}`;
async function openManualForm(launcher) {
  const dialog = launcher.getByRole('dialog', { name: '添加远程主机' });
  if (!await dialog.count()) await launcher.getByRole('button', { name: '添加远程主机', exact: true }).click();
  await dialog.getByRole('tab', { name: '连接已有主机' }).click();
  await expect(dialog).toBeVisible();
  return dialog;
}
async function addFromLauncher(launcher, name, origin, hostKey) {
  const dialog = await openManualForm(launcher);
  await dialog.getByLabel('主机名称', { exact: true }).fill(name);
  await dialog.getByLabel('主机地址', { exact: true }).fill(origin);
  await dialog.getByLabel('主机密钥', { exact: true }).fill(hostKey);
  await dialog.getByRole('button', { name: '添加并打开' }).click();
  return dialog;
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
  return app.evaluate(({ BaseWindow, nativeTheme }) => ({
    dark: nativeTheme.shouldUseDarkColors,
    windows: BaseWindow.getAllWindows().map(window => [window.getTitle(), window.getBackgroundColor().toLowerCase()]),
  }));
}
/** Every page of the app, a detached view's too; the visible one is the top visible view of a visible window. */
async function windowState(app) {
  return app.evaluate(({ BaseWindow, webContents }) => {
    const shown = new Set();
    for (const window of BaseWindow.getAllWindows()) {
      if (window.isDestroyed() || !window.isVisible()) continue;
      const views = window.contentView.children.filter(view => view.webContents && view.getVisible());
      if (views.length) shown.add(views.at(-1).webContents.id);
    }
    return webContents.getAllWebContents().filter(contents => !contents.isDestroyed()).map(contents => ({
      id: contents.id, url: contents.getURL(), visible: shown.has(contents.id), prefs: contents.getLastWebPreferences(),
    }));
  });
}
const visible = async app => (await windowState(app)).filter(window => window.visible).map(window => window.url);
const page = (app, url) => app.windows().find(window => window.url() === url);
/** Bottom to top; the app's window is a BaseWindow, not a BrowserWindow. */
const stagePages = app => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().filter(window => !window.webContents)
  .flatMap(window => window.contentView.children.map(view => ({ url: view.webContents.getURL(), visible: view.getVisible(), bounds: view.getBounds() }))));
/** [how many BaseWindow-only windows, the URLs of the BrowserWindows]. */
const windowKinds = app => app.evaluate(({ BaseWindow, BrowserWindow }) => [BaseWindow.getAllWindows().filter(window => !window.webContents).length,
  BrowserWindow.getAllWindows().map(window => window.webContents.getURL())]);
/** Calls the bridge in the page at `url`, shown or detached, from the main process. */
async function inWindow(app, url, script) {
  return app.evaluate(async ({ webContents }, [target, code]) => {
    const contents = webContents.getAllWebContents().find(item => item.getURL() === target);
    try { return { value: await contents.executeJavaScript(code) }; }
    catch (error) { return { error: String(error?.message ?? error) }; }
  }, [url, script]);
}
const cookies = (app, origin) => app.evaluate(async ({ session }, [name, url]) =>
  (await session.fromPartition(name).cookies.get({ url })).map(cookie => [cookie.name, cookie.secure, cookie.sameSite]), [partition(origin), origin]);
/** Takes `publicKey` only and fails every command. Its Ed25519 host key is checked to be well formed: ssh2's keygen now and then drops a leading zero byte. */
async function sshServer(publicKey) {
  let hostKey;
  do {
    const text = ssh2.utils.generateKeyPairSync('ed25519').private;
    const parsed = ssh2.utils.parseKey(text);
    if (!(parsed instanceof Error) && parsed.getPublicSSH().length === 51) hostKey = { text, blob: parsed.getPublicSSH() };
  } while (!hostKey);
  const allowed = ssh2.utils.parseKey(publicKey);
  const server = new ssh2.Server({ hostKeys: [hostKey.text] }, client => {
    client.on('error', () => {});
    client.on('authentication', ctx => {
      if (ctx.method !== 'publickey' || !ctx.key.data.equals(allowed.getPublicSSH())) return ctx.reject(['publickey']);
      if (!ctx.signature) return ctx.accept();
      return allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) ? ctx.accept() : ctx.reject(['publickey']);
    });
    client.on('ready', () => client.on('session', accept => accept().on('exec', acceptExec => {
      const stream = acceptExec();
      stream.exit(1);
      stream.end();
    })));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    fingerprint: `SHA256:${createHash('sha256').update(hostKey.blob).digest('base64').replace(/=+$/, '')}`,
    close: () => server.close(),
  };
}

let app;
try {
  const { origin: other } = await serve((req, res) => html(res, '<h1>另一台主机</h1>'));
  const { origin: invalidTls } = await serve((_req, res) => html(res, '<h1>不可信主机</h1>'), { certificate: await readFile(untrusted) });
  const { origin: stalled } = await serve(() => {});
  const { origin: redirects } = await serve((_req, res) => res.writeHead(302, { Location: `${other}/api/web-auth` }).end(), { tls: false });
  const { server: closedServer, origin: closed } = await serve(() => {}, { tls: false });
  closedServer.close();
  await once(closedServer, 'close');
  let unavailable = false;
  const office = await fakeHost('办公室', 'office key ✓', { body: (req, res, { authenticated, host }) => {
    if (unavailable) return res.writeHead(503).end();
    if (req.url === '/app/redirect') return res.writeHead(302, { Location: `${other}/app/` }).end();
    if (req.url === '/app/details') return html(res, '<h1>远端详情</h1><a href="/app/">返回</a>');
    if (req.url !== '/app/') return res.writeHead(404).end();
    html(res, `<h1>办公室 v${host.version}</h1><p>${authenticated ? '已登录' : '未登录'}</p>
      <a href="/app/details">远端详情</a>
      <a href="/outside">离开应用路径</a>
      <a href="${other}/app/">跨源导航</a>
      <a href="/app/redirect">跨源重定向</a>`);
  } });
  const lab = await fakeHost('实验室', 'lab-key');
  const spare = await fakeHost('临时', 'spare-key');
  const limited = await fakeHost('限流', 'limit-key');
  const mismatched = await fakeHost('错位', 'k', { hostName: 'localhost' });
  const secure = await fakeHost('加密', 'tls-key', { tls: true });
  const userData = join(scratch, 'userdata');
  const officeApp = `${office.origin}/app/`;
  const officePort = Number(new URL(office.origin).port) || 443;
  const labApp = `${lab.origin}/app/`;
  const spareApp = `${spare.origin}/app/`;

  app = await electron.launch(launchOptions);
  let launcher = await app.firstWindow();
  assert.equal(await launcher.evaluate(() => typeof window.polyforgeLauncher), 'object', 'launcher preload did not expose its bridge');
  await expect(launcher.getByRole('heading', { name: '连接主机' })).toBeVisible();
  assert.match(launcher.url(), appDir ? /^file:.*\/out\/renderer\/index\.html$/ : /^file:.*\/app\.asar\/out\/renderer\/index\.html$/);
  // One BaseWindow: the launcher is a page in it, as every host page will be.
  assert.deepEqual(await windowKinds(app), [1, []]);
  assert.deepEqual((await stagePages(app)).map(({ url, visible: shown }) => [url, shown]), [[launcher.url(), true]]);
  // Off macOS the app keeps package.json's name and there is no app menu.
  assert.deepEqual(await app.evaluate(({ app: main, Menu }) => [main.name, main.getPath('userData'),
    Menu.getApplicationMenu().items.map(item => item.label)]), ['polyforge-client', userData, ['编辑', '主机']]);
  assert.deepEqual(await launcher.evaluate(() => ({ node: typeof window.require, api: Object.keys(window.polyforgeLauncher).sort(),
    client: typeof window.polyforgeClient, footer: document.querySelector('footer').textContent })),
  { node: 'undefined', api: launcherApi, client: 'undefined',
    footer: `Polyforge v${version}` });
  // Linux has no local host.
  await expect(launcher.getByText('还没有保存的远程主机。')).toBeVisible();
  await expect(launcher.getByRole('button', { name: '本机', exact: true })).toHaveCount(0);
  await expect(launcher.getByRole('button', { name: '添加远程主机', exact: true })).toBeVisible();
  await openManualForm(launcher);
  assert.deepEqual(await launcher.evaluate(() => window.polyforgeLauncher.workstations()), []);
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
      return await otherWindow.webContents.executeJavaScript(
        `window.polyforgeLauncher.addWorkstation({ name: 'x', origin: ${JSON.stringify(origin)}, key: 'k' }).then(() => 'accepted', error => error.message)`);
    } finally {
      otherWindow.destroy();
    }
  }, { launcherUrl: launcher.url(), origin: office.origin, preload: preloadPath });
  assert.match(rejectedSender, /此页面无权管理主机/);

  // Every address and key is checked again in the main process, whatever the page sent.
  const add = input => launcher.evaluate(value => window.polyforgeLauncher.addWorkstation(value), input);
  for (const [input, code, message] of [
    [{ name: '办公室', origin: `${office.origin}/app/`, key: 'k' }, 'invalid', '主机地址须为根地址，不含路径、参数或凭据。'],
    [{ name: '办公室', origin: 'https://user@example.com', key: 'k' }, 'invalid', '主机地址须为根地址，不含路径、参数或凭据。'],
    [{ name: '办公室', origin: `${office.origin}/?`, key: 'k' }, 'invalid', '主机地址须为根地址，不含路径、参数或凭据。'],
    [{ name: '办公室', origin: `${office.origin}/a/..`, key: 'k' }, 'invalid', '主机地址须为根地址，不含路径、参数或凭据。'],
    [{ name: '办公室', origin: 'ftp://example.com', key: 'k' }, 'invalid', '请输入完整的 HTTP 或 HTTPS 地址。'],
    [{ name: '办公室', origin: 'http://127.0.0.1:30143', key: 'k' }, 'duplicate', '这是本机的地址。'],
    [{ name: '本机', origin: office.origin, key: 'k' }, 'duplicate', '这个主机名称已存在。'],
    [{ name: '', origin: office.origin, key: 'k' }, 'invalid', '请输入一个远程主机名称（不超过 60 字，不含控制字符）。'],
    [{ name: '办公室', origin: office.origin, key: ' ' }, 'invalid', '请输入主机密钥。'],
    [{ name: 3, origin: null }, 'invalid', '请输入一个远程主机名称（不超过 60 字，不含控制字符）。'],
  ]) {
    const result = await add(input);
    assert.deepEqual([result.ok, result.code, result.message], [false, code, message], JSON.stringify(input));
  }
  // None of these saves anything or opens a window.
  for (const [origin, code, message] of [
    [invalidTls, 'tls', '无法验证 坏证书 的 HTTPS 证书。'],
    [closed, 'unreachable', '坏证书 当前离线。'],
    [redirects, 'not-workstation', '这个地址不是 Polyforge 主机。'],
    [mismatched.origin, 'host-mismatch', '地址与主机安装时的地址不一致（主机名或端口不同）。'],
    [other, 'not-workstation', '这个地址不是 Polyforge 主机。'],
  ]) {
    const result = await add({ name: '坏证书', origin, key: 'k' });
    assert.deepEqual([result.ok, result.code, result.message], [false, code, message], origin);
  }
  const startedStall = Date.now();
  const timedOut = await add({ name: '卡住', origin: stalled, key: 'k' });
  assert.deepEqual([timedOut.code, timedOut.message], ['timeout', '主机响应超时。']);
  assert.ok(Date.now() - startedStall < 9000);
  assert.deepEqual(await windowState(app).then(windows => windows.length), 1);
  await assert.rejects(stat(join(userData, 'remote-workstations.json')), { code: 'ENOENT' });

  const wrong = await addFromLauncher(launcher, '办公室', office.origin, 'wrong key');
  await expect(wrong.getByRole('alert')).toHaveText('办公室 的主机密钥已更换或不正确，请更新主机密钥。');
  await expect(wrong.getByLabel('主机密钥', { exact: true })).toHaveValue('wrong key');
  await assert.rejects(stat(join(userData, 'remote-workstations.json')), { code: 'ENOENT' });
  // The main process's net.request carries the host's Origin and counts as same-origin, so auth.ts sameOrigin passes over plain HTTP too.
  assert.deepEqual(office.posts, [{ origin: office.origin, site: 'same-origin', cookie: false }]);

  const opening = app.waitForEvent('window');
  await wrong.getByLabel('主机密钥', { exact: true }).fill(office.key);
  await wrong.getByRole('button', { name: '添加并打开' }).click();
  const remote = await opening;
  await expect(remote.getByRole('heading', { name: '办公室 v1' })).toBeVisible({ timeout: 15_000 });
  await expect(remote.getByText('已登录')).toBeVisible();
  await expect.poll(() => visible(app)).toEqual([officeApp]);
  assert.deepEqual(office.pages.map(request => request.authenticated), [true]);
  assert.deepEqual(office.posts.at(-1), { origin: office.origin, site: 'same-origin', cookie: false });
  await expect(wrong).toHaveCount(0);
  // The list never holds the key; the key has a file of its own (format byte 0).
  const saved = JSON.parse(await readFile(join(userData, 'remote-workstations.json'), 'utf8'));
  const officeId = saved.workstations[0]?.id;
  assert.match(officeId, /^r-[0-9a-f]{16}$/);
  assert.deepEqual(saved, { schema: 1, workstations: [{ id: officeId, name: '办公室', origin: office.origin }] });
  assert.ok(!(await readFile(join(userData, 'remote-workstations.json'), 'utf8')).includes(office.key));
  assert.equal((await stat(join(userData, 'remote-workstations.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(userData, 'remote-workstation-keys'))).mode & 0o777, 0o700);
  assert.equal((await stat(join(userData, 'remote-workstation-keys', officeId))).mode & 0o777, 0o600);
  assert.deepEqual(await readFile(join(userData, 'remote-workstation-keys', officeId)), Buffer.concat([Buffer.from([0]), Buffer.from(office.key)]));
  await expect.poll(() => readFile(join(userData, 'last-workstation'), 'utf8')).toBe(`${officeId}\n`);
  assert.deepEqual(await launcher.evaluate(() => Object.entries(localStorage)), []);
  assert.deepEqual(await cookies(app, office.origin), [['pi_web_session', false, 'strict']]);

  assert.deepEqual(await remote.evaluate(() => Object.fromEntries(
    ['require', 'process', 'module', 'Buffer', 'electron', 'ipcRenderer', 'workstation', 'polyforgeLauncher'].map(key => [key, typeof window[key]]),
  )), Object.fromEntries(['require', 'process', 'module', 'Buffer', 'electron', 'ipcRenderer', 'workstation', 'polyforgeLauncher']
    .map(key => [key, 'undefined'])));
  const remoteWindow = (await windowState(app)).find(window => window.url === officeApp);
  const { sandbox, contextIsolation, nodeIntegration, nodeIntegrationInSubFrames, nodeIntegrationInWorker, preload, webviewTag, webSecurity } = remoteWindow.prefs;
  assert.deepEqual({ sandbox, contextIsolation, nodeIntegration, nodeIntegrationInSubFrames, nodeIntegrationInWorker, preload, webviewTag, webSecurity },
    { sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      preload: undefined, webviewTag: false, webSecurity: true });
  // Off macOS the window keeps the system title bar, and its title shows neither the page title nor the address.
  assert.deepEqual(await remote.evaluate(() => [typeof window.polyforgeClient, 'windowChrome' in window.polyforgeClient]), ['object', false]);
  // The 网页 tab (main/index.ts isWebTabFrame): a frame of the host's preview origin — its name on another port — reaches
  // none of the app's bridges nor the login cookie; the page's own origin and any other address never load in a frame.
  const previewReads = [], elsewhereReads = [];
  const { origin: elsewhere } = await serve((req, res) => { elsewhereReads.push(req.url); html(res, '<h1>站外</h1>'); }, { tls: false });
  const { origin: previewOrigin } = await serve((req, res) => {
    previewReads.push(req.url);
    if (req.url === '/files/acme/away/') return res.writeHead(302, { Location: `${elsewhere}/redirected` }).end();
    if (req.url === '/files/acme/tall/') return html(res, '<p style="height:4000px">上</p><h2 id="b">下</h2><p style="height:4000px"></p>');
    if (req.url !== '/files/acme/untitled/') return html(res, `<h1>dev ${req.url}</h1><a href="https://example.com/from-tab" target="_blank" rel="noreferrer">站外</a>`);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><p>没有标题</p>');
  }, { tls: false });
  const devAt = `${previewOrigin}/preview/5173/`;
  const reportAt = `${previewOrigin}/files/acme/report/`;
  const blockedAt = [`${office.origin}/preview/5173/`, `${previewOrigin}/api/sessions`, `${other}/preview/5173/`,
    `${office.origin}/files/acme/report/`];
  await remote.evaluate(addresses => {
    for (const address of addresses) {
      const frame = document.createElement('iframe');
      frame.className = 'smoke-frame';
      frame.src = address;
      document.body.append(frame);
    }
  }, [devAt, reportAt, ...blockedAt]);
  await expect.poll(async () => {
    const frame = remote.frames().find(each => each.url() === devAt);
    return frame ? frame.locator('h1').textContent().catch(() => null) : null;
  }).toBe('dev /preview/5173/');
  await expect.poll(() => remote.frames().some(each => each.url() === reportAt)).toBe(true);
  const devFrame = remote.frames().find(each => each.url() === devAt);
  assert.deepEqual(await devFrame.evaluate(() => {
    const reach = read => { try { return typeof read(); } catch { return 'blocked'; } };
    return [reach(() => window.parent.polyforgeClient), reach(() => window.top.polyforgeClient), reach(() => window.opener?.polyforgeClient),
      document.cookie.includes('pi_web_session')];
  }), ['blocked', 'blocked', 'undefined', false]);
  await delay(500);
  assert.deepEqual(remote.frames().map(each => each.url()).filter(url => blockedAt.includes(url)), [], 'a subframe off the preview origin loaded');
  await remote.evaluate(() => { for (const frame of document.querySelectorAll('.smoke-frame')) frame.remove(); });
  const chrome = await windowChrome(app);
  const background = chrome.dark ? '#1e1e20' : '#f7f7f8';
  assert.deepEqual(chrome.windows, [['Polyforge', background]]);
  for (const [themeSource, color] of [['dark', '#1e1e20'], ['light', '#f7f7f8']]) {
    await app.evaluate(({ nativeTheme }, value) => { nativeTheme.themeSource = value; }, themeSource);
    await expect.poll(async () => (await windowChrome(app)).windows.map(([, shown]) => shown)).toEqual([color]);
  }
  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'system'; });
  // Bad values and other windows change nothing; without windowChrome the bridge has no full-screen members.
  const themeSource = () => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource);
  const backgrounds = async () => (await windowChrome(app)).windows.map(([, shown]) => shown);
  assert.deepEqual(await remote.evaluate(() => [typeof window.polyforgeClient.setThemeSource, window.polyforgeClient.windowChrome?.fullScreen,
    typeof window.polyforgeClient.windowChrome?.onFullScreenChange]), ['function', undefined, 'undefined']);
  for (const [value, color] of [['dark', '#1e1e20'], ['light', '#f7f7f8']]) {
    await remote.evaluate(theme => window.polyforgeClient.setThemeSource(theme), value);
    await expect.poll(themeSource).toBe(value);
    await expect.poll(async () => (await windowChrome(app)).windows.map(([, shown]) => shown)).toEqual([color]);
  }
  // 雾青 goes as light with its canvas; a canvas that is no #rrggbb goes as none, the scheme's colour again.
  for (const [canvas, color] of [['#ecf3f0', '#ecf3f0'], ['ecf3f0', '#f7f7f8'], ['#ECF3F0', '#ecf3f0'], [undefined, '#f7f7f8']]) {
    await remote.evaluate(([theme, value]) => window.polyforgeClient.setThemeSource(theme, value), ['light', canvas]);
    await expect.poll(backgrounds).toEqual([color]);
  }
  assert.equal(await themeSource(), 'light');
  for (const bad of ['blue', 'System', '', null, 1, {}]) {
    assert.match(await remote.evaluate(theme => {
      try { window.polyforgeClient.setThemeSource(theme); return 'accepted'; } catch (error) { return error.message; }
    }, bad), /accepts only 'system', 'light' or 'dark'/);
  }
  const workstationPreload = fileURLToPath(new URL('../preload/local-workstation.js', launcher.url()));
  const otherWindowCalls = await app.evaluate(async ({ BrowserWindow, ipcMain }, { url, preload }) => {
    const otherWindow = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true } });
    try {
      await otherWindow.loadURL(url);
      // Added after the client's own listener, this one runs right after it in the same emit.
      const seen = new Promise(resolve => ipcMain.once('window-chrome:theme-source', (_event, theme) => resolve(theme)));
      await otherWindow.webContents.executeJavaScript(`window.polyforgeClient.setThemeSource('dark')`);
      const list = await otherWindow.webContents.executeJavaScript('window.polyforgeClient.workstations.list().then(() => "accepted", error => error.message)');
      return [await seen, list];
    } finally {
      otherWindow.destroy();
    }
  }, { url: officeApp, preload: workstationPreload });
  assert.equal(otherWindowCalls[0], 'dark');
  assert.match(otherWindowCalls[1], /此页面无权管理主机/);
  assert.equal(await themeSource(), 'light');
  assert.deepEqual(await remote.evaluate(`(${bridgeCalls})(window.polyforgeClient)`), pageCalls('linux'));
  // None saved, so no job, and a check or start is refused before any login.
  assert.deepEqual(await remote.evaluate(() => window.polyforgeClient.remoteInstall.aihubTargets()), {});
  assert.equal(await remote.evaluate(() => window.polyforgeClient.remoteInstall.aihubUpgradeJob('https://hub.example.test')), null);
  assert.equal((await remote.evaluate(() => window.polyforgeClient.remoteInstall.checkAihubUpgrade('https://hub.example.test'))).code, 'not-found');
  assert.equal((await remote.evaluate(() => window.polyforgeClient.remoteInstall.startAihubUpgrade('https://hub.example.test',
    { kind: 'drill', version: '0.3.0-rc.1' }))).code, 'not-found');
  assert.equal((await remote.evaluate(() => window.polyforgeClient.remoteInstall.saveAihubTarget('0123456789abcdef', 'https://hub.example.test'))).code, 'not-found');
  // A 测试 or 添加 the page abandons stops at once instead of after its 5 s probe wait; an id another page or no call has
  // changes nothing.
  const abandoned = await remote.evaluate(async origin => {
    const bridge = window.polyforgeClient.workstations;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const started = Date.now();
    const tested = bridge.test({ origin, key: 'k-0123456789', attempt: 'c'.repeat(32) });
    await wait(300);
    await bridge.abort('e'.repeat(32));
    await bridge.abort('c'.repeat(32));
    const added = bridge.add({ name: '卡住', origin, key: 'k-0123456789', attempt: 'd'.repeat(32) });
    await wait(300);
    await bridge.abort('d'.repeat(32));
    return { codes: [(await tested).code, (await added).code], ms: Date.now() - started };
  }, stalled);
  assert.deepEqual(abandoned.codes, ['cancelled', 'cancelled']);
  assert.ok(abandoned.ms < 3000, `${abandoned.ms} ms`);
  await remote.evaluate(() => window.polyforgeClient.setThemeSource('system'));
  await expect.poll(themeSource).toBe('system');

  const client = (target, call) => target.evaluate(`window.polyforgeClient.workstations.${call}`);
  const officeRow = { id: officeId, local: false, name: '办公室', origin: office.origin, status: 'online', proxy: 'system' };
  assert.deepEqual(await client(remote, 'list()'), [{ ...officeRow, current: true }]);
  assert.match(await client(remote, 'generateKey()'), /^[A-Za-z0-9_-]{43}$/);
  // ssh2 runs as pure JavaScript in the bundled main process: no .node file in the build, both optional native requires still
  // in their try blocks, and ssh2 in a chunk loaded on first use.
  if (appDir) {
    const main = resolve(appDir, 'out/main');
    const built = await readdir(main, { recursive: true });
    assert.deepEqual(built.filter(file => file.endsWith('.node')), []);
    const chunks = await Promise.all(built.filter(file => file.endsWith('.js')).map(async file => [file, await readFile(join(main, file), 'utf8')]));
    const sshChunk = chunks.find(([, text]) => text.includes('sshcrypto.node'));
    assert.ok(sshChunk && sshChunk[0] !== 'index.js');
    assert.match(sshChunk[1], /try \{\s*binding = require\("\.\/crypto\/build\/Release\/sshcrypto\.node"\);/);
    assert.match(sshChunk[1], /try \{\s*cpuInfo = require\("cpu-features"\)\(\);/);
  }
  // The app key is made on first use (userData/ssh); the server's unknown key is confirmed before the login.
  const remoteInstall = call => remote.evaluate(`window.polyforgeClient.remoteInstall.${call}`);
  const identity = await remoteInstall('identity()');
  assert.match(identity.publicKey, /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+=* polyforge-mac-\d{8}$/);
  assert.match(identity.appendCommand, /^mkdir -p \/root\/\.ssh && chmod 700 \/root\/\.ssh && /);
  assert.equal((await stat(join(userData, 'ssh'))).mode & 0o777, 0o700);
  for (const file of ['id_ed25519', 'id_ed25519.pub']) assert.equal((await stat(join(userData, 'ssh', file))).mode & 0o777, 0o600);
  assert.deepEqual(await remoteInstall('targets()'), {});
  const sshd = await sshServer(identity.publicKey);
  try {
    const login = { host: '127.0.0.1', port: sshd.port, user: 'root', auth: { method: 'key' } };
    const unknown = await remoteInstall(`connect(${JSON.stringify(login)})`);
    assert.deepEqual([unknown.code, unknown.hostKey], ['host-unknown', { algorithm: 'ssh-ed25519', fingerprint: sshd.fingerprint }]);
    const connected = await remoteInstall(`connect(${JSON.stringify({ ...login, trust: sshd.fingerprint })})`);
    assert.deepEqual([connected.ok, connected.keyAdded, connected.hostKey.fingerprint], [true, false, sshd.fingerprint]);
    assert.equal((await stat(join(userData, 'ssh', 'known_hosts'))).mode & 0o777, 0o600);
    assert.match(await readFile(join(userData, 'ssh', 'known_hosts'), 'utf8'), new RegExp(`^\\[127\\.0\\.0\\.1\\]:${sshd.port} ssh-ed25519 `));
    await remoteInstall(`close(${JSON.stringify(connected.session)})`);
    assert.equal((await remote.evaluate(`window.polyforgeClient.nativeRemote.action(${JSON.stringify(connected.session)}, { action: 'check' })`)).code,
      'not-found');
  } finally { sshd.close(); }
  // With an id and no key, test() uses the saved key. Over trusted HTTPS the Secure cookie lands too.
  const test = input => client(remote, `test(${JSON.stringify(input)})`);
  assert.deepEqual(await test({ origin: lab.origin, key: 'wrong' }), { ok: false, code: 'key-rejected', message: '127.0.0.1:' + lab.port + ' 的主机密钥已更换或不正确，请更新主机密钥。', field: 'key' });
  assert.deepEqual(await test({ origin: lab.origin, key: lab.key }), { ok: true });
  assert.deepEqual(await test({ origin: office.origin, id: officeId }), { ok: true });
  assert.deepEqual(await test({ origin: secure.origin, key: secure.key }), { ok: true });
  assert.deepEqual(secure.posts, [{ origin: secure.origin, site: 'same-origin', cookie: false }]);
  assert.deepEqual(await cookies(app, secure.origin), [['pi_web_session', true, 'strict']]);
  assert.deepEqual((await test({ origin: mismatched.origin, key: 'k' })).code, 'host-mismatch');
  assert.deepEqual((await test({ origin: invalidTls, key: 'k' })).code, 'tls');
  assert.deepEqual((await test({ origin: 'https://example.com/app', key: 'k' })).code, 'invalid');
  assert.deepEqual((await test({ origin: lab.origin, id: 'r-0000000000000000' })).code, 'not-found');
  for (let attempt = 0; attempt < 8; attempt++) assert.equal((await test({ origin: limited.origin, key: 'wrong' })).code, 'key-rejected');
  const limitedResult = await test({ origin: limited.origin, key: limited.key });
  assert.deepEqual([limitedResult.code, limitedResult.retryAfter > 0 && limitedResult.retryAfter <= 60], ['rate-limited', true]);
  assert.equal(limitedResult.message, `登录尝试过多，请 ${limitedResult.retryAfter} 秒后重试。`);
  assert.equal(JSON.parse(await readFile(join(userData, 'remote-workstations.json'), 'utf8')).workstations.length, 1);

  const officeContents = (await windowState(app)).find(window => window.url === officeApp).id;
  const changes = remote.evaluate(() => new Promise(resolve => {
    const stop = window.polyforgeClient.workstations.onChange(rows => { if (rows.length === 2) { stop(); resolve(rows); } });
  }));
  const labOpening = app.waitForEvent('window');
  const labAdded = await client(remote, `add(${JSON.stringify({ name: '实验室', origin: lab.origin, key: lab.key })})`);
  assert.equal(labAdded.ok, true);
  const labId = labAdded.id;
  const labPage = await labOpening;
  await expect(labPage.getByText('已登录')).toBeVisible();
  await expect.poll(() => visible(app)).toEqual([labApp]);
  assert.equal((await windowState(app)).length, 3);
  // Still the one window: one host page attached at a time, the launcher's detached and kept.
  assert.deepEqual(await windowKinds(app), [1, []]);
  assert.deepEqual((await stagePages(app)).map(({ url, visible: shown }) => [url, shown]), [[labApp, true]]);
  // The first change with both rows comes while the first host is still the one shown.
  assert.deepEqual((await changes).map(row => [row.name, row.current]), [['办公室', true], ['实验室', false]]);
  assert.deepEqual((await client(labPage, 'list()')).map(row => [row.name, row.current, row.status]), [['办公室', false, 'online'], ['实验室', true, 'online']]);
  // Each origin has a partition of its own: cookies ignore the port, the partitions do not.
  const tokens = origin => app.evaluate(async ({ session }, name) => (await session.fromPartition(name).cookies.get({})).map(cookie => cookie.value),
    partition(origin));
  const [officeTokens, labTokens] = [await tokens(office.origin), await tokens(lab.origin)];
  assert.equal(officeTokens.length, 1);
  assert.equal(labTokens.length, 1);
  assert.ok(office.tokens.has(officeTokens[0]) && lab.tokens.has(labTokens[0]) && !lab.tokens.has(officeTokens[0]));
  // A hidden window may read but not switch, add, change or remove.
  assert.match((await inWindow(app, officeApp, `window.polyforgeClient.workstations.open(${JSON.stringify(labId)})`)).error, /此页面无权管理主机/);
  assert.equal((await inWindow(app, officeApp, 'window.polyforgeClient.workstations.list().then(rows => rows.length)')).value, 2);
  // Nor log in.
  assert.match((await inWindow(app, officeApp, `window.polyforgeClient.remoteInstall.connect(${JSON.stringify({
    host: '127.0.0.1', port: 22, user: 'root', auth: { method: 'key' } })})`)).error, /此页面无权管理主机/);
  assert.equal((await inWindow(app, officeApp, 'window.polyforgeClient.remoteInstall.identity().then(key => key.publicKey)')).value, identity.publicKey);
  // A hidden page's theme is kept for its window and leaves the app's theme alone until it shows.
  await labPage.evaluate(() => window.polyforgeClient.setThemeSource('dark'));
  await expect.poll(themeSource).toBe('dark');
  await inWindow(app, officeApp, `window.polyforgeClient.setThemeSource('light', '#ecf3f0')`);
  await delay(200);
  assert.equal(await themeSource(), 'dark');
  assert.deepEqual(await backgrounds(), ['#1e1e20']);

  // The attached page follows at once, a detached one when it shows again.
  await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find(window => !window.webContents).setContentSize(1000, 700));
  const resized = { x: 0, y: 0, width: 1000, height: 700 };
  await expect.poll(async () => (await stagePages(app)).map(view => view.bounds)).toEqual([resized]);

  // The kept page (same webContents), no reload, its own theme, the window's new size.
  const officePages = office.pages.length;
  assert.deepEqual(await client(labPage, `open(${JSON.stringify(officeId)})`), { ok: true });
  await expect.poll(() => visible(app)).toEqual([officeApp]);
  assert.equal(office.pages.length, officePages);
  assert.equal((await windowState(app)).find(window => window.url === officeApp).id, officeContents);
  assert.deepEqual(await stagePages(app), [{ url: officeApp, visible: true, bounds: resized }]);
  await expect.poll(() => app.evaluate(({ webContents }) => webContents.getFocusedWebContents()?.getURL())).toBe(officeApp);
  await expect.poll(themeSource).toBe('light');
  await expect.poll(backgrounds).toEqual(['#ecf3f0']);
  await expect(remote.getByText('已登录')).toBeVisible();
  assert.deepEqual(await client(remote, `open('local')`), { ok: false, code: 'not-found', message: '本机主机未在运行' });
  assert.deepEqual(JSON.parse(await readFile(join(userData, 'remote-workstations.json'), 'utf8')).workstations.map(row => row.name), ['办公室', '实验室']);
  await expect.poll(() => visible(app)).toEqual([officeApp]);
  // The third host's first load is slow: meanwhile its page waits hidden at the bottom and the shown page stays usable.
  let releaseSpare;
  spare.hold = new Promise(resolve => { releaseSpare = resolve; });
  const spareAdding = client(remote, `add(${JSON.stringify({ name: '临时', origin: spare.origin, key: spare.key })})`);
  await expect.poll(async () => (await stagePages(app)).length, { timeout: 10_000 }).toBe(2);
  const loadingPages = await stagePages(app);
  assert.deepEqual(loadingPages.map(view => [view.visible, view.bounds]), [[false, resized], [true, resized]]);
  assert.equal(loadingPages[1].url, officeApp);
  assert.deepEqual(await visible(app), [officeApp]);
  releaseSpare();
  spare.hold = undefined;
  const spareAdded = await spareAdding;
  assert.equal(spareAdded.ok, true);
  await expect.poll(() => visible(app)).toEqual([spareApp]);
  const sparePage = page(app, spareApp);
  assert.deepEqual(await client(sparePage, `remove(${JSON.stringify(spareAdded.id)})`), { ok: false, code: 'busy', message: '请先切换到其他主机，再移除它。' });
  assert.deepEqual(await client(sparePage, `remove(${JSON.stringify(labId)})`), { ok: true });
  // The removed host's page is closed, not only detached.
  await expect.poll(async () => (await windowState(app)).map(window => window.url).sort()).toEqual([launcher.url(), officeApp, spareApp].sort());
  assert.deepEqual(JSON.parse(await readFile(join(userData, 'remote-workstations.json'), 'utf8')).workstations.map(row => row.name), ['办公室', '临时']);
  assert.deepEqual((await readdir(join(userData, 'remote-workstation-keys'))).sort(), [officeId, spareAdded.id].sort());
  await expect.poll(() => cookies(app, lab.origin)).toEqual([]);
  assert.deepEqual(await client(sparePage, `open(${JSON.stringify(officeId)})`), { ok: true });
  await expect.poll(() => visible(app)).toEqual([officeApp]);

  // An expired login is renewed with the saved key, no prompt.
  assert.equal(await remote.evaluate(async () => (await fetch('/api/whoami')).status), 200);
  office.tokens.clear();
  assert.equal(await remote.evaluate(async () => (await fetch('/api/whoami')).status), 401);
  const posts = office.posts.length;
  const reloaded = remote.waitForEvent('load');
  await remote.evaluate(() => { void window.polyforgeClient.workstations.signInAgain(); });
  await reloaded;
  await expect(remote.getByText('已登录')).toBeVisible();
  assert.equal(await remote.evaluate(async () => (await fetch('/api/whoami')).status), 200);
  assert.deepEqual(office.posts.slice(posts), [{ origin: office.origin, site: 'same-origin', cookie: true }]);

  const pid = app.process().pid;
  office.version = 2;
  await menu(app, 'reload-workstation');
  await expect(remote.getByRole('heading', { name: '办公室 v2' })).toBeVisible();
  await expect(remote.getByText('已登录')).toBeVisible();
  assert.equal(app.process().pid, pid);

  await remote.getByRole('link', { name: '远端详情' }).click();
  await expect(remote).toHaveURL(`${office.origin}/app/details`);
  await remote.getByRole('link', { name: '返回' }).click();
  await expect(remote).toHaveURL(officeApp);
  await app.evaluate(({ webContents }, url) => {
    const contents = webContents.getAllWebContents().find(item => item.getURL() === url);
    globalThis.desktopSmokeNavigations = [];
    for (const name of ['will-frame-navigate', 'will-redirect']) {
      contents.on(name, event => globalThis.desktopSmokeNavigations.push([name, event.url, event.defaultPrevented]));
    }
  }, officeApp);
  for (const [name, event, target] of [
    ['离开应用路径', 'will-frame-navigate', `${office.origin}/outside`],
    ['跨源导航', 'will-frame-navigate', `${other}/app/`],
    ['跨源重定向', 'will-redirect', `${other}/app/`],
  ]) {
    await app.evaluate(({ webContents }, [url, label]) => {
      const contents = webContents.getAllWebContents().find(item => item.getURL() === url);
      void contents.executeJavaScript(`Array.from(document.links).find(link => link.textContent === ${JSON.stringify(label)}).click()`);
    }, [officeApp, name]);
    await expect.poll(() => app.evaluate(() => globalThis.desktopSmokeNavigations)).toContainEqual([event, target, true]);
    assert.deepEqual(await visible(app), [officeApp]);
  }
  // Web pages off the host go to the system browser (shell.openExternal, recorded here instead), at most one a second; an
  // address with credentials or of another scheme opens nowhere.
  assert.equal(await app.evaluate(({ shell }) => {
    globalThis.desktopSmokeExternal = [];
    const record = async url => { globalThis.desktopSmokeExternal.push(url); };
    shell.openExternal = record;
    return shell.openExternal === record;
  }), true);
  const handedOut = () => app.evaluate(() => globalThis.desktopSmokeExternal);
  const popupResults = await app.evaluate(({ webContents }, [source, ...targets]) => {
    const contents = webContents.getAllWebContents().find(item => item.getURL() === source);
    return contents.executeJavaScript(`${JSON.stringify(targets)}.map(url => window.open(url) === null)`);
  }, [officeApp, `${office.origin}/app/details`, `${other}/app/`]);
  assert.deepEqual(popupResults, [true, true]);
  await expect.poll(handedOut).toEqual([`${other}/app/`]);
  assert.equal(office.pages.some(request => request.url === '/outside'), false);
  assert.equal(office.pages.some(request => request.url === '/app/redirect'), true);

  const windowsBefore = (await windowState(app)).length;
  const openLinks = targets => app.evaluate(({ webContents }, [source, targets]) => {
    const contents = webContents.getAllWebContents().find(item => item.getURL() === source);
    return contents.executeJavaScript(`${JSON.stringify(targets)}.map(url => {
      const link = Object.assign(document.createElement('a'), { href: url, target: '_blank', rel: 'noreferrer noopener' });
      document.body.append(link);
      link.click();
      link.remove();
      return window.open(url) === null;
    })`, true);
  }, [officeApp, targets]);
  await delay(1_100);
  assert.deepEqual(await openLinks(['https://user@example.com/a', 'https://user:pw@example.com/a', 'mailto:a@example.com', 'file:///etc/passwd',
    `${office.origin}/api/sessions`]), Array(5).fill(true));
  await delay(300);
  assert.deepEqual(await handedOut(), [`${other}/app/`]);
  // The first of a burst alone (the link's or window.open's), then the next once the second is over.
  assert.deepEqual(await openLinks(['https://github.com/login/device', 'https://github.com/login/device', 'https://github.com/login/device']), Array(3).fill(true));
  await expect.poll(handedOut).toEqual([`${other}/app/`, 'https://github.com/login/device']);
  await delay(1_100);
  assert.deepEqual(await openLinks(['http://example.com/docs?x=1#a']), [true]);
  await expect.poll(handedOut).toEqual([`${other}/app/`, 'https://github.com/login/device', 'http://example.com/docs?x=1#a']);
  await delay(1_100);
  await remote.evaluate(address => {
    document.body.append(Object.assign(document.createElement('iframe'), { className: 'smoke-frame', src: address }));
  }, reportAt);
  await expect.poll(() => remote.frames().some(each => each.url() === reportAt)).toBe(true);
  await remote.frames().find(each => each.url() === reportAt).evaluate(() => document.querySelector('a').click());
  await expect.poll(async () => (await handedOut()).at(-1)).toBe('https://example.com/from-tab');
  await remote.evaluate(() => { for (const frame of document.querySelectorAll('.smoke-frame')) frame.remove(); });
  assert.equal((await windowState(app)).length, windowsBefore);
  assert.deepEqual(await visible(app), [officeApp]);

  // Only the host page's own origin may use the clipboard; every other permission stays refused.
  await app.evaluate(({ BaseWindow, webContents }, url) => {
    const contents = webContents.getAllWebContents().find(item => item.getURL() === url);
    BaseWindow.getAllWindows().find(window => window.contentView.children.some(view => view.webContents === contents)).focus();
    contents.focus();
  }, officeApp);
  await app.evaluate(({ clipboard }) => clipboard.writeText('from the Mac'));
  assert.equal(await remote.evaluate(() => navigator.clipboard.readText()), 'from the Mac');
  await remote.evaluate(() => navigator.clipboard.writeText('from the host page'));
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), 'from the host page');
  assert.deepEqual(await remote.evaluate(() => Promise.all(['clipboard-read', 'clipboard-write', 'geolocation', 'notifications', 'camera']
    .map(name => navigator.permissions.query({ name }).then(status => `${name}=${status.state}`)))),
  ['clipboard-read=granted', 'clipboard-write=granted', 'geolocation=denied', 'notifications=denied', 'camera=denied']);
  assert.equal(await remote.evaluate(() => Notification.requestPermission()), 'denied');

  // openPreview: one window for each address, loaded anew when it is opened again; its title is the page's, or its folder's
  // name. A window just told to close can still be listed with its page gone.
  const previewWindows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .filter(window => !window.isDestroyed() && window.webContents && !window.webContents.isDestroyed()).map(window => [window.webContents.getURL(), window.getTitle()]).sort());
  const untitledAt = `${previewOrigin}/files/acme/untitled/`;
  const readsOf = path => previewReads.filter(read => read === path).length;
  const before = readsOf('/files/acme/report/');
  await openLinks([reportAt]); // the link's and window.open's: the same window
  await openLinks([untitledAt]);
  await expect.poll(previewWindows, { timeout: 20_000 }).toEqual([[reportAt, '远端页面'], [untitledAt, 'untitled']]);
  const loaded = readsOf('/files/acme/untitled/');
  await openLinks([untitledAt]);
  await expect.poll(() => readsOf('/files/acme/untitled/')).toBeGreaterThan(loaded);
  assert.ok(readsOf('/files/acme/report/') > before);
  const again = readsOf('/files/acme/report/');
  await openLinks([reportAt]);
  await expect.poll(() => readsOf('/files/acme/report/')).toBeGreaterThan(again);
  await delay(500);
  assert.deepEqual(await previewWindows(), [[reportAt, '远端页面'], [untitledAt, 'untitled']]);
  // A preview page has no bridge of the app, and neither it nor a frame of the host page leaves the host by itself or by a redirect.
  assert.deepEqual(await inWindow(app, reportAt, '[typeof window.polyforgeClient, typeof window.workstation]'), { value: ['undefined', 'undefined'] });
  const { sandbox: previewSandbox, webviewTag: previewWebview } = (await windowState(app)).find(window => window.url === reportAt).prefs;
  assert.deepEqual([previewSandbox, previewWebview], [true, false]);
  await inWindow(app, reportAt, `location.href = ${JSON.stringify(`${elsewhere}/navigated`)}`);
  await delay(500);
  await inWindow(app, reportAt, `location.href = '/files/acme/away/'`);
  await expect.poll(() => readsOf('/files/acme/away/')).toBe(1);
  await remote.evaluate(address => {
    document.body.append(Object.assign(document.createElement('iframe'), { className: 'smoke-frame', src: address }));
  }, `${previewOrigin}/files/acme/away/`);
  await expect.poll(() => readsOf('/files/acme/away/')).toBe(2);
  await delay(500);
  await remote.evaluate(() => { for (const frame of document.querySelectorAll('.smoke-frame')) frame.remove(); });
  assert.deepEqual(elsewhereReads, [], 'a preview page or a frame of the host page went off the host');
  assert.deepEqual(await previewWindows(), [[reportAt, '远端页面'], [untitledAt, 'untitled']]);
  // An address with a fragment is loaded anew too, and shows that place.
  const tallAt = `${previewOrigin}/files/acme/tall/#b`;
  const inTall = script => app.evaluate(({ BrowserWindow }, text) => BrowserWindow.getAllWindows()
    .find(window => window.webContents.getURL().includes('/files/acme/tall/'))?.webContents.executeJavaScript(text), script);
  await openLinks([tallAt]);
  await expect.poll(() => inTall('scrollY'), { timeout: 20_000 }).toBeGreaterThan(3_000);
  for (const elsewhere of ['scrollTo(0, 0)', 'location.hash = "top"; scrollTo(0, 0)']) {
    await inTall(elsewhere);
    const tall = readsOf('/files/acme/tall/');
    await openLinks([tallAt]);
    await expect.poll(async () => [readsOf('/files/acme/tall/') > tall, await inTall('scrollY > 3000 && location.hash')], { timeout: 20_000 }).toEqual([true, '#b']);
    assert.deepEqual((await previewWindows()).filter(([url]) => url.includes('/tall/')), [[tallAt, '远端页面']]);
  }
  assert.equal((await previewWindows()).length, 3);
  await app.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.close(); });
  await expect.poll(previewWindows).toEqual([]);
  await openLinks([untitledAt]);
  await expect.poll(previewWindows, { timeout: 20_000 }).toEqual([[untitledAt, 'untitled']]);
  await app.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.close(); });
  await expect.poll(previewWindows).toEqual([]);

  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'dark'; });
  await menu(app, 'connection-settings');
  await expect.poll(() => visible(app)).toEqual([launcher.url()]);
  await expect.poll(launcherCanvas).toBe(canvas.dark);
  // The launcher has no canvas of its own: the window takes the scheme's colour, not the hidden 雾青 page's.
  await expect.poll(backgrounds).toEqual(['#1e1e20']);
  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'system'; });
  assert.equal((await windowState(app)).length, 3);
  await expect(launcher.getByRole('button', { name: '办公室', exact: true })).toBeVisible();
  await expect(launcher.getByText(spare.origin)).toBeVisible();
  const beforeRow = office.pages.length;
  await launcher.getByRole('button', { name: '办公室', exact: true }).click();
  await expect.poll(() => visible(app)).toEqual([officeApp]);
  assert.equal(office.pages.length, beforeRow);
  await expect.poll(backgrounds).toEqual(['#ecf3f0']);
  await remote.evaluate(() => window.polyforgeClient.setThemeSource('dark'));
  await expect.poll(themeSource).toBe('dark');
  await quit(app);
  const themeCache = join(userData, 'theme-source');
  assert.equal(await readFile(themeCache, 'utf8'), 'dark');

  // The next start goes straight back to the last host, no launcher on screen.
  spare.server.close();
  spare.server.closeAllConnections();
  const officePosts = office.posts.length;
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect.poll(() => visible(app), { timeout: 15_000 }).toEqual([officeApp]);
  const restored = page(app, officeApp);
  await expect(restored.getByText('已登录')).toBeVisible();
  assert.deepEqual(office.posts.slice(officePosts), [{ origin: office.origin, site: 'same-origin', cookie: false }]);
  await expect.poll(async () => (await client(restored, 'refresh()')).map(row => [row.name, row.status]))
    .toEqual([['办公室', 'online'], ['临时', 'offline']]);
  assert.deepEqual(await client(restored, `open(${JSON.stringify(spareAdded.id)})`),
    { ok: false, code: 'unreachable', message: '临时 当前离线。' });
  assert.deepEqual(await visible(app), [officeApp]);
  await menu(app, 'connection-settings');
  await expect.poll(() => visible(app)).toEqual([launcher.url()]);
  assert.deepEqual(await windowKinds(app), [1, []]);
  await expect(launcher.locator('#hosts .badge.offline')).toHaveText('离线');
  await launcher.getByRole('button', { name: '临时', exact: true }).click();
  await expect(launcher.getByRole('status')).toHaveText('临时 当前离线。');
  await launcher.getByRole('button', { name: '办公室', exact: true }).click();
  await expect.poll(() => visible(app)).toEqual([officeApp]);
  // Closing the window while a host shows quits the app; the remote host is only disconnected and hears nothing more.
  const officeSeen = [office.posts.length, office.pages.length];
  const closedExit = once(app.process(), 'exit');
  await app.evaluate(({ BaseWindow }, url) => {
    setTimeout(() => BaseWindow.getAllWindows()
      .find(window => window.contentView.children.some(view => view.webContents?.getURL() === url)).close(), 10);
  }, officeApp);
  assert.deepEqual(await Promise.race([closedExit, delay(5000, [-1, 'timeout'], { ref: false })]), [0, null]);
  assert.deepEqual([office.posts.length, office.pages.length], officeSeen);

  // The last host is offline at the next start. The last chosen theme colours the first window before any page has loaded;
  // a damaged cache starts with the system theme.
  office.server.close();
  office.server.closeAllConnections();
  const firstWindow = () => app.evaluate(({ BaseWindow, nativeTheme }) => ({ themeSource: nativeTheme.themeSource,
    dark: nativeTheme.shouldUseDarkColors, backgrounds: BaseWindow.getAllWindows().map(window => window.getBackgroundColor().toLowerCase()) }));
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  assert.deepEqual(await firstWindow(), { themeSource: 'dark', dark: true, backgrounds: ['#1e1e20'] });
  await expect(launcher.locator(`#host-hint-${officeId}`)).toHaveText(`连不上主机；请检查网络，并在防火墙放行 ${officePort} 与 ${officePort + 1}（预览端口）。`, { timeout: 15_000 });
  await expect.poll(() => visible(app)).toEqual([launcher.url()]);
  await quit(app);
  await writeFile(themeCache, 'blue');
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  const fallback = await firstWindow();
  assert.deepEqual(fallback, { themeSource: 'system', dark: fallback.dark, backgrounds: [fallback.dark ? '#1e1e20' : '#f7f7f8'] });
  await expect(launcher.locator(`#host-hint-${officeId}`)).toHaveText(`连不上主机；请检查网络，并在防火墙放行 ${officePort} 与 ${officePort + 1}（预览端口）。`, { timeout: 15_000 });
  await quit(app);
  // An app of its own whose system proxy (http(s)_proxy, loopback included) records what it carries.
  const proxied = [];
  const tunnels = new Set();
  const proxy = createHttpServer((req, res) => {
    const target = new URL(req.url);
    proxied.push(target.host);
    const upstream = httpRequest({ host: target.hostname, port: target.port, method: req.method, path: `${target.pathname}${target.search}`,
      headers: req.headers }, answer => { res.writeHead(answer.statusCode, answer.headers); answer.pipe(res); });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  proxy.on('connect', (req, socket, head) => {
    proxied.push(req.url);
    const [host, port] = req.url.split(':');
    const upstream = netConnect(Number(port), host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    for (const end of [socket, upstream]) {
      tunnels.add(end);
      end.on('error', () => { socket.destroy(); upstream.destroy(); });
      end.on('close', () => tunnels.delete(end));
    }
  });
  proxy.listen(0, '127.0.0.1');
  servers.push(proxy);
  await once(proxy, 'listening');
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const chain = `${await readFile(own('leaf.pem'), 'utf8')}${await readFile(own('int.pem'), 'utf8')}`;
  const ownKey = await readFile(own('leaf.key'));
  const plain = await fakeHost('直连测试', 'plain-key');
  const vault = await fakeHost('保险库', 'vault-key', { tls: true, certificate: chain, key: ownKey });
  const { DESKTOP_SESSION: _session, XDG_CURRENT_DESKTOP: _desktop, ...plainEnv } = launchOptions.env;
  const netData = join(scratch, 'userdata-net');
  app = await electron.launch({
    ...launchOptions,
    args: launchOptions.args.map(arg => arg.startsWith('--user-data-dir=') ? `--user-data-dir=${netData}` : arg),
    env: { ...plainEnv, http_proxy: proxyUrl, https_proxy: proxyUrl, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, no_proxy: '<-loopback>', NO_PROXY: '<-loopback>' },
  });
  launcher = await app.firstWindow();
  await expect((await openManualForm(launcher)).getByLabel('主机地址', { exact: true })).toBeVisible();
  const plainApp = `${plain.origin}/app/`;
  const plainOpening = app.waitForEvent('window');
  await addFromLauncher(launcher, '直连测试', plain.origin, plain.key);
  const plainPage = await plainOpening;
  await expect(plainPage.getByText('已登录')).toBeVisible();
  await expect.poll(() => visible(app)).toEqual([plainApp]);
  // Only this host's requests are counted: Chromium's own background ones go through the same proxy (on Linux the spell
  // checker downloads its dictionary from gvt1.com).
  const plainProxied = () => proxied.filter(target => target === `127.0.0.1:${plain.port}`).length;
  assert.ok(plainProxied() > 0, proxied.join(' '));
  const [plainRow] = await client(plainPage, 'list()');
  assert.deepEqual([plainRow.name, plainRow.proxy], ['直连测试', 'system']);
  const pageFetch = target => target.evaluate(() => fetch('/api/web-auth', { cache: 'no-store' }).then(response => response.status, error => String(error)));
  // Applied at once, both ways.
  assert.deepEqual(await client(plainPage, `update(${JSON.stringify(plainRow.id)}, { proxy: 'direct' })`), { ok: true });
  assert.equal((await client(plainPage, 'list()'))[0].proxy, 'direct');
  assert.deepEqual(JSON.parse(await readFile(join(netData, 'remote-workstations.json'), 'utf8')).workstations.map(row => row.proxy), ['direct']);
  const [logged, through] = [proxied.length, plainProxied()];
  assert.equal(await pageFetch(plainPage), 200);
  assert.equal(await client(plainPage, `test(${JSON.stringify({ origin: plain.origin, id: plainRow.id })})`).then(result => result.ok), true);
  assert.equal(plainProxied(), through, proxied.slice(logged).join(' '));
  assert.deepEqual(await client(plainPage, `update(${JSON.stringify(plainRow.id)}, { proxy: 'system' })`), { ok: true });
  const direct = plainProxied();
  assert.equal(await pageFetch(plainPage), 200);
  assert.ok(plainProxied() > direct, proxied.join(' '));
  assert.equal((await client(plainPage, `update(${JSON.stringify(plainRow.id)}, { proxy: 'pac' })`)).code, 'invalid');
  // Not trusted by this Mac.
  assert.equal((await client(plainPage, `test(${JSON.stringify({ origin: vault.origin, key: vault.key })})`)).code, 'tls');
  await quit(app);
  for (const end of tunnels) end.destroy();
  console.log('PASS: SSH login bridge (pure-JS ssh2 in the bundle, app key and known_hosts files, host key confirmation, a closed session refused, hidden window refused), Electron launcher host list, checked adds (HTTP and trusted HTTPS, TLS, offline, redirect, timeout, Host mismatch, rate limit), main-process login past the Origin check, private key files, per-host system proxy or direct, an untrusted HTTPS host refused, window switch and reuse, per-window theme, removal with partition cleanup, automatic sign-in again, navigation limits, web pages off the host in the system browser at most one a second, a static page in a window of its own, one for each address and named by its title or folder, host page clipboard granted and other permissions refused, 「连接设置」, start into the last host, offline at start, system title bar and the first-paint theme cache');
} catch (error) {
  await evidence.fail(error);
  throw error;
} finally {
  await app?.close();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
}
