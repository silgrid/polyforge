// carries: apps/desktop/src/launcher/**, apps/desktop/src/main/index.ts, apps/desktop/src/main/native-confirm.ts, apps/desktop/src/main/remote-install.ts, apps/desktop/src/main/remote-install-native.ts, apps/desktop/src/preload/**, apps/desktop/src/renderer/settings/NativeRemoteDialog.tsx, apps/desktop/src/renderer/settings/useNativeSession.ts
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { _electron, expect } from '@playwright/test';
import ssh2 from 'ssh2';

const executablePath = process.env.CLIENT_FIXTURE_ELECTRON;
assert.ok(executablePath, 'Use a local Electron binary under the loopback-only test namespace.');
const scratch = await mkdtemp(join(tmpdir(), 'pf-native-desktop-'));
let application;
const sockets = new Set();
let execs = 0;
let authorized;
const { private: hostPrivate } = ssh2.utils.generateKeyPairSync('ed25519');
const ssh = new ssh2.Server({ hostKeys: [hostPrivate] }, client => {
  sockets.add(client);
  client.on('close', () => sockets.delete(client));
  client.on('error', () => {});
  client.on('authentication', ctx => {
    if (ctx.username !== 'root' || ctx.method !== 'publickey' || !authorized ||
        ctx.key.data.toString('base64') !== authorized.split(' ')[1]) return ctx.reject(['publickey']);
    if (!ctx.signature || ssh2.utils.parseKey(authorized).verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) ctx.accept();
    else ctx.reject(['publickey']);
  });
  client.on('ready', () => client.on('session', accept => accept().on('exec', (_accept, reject) => { execs++; reject(); })));
});
const fingerprint = `SHA256:${createHash('sha256').update(ssh2.utils.parseKey(hostPrivate).getPublicSSH()).digest('base64').replace(/=+$/, '')}`;
const fakeHost = createServer((req, res) => {
  if (req.url === '/app/') {
    res.setHeader('Content-Type', 'text/html');
    return res.end('<h1>Fixture host page</h1>');
  }
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/api/web-auth' && req.method === 'POST') {
    res.setHeader('Set-Cookie', 'pi_web_session=fixture-cookie; HttpOnly; SameSite=Strict; Path=/');
    return res.end('{"ok":true}');
  }
  if (req.url === '/api/web-auth') return res.end(JSON.stringify({ enabled: true, authenticated: !!req.headers.cookie }));
  // openRemote reads the host's version before a saved host's page loads.
  if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.3.0-rc.5', minClient: '0.3.0-rc.5' }));
  res.statusCode = 404;
  res.end('{}');
});
try {
  await Promise.all([ssh, fakeHost].map(server => {
    server.listen(0, '127.0.0.1');
    return once(server, 'listening');
  }));
  application = await _electron.launch({ executablePath, args: [
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), '--disable-gpu', '--disable-background-networking', '--disable-dev-shm-usage',
    `--user-data-dir=${join(scratch, 'profile')}`, resolve('.'),
  ] });
  const launcher = await application.firstWindow();
  console.log(`fixture app version: ${await application.evaluate(({ app }) => app.getVersion())}`);
  await expect(launcher.getByText('还没有保存的远程主机。')).toBeVisible();
  await launcher.getByRole('button', { name: '添加远程主机' }).click();
  const dialog = launcher.getByRole('dialog', { name: '添加远程主机' });
  await expect(dialog.getByLabel('服务器地址')).toBeFocused();
  await dialog.getByText('还没授权？把 SSH 公钥（本应用）加到服务器的 ~/.ssh/authorized_keys').click();
  const publicKey = dialog.getByText(/^ssh-ed25519 /);
  await expect(publicKey).toBeVisible();
  authorized = await publicKey.textContent();
  await dialog.getByLabel('服务器地址').fill('127.0.0.1');
  await dialog.getByLabel('SSH 端口').fill(String(ssh.address().port));
  await dialog.getByRole('button', { name: '连接', exact: true }).click();
  await expect(dialog.getByText(fingerprint, { exact: false })).toBeVisible();
  const trust = dialog.getByRole('button', { name: '信任并连接' });
  await expect(trust).toBeDisabled();
  await dialog.getByRole('checkbox', { name: '我已核对，指纹一致' }).check();
  await trust.click();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();

  const session = await launcher.evaluate(port => window.polyforgeLauncher.nativeSetup.connect({
    host: '127.0.0.1', port, attempt: 'test-launcher-login',
  }), ssh.address().port);
  assert.equal(session.ok, true);
  await application.evaluate(({ dialog }) => {
    const seen = [];
    Reflect.set(globalThis, 'fixtureConfirmations', seen);
    dialog.showMessageBox = async (_window, options) => {
      seen.push(options);
      return { response: options.cancelId };
    };
  });
  const results = await launcher.evaluate(async id => {
    const { action } = window.polyforgeLauncher.nativeSetup;
    return await Promise.all([
      action(id, { action: 'exec', argv: ['fixture-must-not-execute'] }),
      action(id, { action: 'start', start: { kind: 'upgrade', version: '0.3.0-dev.20261211.1' } }),
      action(id, { action: 'start', start: { kind: 'install', version: '0.3.0-dev.20261211.1' } }),
    ]);
  }, session.session);
  assert.deepEqual(results.map(result => result.code), ['not-found', 'not-found', 'cancelled']);
  const confirmations = await application.evaluate(() => Reflect.get(globalThis, 'fixtureConfirmations'));
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].message, `在 root@127.0.0.1:${ssh.address().port} 安装到 0.3.0-dev.20261211.1？`);
  assert.deepEqual([confirmations[0].defaultId, confirmations[0].cancelId], [0, 0]);

  const launcherUrl = launcher.url();
  const refused = await application.evaluate(async ({ BrowserWindow }, { launcherUrl, preload }) => {
    const copy = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, preload } });
    try {
      await copy.loadURL(launcherUrl);
      return await copy.webContents.executeJavaScript('window.polyforgeLauncher.nativeSetup.identity().then(() => null, error => error.message)');
    } finally { copy.destroy(); }
  }, { launcherUrl, preload: fileURLToPath(new URL('../preload/index.js', launcherUrl)) });
  assert.match(refused, /此页面无权管理主机/, 'A different WebContents cannot borrow launcher trust at the exact file URL.');

  const origin = `http://127.0.0.1:${fakeHost.address().port}`;
  await launcher.getByLabel('主机名称').fill('Fixture host');
  await launcher.getByLabel('主机地址').fill(origin);
  await launcher.getByLabel('密钥').fill('synthetic-host-login-key');
  const hostPage = application.waitForEvent('window', { predicate: page => page !== launcher });
  await launcher.getByRole('button', { name: '保存并连接' }).click();
  const host = await hostPage;
  await expect(host.getByRole('heading', { name: 'Fixture host page' })).toBeVisible();
  assert.deepEqual(await host.evaluate(async id => ({
    launcher: typeof window.polyforgeLauncher,
    available: await window.polyforgeClient.nativeRemote.available(),
    borrowedSession: (await window.polyforgeClient.nativeRemote.action(id, { action: 'poll' })).code,
  }), session.session), { launcher: 'undefined', available: true, borrowedSession: 'not-found' });
  assert.match(await launcher.evaluate(() => window.polyforgeLauncher.nativeSetup.identity().then(() => null, error => error.message)),
    /此页面无权管理主机/, 'The detached launcher cannot start a privileged request.');
  // The wizard's own auto-check and poll reached the server; the fixture rejected every command, so nothing ran.
  assert.ok(execs > 0);
  console.log('Fresh launcher → pinned root SSH session → cancelled native confirmation; every server command the wizard sent was rejected. Copied and detached launcher and cross-owner session use refused; existing host connection intact.');
} finally {
  await application?.close();
  for (const socket of sockets) socket.end();
  await Promise.all([ssh, fakeHost].map(server => new Promise(done => server.close(done))));
  await rm(scratch, { recursive: true, force: true });
}
