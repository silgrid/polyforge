// The embedded node's supervisor (main/tsnode.ts) over a fake child process that speaks the tsnode protocol: started
// on boot, its proxy announced per process run, restarted with its allowlist after a crash, stopped with the app, its
// requests queued one type at a time (the protocol answers by type alone). Every request is answered only once it is
// out (the real node answers a line, never a call before it), so each test lets the write land first.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { Tsnode } from '../src/main/tsnode.ts';
import type { TsnodeChild, TsnodeProxy, TsnodeSpawn } from '../src/main/tsnode.ts';

type Fake = {
  child: TsnodeChild;
  written: string[];
  /** One protocol line out of the fake node. */
  out(object: unknown): void;
  /** The process is gone (a crash, or the app's SIGTERM answered). */
  exit(): void;
  killed: string | undefined;
};

/** The binary is real (boot checks it exists) but never run: spawn is replaced, so only the protocol happens here. */
function fakeSpawns(): { spawn: TsnodeSpawn; children: Fake[] } {
  const children: Fake[] = [];
  const spawn: TsnodeSpawn = (binary, args) => {
    assert.ok(binary);
    assert.deepEqual(args, []);
    const written: string[] = [];
    const stdout = new EventEmitter();
    let exited: (() => void) | undefined;
    const fake: Fake = {
      child: {
        stdout: { on: (event, listener) => { assert.equal(event, 'data'); stdout.on(event, listener); } },
        stdin: { writable: true, write: (chunk: string) => { written.push(chunk); return true; } },
        once: (event, listener) => { assert.equal(event, 'exit'); exited = listener; },
        kill: signal => { fake.killed = signal ?? 'SIGTERM'; },
      },
      written,
      out: object => stdout.emit('data', Buffer.from(`${JSON.stringify(object)}\n`)),
      exit: () => { stdout.removeAllListeners(); exited?.(); },
      killed: undefined,
    };
    children.push(fake);
    return fake.child;
  };
  return { spawn, children };
}

const requestsOf = (fake: Fake) => fake.written.map(text => JSON.parse(text) as Record<string, unknown>);
/** The supervisor's writes and continuations happen in microtasks; a short wait lets them land. */
const settle = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));

test('the node is started on boot, its proxy announced, and a crash restarts it with its allowlist again', async () => {
  const proxies: TsnodeProxy[] = [];
  const { spawn, children } = fakeSpawns();
  const node = new Tsnode({ binary: process.execPath, dir: '/node-state', restartMs: 20, spawn,
    onProxy: proxy => proxies.push(proxy) });
  node.boot();
  await settle();
  assert.equal(children.length, 1);
  const first = children[0];
  assert.deepEqual(requestsOf(first), [{ type: 'start', dir: '/node-state', hostname: '', controlURL: '', authKey: '' }]);
  first.out({ type: 'start', ok: true });
  await settle();
  first.out({ type: 'proxy', addr: '127.0.0.1:52049', user: 'pf-1', pass: 'p' });
  assert.deepEqual(node.currentProxy(), { addr: '127.0.0.1:52049', user: 'pf-1', pass: 'p' });
  const sending = node.setTargets(['host.tailnet.ts.net:443', 'host.tailnet.ts.net:8443']);
  await settle();
  assert.deepEqual(requestsOf(first).map(request => request.type), ['start', 'targets']);
  assert.deepEqual(requestsOf(first)[1].list, ['host.tailnet.ts.net:443', 'host.tailnet.ts.net:8443']);
  first.out({ type: 'targets', ok: true });
  await sending;

  // A crash: the child is gone, and a new one starts with the node's state and its whole allowlist again.
  first.exit();
  await settle(80);
  assert.equal(children.length, 2);
  const second = children[1];
  assert.deepEqual(requestsOf(second).map(request => request.type), ['start']);
  second.out({ type: 'start', ok: true });
  await settle();
  second.out({ type: 'proxy', addr: '127.0.0.1:53171', user: 'pf-2', pass: 'q' });
  assert.deepEqual(node.currentProxy(), { addr: '127.0.0.1:53171', user: 'pf-2', pass: 'q' });
  assert.deepEqual(proxies.map(proxy => proxy.addr), ['127.0.0.1:52049', '127.0.0.1:53171']);
  await settle();
  assert.deepEqual(requestsOf(second).map(request => request.type), ['start', 'targets']);
  assert.deepEqual(requestsOf(second)[1].list, ['host.tailnet.ts.net:443', 'host.tailnet.ts.net:8443']);
  second.out({ type: 'targets', ok: true });
  await settle();

  // The app's end: a SIGTERM the node answers by exiting, and no restart after it.
  node.stop();
  assert.equal(second.killed, 'SIGTERM');
  second.exit();
  await settle(80);
  assert.equal(children.length, 2);
});

