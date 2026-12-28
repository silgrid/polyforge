import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildHostOpArgv, inspectHostOp, readHostRecords, startHostOp, type HostOpRequest, type HostOpTransport } from '../src/main/hostop-transport.ts';
import { lifecycleRequestOffer, sendLifecycleRequest } from '../src/main/remote-install-lifecycle.ts';
import { nativeProgress } from '../src/main/remote-install-native.ts';
import { deletedReason, NativeRemote } from '../src/main/native-remote.ts';
import type { NativeDeps, NativeIntent } from '../src/shared/native-remote.ts';

const hostDir = '/var/lib/polyforge/station/host';
const from = '0.3.0-rc.5';
const releaseDir = `/opt/polyforge/releases/${from}`;
const source = { type: 'channel', sha256: 'a'.repeat(64) } as const;
const op = { kind: 'uninstall', id: 'fixture-op', releaseDir, client: 'desktop', from, releaseSource: source } as const;
const argv = [`${releaseDir}/runtime/bin/node`, `${releaseDir}/hostop/hostop.mjs`, 'uninstall', '--op', op.id, '--from', from, '--client', op.client];
const state = { v: 1, id: op.id, kind: op.kind, cmd: argv, pid: 7, pidStart: '10', bootId: '10101010-2020-3030-4040-505050505050',
  attempt: 2, phase: 'running', step: 'uninstall-pause', client: op.client, source, from } as const;
const wait = { t: '2026-12-11T18:00:00Z', attempt: 2, step: state.step, ev: 'wait', detail: 'host-busy' } as const;
const files = (override = {}, events: readonly unknown[] = [wait]) => ({ stateJson: JSON.stringify({ ...state, ...override }),
  eventJsonl: events.map(event => JSON.stringify(event) + '\n').join('') });
const result = (stdout = '', code = 0, stderr = '') => ({ code, stdout, stderr });

function fixture() {
  const calls: string[][] = [];
  const f = { calls, dead: false, metadata: { version: from, source }, files: files(), reply: result('{"status":"accepted"}\n') };
  const transport: HostOpTransport = { async exec(args, stdin) {
    assert.equal(stdin, null);
    calls.push([...args]);
    if (args[0] === 'readlink') return result(`releases/${from}\n`);
    if (args[3] === 'hostop-release') return result(JSON.stringify(f.metadata));
    if (args[3] === 'hostop-read') return args[4].endsWith('/host-op.json') ? (f.files.stateJson === '' ? result('', 44) : result(f.files.stateJson)) : result(f.files.eventJsonl);
    if (args[3] === 'hostop-pid') return f.dead ? result(`${state.bootId}\nabsent\n`) : result(`${state.bootId}\n7 (node) S ${Array(18).fill('0').join(' ')} 10 more\n`);
    if (args[2] === 'request') return f.reply;
    if (args[3] === 'hostop') return result();
    assert.fail('unexpected fixture command');
  } };
  return { f, transport };
}

test('uninstall launches the current release detached for either account', async () => {
  const { f, transport } = fixture();
  assert.deepEqual(buildHostOpArgv(op), argv);
  await startHostOp(transport, 'linux-root', op);
  assert.deepEqual(f.calls.at(-1)?.slice(3), ['hostop', ...argv]);
  const root = f.calls.at(-1);
  await startHostOp(transport, 'linux-user', op);
  assert.deepEqual(f.calls.at(-1), root);
});

test('a detached launch that exits nonzero carries launch-exit, and release verification carries layout or digest', async () => {
  const broken: HostOpTransport = { async exec(args) {
    return args[3] === 'hostop-release'
      ? result(JSON.stringify({ version: from, source })) : result('', 7);
  } };
  await assert.rejects(startHostOp(broken, 'linux-root', op),
    (error: Error & { code?: string }) => error.code === 'launch-exit' && /exited with 7/.test(error.message));
  for (const [meta, code] of [[{ version: from, source: { type: 'channel', sha256: 'b'.repeat(64) } }, 'digest'],
    [{ version: '0.3.0-rc.4', source }, 'layout']] as const) {
    const bad: HostOpTransport = { async exec(args) { return args[3] === 'hostop-release' ? result(JSON.stringify(meta)) : result(); } };
    await assert.rejects(startHostOp(bad, 'linux-root', op), (error: Error & { code?: string }) => error.code === code);
  }
});

