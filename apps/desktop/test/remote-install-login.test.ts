// The SSH login (main/remote-install.ts) against the fake host of remote-install-fixture.ts: host keys, password and
// key logins, unreachable targets, and what a closed dialog leaves behind.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { registerRemoteInstall } from '../src/main/remote-install.ts';
import { NATIVE_SETUP } from '../src/launcher/bridge.ts';
import { fingerprint } from '../src/main/ssh-session.ts';
import type { NativeDesktop } from '../src/main/remote-install-native.ts';
import { KNOWN_HOSTS_FILE, SSH_DIR } from '../src/main/ssh-identity.ts';
import { code, hostKey, sshServer, installer, session, within, until, type Server } from './remote-install-fixture.ts';

test('an unknown server asks for its fingerprint first; the confirmed key is remembered after the key exchange', async () => {
  const server = await sshServer();
  const { core, userData } = installer();
  try {
    const login = { ...server.target, auth: { method: 'key' } as const };
    const unknown = await core.connect(1, login);
    assert.deepEqual(unknown, {
      ok: false, code: 'host-unknown', message: '首次连接这台服务器，请先核对指纹。',
      hostKey: { algorithm: 'ssh-ed25519', fingerprint: fingerprint(server.blob) },
    });
    assert.equal(existsSync(join(userData, SSH_DIR, KNOWN_HOSTS_FILE)), false);
    assert.equal(code(await core.connect(1, { ...login, trust: 'SHA256:wrong' })), 'host-unknown');
    // Trusted, but the key is not on the server yet: the host is remembered all the same.
    const rejected = await core.connect(1, { ...login, trust: fingerprint(server.blob) });
    assert.deepEqual(rejected, { ok: false, code: 'auth-rejected', message: '服务器还没有这把 SSH 公钥（本应用）：在服务器上运行追加命令后点「重试」，或改用密码。' });
    assert.equal(readFileSync(join(userData, SSH_DIR, KNOWN_HOSTS_FILE), 'utf8'),
      `[127.0.0.1]:${server.port} ssh-ed25519 ${server.blob.toString('base64')}\n`);
    const identity = await core.identity();
    assert.match(identity.appendCommand, /^mkdir -p \/root\/\.ssh && chmod 700 \/root\/\.ssh && /);
    mkdirSync(join(server.authorized, '..'), { recursive: true });
    writeFileSync(server.authorized, `${identity.publicKey}\n`);
    const ok = await core.connect(1, login);
    assert.deepEqual(ok.ok && [ok.hostKey, ok.keyAdded, /^[0-9a-f]{16}$/.test(ok.session)],
      [{ algorithm: 'ssh-ed25519', fingerprint: fingerprint(server.blob) }, false, true]);
  } finally { await server.close(); }
});

test('a changed server key is refused with both fingerprints until the user confirms the new one', async t => {
  const first = await sshServer();
  t.after(() => first.close());
  const { core, userData } = installer();
  const port = first.port;
  await session(core, first);
  const authorized = readFileSync(first.authorized, 'utf8');
  await first.close();
  const second = await sshServer({ port });
  try {
    mkdirSync(join(second.authorized, '..'), { recursive: true });
    writeFileSync(second.authorized, authorized);
    const login = { ...second.target, auth: { method: 'key' } as const };
    const changed = await core.connect(1, login);
    assert.deepEqual(changed, {
      ok: false, code: 'host-changed', message: '服务器指纹变了（重装或被冒充），请先在服务器上核对。',
      hostKey: { algorithm: 'ssh-ed25519', fingerprint: fingerprint(second.blob) },
      knownHostKey: { algorithm: 'ssh-ed25519', fingerprint: fingerprint(first.blob) },
    });
    // A trust without replace, or a replace for another key, changes nothing.
    assert.equal(code(await core.connect(1, { ...login, trust: fingerprint(second.blob) })), 'host-changed');
    assert.equal(code(await core.connect(1, { ...login, trust: fingerprint(first.blob), replace: true })), 'host-changed');
    assert.equal((await core.connect(1, { ...login, trust: fingerprint(second.blob), replace: true })).ok, true);
    assert.equal(readFileSync(join(userData, SSH_DIR, KNOWN_HOSTS_FILE), 'utf8'), `[127.0.0.1]:${port} ssh-ed25519 ${second.blob.toString('base64')}\n`);
    assert.equal((await core.connect(1, login)).ok, true);
  } finally { await second.close(); }
});

test('a remembered server is asked for the same key type first, so a second host key is no change', async t => {
  const ecdsa = generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'sec1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const only = await sshServer({ hostKeys: [ecdsa] });
  t.after(() => only.close());
  const { core } = installer();
  await session(core, only);
  const authorized = readFileSync(only.authorized, 'utf8');
  const port = only.port;
  await only.close();
  // The same server now also has an Ed25519 key, which a fresh client would prefer.
  const both = await sshServer({ hostKeys: [ecdsa, hostKey()], port });
  try {
    mkdirSync(join(both.authorized, '..'), { recursive: true });
    writeFileSync(both.authorized, authorized);
    const again = await core.connect(1, { ...both.target, auth: { method: 'key' } });
    assert.deepEqual(again.ok && again.hostKey.algorithm, 'ecdsa-sha2-nistp256');
  } finally { await both.close(); }
});

