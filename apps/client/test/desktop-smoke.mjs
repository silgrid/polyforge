// carries: apps/client/src/main/**, apps/client/src/preload/**, apps/client/src/launcher/**, apps/client/src/shared/{client-app-bridge,workstation-install,workstation-copy}.ts, apps/client/electron.vite.config.ts, apps/client/package.json
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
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
import ssh2 from 'ssh2';

const scratchRoot = resolve(process.env.CLIENT_SESSION_SCRATCH ?? '.cache');
await mkdir(scratchRoot, { recursive: true });
// A failure leaves screenshots and logs in evidence/desktop-smoke/ (smoke-evidence.mjs, README「失败证据」).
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
// An HTTPS host's own internal CA as Caddy makes it (CONN-MAC): a root and an intermediate the system does not trust, the
// server's certificate for 127.0.0.1 under the intermediate; and another root with a server certificate of its own.
const own = name => join(scratch, `own-${name}`);
await writeFile(own('ca.cnf'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
await writeFile(own('leaf.cnf'), 'basicConstraints=critical,CA:FALSE\nsubjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n');
for (const [name, subject, signer, ext] of [['root', 'Smoke Local Authority - Root', '', 'ca'], ['int', 'Smoke Local Authority - Intermediate', 'root', 'ca'],
  ['leaf', '127.0.0.1', 'int', 'leaf'], ['other', 'Smoke Other Authority', '', 'ca'], ['otherleaf', '127.0.0.1', 'other', 'leaf']]) {
  openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', own(`${name}.key`));
  openssl('req', '-new', '-key', own(`${name}.key`), '-subj', `/CN=${subject}`, '-out', own(`${name}.csr`));
  openssl('x509', '-req', '-in', own(`${name}.csr`), '-days', '1', '-extfile', own(`${ext}.cnf`), '-out', own(`${name}.pem`),
    ...(signer ? ['-CA', own(`${signer}.pem`), '-CAkey', own(`${signer}.key`), '-CAcreateserial'] : ['-signkey', own(`${name}.key`)]));
}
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

const launcherApi = ['addWorkstation', 'cancel', 'dark', 'forceQuit', 'localAvailability', 'onQuit', 'onStatus', 'onTheme', 'onWorkstations',
  'openWorkstation', 'startLocal', 'workstations'];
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
  return app.evaluate(({ BaseWindow, nativeTheme }) => ({
    dark: nativeTheme.shouldUseDarkColors,
    windows: BaseWindow.getAllWindows().map(window => [window.getTitle(), window.getBackgroundColor().toLowerCase()]),
  }));
}
/**
 * Every page of the app, shown or not (webContents: a detached view's page counts too). A page is visible when it is
 * the one on screen in a visible window: its top visible view.
 */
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
/** The pages attached to the app's window (a BaseWindow, not a BrowserWindow), bottom to top. */
const stagePages = app => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().filter(window => !window.webContents)
  .flatMap(window => window.contentView.children.map(view => ({ url: view.webContents.getURL(), visible: view.getVisible(), bounds: view.getBounds() }))));
/** The windows: [the app's windows (BaseWindow only), the URLs of the BrowserWindows]. */
const windowKinds = app => app.evaluate(({ BaseWindow, BrowserWindow }) => [BaseWindow.getAllWindows().filter(window => !window.webContents).length,
  BrowserWindow.getAllWindows().map(window => window.webContents.getURL())]);
/** Calls the page bridge in the page at `url`, shown or detached, from the main process. */
async function inWindow(app, url, script) {
  return app.evaluate(async ({ webContents }, [target, code]) => {
    const contents = webContents.getAllWebContents().find(item => item.getURL() === target);
    try { return { value: await contents.executeJavaScript(code) }; }
    catch (error) { return { error: String(error?.message ?? error) }; }
  }, [url, script]);
}
const cookies = (app, origin) => app.evaluate(async ({ session }, [name, url]) =>
  (await session.fromPartition(name).cookies.get({ url })).map(cookie => [cookie.name, cookie.secure, cookie.sameSite]), [partition(origin), origin]);