test('uninstall reads the current release, persists its intent after confirmation and then launches', async () => {
  let intent: NativeIntent | null = null;
  const order: string[] = [];
  const deps = {
    newId: () => op.id,
    async exec(args: readonly string[]) {
      if (args[0] === 'readlink') return result(`releases/${from}\n`);
      if (args.join(' ') === `cat -- ${releaseDir}/.release.json`) return result(JSON.stringify({ version: from, source }));
      if (args.join(' ') === 'uname -n') return result('box\n');
      return result('', 1);
    },
    readIntent: async () => intent,
    writeIntent: async (given: NativeIntent) => { intent = given; order.push('persist'); },
    start: async (given: HostOpRequest) => { assert.deepEqual(given, intent?.op); order.push('start'); },
  } as unknown as NativeDeps;
  const flow = new NativeRemote(deps);
  assert.deepEqual(await flow.manage(), { version: from, hostname: 'box', snapshots: [] });
  await assert.rejects(flow.uninstall('0.3.0-rc.4', async () => true), /已变更/);
  assert.equal(await flow.uninstall(from, async () => false), false);
  assert.equal(intent, null);
  assert.equal(await flow.uninstall(from, async () => { order.push('confirm'); return true; }), true);
  assert.deepEqual(order, ['confirm', 'persist', 'start']);
  assert.deepEqual(intent, { op });
});

test('request controls appear only while the pause step waits, and send one request to the operation script', async () => {
  const { f, transport } = fixture();
  const status = await inspectHostOp(transport, hostDir, op, f.files);
  assert.deepEqual(lifecycleRequestOffer(op, status), { id: op.id, attempt: 2 });
  assert.equal(await sendLifecycleRequest(transport, op, { id: op.id, attempt: 2 }, 'force'), true);
  assert.deepEqual(f.calls.at(-1), [...argv.slice(0, 2), 'request', '--op', op.id, '--attempt', '2', '--action', 'force']);
  f.reply = result('{"status":"stale"}\n', 1);
  assert.equal(await sendLifecycleRequest(transport, op, { id: op.id, attempt: 2 }, 'cancel'), false);
  f.reply = result('', 2, 'hostop-use-versioned-bundle');
  await assert.rejects(sendLifecycleRequest(transport, op, { id: op.id, attempt: 2 }, 'cancel'), /hostop-use-versioned-bundle/);
  assert.equal(await sendLifecycleRequest(transport, op, { id: 'other', attempt: 2 }, 'cancel'), false);
  for (const override of [{ requestsClosed: true }, { step: 'uninstall-stop' }]) {
    f.files = files(override);
    assert.equal(lifecycleRequestOffer(op, await inspectHostOp(transport, hostDir, op, f.files)), undefined);
  }
  f.files = files({}, [{ ...wait, ev: 'start' }]);
  assert.equal(lifecycleRequestOffer(op, await inspectHostOp(transport, hostDir, op, f.files)), undefined);
});

test('a request for an adopted operation runs the recorded command\'s own entry', async () => {
  const { f, transport } = fixture();
  // A rollback adopted from a dead owner's record has no snapshot to rebuild a launch argv from; its recorded command line is
  // the entry its requests must run.
  const adopted = { id: op.id, kind: 'rollback' as const, client: op.client, releaseDir,
    cmd: [...argv.slice(0, 2), 'rollback', '--op', op.id, '--to', from, '--client', op.client],
    releaseSource: source, to: from };
  assert.equal(await sendLifecycleRequest(transport, adopted, { id: op.id, attempt: 2 }, 'force'), true);
  assert.deepEqual(f.calls.at(-1), [...adopted.cmd.slice(0, 2), 'request', '--op', op.id, '--attempt', '2', '--action', 'force']);
});