test('an unchanged allowlist is not sent again', async () => {
  const { spawn, children } = fakeSpawns();
  const node = new Tsnode({ binary: process.execPath, dir: '/n', restartMs: 20, spawn });
  node.boot();
  const child = children[0];
  await settle();
  child.out({ type: 'start', ok: true });
  await settle();
  const first = node.setTargets(['a.ts.net:443']);
  await settle();
  child.out({ type: 'targets', ok: true });
  await first;
  assert.deepEqual(requestsOf(child).map(request => request.type), ['start', 'targets']);
  // The same list again goes nowhere; a different one goes out whole, not as a change.
  await node.setTargets(['a.ts.net:443']);
  await settle();
  assert.deepEqual(requestsOf(child).map(request => request.type), ['start', 'targets']);
  const third = node.setTargets(['a.ts.net:443', 'a.ts.net:8443']);
  await settle();
  assert.deepEqual(requestsOf(child).map(request => request.type), ['start', 'targets', 'targets']);
  child.out({ type: 'targets', ok: true });
  await third;
  node.stop();
});

test('requests queue one type at a time, each answered once, and failures reject', async () => {
  const { spawn, children } = fakeSpawns();
  const node = new Tsnode({ binary: process.execPath, dir: '/n', restartMs: 20, spawn });
  node.boot();
  const child = children[0];
  await settle();
  child.out({ type: 'start', ok: true });
  await settle();
  const firstLogin = node.login();
  const secondLogin = node.login();
  await settle();
  assert.deepEqual(requestsOf(child).map(request => request.type), ['start', 'login'], 'the second waits for the first');
  child.out({ type: 'login', ok: true });
  await firstLogin;
  await settle();
  assert.deepEqual(requestsOf(child).map(request => request.type), ['start', 'login', 'login']);
  child.out({ type: 'login', ok: false, error: 'not logged in to any control server' });
  await assert.rejects(secondLogin, /not logged in to any control server/);
  const refused = node.node();
  await settle();
  child.out({ type: 'node', ok: false, error: 'the node is not running' });
  await assert.rejects(refused, /the node is not running/);
  const probing = node.probe('host.tailnet.ts.net:443', 5000);
  await settle();
  child.out({ type: 'probe', ok: true, result: { ok: true, ms: 12, attempts: 1 } });
  assert.deepEqual(await probing, { ok: true, ms: 12, attempts: 1 });
  const asked = node.node();
  await settle();
  child.out({ type: 'node', ok: true, node: { state: 'Running', loginName: 'a@b.c', tailnet: 't', magicDNSSuffix: 't.ts.net',
    dnsName: 'x.t.ts.net', ip4: '100.64.0.1', keyExpiry: '', keyExpired: false } });
  assert.equal((await asked).loginName, 'a@b.c');
  node.stop();
});

test('state events carry the node\'s view, and a wait ends when it changes', async () => {
  const { spawn, children } = fakeSpawns();
  const node = new Tsnode({ binary: process.execPath, dir: '/n', restartMs: 20, spawn });
  node.boot();
  const child = children[0];
  await settle();
  child.out({ type: 'start', ok: true });
  await settle();
  child.out({ type: 'state', state: 'NeedsLogin', authURL: 'https://login.tailscale.com/a/1a2b3c' });
  assert.equal(node.authURL(), 'https://login.tailscale.com/a/1a2b3c');
  assert.equal(node.running(), false);
  const up = node.wait(() => node.running(), 2_000);
  child.out({ type: 'state', state: 'Running', authURL: '', info: { state: 'Running', loginName: 'a@b.c', tailnet: 't',
    magicDNSSuffix: 't.ts.net', dnsName: 'x.t.ts.net', ip4: '100.64.0.1', keyExpiry: '2027-01-01T00:00:00Z', keyExpired: false } });
  assert.equal(await up, true);
  assert.equal(node.running(), true);
  assert.equal(node.info()?.loginName, 'a@b.c');
  assert.equal(node.info()?.keyExpiry, '2027-01-01T00:00:00Z');
  assert.equal(await node.wait(() => false, 10), false, 'a wait nothing satisfies ends at its timeout');
  node.stop();
});

test('a boot without the binary starts nothing, and a request before the node is up fails', async () => {
  const { spawn, children } = fakeSpawns();
  const node = new Tsnode({ binary: '/fixture-no-such-binary', dir: '/n', restartMs: 20, spawn });
  node.boot();
  await settle();
  assert.equal(children.length, 0);
  await assert.rejects(node.node(), /the embedded Tailscale node is not running/);
});
