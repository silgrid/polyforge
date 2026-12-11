import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildHostOpArgv, inspectHostOp, resumeHostOp, startHostOp, type HostOpRequest, type HostOpTransport } from '../src/main/hostop-transport.ts';
import { inspectUninstall, lifecycleRequestOffer, sendLifecycleRequest, verifyUninstallStart } from '../src/main/remote-install-lifecycle.ts';
import { nativeProgress } from '../src/main/remote-install-native.ts';
import { NativeRemote, type NativeDeps, type NativeIntent } from '../src/shared/native-remote.ts';

const hostDir = '/var/lib/polyforge/station/host';
const from = '0.3.0-rc.5';
const releaseDir = `/opt/polyforge/releases/${from}`;
const archived = `/opt/polyforge.uninstalled/releases/${from}`;
const source = { type: 'dev', sha256: 'a'.repeat(64) } as const;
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
  const f = { calls, account: '0', archive: false, original: true, capability: true, dead: false,
    metadata: { version: from, source }, files: files(), reply: result('{"status":"accepted"}\n'), replyLost: false };
  const transport: HostOpTransport = { async exec(args, stdin) {
    assert.equal(stdin, null);
    calls.push([...args]);
    if (args[0] === 'id') return result(f.account + '\n');
    if (args[0] === 'readlink') return result(`releases/${from}\n`);
    if (args[0] === 'find') return result(`${f.original ? 'polyforge\n' : ''}${f.archive ? 'polyforge.uninstalled\n' : ''}`);
    if (args[0] === 'grep') return f.capability ? result() : result('', 1);
    if (args[3] === 'hostop-release') return result(JSON.stringify(f.metadata));
    if (args[3] === 'hostop-read') return args[4].endsWith('/host-op.json') ? (f.files.stateJson === '' ? result('', 44) : result(f.files.stateJson)) : result(f.files.eventJsonl);
    if (args[3] === 'hostop-pid') return f.dead ? result(`${state.bootId}\nabsent\n`) : result(`${state.bootId}\n7 (node) S ${Array(18).fill('0').join(' ')} 10 more\n`);
    if (args[2] === 'request') {
      if (f.replyLost) throw new Error('fixture lost reply');
      return f.reply;
    }
    if (args[0] === '/usr/bin/systemd-run') return result();
    assert.fail('unexpected fixture command');
  } };
  return { f, transport };
}

test('uninstall only prepares the capable current root release, and never overwrites the archive slot', async () => {
  const { f, transport } = fixture();
  f.files = { stateJson: '', eventJsonl: '' };
  assert.deepEqual(await inspectUninstall(transport), { version: from, source });
  assert.deepEqual(buildHostOpArgv(op), argv);
  assert.ok(f.calls.some(args => args[3] === 'hostop-release' && args[4] === releaseDir));
  await verifyUninstallStart(transport, op);
  await assert.rejects(startHostOp(transport, 'linux-user', op), /direct root/);
  await startHostOp(transport, 'linux-root', op);
  assert.deepEqual(f.calls.at(-1), ['/usr/bin/systemd-run', `--unit=polyforge-op-${op.id}`, '--collect', '--', ...argv]);
  f.files = files();
  await assert.rejects(verifyUninstallStart(transport, op), /操作记录未结束/);
  f.capability = false;
  assert.equal(await inspectUninstall(transport), undefined);
  f.capability = true;
  f.archive = true;
  assert.equal(await inspectUninstall(transport), undefined);
  f.archive = false;
  f.account = '1000';
  assert.equal(await inspectUninstall(transport), undefined);
  f.account = '0';
  f.metadata = { version: from, source: { ...source, sha256: 'b'.repeat(64) } };
  await assert.rejects(verifyUninstallStart(transport, op), /安装记录/);
  assert.equal(f.calls.filter(args => args[0] === '/usr/bin/systemd-run').length, 1);
});

test('uninstall persists its approved intent before launch and never launches after refusal', async () => {
  let intent: NativeIntent | null = null;
  const order: string[] = [];
  const deps = {
    newId: () => op.id,
    inspectUninstall: async () => ({ version: from, source }),
    readIntent: async () => intent,
    writeIntent: async (given: NativeIntent) => { intent = given; order.push('persist'); },
    verifyUninstall: async (given: HostOpRequest) => { assert.deepEqual(given, op); order.push('recheck'); },
    start: async (given: HostOpRequest) => { assert.deepEqual(given, intent?.op); order.push('start'); },
  } as NativeDeps;
  const flow = new NativeRemote(deps);
  assert.equal(await flow.uninstall(from, async () => false), false);
  assert.equal(intent, null);
  assert.equal(await flow.uninstall(from, async () => { order.push('confirm'); return true; }), true);
  assert.deepEqual(order, ['confirm', 'recheck', 'persist', 'start']);
  assert.deepEqual(intent, { op });
});