test('a password login adds the app key once (0700 / 0600), checks it, and is never kept', async () => {
  const server = await sshServer({ password: 'pa ss' });
  const { core } = installer();
  try {
    const login = { ...server.target, trust: fingerprint(server.blob) };
    const wrong = await core.connect(1, { ...login, auth: { method: 'password', password: 'nope' } });
    assert.deepEqual(wrong, { ok: false, code: 'auth-rejected', field: 'password',
      message: '用户名或密码不对，或服务器禁止 root 密码登录（sshd 的 PermitRootLogin）；可改用 SSH 公钥（本应用）。' });
    for (let attempt = 0; attempt < 2; attempt++) {
      const added = await core.connect(1, { ...login, auth: { method: 'password', password: 'pa ss' } });
      assert.deepEqual(added.ok && added.keyAdded, true);
    }
    const identity = await core.identity();
    assert.equal(readFileSync(server.authorized, 'utf8').split('\n').filter(line => line === identity.publicKey).length, 1);
    assert.deepEqual(execFileSync('stat', ['-c', '%a', join(server.authorized, '..'), server.authorized], { encoding: 'utf8' }).trim().split('\n'), ['700', '600']);
    // The password reached the server only as the login: no script carries it.
    assert.ok(server.execs.every(exec => !exec.script.includes('pa ss') && exec.stdin.length === 0));
    // Now the key logs in by itself.
    assert.equal((await core.connect(1, { ...server.target, auth: { method: 'key' } })).ok, true);
  } finally { await server.close(); }
});

test('password logins: keyboard-interactive, a server without passwords, a key that still fails, not root', async () => {
  const keyboard = await sshServer({ methods: ['publickey', 'keyboard-interactive'], password: 'pw' });
  const keysOnly = await sshServer({ methods: ['publickey'], password: 'pw' });
  const strict = await sshServer({ password: 'pw', acceptKeys: false });
  const user = await sshServer({ password: 'pw', env: { FAKE_UID: '1000' } });
  const { core } = installer();
  const login = (server: Server) => core.connect(1, { ...server.target, trust: fingerprint(server.blob), auth: { method: 'password', password: 'pw' } });
  try {
    assert.deepEqual((await login(keyboard)).ok, true);
    assert.deepEqual(await login(keysOnly), { ok: false, code: 'password-not-allowed',
      message: '服务器禁止密码登录：先以 root 运行追加命令，再用 SSH 公钥（本应用）。' });
    assert.equal(code(await login(strict)), 'key-not-accepted');
    assert.deepEqual(await login(user), { ok: false, code: 'not-root', message: '第一期需要用 root 登录部署。' });
    assert.equal(existsSync(user.authorized), false);
  } finally {
    for (const server of [keyboard, keysOnly, strict, user]) await server.close();
  }
});

test('nothing reaches the SSH port: unreachable; a bad target or auth is a form issue', async () => {
  const { core } = installer();
  const closed = await sshServer();
  await closed.close();
  assert.deepEqual(await core.connect(1, { ...closed.target, auth: { method: 'key' } }),
    { ok: false, code: 'unreachable', field: 'sshHost', message: '连不上服务器的 SSH 端口，请检查服务器地址、端口和防火墙。' });
  assert.deepEqual(await core.connect(1, { host: 'bad host', port: 22, user: 'root', auth: { method: 'key' } }),
    { ok: false, code: 'invalid', field: 'sshHost', message: '请输入服务器的域名或 IP 地址。' });
  assert.equal(code(await core.connect(1, { host: 'h.example.com', port: 22, user: 'root', auth: { method: 'password', password: ' ' } })), 'invalid');
});

test('closing the dialog abandons its login: close(attempt) drops the connection at once, and no session is left', async () => {
  // A server that takes the TCP connection, reads and never says a word: the login would wait for its ready timeout.
  const sockets = new Set<Socket>();
  const silent = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket)).on('error', () => {}).resume();
  });
  silent.listen(0, '127.0.0.1');
  await new Promise(resolve => silent.once('listening', resolve));
  const target = { host: '127.0.0.1', port: (silent.address() as AddressInfo).port, user: 'root' };
  const { core } = installer({ login: { readyTimeout: 20_000, keepaliveInterval: 0 } });
  try {
    const login = core.connect(1, { ...target, auth: { method: 'key' }, attempt: 'a'.repeat(32) });
    assert.ok(await until(() => sockets.size === 1));
    const began = Date.now();
    // Another page cannot abandon it; the page that started it can.
    await core.close(2, 'a'.repeat(32));
    assert.equal(await within(300, login), 'stuck');
    await core.close(1, 'a'.repeat(32));
    assert.equal(code(await within(2000, login) as object), 'cancelled');
    assert.ok(Date.now() - began < 2000, `${Date.now() - began} ms`);
    assert.ok(await until(() => sockets.size === 0), 'the server still has the connection');
    // A page that goes away abandons its logins too.
    const again = core.connect(1, { ...target, auth: { method: 'key' }, attempt: 'b'.repeat(32) });
    assert.ok(await until(() => sockets.size === 1));
    core.closeOwner(1);
    assert.equal(code(await within(2000, again) as object), 'cancelled');
    assert.ok(await until(() => sockets.size === 0));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => silent.close(resolve));
  }
});