test('a terminal uninstall says the host was removed; an install failure names its code', async () => {
  const { transport } = fixture();
  const committed = { ...wait, ev: 'committed' };
  const plain = nativeProgress(await inspectHostOp(transport, hostDir, op, files({}, [committed])), async () => assert.fail('terminal must not replay'), op);
  assert.equal(plain.reason, '已卸载；数据、工作空间和主机列表条目保留。');
  const olderTerminal = await inspectHostOp(transport, hostDir, op, files({}, [{ ...committed, attempt: 1 }]));
  assert.notEqual(olderTerminal.status, 'terminal');
  const install = { ...op, kind: 'install', to: from } as const;
  for (const [code, sentence] of [
    ['hostop-aihub-port-invalid', /AIHub 端口/],
  ] as const) {
    const failed = { ...wait, step: 'verify', ev: 'failed', code };
    const view = nativeProgress(await inspectHostOp(transport, hostDir, install, files({}, [failed])), async () => assert.fail('terminal must not replay'), install);
    assert.equal(view.status, 'failed');
    assert.match(view.reason ?? '', sentence);
  }
  const unknown = nativeProgress(await inspectHostOp(transport, hostDir, install, files({}, [{ ...wait, step: 'verify', ev: 'failed', code: 'hostop-other' }])),
    async () => assert.fail('terminal must not replay'), install);
  assert.equal(unknown.reason, undefined);
});

const snapshots = '/var/lib/polyforge/station/aihub/snapshots';
function managed() {
  let intent: NativeIntent | null = null;
  const calls: string[] = [];
  const host = { state: true, progress: { status: 'running', events: [] } as Awaited<ReturnType<NativeDeps['poll']>> };
  const deps = {
    newId: () => op.id,
    async exec(args: readonly string[]) {
      const line = args.join(' ');
      calls.push(line);
      if (args[0] === 'readlink') return result(`releases/${from}\n`);
      if (line === `cat -- ${releaseDir}/.release.json`) return result(JSON.stringify({ version: from, source }));
      if (line === 'uname -n') return result('box\n');
      if (line.startsWith(`find ${snapshots} `)) return result('20261211T093210Z-a/manifest.json\n20261212T093210Z-b/manifest.json\nx.partial/manifest.json\n');
      if (line === 'test -e /var/lib/polyforge/station') return result('', host.state ? 0 : 1);
      if (line === 'rm -rf -- /var/lib/polyforge/station') { host.state = false; return result(); }
      return result('', 1);
    },
    readIntent: async () => intent,
    writeIntent: async (given: NativeIntent) => { intent = given; },
    start: async () => {},
    poll: async () => host.progress,
  } as unknown as NativeDeps;
  return { flow: new NativeRemote(deps), deps, calls, host, get intent() { return intent; } };
}

test('AIHub operations and a data-deleting uninstall launch the current release with their own flags', async () => {
  const f = managed();
  assert.deepEqual(await f.flow.manage(), { version: from, hostname: 'box', snapshots: ['20261212T093210Z-b', '20261211T093210Z-a'] });
  await assert.rejects(f.flow.aihub('aihub-restore', 'missing', async () => true), /快照不存在/);
  assert.equal(await f.flow.aihub('aihub-delete', undefined, async () => false), false);
  assert.equal(f.intent, null);
  const confirmed: string[] = [];
  assert.equal(await f.flow.aihub('aihub-restore', '20261211T093210Z-a', async version => { confirmed.push(version); return true; }), true);
  assert.deepEqual(confirmed, [from]);
  const restore = f.intent!.op as HostOpRequest;
  assert.deepEqual(buildHostOpArgv(restore), [...argv.slice(0, 2), 'aihub-restore', '--op', op.id, '--client', 'desktop', '--snapshot', '20261211T093210Z-a']);
  f.host.progress = { status: 'committed', events: [] };
  await f.flow.aihub('aihub-clear', undefined, async () => true);
  assert.deepEqual(buildHostOpArgv(f.intent!.op as HostOpRequest), [...argv.slice(0, 2), 'aihub-clear', '--op', op.id, '--client', 'desktop']);
  await f.flow.uninstall(from, async () => true, true);
  assert.deepEqual(buildHostOpArgv(f.intent!.op as HostOpRequest), [...argv, '--delete-data']);
  const aihubOp = { ...restore, kind: 'aihub-delete' } as HostOpRequest;
  const pausing = { ...state, kind: 'aihub-delete', step: 'aihub-pause' };
  const { transport } = fixture();
  assert.deepEqual(lifecycleRequestOffer(aihubOp, await inspectHostOp(transport, hostDir, aihubOp, files(pausing))), { id: op.id, attempt: 2 });
});