test('request controls use only a live, matching, open attempt and send a single strict request', async () => {
  const { f, transport } = fixture();
  const status = await inspectHostOp(transport, op, f.files);
  assert.deepEqual(await lifecycleRequestOffer(transport, op, status), { id: op.id, attempt: 2 });
  assert.equal(await sendLifecycleRequest(transport, hostDir, op, { id: op.id, attempt: 1 }, 'force'), false);
  assert.equal(f.calls.some(args => args[2] === 'request'), false);
  assert.equal(await sendLifecycleRequest(transport, hostDir, op, { id: op.id, attempt: 2 }, 'force'), true);
  assert.deepEqual(f.calls.at(-1), [...argv.slice(0, 2), 'request', '--op', op.id, '--attempt', '2', '--action', 'force']);
  f.reply = result('{"status":"stale"}\n', 1);
  assert.equal(await sendLifecycleRequest(transport, hostDir, op, { id: op.id, attempt: 2 }, 'cancel'), false);
  f.reply = result('{"status":"accepted"}\n', 2);
  await assert.rejects(sendLifecycleRequest(transport, hostDir, op, { id: op.id, attempt: 2 }, 'cancel'), /结果未知/);
  f.replyLost = true;
  await assert.rejects(sendLifecycleRequest(transport, hostDir, op, { id: op.id, attempt: 2 }, 'cancel'), /不会自动重发/);
  assert.equal(f.calls.filter(args => args[2] === 'request').length, 4);
  f.capability = false;
  assert.equal(await lifecycleRequestOffer(transport, op, status), undefined);
  f.capability = true;
  for (const override of [{ requestsClosed: true }, { cmd: [...argv, '--resume'] }, { source: { ...source, sha256: 'b'.repeat(64) } }]) {
    f.files = files(override);
    assert.equal(await lifecycleRequestOffer(transport, op, await inspectHostOp(transport, op, f.files)), undefined);
  }
});

test('same-account requests for rollback keep the original caller and verify the selected target', async () => {
  const { f, transport } = fixture();
  const to = '0.3.0-rc.4';
  const rollback = { ...op, kind: 'rollback', to, snapshot: 'fixture-snapshot', targetSource: source } as const;
  const checked: string[] = [];
  const wrapped: HostOpTransport = { async exec(args, stdin) {
    if (args[3] === 'hostop-release') {
      checked.push(args[4]);
      return result(JSON.stringify(args[4].endsWith(`/${to}`) ? { version: to, source } : f.metadata));
    }
    return transport.exec(args, stdin);
  } };
  f.files = files({ kind: rollback.kind, cmd: buildHostOpArgv(rollback), to, step: 'pause' }, [{ ...wait, step: 'pause' }]);
  assert.equal(await sendLifecycleRequest(wrapped, hostDir, rollback, { id: op.id, attempt: 2 }, 'cancel'), true);
  assert.deepEqual(checked, [releaseDir, `/opt/polyforge/releases/${to}`]);
  assert.deepEqual(f.calls.at(-1), [...argv.slice(0, 2), 'request', '--op', op.id, '--attempt', '2', '--action', 'cancel']);
});

test('only the confirmed retirement cursor can replay via the fixed archive', async () => {
  const { f, transport } = fixture();
  f.dead = true;
  const beforeRetire = await inspectHostOp(transport, op, f.files);
  if (beforeRetire.status !== 'resume') return assert.fail('expected original replay');
  await resumeHostOp(transport, 'linux-root', op, beforeRetire);
  assert.deepEqual(f.calls.at(-1)?.slice(4), [...argv, '--resume']);
  f.archive = true; f.original = false;
  await assert.rejects(resumeHostOp(transport, 'linux-root', op, beforeRetire));
  f.files = files({ step: 'retire-installation' });
  const decision = await inspectHostOp(transport, op, f.files);
  assert.equal(decision.status, 'resume');
  if (decision.status !== 'resume') return assert.fail();
  await resumeHostOp(transport, 'linux-root', op, decision);
  const expected = [`${archived}/runtime/bin/node`, `${archived}/hostop/hostop.mjs`, ...argv.slice(2), '--resume'];
  assert.deepEqual(f.calls.at(-1)?.slice(4), expected);
  await assert.rejects(resumeHostOp(transport, 'linux-root', op, { ...decision, state: { ...decision.state, step: 'uninstall-stop' } }));
  f.original = true;
  await assert.rejects(resumeHostOp(transport, 'linux-root', op, decision));
  f.original = false;
  f.account = '1000';
  await assert.rejects(resumeHostOp(transport, 'linux-root', op, decision));
  f.account = '0';
  f.files = files({ step: 'retire-installation', pidStart: '11' });
  await assert.rejects(resumeHostOp(transport, 'linux-root', op, decision));
  f.files = files({ step: 'retire-installation' });
  f.metadata = { version: from, source: { ...source, sha256: 'b'.repeat(64) } };
  await assert.rejects(resumeHostOp(transport, 'linux-root', op, decision));
  assert.equal(f.calls.filter(args => args[0] === '/usr/bin/systemd-run').length, 2);
});

test('terminal uninstall maps retained files and the specific unchanged Serve mapping', async () => {
  const { transport } = fixture();
  const events = [{ ...wait, attempt: 1, ev: 'skip', code: 'hostop-serve-node-changed' },
    { ...wait, ev: 'skip', code: 'hostop-serve-8443-not-owned' }, { ...wait, ev: 'committed', code: 'hostop-installation-retained' }];
  const status = await inspectHostOp(transport, op, files({}, events));
  const progress = nativeProgress(status, async () => assert.fail('terminal must not replay'), op);
  assert.match(progress.reason ?? '', /\/opt\/polyforge\.uninstalled/);
  assert.match(progress.reason ?? '', /8443.*未改动/);
  assert.doesNotMatch(progress.reason ?? '', /节点名称/);
  const replacement = await inspectHostOp(transport, op, files({ cmd: [...argv, '--resume'] }, events));
  assert.equal(replacement.status, 'command-mismatch');
  const olderTerminal = await inspectHostOp(transport, op, files({}, [{ ...events[2], attempt: 1 }]));
  assert.notEqual(olderTerminal.status, 'terminal');
});
