// carries: v0.3.0/client/src/main/**, v0.3.0/client/src/preload/**, v0.3.0/client/src/launcher/**, v0.3.0/client/src/shared/{client-app-bridge,workstation-install,workstation-copy}.ts, v0.3.0/client/electron.vite.config.ts, v0.3.0/client/package.json
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:https';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect } from '@playwright/test';
import ssh2 from 'ssh2';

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
const tlsKey = await readFile(key);
const tlsCert = await readFile(cert);
async function serve(listener, { tls = true, certificate = tlsCert, port = 0 } = {}) {
  const server = (tls ? createServer({ key: tlsKey, cert: certificate }, listener) : createHttpServer(listener)).listen(port, '127.0.0.1');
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
// workstation/service/auth.ts sameOrigin, as is.
function sameOrigin(req, origin) {
  const origins = req.headersDistinct.origin;
  if (origins && (origins.length !== 1 || origins[0] !== origin)) return false;
  const site = req.headers['sec-fetch-site'];
  if (site === undefined) return true;
  const read = req.method === 'GET' || req.method === 'HEAD';
  return read ? site === 'same-origin' || site === 'none' : site === 'same-origin' && !!origins;
}

/**
 * A Polyforge host by the rules of workstation/service (station.ts, auth.ts): Host check before anything, /app/ before
 * the origin check, then /api/web-auth (GET open, POST { password } → pi_web_session for 12 h, an old token revoked,
 * 401, 429 after 8 failures a minute) and /api/whoami for a login check. `body` renders /app/ pages.
 */
async function fakeHost(label, hostKey, { tls = false, hostName = '127.0.0.1', body, port } = {}) {
  const host = { label, key: hostKey, tokens: new Set(), posts: [], pages: [], failures: 0, resetAt: 0, version: 1 };
  const listener = async (req, res) => {
    if (req.headers.host !== host.authority) return json(res, 403, { error: '请求的 Host 地址不属于此主机。' });
    const url = new URL(req.url, host.origin);
    const token = /(?:^|;\s*)pi_web_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const authenticated = !!token && host.tokens.has(token);
    if (url.pathname === '/app' || url.pathname.startsWith('/app/')) {
      host.pages.push({ url: req.url, authenticated });
      if (body) return body(req, res, { authenticated, host });
      return html(res, `<h1>${label} v${host.version}</h1><p>${authenticated ? '已登录' : '未登录'}</p>`);
    }
    if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'Not found.' });
    if (!sameOrigin(req, host.origin)) return json(res, 403, { error: '请求来源不被允许。' });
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
  const { server, origin } = await serve((req, res) => { void listener(req, res).catch(() => res.destroy()); }, { tls, port });
  host.server = server;
  host.origin = origin;
  host.port = server.address().port;
  host.authority = `${hostName}:${host.port}`;
  return host;
}

const launcherApi = ['addWorkstation', 'cancel', 'dark', 'localAvailability', 'onStatus', 'onTheme', 'onWorkstations', 'openWorkstation',
  'startLocal', 'workstations'];
const addressKey = 'polyforge.workstation.address';
const partition = origin => `workstation-${createHash('sha256').update(origin).digest('hex')}`;
const field = (launcher, label) => launcher.getByLabel(label, { exact: true });
async function addFromLauncher(launcher, name, origin, hostKey) {
  if (!await launcher.locator('#add').evaluate(details => details.open)) await launcher.getByText('连接已有主机').click();
  await field(launcher, '主机名称').fill(name);
  await field(launcher, '主机地址').fill(origin);
  await field(launcher, '密钥').fill(hostKey);
  await launcher.getByRole('button', { name: '保存并连接' }).click();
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
const visible = async app => (await windowState(app)).filter(window => window.visible).map(window => window.url);
const page = (app, url) => app.windows().find(window => window.url() === url);
/** Calls the page bridge in the window showing `url`, shown or hidden, from the main process. */
async function inWindow(app, url, script) {
  return app.evaluate(async ({ BrowserWindow }, [target, code]) => {
    const contents = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === target).webContents;
    try { return { value: await contents.executeJavaScript(code) }; }
    catch (error) { return { error: String(error?.message ?? error) }; }
  }, [url, script]);
}
const cookies = (app, origin) => app.evaluate(async ({ session }, [name, url]) =>
  (await session.fromPartition(name).cookies.get({ url })).map(cookie => [cookie.name, cookie.secure, cookie.sameSite]), [partition(origin), origin]);