test('a readdress launches the current release, naming its address and an optional certificate rotation', async () => {
  const f = managed();
  await f.flow.readdress('box.example', true);
  const op = f.intent!.op as HostOpRequest;
  assert.deepEqual(op, { kind: 'readdress', id: op.id, from, address: 'box.example', rotateCert: true,
    client: 'desktop', releaseDir, releaseSource: source });
  assert.deepEqual(buildHostOpArgv(op), [
    `${releaseDir}/runtime/bin/node`, `${releaseDir}/hostop/hostop.mjs`,
    'readdress', '--op', op.id, '--client', 'desktop', '--address', 'box.example', '--rotate-cert',
  ]);
  f.host.progress = { status: 'committed', events: [] };
  await f.flow.readdress('192.0.2.10', false);
  const plain = f.intent!.op as HostOpRequest;
  assert.ok(plain.kind === 'readdress' && plain.rotateCert === undefined && plain.address === '192.0.2.10');
  assert.deepEqual(buildHostOpArgv(plain).slice(-2), ['--address', '192.0.2.10']);
});

test('polling a committed readdress carries the marker, whichever session polls it', async () => {
  const f = managed();
  await f.flow.readdress('box.example', true);
  f.host.progress = { status: 'committed', events: [] };
  // A session that never started the operation still learns what committed, so the saved record can move even after the
  // dialog that began the readdress closed.
  const other = new NativeRemote(f.deps);
  assert.deepEqual(await other.poll(), { status: 'committed', readdress: true, op: { id: op.id, kind: 'readdress' }, events: [] });
  // An operation of another kind never claims the marker.
  await f.flow.uninstall(from, async () => true);
  assert.equal((await f.flow.poll())?.readdress, undefined);
});

test('a data-deleting uninstall finishes by removing <state>, and a host without <state> reads as done', async () => {
  const f = managed();
  f.host.progress = { status: 'committed', events: [] };
  await f.flow.uninstall(from, async () => true, true);
  f.host.progress = { status: 'committed', reason: deletedReason, events: [] };
  assert.equal((await f.flow.poll())?.reason, deletedReason);
  assert.equal(f.host.state, false);
  assert(f.calls.includes('rm -rf -- /var/lib/polyforge/station'));
  f.calls.length = 0;
  f.host.progress = { status: 'waiting', events: [] };
  assert.deepEqual(await f.flow.poll(), { status: 'committed', reason: deletedReason,
    op: { id: op.id, kind: 'uninstall' }, events: [] });
  assert(!f.calls.some(line => line.startsWith('rm ')));
  f.host.state = true;
  assert.equal((await f.flow.poll())?.status, 'waiting');
  const terminal = nativeProgress({ status: 'terminal', event: { ...wait, ev: 'committed' }, events: [] }, async () => {}, { ...op, deleteData: true });
  assert.equal(terminal.reason, deletedReason);
});

test('a stuck record whose owner is gone is an interruption, and host artifacts report each record', async () => {
  const { f, transport } = fixture();
  f.files = files({ phase: 'stuck' }, []);
  f.dead = true;
  assert.equal((await inspectHostOp(transport, hostDir, op, f.files)).status, 'interrupted');
  f.dead = false;
  assert.equal((await inspectHostOp(transport, hostDir, op, f.files)).status, 'stuck');
  const reading: HostOpTransport = { async exec(args) {
    assert.equal(args[3], 'hostop-artifacts');
    return result('{"state":1,"events":0,"archive":1}\n');
  } };
  assert.deepEqual(await readHostRecords(reading, hostDir, op.id), { state: true, events: false, archive: true });
});
