import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import type { AddressInfo, Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
// @ts-expect-error -- ssh2 does not include types for its fixture server.
import ssh2Module from 'ssh2';
import { channelOf } from '../src/main/channel.ts';
import { nativeIntentKey } from '../src/main/native-ordinary-install.ts';
import { approveNativeRootSetup } from '../src/main/native-sudo-approval.ts';
import { nativeUIFlow, type NativeDesktop } from '../src/main/remote-install-native.ts';
import { rootFetchSetup } from '../src/main/root-setup-staging.ts';
import { newEd25519Key } from '../src/main/ssh-identity.ts';
import { fingerprint, login, ssh2, type Ssh2Key } from '../src/main/ssh-session.ts';

const user = 'installer';
const home = '/home/installer';
const uid = '1000';
const selection = { version: '0.3.0-rc.5', platform: 'linux/amd64', minClient: '0.3.0-rc.4' } as const;
const sha256 = 'f'.repeat(64);
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const channel = { ...channelOf('rc'), origin: 'https://fixture.invalid', keyId: 'isolated-fixture',
  publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const payload = Buffer.from(JSON.stringify({ ...selection, sha256, schema: 1, kind: 'native-host', channel: 'rc', published: '2026-12-11T00:00:00Z' }));
const envelope = Buffer.from(JSON.stringify({ key: channel.keyId, payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64') }));
const url = `${channel.origin}/channels/rc/bundle/linux-amd64/${selection.version}/polyforge-host-${selection.version}-linux-amd64.tar`;
const candidate = { channel, selection, sha256, envelope, url };
const makeSetup = () => rootFetchSetup(channel)(candidate, { name: user, uid, home }, selection.version);
const sample = () => Buffer.from('inert-transport-fixture-input');
const containsInput = (value: string) => value.includes(sample().toString());

type Mode = 'success' | 'reject-open' | 'reject-exec' | 'exit-one' | 'close-after-marker' | 'extra-output' | 'no-password' | 'pending-open';
type ServerStream = EventEmitter & { write(bytes: Buffer | string): void; stderr: { write(bytes: Buffer): void }; exit(code: number): void; end(): void; close(): void };
type ServerPeer = EventEmitter & { end(): void };

async function fixture(t: TestContext, mode: Mode, remembered = true) {
  const key = newEd25519Key('fixture-server');
  const clientKey = newEd25519Key('fixture-client');
  const known = (ssh2.utils.parseKey(key) as Ssh2Key).getPublicSSH();
  const clientBlob = (ssh2.utils.parseKey(clientKey) as Ssh2Key).getPublicSSH();
  const peers = new Set<ServerPeer>();
  const opening = Promise.withResolvers<void>();
  const stats = { execs: 0, sessions: 0, logins: 0, ptyOrEnv: 0, eof: 0, accepted: 0, exactInput: false, commandHasInput: false,
    fixedCommand: false, badLogin: false };
  const server: NetServer = new ssh2Module.Server({ hostKeys: [key] }, (peer: ServerPeer) => {
    peers.add(peer);
    peer.on('error', () => {});
    peer.on('close', () => peers.delete(peer));
    peer.on('authentication', ctx => {
      if (ctx.username === user && ctx.method === 'publickey' && ctx.key.data.equals(clientBlob)) ctx.accept();
      else { stats.badLogin = true; ctx.reject(['publickey']); }
    });
    peer.on('ready', () => { stats.logins++; });
    peer.on('session', (accept, rejectOpen) => {
      stats.sessions++;
      opening.resolve();
      if (mode === 'pending-open') return;
      if (mode === 'reject-open') { rejectOpen(); return; }
      const session: EventEmitter = accept();
      for (const event of ['pty', 'env', 'auth-agent', 'x11']) session.on(event, (_accept, reject) => { stats.ptyOrEnv++; reject?.(); });
      session.on('exec', (acceptExec, reject, { command }: { command: string }) => {
        stats.execs++;
        stats.commandHasInput ||= containsInput(command);
        const hint = /'([a-f0-9]{32})'$/.exec(command)?.[1];
        stats.fixedCommand = !!hint && command.startsWith(mode === 'no-password' ? "exec '/usr/bin/sudo' '-k' '-n'" : "exec '/usr/bin/sudo' '-k' '-S'") &&
          command.includes("'--' '/usr/bin/python3' '-I' '-S' '-c'") && command.includes(`'${sha256}' '${url}' '${user}' '${uid}' '${home}'`);
        if (mode === 'reject-exec' || !stats.fixedCommand) { reject(); return; }
        stats.accepted++;
        const stream: ServerStream = acceptExec();
        const chunks: Buffer[] = [];
        stream.on('data', (bytes: Buffer) => chunks.push(bytes));
        stream.on('end', () => {
          stats.eof++;
          const bytes = Buffer.concat(chunks);
          stats.exactInput = mode === 'no-password' ? !bytes.length : bytes.equals(Buffer.concat([sample(), Buffer.from('\n')]));
          if (mode === 'exit-one') { stream.stderr.write(bytes); stream.exit(1); stream.end(); return; }
          stream.write('polyforge-root-setup-');
          stream.write(`completed:${hint}\n`);
          if (mode === 'close-after-marker') { stream.close(); return; }
          if (mode === 'extra-output') stream.write(bytes);
          stream.exit(0);
          stream.end();
        });
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const peer of peers) peer.end();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const target = { host: '127.0.0.1', port: (server.address() as AddressInfo).port, user };
  const keyAuth = { privateKey: clientKey };
  const result = await login(target, keyAuth, remembered ? { known } : { trust: fingerprint(known) }, { readyTimeout: 3000 });
  assert(result.ok);
  return { ...result, target, stats, opening: opening.promise };
}

for (const [mode, expected] of [['success', 'completed'], ['no-password', 'completed'], ['reject-open', 'declined'],
  ['reject-exec', 'unknown'], ['close-after-marker', 'unknown'], ['exit-one', 'unknown'], ['extra-output', 'unknown']] as const) {
  test(`one pinned non-PTY SSH setup channel: ${mode}`, { timeout: 8000 }, async t => {
    const { connection, target, hostKey, stats } = await fixture(t, mode);
    const open = connection.nativeSetupChannel(target, hostKey, () => true);
    assert(open);
    const request = { target, hostKey, setup: makeSetup() };
    const bytes = sample();
    const result = await approveNativeRootSetup(request, () => connection.alive,
      async () => mode === 'no-password' ? { kind: 'no-password' } : { kind: 'password', bytes }, open, 2500);
    assert.equal(result, expected);
    assert.equal(stats.logins, 1);
    assert.equal(stats.badLogin, false);
    assert.equal(stats.sessions, 1);
    assert.equal(stats.execs, mode === 'reject-open' ? 0 : 1);
    assert.equal(stats.ptyOrEnv, 0);
    assert.equal(stats.commandHasInput, false);
    assert.equal(stats.fixedCommand, mode !== 'reject-open');
    const accepted = mode !== 'reject-open' && mode !== 'reject-exec';
    assert.equal(stats.accepted, accepted ? 1 : 0);
    assert.equal(stats.eof, accepted ? 1 : 0);
    assert.equal(stats.exactInput, accepted);
    assert.equal(mode === 'no-password' || bytes.every(byte => byte === 0), true);
    assert.equal(await approveNativeRootSetup(request, () => true, async () => { assert.fail('must not prompt again'); }, open), 'unknown');
    assert.equal(stats.sessions, 1);
  });
}

test('no capability for a different login, pin, initially unremembered key, or closed scope', { timeout: 8000 }, async t => {
  const { connection, target, hostKey, stats } = await fixture(t, 'reject-open');
  const first = await fixture(t, 'reject-open', false);
  assert.equal(first.connection.nativeSetupChannel(first.target, first.hostKey, () => true), undefined);
  for (const wrong of [{ ...target, host: 'wrong.invalid' }, { ...target, port: target.port + 1 }, { ...target, user: 'other' }]) {
    assert.equal(connection.nativeSetupChannel(wrong, hostKey, () => true), undefined);
  }
  assert.equal(connection.nativeSetupChannel(target, { ...hostKey, fingerprint: first.hostKey.fingerprint }, () => true), undefined);
  assert.equal(connection.nativeSetupChannel(target, hostKey, () => false), undefined);
  const open = connection.nativeSetupChannel(target, hostKey, () => true);
  assert(open);
  const setup = makeSetup();
  const signal = AbortSignal.abort();
  await assert.rejects(open({ target, hostKey, setup }, setup.passwordArgv, () => {}, signal));
  await assert.rejects(open({ target, hostKey, setup }, [...setup.passwordArgv], () => {}, new AbortController().signal));
  const clone = { ...setup };
  await assert.rejects(open({ target, hostKey, setup: clone }, clone.passwordArgv, () => {}, new AbortController().signal));
  connection.end();
  assert.equal(connection.nativeSetupChannel(target, hostKey, () => true), undefined);
  assert.equal(stats.execs, 0);
});

test('aborting a pending SSH channel discards the login before a late exec can be sent', { timeout: 8000 }, async t => {
  const { connection, target, hostKey, stats, opening } = await fixture(t, 'pending-open');
  const open = connection.nativeSetupChannel(target, hostKey, () => true);
  assert(open);
  const setup = makeSetup();
  const stop = new AbortController();
  const result = open({ target, hostKey, setup }, setup.passwordArgv, () => {}, stop.signal);
  await opening;
  stop.abort();
  await assert.rejects(result, /interrupted/);
  await connection.closed;
  assert.equal(stats.sessions, 1);
  assert.equal(stats.execs, 0);
  assert.equal(stats.eof, 0);
});

test('ambiguous real channel result leaves only the prior intent and no input in progress or logs', { timeout: 8000 }, async t => {
  const { connection, target, hostKey, stats } = await fixture(t, 'exit-one');
  const userData = await mkdtemp(join(tmpdir(), 'sudo-transport-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const logs = ['log', 'warn', 'error', 'info', 'debug'] as const;
  const logger = logs.map(name => t.mock.method(console, name, () => {}));
  t.mock.method(connection, 'execArgv', async (argv: readonly string[], stdin: string | null) => {
    assert.equal(stdin, null);
    const stdout = argv[0] === '/usr/bin/id' ? uid : argv[0] === '/usr/bin/uname' ? 'Linux x86_64' :
      argv[0] === '/usr/bin/getent' ? `${user}:x:${uid}:${uid}::${home}:/bin/bash` :
      argv[0] === '/usr/bin/systemctl' ? 'LoadState=not-found' : argv[0] === '/usr/bin/busctl' ? 'b false' :
      argv[3] === 'ordinary-first-install' ? '' : undefined;
    assert.notEqual(stdout, undefined, 'only read-only preflight commands are allowed');
    return { code: 0, stdout: stdout!, stderr: '' };
  });
  const desktop: NativeDesktop = { clientVersion: selection.version, async version() {}, async confirm() { return false; }, async confirmRequest() { return false; } };
  const { ordinary: flow } = nativeUIFlow({ desktop, connection, userData, target, hostKey, async open() { assert.fail('unexpected host open'); },
    ordinaryApproval: { channel, prompt: async () => ({ kind: 'password', bytes: sample() }), allowInput: current => current === connection, live: () => true } });
  assert(flow);
  await assert.rejects(flow.start(candidate), error => error instanceof Error && /不明/.test(error.message) && !containsInput(error.message));
  const progress = await flow.poll();
  assert.equal(progress?.status, 'blocked');
  assert.deepEqual(progress?.events, []);
  const dir = `native-ordinary-${nativeIntentKey(target, hostKey)}`;
  assert.deepEqual(await readdir(userData), [dir]);
  assert.deepEqual(await readdir(join(userData, dir)), ['intent.json']);
  const record = await readFile(join(userData, dir, 'intent.json'), 'utf8');
  assert.equal(JSON.parse(record).phase, 'approval-pending');
  assert.equal(containsInput(record), false);
  assert.equal(logger.every(mock => !mock.mock.calls.length), true);
  await assert.rejects(flow.start(candidate), /已有首装记录/);
  assert.equal(stats.execs, 1);
});

test('desktop composition without explicit trusted channel authorization never prompts', { timeout: 8000 }, async t => {
  const { connection, target, hostKey, stats } = await fixture(t, 'reject-open');
  const desktop: NativeDesktop = { clientVersion: selection.version, async version() {}, async confirm() { return false; }, async confirmRequest() { return false; } };
  const base = { desktop, connection, target, hostKey, userData: '/unused', async open() { assert.fail('unexpected host open'); } };
  await assert.rejects(nativeUIFlow(base).ordinary!.start(candidate), /批准通道/);
  await assert.rejects(nativeUIFlow({ ...base, ordinaryApproval: { channel, live: () => true, allowInput: () => false,
    async prompt() { assert.fail('unexpected prompt'); } } }).ordinary!.start(candidate), /批准通道/);
  assert.equal(stats.execs, 0);
});