/**
 * An ssh2 server on 127.0.0.1 for the SSH install bridge: it takes `publicKey` only and answers any command with a
 * fixed host report (root, Debian, Docker, no Polyforge host). Its Ed25519 host key is a well-formed one: ssh2's keygen
 * now and then drops a leading zero byte.
 */
async function sshServer(publicKey) {
  let hostKey;
  do {
    const text = ssh2.utils.generateKeyPairSync('ed25519').private;
    const parsed = ssh2.utils.parseKey(text);
    if (!(parsed instanceof Error) && parsed.getPublicSSH().length === 51) hostKey = { text, blob: parsed.getPublicSSH() };
  } while (!hostKey);
  const allowed = ssh2.utils.parseKey(publicKey);
  const report = ['uid\t0', 'uname\tLinux x86_64', `os\t${Buffer.from('PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\n').toString('base64')}`,
    'cpus\t2', 'memory\t4096000', 'docker\t/usr/bin/docker', 'info\tlinux|x86_64|29.1.0|/var/lib/docker|[]|2', 'compose\t2.40.3']
    .map(line => `@pf\t${line}\n`).join('');
  const commands = [];
  const server = new ssh2.Server({ hostKeys: [hostKey.text] }, client => {
    client.on('error', () => {});
    client.on('authentication', ctx => {
      if (ctx.method !== 'publickey' || !ctx.key.data.equals(allowed.getPublicSSH())) return ctx.reject(['publickey']);
      if (!ctx.signature) return ctx.accept();
      return allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) ? ctx.accept() : ctx.reject(['publickey']);
    });
    client.on('ready', () => client.on('session', accept => accept().on('exec', (acceptExec, _reject, info) => {
      const stream = acceptExec();
      commands.push(info.command);
      const script = Buffer.from(/^sh -c 'eval "\$\(printf %s ([A-Za-z0-9+/=]+) \| base64 -d\)"'$/.exec(info.command)?.[1] ?? '', 'base64').toString();
      if (script.includes('PF_STATION_ORIGIN')) stream.write(report);
      stream.exit(script.includes('PF_STATION_ORIGIN') ? 0 : 1);
      stream.end();
    })));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port, commands,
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
  const labApp = `${lab.origin}/app/`;
  const spareApp = `${spare.origin}/app/`;

  app = await electron.launch(launchOptions);
  let launcher = await app.firstWindow();
  await expect(launcher.getByRole('heading', { name: '连接主机' })).toBeVisible();
  assert.match(launcher.url(), appDir ? /^file:.*\/out\/renderer\/index\.html$/ : /^file:.*\/app\.asar\/out\/renderer\/index\.html$/);
  // Off macOS the app keeps package.json's name and there is no app menu; userData is the profile given.
  assert.deepEqual(await app.evaluate(({ app: main, Menu }) => [main.name, main.getPath('userData'),
    Menu.getApplicationMenu().items.map(item => item.label)]), ['polyforge-client', userData, ['编辑', '主机']]);
  // The launcher's footer names this build; the launcher has no bridge to the host pages' API.
  assert.deepEqual(await launcher.evaluate(() => ({ node: typeof window.require, api: Object.keys(window.polyforgeLauncher).sort(),
    client: typeof window.polyforgeClient, footer: document.querySelector('footer').textContent })),
  { node: 'undefined', api: launcherApi, client: 'undefined',
    footer: `Polyforge v${JSON.parse(await readFile(resolve('package.json'), 'utf8')).version}` });
  // Linux has no local host: an empty list, the 「连接已有主机」 form open.
  await expect(launcher.getByText('还没有保存的远程主机。')).toBeVisible();
  await expect(launcher.getByRole('button', { name: '本机', exact: true })).toHaveCount(0);
  await expect(field(launcher, '主机地址')).toBeVisible();
  assert.deepEqual(await launcher.evaluate(() => window.polyforgeLauncher.workstations()), []);
  // The previous release's saved address is not read, and not migrated.
  await launcher.evaluate(([name, value]) => localStorage.setItem(name, value), [addressKey, office.origin]);
  await quit(app);
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect(field(launcher, '主机地址')).toHaveValue('');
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
  // What the host answers, mapped for the page; none of these saves anything or opens a window.
  for (const [origin, code, message] of [
    [invalidTls, 'tls', '无法验证 坏证书 的 HTTPS 证书，请先在这台 Mac 的系统中信任它的证书。'],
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

  // 「连接已有主机」 with a wrong key: the key is refused, nothing is saved.
  await addFromLauncher(launcher, '办公室', office.origin, 'wrong key');
  await expect(launcher.getByRole('status')).toHaveText('办公室 拒绝了密钥，请更新密钥。');
  await expect(field(launcher, '密钥')).toBeFocused();
  await assert.rejects(stat(join(userData, 'remote-workstations.json')), { code: 'ENOENT' });
  // §3.1: the main process's net.request carries the host's Origin and counts as same-origin, so the host's origin
  // check (auth.ts sameOrigin) passes over plain HTTP, and over HTTPS below.
  assert.deepEqual(office.posts, [{ origin: office.origin, site: 'same-origin', cookie: false }]);

  const opening = app.waitForEvent('window');
  await field(launcher, '密钥').fill(office.key);
  await launcher.getByRole('button', { name: '保存并连接' }).click();
  const remote = await opening;
  await expect(remote.getByRole('heading', { name: '办公室 v1' })).toBeVisible({ timeout: 15_000 });
  await expect(remote.getByText('已登录')).toBeVisible();
  await expect.poll(() => visible(app)).toEqual([officeApp]);
  assert.deepEqual(office.pages.map(request => request.authenticated), [true]);
  assert.deepEqual(office.posts.at(-1), { origin: office.origin, site: 'same-origin', cookie: false });
  await expect(field(launcher, '密钥')).toHaveValue('');
  // userData: the list (0600) without the key, the key in its own 0600 file (format byte 0) in a 0700 directory.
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
  assert.deepEqual(await launcher.evaluate(() => Object.entries(localStorage)), [[addressKey, office.origin]]);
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
  // Off macOS the host window keeps the system title bar: the bridge has no windowChrome, and no window title shows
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
  // The page bridge: the theme hook, the hosts and the SSH install; client updates live in the app menu.
  assert.deepEqual(await remote.evaluate(() => Object.keys(window.polyforgeClient)), ['setThemeSource', 'workstations', 'remoteInstall']);
  assert.deepEqual(await remote.evaluate(() => Object.keys(window.polyforgeClient.remoteInstall).sort()), ['cancel', 'close', 'connect',
    'connectExisting', 'hosts', 'identity', 'install', 'installDocker', 'onEvent', 'precheck', 'startExisting', 'targets', 'updateResources']);
  assert.deepEqual(await remote.evaluate(() => Object.keys(window.polyforgeClient.workstations).sort()), ['add', 'generateKey',
    'installerSource', 'list', 'onChange', 'open', 'refresh', 'remove', 'signInAgain', 'test', 'update']);
  await remote.evaluate(() => window.polyforgeClient.setThemeSource('system'));
  await expect.poll(themeSource).toBe('system');

  const client = (target, call) => target.evaluate(`window.polyforgeClient.workstations.${call}`);
  const officeRow = { id: officeId, local: false, name: '办公室', origin: office.origin, status: 'online' };
  assert.deepEqual(await client(remote, 'list()'), [{ ...officeRow, current: true }]);
  assert.match(await client(remote, 'generateKey()'), /^[A-Za-z0-9_-]{43}$/);
  // This app has no own host image (Linux): no installer source, so the page hides 「新建 Docker 主机」.
  assert.equal(await client(remote, 'installerSource()'), null);
  // The SSH install runs ssh2 in the bundled main process, pure JavaScript: no .node file in the build, and both
  // optional native requires still sit in their try blocks. index.js leaves ssh2 to a chunk loaded on first use.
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
  // The app key is made on first use in userData/ssh (0700; its files 0600), then the app logs in to an SSH server:
  // its unknown key first, the confirmed one next (remembered in the app's known_hosts), then one read-only command.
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
    assert.deepEqual(await remoteInstall(`hosts(${JSON.stringify(connected.session)})`), {
      ok: true, facts: { system: 'Debian GNU/Linux 12 (bookworm)', cpus: 2, memoryMiB: 4000, docker: '29.1.0', compose: '2.40.3' }, hosts: [],
    });
    assert.match(sshd.commands.at(-1), /^sh -c 'eval "\$\(printf %s [A-Za-z0-9+/=]+ \| base64 -d\)"'$/);
    await remoteInstall(`close(${JSON.stringify(connected.session)})`);
    assert.equal((await remoteInstall(`hosts(${JSON.stringify(connected.session)})`)).code, 'not-found');
  } finally { sshd.close(); }
  // test() saves nothing; with an id and no key it uses the saved key. Over trusted HTTPS the Secure cookie lands too.
  const test = input => client(remote, `test(${JSON.stringify(input)})`);
  assert.deepEqual(await test({ origin: lab.origin, key: 'wrong' }), { ok: false, code: 'key-rejected', message: '127.0.0.1:' + lab.port + ' 拒绝了密钥，请更新密钥。', field: 'key' });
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

  // A second host from the page: its window shows, the first hides and stays.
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
  // The first change with both rows comes while the first host is still the one shown.
  assert.deepEqual((await changes).map(row => [row.name, row.current]), [['办公室', true], ['实验室', false]]);
  assert.deepEqual((await client(labPage, 'list()')).map(row => [row.name, row.current, row.status]), [['办公室', false, 'online'], ['实验室', true, 'online']]);
  // Each origin's partition holds its own login only: cookies ignore the port, the partitions do not.
  const tokens = origin => app.evaluate(async ({ session }, name) => (await session.fromPartition(name).cookies.get({})).map(cookie => cookie.value),
    partition(origin));
  const [officeTokens, labTokens] = [await tokens(office.origin), await tokens(lab.origin)];
  assert.equal(officeTokens.length, 1);
  assert.equal(labTokens.length, 1);
  assert.ok(office.tokens.has(officeTokens[0]) && lab.tokens.has(labTokens[0]) && !lab.tokens.has(officeTokens[0]));
  // A hidden window may read but not switch, add, change or remove.
  assert.match((await inWindow(app, officeApp, `window.polyforgeClient.workstations.open(${JSON.stringify(labId)})`)).error, /此页面无权管理主机/);
  assert.equal((await inWindow(app, officeApp, 'window.polyforgeClient.workstations.list().then(rows => rows.length)')).value, 2);
  // The same for the SSH install: a hidden window may read the app's public key and the targets, never log in.
  assert.match((await inWindow(app, officeApp, `window.polyforgeClient.remoteInstall.connect(${JSON.stringify({
    host: '127.0.0.1', port: 22, user: 'root', auth: { method: 'key' } })})`)).error, /此页面无权管理主机/);
  assert.equal((await inWindow(app, officeApp, 'window.polyforgeClient.remoteInstall.identity().then(key => key.publicKey)')).value, identity.publicKey);
  // A hidden page's theme is kept for its window and leaves the app's theme alone until it shows.
  await labPage.evaluate(() => window.polyforgeClient.setThemeSource('dark'));
  await expect.poll(themeSource).toBe('dark');
  await inWindow(app, officeApp, `window.polyforgeClient.setThemeSource('light')`);
  await delay(200);
  assert.equal(await themeSource(), 'dark');

  // Back to the first host: the cached window, no reload, its own theme.
  const officePages = office.pages.length;
  assert.deepEqual(await client(labPage, `open(${JSON.stringify(officeId)})`), { ok: true });
  await expect.poll(() => visible(app)).toEqual([officeApp]);
  assert.equal(office.pages.length, officePages);
  await expect.poll(themeSource).toBe('light');
  await expect(remote.getByText('已登录')).toBeVisible();
  assert.deepEqual(await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('update-local-workstation').enabled), false);
  assert.deepEqual(await client(remote, `open('local')`), { ok: false, code: 'not-found', message: '找不到这个主机，它可能已被移除。' });

  // A third host, then removing the second: its window goes, its key and partition data are cleared.
  const spareAdded = await client(remote, `add(${JSON.stringify({ name: '临时', origin: spare.origin, key: spare.key })})`);
  assert.equal(spareAdded.ok, true);
  await expect.poll(() => visible(app)).toEqual([spareApp]);
  const sparePage = page(app, spareApp);
  assert.deepEqual(await client(sparePage, `remove(${JSON.stringify(spareAdded.id)})`), { ok: false, code: 'busy', message: '请先切换到其他主机，再移除它。' });
  assert.deepEqual(await client(sparePage, `remove(${JSON.stringify(labId)})`), { ok: true });
  await expect.poll(async () => (await windowState(app)).map(window => window.url).sort()).toEqual([launcher.url(), officeApp, spareApp].sort());
  assert.deepEqual(JSON.parse(await readFile(join(userData, 'remote-workstations.json'), 'utf8')).workstations.map(row => row.name), ['办公室', '临时']);
  assert.deepEqual((await readdir(join(userData, 'remote-workstation-keys'))).sort(), [officeId, spareAdded.id].sort());
  await expect.poll(() => cookies(app, lab.origin)).toEqual([]);
  assert.deepEqual(await client(sparePage, `open(${JSON.stringify(officeId)})`), { ok: true });
  await expect.poll(() => visible(app)).toEqual([officeApp]);

  // 12 hours later the login expires: the page asks the main process to sign in again with the saved key, no prompt.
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
  await app.evaluate(({ BrowserWindow }, url) => {
    const contents = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === url).webContents;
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
    await app.evaluate(({ BrowserWindow }, [url, label]) => {
      const contents = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === url).webContents;
      void contents.executeJavaScript(`Array.from(document.links).find(link => link.textContent === ${JSON.stringify(label)}).click()`);
    }, [officeApp, name]);
    await expect.poll(() => app.evaluate(() => globalThis.desktopSmokeNavigations)).toContainEqual([event, target, true]);
    assert.deepEqual(await visible(app), [officeApp]);
  }
  const popupResults = await app.evaluate(({ BrowserWindow }, [source, ...targets]) => {
    const contents = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === source).webContents;
    return contents.executeJavaScript(`${JSON.stringify(targets)}.map(url => window.open(url) === null)`);
  }, [officeApp, `${office.origin}/app/details`, `${other}/app/`]);
  assert.deepEqual(popupResults, [true, true]);
  assert.equal(office.pages.some(request => request.url === '/outside'), false);
  assert.equal(office.pages.some(request => request.url === '/app/redirect'), true);

  // 「连接设置」 shows the host list over hidden windows; a theme chosen meanwhile shows on the launcher; a row reopens
  // the cached window.
  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'dark'; });
  await menu(app, 'connection-settings');
  await expect.poll(() => visible(app)).toEqual([launcher.url()]);
  await expect.poll(launcherCanvas).toBe(canvas.dark);
  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'system'; });
  assert.equal((await windowState(app)).length, 3);
  await expect(launcher.getByRole('button', { name: '办公室', exact: true })).toBeVisible();
  await expect(launcher.getByText(spare.origin)).toBeVisible();
  const beforeRow = office.pages.length;
  await launcher.getByRole('button', { name: '办公室', exact: true }).click();
  await expect.poll(() => visible(app)).toEqual([officeApp]);
  assert.equal(office.pages.length, beforeRow);
  await remote.evaluate(() => window.polyforgeClient.setThemeSource('dark'));
  await expect.poll(themeSource).toBe('dark');
  await quit(app);
  const themeCache = join(userData, 'theme-source');
  assert.equal(await readFile(themeCache, 'utf8'), 'dark');

  // The next start goes straight back to the last host: a new login with the saved key, no launcher on screen.
  spare.server.close();
  spare.server.closeAllConnections();
  const officePosts = office.posts.length;
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  await expect.poll(() => visible(app), { timeout: 15_000 }).toEqual([officeApp]);
  const restored = page(app, officeApp);
  await expect(restored.getByText('已登录')).toBeVisible();
  assert.deepEqual(office.posts.slice(officePosts), [{ origin: office.origin, site: 'same-origin', cookie: false }]);
  // A host that went away shows as offline once probed, and opening it fails in place.
  await expect.poll(async () => (await client(restored, 'refresh()')).map(row => [row.name, row.status]))
    .toEqual([['办公室', 'online'], ['临时', 'offline']]);
  assert.deepEqual(await client(restored, `open(${JSON.stringify(spareAdded.id)})`),
    { ok: false, code: 'unreachable', message: '临时 当前离线。' });
  assert.deepEqual(await visible(app), [officeApp]);
  // Closing the shown window closes every host window and returns to the list.
  await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === url).close(), officeApp);
  await expect.poll(() => visible(app)).toEqual([launcher.url()]);
  assert.equal((await windowState(app)).length, 1);
  await expect(launcher.locator('#hosts .badge.offline')).toHaveText('离线');
  await launcher.getByRole('button', { name: '临时', exact: true }).click();
  await expect(launcher.getByRole('status')).toHaveText('临时 当前离线。');
  await quit(app);

  // The last host is offline at the next start: the launcher stays, with the list and the reason. The last chosen
  // theme colours that first window before any page has loaded; a damaged cache starts with the system theme.
  office.server.close();
  office.server.closeAllConnections();
  const firstWindow = () => app.evaluate(({ BrowserWindow, nativeTheme }) => ({ themeSource: nativeTheme.themeSource,
    dark: nativeTheme.shouldUseDarkColors, backgrounds: BrowserWindow.getAllWindows().map(window => window.getBackgroundColor().toLowerCase()) }));
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  assert.deepEqual(await firstWindow(), { themeSource: 'dark', dark: true, backgrounds: ['#1e1e20'] });
  await expect(launcher.getByRole('status')).toHaveText('办公室 当前离线。', { timeout: 15_000 });
  await expect.poll(() => visible(app)).toEqual([launcher.url()]);
  await quit(app);
  await writeFile(themeCache, 'blue');
  app = await electron.launch(launchOptions);
  launcher = await app.firstWindow();
  const fallback = await firstWindow();
  assert.deepEqual(fallback, { themeSource: 'system', dark: fallback.dark, backgrounds: [fallback.dark ? '#1e1e20' : '#f7f7f8'] });
  await expect(launcher.getByRole('status')).toHaveText('办公室 当前离线。', { timeout: 15_000 });
  await quit(app);
  console.log('PASS: SSH install bridge (pure-JS ssh2 in the bundle, app key and known_hosts files, host key confirmation, a command over SSH, hidden window refused), Electron launcher host list, no address migration, checked adds (HTTP and trusted HTTPS, TLS, offline, redirect, timeout, Host mismatch, rate limit), main-process login past the Origin check, private key files, window switch and reuse, per-window theme, removal with partition cleanup, automatic sign-in again, navigation limits, 「连接设置」, start into the last host, offline at start, system title bar and the first-paint theme cache');
} finally {
  await app?.close();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
}