test('a connected session stays usable for poll and check on the same session', async () => {
  const desktop: NativeDesktop = {
    clientVersion: '0.3.0-rc.5', version: async () => ({ version: '0.3.0-rc.5', minClient: '0.3.0-rc.4' }),
    confirm: async () => true, confirmRequest: async () => true, catalogue: async () => null,
  };
  const server = await sshServer({ exec: script => {
    if (script.includes("'hostop-read'")) return { code: 44 };
    if (script.includes("'uname' '-sm'")) return { stdout: 'Linux x86_64\n' };
    if (script.includes("'id' '-u'")) return { stdout: '0\n' };
    if (script.includes("'getconf' 'GNU_LIBC_VERSION'")) return { stdout: 'glibc 2.28\n' };
    if (script.includes('for tool in')) return { code: 0 };
    if (script.includes("'git' '--version'")) return { stdout: 'git version 2.39.0\n' };
    if (script.includes('daemon.sock')) return { code: 0 };
    if (script.includes("'cat' '--'") && script.includes('host.json')) return { stdout: JSON.stringify({ origin: 'https://box.example:8443' }) };
    if (script.includes("'ss' '-H' '-ltnp'")) return { stdout: '' };
    if (script.includes("'df' '-Pk'")) return { stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/a 9000000 1 8000000 0% /\n/dev/a 9000000 1 8000000 0% /\n' };
    if (script.includes('native-owner')) return { stdout: '0\n' };
    if (script.includes('systemd')) return { code: 1 };
    return { code: 1 };
  } });
  const { core } = installer({ native: desktop });
  try {
    const id = await session(core, server);
    const polled = await core.nativeAction(1, id, { action: 'poll' });
    assert.equal(polled.ok, true);
    const checked = await core.nativeAction(1, id, { action: 'check' });
    assert.equal(checked.ok, true);
    assert.equal(checked.ok && checked.check?.checks.some(row => row.id === 'linux' && row.status === 'pass'), true);
  } finally { await server.close(); }
});

test('the launcher setup channel forwards replace on a changed host key', async () => {
  const first = await sshServer();
  const port = first.port;
  const { userData } = installer();
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const contents = { id: 7, isDestroyed: () => false, on: () => {}, once: () => {} };
  const host = {
    userData, saved: () => [], addHost: async () => ({ ok: true, id: 'r-00000000000000aa' }),
    replaceHost: async (input: { id: string }) => ({ ok: true, id: input.id }),
    login: { readyTimeout: 5000, keepaliveInterval: 0 },
    ipc: { handle: (name: string, handler: (event: unknown, ...args: unknown[]) => unknown) => { handlers.set(name, handler); } },
    app: { on: () => {} }, ready: Promise.resolve(), quitting: () => false,
    sender: () => ({ shown: true }), launcherSender: () => ({ shown: true }),
  } as unknown as Parameters<typeof registerRemoteInstall>[0];
  registerRemoteInstall(host);
  const call = async (channel: string, ...args: unknown[]) =>
    await (handlers.get(channel)!({ sender: contents }, ...args) as Promise<{ ok: boolean } & Record<string, unknown>>);
  let attempts = 0;
  const login = (trust?: string, replace?: boolean) => call(NATIVE_SETUP.connect, {
    host: '127.0.0.1', port, attempt: `${'a'.repeat(30)}${String(attempts++).padStart(2, '0')}`,
    ...(trust !== undefined && { trust }), ...(replace === true && { replace: true }), auth: { method: 'key' },
  });
  try {
    mkdirSync(join(first.authorized, '..'), { recursive: true });
    writeFileSync(first.authorized, `${(await call(NATIVE_SETUP.identity)).publicKey as string}\n`);
    const trusted = await login(fingerprint(first.blob));
    assert.equal(trusted.ok, true, JSON.stringify(trusted));
    const authorized = readFileSync(first.authorized, 'utf8');
    await first.close();
    const second = await sshServer({ port });
    try {
      mkdirSync(join(second.authorized, '..'), { recursive: true });
      writeFileSync(second.authorized, authorized);
      assert.equal(code(await login()), 'host-changed');
      assert.equal(code(await login(fingerprint(second.blob))), 'host-changed');
      assert.equal((await login(fingerprint(second.blob), true)).ok, true);
      assert.equal(readFileSync(join(userData, SSH_DIR, KNOWN_HOSTS_FILE), 'utf8'),
        `[127.0.0.1]:${port} ssh-ed25519 ${second.blob.toString('base64')}\n`);
    } finally { await second.close(); }
  } finally { await first.close().catch(() => {}); }
});