/**
 * An ssh2 server on 127.0.0.1 for the SSH install bridge: it takes `publicKey` only and answers the host report with a
 * fixed one (root, Debian, Docker, the Polyforge hosts `server.stations` lists: [origin, key] each, running), a station's
 * key read with its key, and the read of a front's internal CA with `server.ca` (PEM); anything else fails. Its Ed25519
 * host key is a well-formed one: ssh2's keygen now and then drops a leading zero byte.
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
  const state = { stations: [], ca: '' };
  /** The 10 fields of the report's line for station `index` (remote-install.ts reportHosts). */
  const stationLine = ([origin], index) => [String(index).repeat(64), `pf-station-${String(index).repeat(24)}`, `/srv/${index}/.pf-station`,
    `sha256:${'1'.repeat(64)}`, 'running', 'healthy', [{ Type: 'bind', Source: `/srv/${index}/station`, Destination: '/var/lib/polyforge/station' },
      { Type: 'bind', Source: `/srv/${index}-ws`, Destination: '/workspace' }], 0, 0, `PF_STATION_ORIGIN=${origin}`].map(item => JSON.stringify(item)).join('\t');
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
      let answer;
      if (script.includes('PF_STATION_ORIGIN')) answer = report + state.stations.map((station, index) => `@pf\thost\t${stationLine(station, index + 1)}\n`).join('');
      else if (script.includes('PF_STATION_PASSWORD')) {
        const station = state.stations.find((_station, index) => script.includes(String(index + 1).repeat(64)));
        if (station) answer = `PF_STATION_PASSWORD=${station[1]}\n`;
      } else if (script.includes('/data/caddy/pki/authorities/local/root.crt') && state.ca) answer = state.ca;
      if (answer) stream.write(answer);
      stream.exit(answer ? 0 : 1);
      stream.end();
    })));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port, commands, state,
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
  // One window, a BaseWindow: the launcher is a page in it, as every host page will be; no BrowserWindow at all.
  assert.deepEqual(await windowKinds(app), [1, []]);
  assert.deepEqual((await stagePages(app)).map(({ url, visible: shown }) => [url, shown]), [[launcher.url(), true]]);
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
    [invalidTls, 'tls', '无法验证 坏证书 的 HTTPS 证书：用「添加远程主机 › 新建 Docker 主机」登录这台服务器，在已有主机里选「直接连接」，会经 SSH 取回证书（不重装）；或在这台 Mac 的系统中信任它的证书。'],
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
  // Off macOS the window keeps the system title bar: the bridge has no windowChrome, and the window title shows neither
  // the page title nor the address. The window background follows the system theme.
  assert.deepEqual(await remote.evaluate(() => [typeof window.polyforgeClient, 'windowChrome' in window.polyforgeClient]), ['object', false]);
  // The 网页 tab (main/index.ts isWebTabFrame): a subframe of the host page loads the host's preview origin — its name on
  // another port — where a dev page reaches none of the app's bridges on the page's window nor its login cookie; the
  // page's own origin and any other address never load in a frame of it.
  const { origin: previewOrigin } = await serve((req, res) => html(res, `<h1>dev ${req.url}</h1>`), { tls: false });
  const devAt = `${previewOrigin}/preview/5173/`;
  const blockedAt = [`${office.origin}/preview/5173/`, `${previewOrigin}/api/sessions`, `${other}/preview/5173/`];
  await remote.evaluate(addresses => {
    for (const address of addresses) {
      const frame = document.createElement('iframe');
      frame.className = 'smoke-frame';
      frame.src = address;
      document.body.append(frame);
    }
  }, [devAt, ...blockedAt]);
  await expect.poll(async () => {
    const frame = remote.frames().find(each => each.url() === devAt);
    return frame ? frame.locator('h1').textContent().catch(() => null) : null;
  }).toBe('dev /preview/5173/');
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
  // The page's theme choice reaches nativeTheme and the window background on every platform; bad values and other
  // windows change nothing. With no windowChrome the bridge has no full-screen members to call.
  const themeSource = () => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource);
  const backgrounds = async () => (await windowChrome(app)).windows.map(([, shown]) => shown);
  assert.deepEqual(await remote.evaluate(() => [typeof window.polyforgeClient.setThemeSource, window.polyforgeClient.windowChrome?.fullScreen,
    typeof window.polyforgeClient.windowChrome?.onFullScreenChange]), ['function', undefined, 'undefined']);
  for (const [value, color] of [['dark', '#1e1e20'], ['light', '#f7f7f8']]) {
    await remote.evaluate(theme => window.polyforgeClient.setThemeSource(theme), value);
    await expect.poll(themeSource).toBe(value);
    await expect.poll(async () => (await windowChrome(app)).windows.map(([, shown]) => shown)).toEqual([color]);
  }
  // 雾青 goes as light with its canvas, the window's background while its page shows; a canvas that is no #rrggbb goes
  // as none, and so does none: the scheme's colour again.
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
  // The page bridge: the theme hook, the hosts, the SSH install, the menu's host update, 设置, the app's newer release
  // (polyforge#313: the rail's mark reads it; installing stays the app menu's 「检查更新…」), the update channel and the
  // data migration.
  assert.deepEqual(await remote.evaluate(() => Object.keys(window.polyforgeClient)),
    ['setThemeSource', 'workstations', 'remoteInstall', 'onHostUpdateRequest', 'onSettingsRequest', 'appUpdate', 'updateChannel', 'migration']);
  assert.deepEqual(await remote.evaluate(() => Object.keys(window.polyforgeClient.appUpdate).sort()), ['check', 'onChange', 'state']);
  assert.deepEqual(await remote.evaluate(() => Object.keys(window.polyforgeClient.migration).sort()), ['cancelLocal', 'connectSaved',
    'installKit', 'localContainers', 'localEngines', 'localPackages', 'pumpLocal', 'relay', 'removeKey', 'saveKit']);
  // The migration relay answers through the main process: a host not saved is not found, a route outside
  // /api/migrations is refused before anything is sent.
  assert.equal((await remote.evaluate(() => window.polyforgeClient.migration.relay('r-00000000000000ff', { method: 'GET', path: '/api/migrations' }))).code, 'not-found');
  assert.match(await remote.evaluate(() => window.polyforgeClient.migration.relay('r-00000000000000ff', { method: 'GET', path: '/api/web-auth' })
    .then(() => 'sent', error => error.message)), /此页面无权管理主机/);
  assert.deepEqual(await remote.evaluate(() => Object.keys(window.polyforgeClient.remoteInstall).sort()), ['aihubTargets', 'aihubUpgradeJob',
    'cancel', 'checkAihubUpgrade', 'close', 'connect', 'connectExisting', 'dismissAihubUpgrade', 'dismissImageUpgrade', 'fetchHostCa',
    'forgetAihubTarget', 'hosts', 'identity', 'imageUpgradeJob', 'install', 'installDocker', 'onAihubUpgrade', 'onEvent', 'onImageUpgrade',
    'precheck', 'saveAihubTarget', 'startAihubUpgrade', 'startExisting', 'startImageUpgrade', 'targets', 'updateResources']);
  // A shared AIHub's SSH target and upgrade (polyforge#302) answer through the main process: none saved, so no job, and a
  // check or start is refused before any login; a session that is not this page's saves nothing.
  assert.deepEqual(await remote.evaluate(() => window.polyforgeClient.remoteInstall.aihubTargets()), {});
  assert.equal(await remote.evaluate(() => window.polyforgeClient.remoteInstall.aihubUpgradeJob('https://hub.example.test')), null);
  assert.equal((await remote.evaluate(() => window.polyforgeClient.remoteInstall.checkAihubUpgrade('https://hub.example.test'))).code, 'not-found');
  assert.equal((await remote.evaluate(() => window.polyforgeClient.remoteInstall.startAihubUpgrade('https://hub.example.test',
    { kind: 'drill', version: '0.3.0-rc.1' }))).code, 'not-found');
  assert.equal((await remote.evaluate(() => window.polyforgeClient.remoteInstall.saveAihubTarget('0123456789abcdef', 'https://hub.example.test'))).code, 'not-found');
  // The image upgrade jobs answer through the main process: none for a host, a start for a host not saved is refused.
  assert.equal(await remote.evaluate(() => window.polyforgeClient.remoteInstall.imageUpgradeJob('r-00000000000000ff')), null);
  assert.equal((await remote.evaluate(() => window.polyforgeClient.remoteInstall.startImageUpgrade('r-00000000000000ff'))).code, 'not-found');
  assert.equal(await remote.evaluate(() => window.polyforgeClient.remoteInstall.dismissImageUpgrade('r-00000000000000ff')), undefined);
  assert.deepEqual(await remote.evaluate(() => Object.keys(window.polyforgeClient.workstations).sort()), ['abort', 'add', 'generateKey',
    'installerSource', 'list', 'onChange', 'open', 'refresh', 'remove', 'removeCurrent', 'signInAgain', 'test', 'update']);
  // 测试 and 添加 that the page abandons (its add dialog closed, owner 12-03): the request to the host stops at once
  // instead of after its 5 s probe wait, 添加 saves nothing, and an id another page or no call has changes nothing.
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

  // A second host from the page: its page shows in the same window, the first is detached and stays.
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
  // Still the one window: every host page in it, one attached at a time; the launcher's page detached and kept.
  assert.deepEqual(await windowKinds(app), [1, []]);
  assert.deepEqual((await stagePages(app)).map(({ url, visible: shown }) => [url, shown]), [[labApp, true]]);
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
  await inWindow(app, officeApp, `window.polyforgeClient.setThemeSource('light', '#ecf3f0')`);
  await delay(200);
  assert.equal(await themeSource(), 'dark');
  assert.deepEqual(await backgrounds(), ['#1e1e20']);

  // The window resized: the attached page follows at once, a detached one when it shows again.
  await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find(window => !window.webContents).setContentSize(1000, 700));
  const resized = { x: 0, y: 0, width: 1000, height: 700 };
  await expect.poll(async () => (await stagePages(app)).map(view => view.bounds)).toEqual([resized]);

  // Back to the first host: the kept page (same webContents), no reload, its own theme, the window's new size.
  const officePages = office.pages.length;
  assert.deepEqual(await client(labPage, `open(${JSON.stringify(officeId)})`), { ok: true });
  await expect.poll(() => visible(app)).toEqual([officeApp]);
  assert.equal(office.pages.length, officePages);
  assert.equal((await windowState(app)).find(window => window.url === officeApp).id, officeContents);
  assert.deepEqual(await stagePages(app), [{ url: officeApp, visible: true, bounds: resized }]);
  // The keyboard went to the page shown.
  await expect.poll(() => app.evaluate(({ webContents }) => webContents.getFocusedWebContents()?.getURL())).toBe(officeApp);
  await expect.poll(themeSource).toBe('light');
  await expect.poll(backgrounds).toEqual(['#ecf3f0']);
  await expect(remote.getByText('已登录')).toBeVisible();
  assert.deepEqual(await client(remote, `open('local')`), { ok: false, code: 'not-found', message: '找不到这个主机，它可能已被移除。' });
  // No 本机 in this app (Linux): removing the shown host has nowhere to switch to first, so nothing is deleted.
  assert.deepEqual(await client(remote, `removeCurrent(${JSON.stringify(officeId)})`), { ok: false, code: 'busy', message: '请先切换到其他主机，再移除它。' });
  assert.deepEqual(JSON.parse(await readFile(join(userData, 'remote-workstations.json'), 'utf8')).workstations.map(row => row.name), ['办公室', '实验室']);
  await expect.poll(() => visible(app)).toEqual([officeApp]);
  // 「检查主机更新…」 for a remote host: off until the shown page listens (polyforgeClient.onHostUpdateRequest), then it
  // asks that page only. A detached page's listener does not count; once the shown page stops listening it is off.
  const updateItem = () => app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('update-workstation').enabled);
  const listen = target => target.evaluate(() => {
    window.updateRequests = 0;
    window.stopUpdateRequests = window.polyforgeClient.onHostUpdateRequest(() => { window.updateRequests++; });
  });
  assert.equal(await updateItem(), false);
  await listen(labPage);
  await delay(200);
  assert.equal(await updateItem(), false);
  await listen(remote);
  await expect.poll(updateItem).toBe(true);
  await menu(app, 'update-workstation');
  await expect.poll(() => remote.evaluate(() => window.updateRequests)).toBe(1);
  assert.equal(await labPage.evaluate(() => window.updateRequests), 0);
  await remote.evaluate(() => window.stopUpdateRequests());
  await expect.poll(updateItem).toBe(false);
  await listen(remote);
  await expect.poll(updateItem).toBe(true);

  // A third host, then removing the second: its page goes, its key and partition data are cleared. Its first load is
  // slow: meanwhile its page waits hidden at the bottom and the shown page stays on top, usable.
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
  // The removed host's page is closed, not only detached: gone from the app's webContents.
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
  // The reloaded page has not listened (yet): 「检查主机更新…」 is off again.
  assert.equal(await updateItem(), false);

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
  const popupResults = await app.evaluate(({ webContents }, [source, ...targets]) => {
    const contents = webContents.getAllWebContents().find(item => item.getURL() === source);
    return contents.executeJavaScript(`${JSON.stringify(targets)}.map(url => window.open(url) === null)`);
  }, [officeApp, `${office.origin}/app/details`, `${other}/app/`]);
  assert.deepEqual(popupResults, [true, true]);
  assert.equal(office.pages.some(request => request.url === '/outside'), false);
  assert.equal(office.pages.some(request => request.url === '/app/redirect'), true);

  // 设置 → GitHub's device-code page, the version popover's release notes, 设置 → 对外访问's Tailscale login page and
  // 「下载安卓 App」 (设置 › 主机 › 对外访问 › 手机, the pairing page), all target=_blank links, go to the system browser
  // (shell.openExternal, recorded here instead); any other address, a near miss included, opens nowhere.
  const external = ['https://github.com/login/device', 'https://github.com/silgrid/polyforge/releases', 'https://login.tailscale.com/a/1f2e3d4c5b6a',
    'https://polyforge.silgrid.ai/#android'];
  assert.equal(await app.evaluate(({ shell }) => {
    globalThis.desktopSmokeExternal = [];
    const record = async url => { globalThis.desktopSmokeExternal.push(url); };
    shell.openExternal = record;
    return shell.openExternal === record;
  }), true);
  const windowsBefore = (await windowState(app)).length;
  const linkResults = await app.evaluate(({ webContents }, [source, targets]) => {
    const contents = webContents.getAllWebContents().find(item => item.getURL() === source);
    return contents.executeJavaScript(`${JSON.stringify(targets)}.map(url => {
      const link = Object.assign(document.createElement('a'), { href: url, target: '_blank', rel: 'noreferrer noopener' });
      document.body.append(link);
      link.click();
      link.remove();
      return window.open(url) === null;
    })`, true);
  }, [officeApp, [...external, 'https://github.com/login/device/', 'https://github.com/login/device?user_code=ABCD-1234',
    'http://github.com/login/device', 'https://github.com.example.com/login/device', 'https://example.com/',
    'http://login.tailscale.com/a/1f2e3d4c5b6a', 'https://login.tailscale.com.example.com/a/1f2e3d4c5b6a',
    'https://evil.login.tailscale.com/a/1f2e3d4c5b6a', 'https://user@login.tailscale.com/a/1f2e3d4c5b6a',
    'https://login.tailscale.com:8443/a/1f2e3d4c5b6a', 'https://polyforge.silgrid.ai/', 'https://polyforge.silgrid.ai/#android-old',
    'http://polyforge.silgrid.ai/#android', 'https://polyforge.silgrid.ai/download#android']]);
  assert.deepEqual(linkResults, Array(18).fill(true));
  // Each allowed address twice, the link's and window.open's, in whatever order they arrive; nothing else.
  await expect.poll(async () => (await app.evaluate(() => globalThis.desktopSmokeExternal)).sort())
    .toEqual([...external, ...external].sort());
  await delay(300);
  assert.equal((await app.evaluate(() => globalThis.desktopSmokeExternal)).length, 8);
  assert.equal((await windowState(app)).length, windowsBefore);
  assert.deepEqual(await visible(app), [officeApp]);

  // The host page's own origin may write and read the clipboard (copyText, Shell's 粘贴); every other permission stays
  // refused (main/index.ts workstationSession).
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

  // 「连接设置」 shows the host list over hidden windows; a theme chosen meanwhile shows on the launcher; a row reopens
  // the cached window.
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
  // 「切换主机」 shows the list in the same window; the host page stays (detached) and its row brings it back.
  await menu(app, 'connection-settings');
  await expect.poll(() => visible(app)).toEqual([launcher.url()]);
  assert.deepEqual(await windowKinds(app), [1, []]);
  await expect(launcher.locator('#hosts .badge.offline')).toHaveText('离线');
  await launcher.getByRole('button', { name: '临时', exact: true }).click();
  await expect(launcher.getByRole('status')).toHaveText('临时 当前离线。');
  await launcher.getByRole('button', { name: '办公室', exact: true }).click();
  await expect.poll(() => visible(app)).toEqual([officeApp]);
  // Closing the window (⌘W, the red button) while a host shows quits the app, as ⌘Q does (app-quit.ts): no local host
  // runs here, so nothing waits, and the remote host is only disconnected — the app sends it nothing more.
  const officeSeen = [office.posts.length, office.pages.length];
  const closedExit = once(app.process(), 'exit');
  await app.evaluate(({ BaseWindow }, url) => {
    setTimeout(() => BaseWindow.getAllWindows()
      .find(window => window.contentView.children.some(view => view.webContents?.getURL() === url)).close(), 10);
  }, officeApp);
  assert.deepEqual(await Promise.race([closedExit, delay(5000, [-1, 'timeout'], { ref: false })]), [0, null]);
  assert.deepEqual([office.posts.length, office.pages.length], officeSeen);

  // The last host is offline at the next start: the launcher stays, with the list and the reason. The last chosen
  // theme colours that first window before any page has loaded; a damaged cache starts with the system theme.
  office.server.close();
  office.server.closeAllConnections();
  const firstWindow = () => app.evaluate(({ BaseWindow, nativeTheme }) => ({ themeSource: nativeTheme.themeSource,
    dark: nativeTheme.shouldUseDarkColors, backgrounds: BaseWindow.getAllWindows().map(window => window.getBackgroundColor().toLowerCase()) }));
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
  // Each remote host's network (CONN-MAC), in an app of its own whose system proxy (http(s)_proxy, loopback included)
  // is a forwarding proxy that records what it carries. 直连 per host, applied at once; an HTTPS host signed by its own
  // internal CA, connected over SSH: the CA read over the same SSH is trusted in that host's partition only.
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
  const copy = await fakeHost('副本', 'copy-key', { tls: true, certificate: chain, key: ownKey });
  const [ownRoot, otherRoot] = [await readFile(own('root.pem'), 'utf8'), await readFile(own('other.pem'), 'utf8')];
  const { DESKTOP_SESSION: _session, XDG_CURRENT_DESKTOP: _desktop, ...plainEnv } = launchOptions.env;
  const netData = join(scratch, 'userdata-net');
  app = await electron.launch({
    ...launchOptions,
    args: launchOptions.args.map(arg => arg.startsWith('--user-data-dir=') ? `--user-data-dir=${netData}` : arg),
    env: { ...plainEnv, http_proxy: proxyUrl, https_proxy: proxyUrl, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, no_proxy: '<-loopback>', NO_PROXY: '<-loopback>' },
  });
  launcher = await app.firstWindow();
  await expect(field(launcher, '主机地址')).toBeVisible();
  const plainApp = `${plain.origin}/app/`;
  const plainOpening = app.waitForEvent('window');
  await addFromLauncher(launcher, '直连测试', plain.origin, plain.key);
  const plainPage = await plainOpening;
  await expect(plainPage.getByText('已登录')).toBeVisible();
  await expect.poll(() => visible(app)).toEqual([plainApp]);
  // Through the system proxy by default: the sign-in and the page went through it. Only this host's requests are counted
  // here: Chromium's own background ones go through the same proxy (on Linux the spell checker downloads its dictionary
  // from gvt1.com; a Mac uses the system's and downloads none).
  const plainProxied = () => proxied.filter(target => target === `127.0.0.1:${plain.port}`).length;
  assert.ok(plainProxied() > 0, proxied.join(' '));
  const [plainRow] = await client(plainPage, 'list()');
  assert.deepEqual([plainRow.name, plainRow.proxy, plainRow.ca], ['直连测试', 'system', undefined]);
  const pageFetch = target => target.evaluate(() => fetch('/api/web-auth', { cache: 'no-store' }).then(response => response.status, error => String(error)));
  // 直连: saved, and the page's next request goes around the proxy at once; back to the system proxy the same way.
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
  // Not trusted by this Mac: added by address and key, the HTTPS host is refused.
  assert.equal((await client(plainPage, `test(${JSON.stringify({ origin: vault.origin, key: vault.key })})`)).code, 'tls');
  // Connected over SSH: the key and the front's CA read on the server, the host added and opened, its CA saved.
  const netInstall = call => plainPage.evaluate(`window.polyforgeClient.remoteInstall.${call}`);
  const netIdentity = await netInstall('identity()');
  const caddy = await sshServer(netIdentity.publicKey);
  try {
    caddy.state.stations = [[vault.origin, vault.key]];
    caddy.state.ca = ownRoot;
    const login = { host: '127.0.0.1', port: caddy.port, user: 'root', auth: { method: 'key' }, trust: caddy.fingerprint };
    const connected = await netInstall(`connect(${JSON.stringify(login)})`);
    assert.equal(connected.ok, true, JSON.stringify(connected));
    const listed = await netInstall(`hosts(${JSON.stringify(connected.session)})`);
    assert.deepEqual(listed.hosts?.map(host => host.origin), [vault.origin], JSON.stringify(listed));
    const vaultApp = `${vault.origin}/app/`;
    const vaultOpening = app.waitForEvent('window');
    const joined = await netInstall(`connectExisting(${JSON.stringify(connected.session)}, ${JSON.stringify({ container: listed.hosts[0].container, name: '保险库' })})`);
    assert.equal(joined.ok, true, JSON.stringify(joined));
    const vaultPage = await vaultOpening;
    await expect(vaultPage.getByText('已登录')).toBeVisible();
    await expect.poll(() => visible(app)).toEqual([vaultApp]);
    assert.ok(caddy.commands.length >= 3);
    const fingerprint = new X509Certificate(ownRoot).fingerprint256;
    const vaultRow = (await client(vaultPage, 'list()')).find(row => row.id === joined.id);
    assert.deepEqual([vaultRow.origin, vaultRow.proxy, vaultRow.ca], [vault.origin, 'system', { fingerprint }]);
    const savedRows = JSON.parse(await readFile(join(netData, 'remote-workstations.json'), 'utf8')).workstations;
    assert.equal(new X509Certificate(savedRows.find(row => row.id === joined.id).ca).fingerprint256, fingerprint);
    // Its partition only: the same certificate at another address, the CA saved for none, is refused; nothing saved.
    assert.equal((await client(vaultPage, `test(${JSON.stringify({ origin: copy.origin, key: copy.key })})`)).code, 'tls');
    const copyAdded = await client(vaultPage, `add(${JSON.stringify({ name: '副本', origin: copy.origin, key: copy.key })})`);
    assert.deepEqual([copyAdded.code, copyAdded.message], ['tls', '无法验证 副本 的 HTTPS 证书：用「添加远程主机 › 新建 Docker 主机」登录这台服务器，' +
      '在已有主机里选「直接连接」，会经 SSH 取回证书（不重装）；或在这台 Mac 的系统中信任它的证书。']);
    assert.equal((await client(vaultPage, 'list()')).length, 2);
    // 重新取回证书: the CA read again replaces the saved one, and the host moves to a partition of that CA (Electron keeps
    // each partition's verdicts). Another CA than the one its certificate is under: the host is refused from then on,
    // while the page on screen stays as it was.
    const vaultInstall = call => vaultPage.evaluate(`window.polyforgeClient.remoteInstall.${call}`);
    const vaultTest = () => client(vaultPage, `test(${JSON.stringify({ origin: vault.origin, id: joined.id })})`);
    const otherFingerprint = new X509Certificate(otherRoot).fingerprint256;
    caddy.state.ca = otherRoot;
    assert.deepEqual(await vaultInstall(`fetchHostCa(${JSON.stringify(joined.id)})`), { ok: true, fingerprint: otherFingerprint });
    assert.deepEqual((await client(vaultPage, 'list()')).find(row => row.id === joined.id).ca, { fingerprint: otherFingerprint });
    // Its refusal names the way back: the host has a saved SSH target, so 「重新取回证书」 on its card.
    const refused = await vaultTest();
    assert.deepEqual([refused.code, refused.message], ['tls', '无法验证 保险库 的 HTTPS 证书：点顶栏主机菜单「保险库」一行的「管理…」，在「网络」点「重新取回证书」。']);
    await delay(500);
    assert.deepEqual(await visible(app), [vaultApp]);
    assert.equal(await pageFetch(vaultPage), 200);
    // The host's CA was made anew (its Caddy data volume, say): it serves a certificate under the new CA, which the app
    // reads again; the host opens in that CA's partition, a new page in place of the old one.
    vault.server.setSecureContext({ key: await readFile(own('otherleaf.key')), cert: await readFile(own('otherleaf.pem')) });
    const vaultContents = (await windowState(app)).find(window => window.url === vaultApp).id;
    const reopening = app.waitForEvent('window');
    assert.deepEqual(await vaultInstall(`fetchHostCa(${JSON.stringify(joined.id)})`), { ok: true, fingerprint: otherFingerprint });
    const rotatedPage = await reopening;
    await expect(rotatedPage.getByText('已登录')).toBeVisible();
    await expect.poll(async () => (await windowState(app)).filter(window => window.url === vaultApp).map(window => window.id)).toEqual(
      [expect.any(Number)]);
    assert.notEqual((await windowState(app)).find(window => window.url === vaultApp).id, vaultContents);
    assert.deepEqual(await visible(app), [vaultApp]);
    assert.deepEqual(await client(rotatedPage, `test(${JSON.stringify({ origin: vault.origin, id: joined.id })})`), { ok: true });
    // A host without a saved SSH target has nothing to read it from; a hidden page may not ask.
    const rotatedInstall = call => rotatedPage.evaluate(`window.polyforgeClient.remoteInstall.${call}`);
    assert.equal((await rotatedInstall(`fetchHostCa(${JSON.stringify(plainRow.id)})`)).code, 'not-found');
    assert.match((await inWindow(app, plainApp, `window.polyforgeClient.remoteInstall.fetchHostCa(${JSON.stringify(joined.id)})`)).error, /此页面无权管理主机/);
    // The app's own session (the launcher's) trusts none of it.
    assert.match(await app.evaluate(({ net }, url) => net.fetch(url).then(response => String(response.status), error => String(error)), `${vault.origin}/api/web-auth`),
      /ERR_CERT|certificate|net::/i);
    // An HTTP host the installer moved to HTTPS on the same host and port (dev.31): connected over SSH once, the saved
    // HTTP row (same id, no new row) moves to the HTTPS address with the front's CA and opens there.
    const moving = await fakeHost('迁移', 'move-key');
    const movingOpening = app.waitForEvent('window');
    assert.equal((await client(rotatedPage, `add(${JSON.stringify({ name: '迁移', origin: moving.origin, key: moving.key })})`)).ok, true);
    const movingPage = await movingOpening;
    await expect(movingPage.getByText('已登录')).toBeVisible();
    const movingId = (await client(movingPage, 'list()')).find(row => row.name === '迁移').id;
    assert.deepEqual(await client(movingPage, `open(${JSON.stringify(joined.id)})`), { ok: true });
    await expect.poll(() => visible(app)).toEqual([vaultApp]);
    moving.server.closeAllConnections();
    moving.server.close();
    await once(moving.server, 'close');
    servers.splice(servers.indexOf(moving.server), 1);
    const moved = await fakeHost('迁移', 'move-key', { tls: true, certificate: chain, key: ownKey, port: moving.port });
    assert.equal(moved.origin, moving.origin.replace('http://', 'https://'));
    caddy.state.stations = [[moved.origin, moved.key]];
    caddy.state.ca = ownRoot;
    const moveLogin = await rotatedInstall(`connect(${JSON.stringify(login)})`);
    assert.equal(moveLogin.ok, true, JSON.stringify(moveLogin));
    const moveHosts = await rotatedInstall(`hosts(${JSON.stringify(moveLogin.session)})`);
    assert.deepEqual(moveHosts.hosts?.map(host => [host.origin, host.savedId]), [[moved.origin, movingId]], JSON.stringify(moveHosts));
    const movedOpening = app.waitForEvent('window');
    assert.deepEqual(await rotatedInstall(`connectExisting(${JSON.stringify(moveLogin.session)}, ${JSON.stringify({ container: moveHosts.hosts[0].container, name: '' })})`),
      { ok: true, id: movingId });
    const movedPage = await movedOpening;
    await expect(movedPage.getByText('已登录')).toBeVisible();
    await expect.poll(() => visible(app)).toEqual([`${moved.origin}/app/`]);
    const movedRows = await client(movedPage, 'list()');
    assert.deepEqual(movedRows.filter(row => row.name === '迁移').map(row => [row.id, row.origin, row.ca]), [[movingId, moved.origin, { fingerprint }]]);
    assert.equal(movedRows.length, 3);
    const savedMoved = JSON.parse(await readFile(join(netData, 'remote-workstations.json'), 'utf8')).workstations.find(row => row.id === movingId);
    assert.equal(savedMoved.origin, moved.origin);
    assert.equal(new X509Certificate(savedMoved.ca).fingerprint256, fingerprint);
  } finally {
    caddy.close();
  }
  await quit(app);
  for (const end of tunnels) end.destroy();
  console.log('PASS: SSH install bridge (pure-JS ssh2 in the bundle, app key and known_hosts files, host key confirmation, a command over SSH, hidden window refused), Electron launcher host list, no address migration, checked adds (HTTP and trusted HTTPS, TLS, offline, redirect, timeout, Host mismatch, rate limit), main-process login past the Origin check, private key files, per-host system proxy or direct, an HTTPS host internal CA read over SSH and trusted in its partition only, an HTTP host the installer moved to HTTPS followed over SSH (same id, its CA), window switch and reuse, per-window theme, removal with partition cleanup, automatic sign-in again, navigation limits, external links (GitHub device page, release notes, Tailscale login site, Android app download) only, host page clipboard granted and other permissions refused, 「连接设置」, start into the last host, offline at start, system title bar and the first-paint theme cache');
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
