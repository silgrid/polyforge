import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildHostOpArgv, inspectHostOp, startHostOp, type HostOpRequest, type HostOpTransport } from '../src/main/hostop-transport.ts';
import { lifecycleRequestOffer, sendLifecycleRequest } from '../src/main/remote-install-lifecycle.ts';
import { nativeProgress } from '../src/main/remote-install-native.ts';
import { NativeRemote, type NativeDeps, type NativeIntent } from '../src/shared/native-remote.ts';

const hostDir = '/var/lib/polyforge/station/host';
const from = '0.3.0-rc.5';
const releaseDir = `/opt/polyforge/releases/${from}`;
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
  const f = { calls, account: '0', capability: true, dead: false,
    metadata: { version: from, source }, files: files(), reply: result('{"status":"accepted"}\n'), replyLost: false };
  const transport: HostOpTransport = { async exec(args, stdin) {
    assert.equal(stdin, null);
    calls.push([...args]);
    if (args[0] === 'id') return result(f.account + '\n');
    if (args[0] === 'readlink') return result(`releases/${from}\n`);
    if (args[0] === 'grep') return f.capability ? result() : result('', 1);
    if (args[3] === 'hostop-release') return result(JSON.stringify(f.metadata));
    if (args[3] === 'hostop-read') return args[4].endsWith('/host-op.json') ? (f.files.stateJson === '' ? result('', 44) : result(f.files.stateJson)) : result(f.files.eventJsonl);
    if (args[3] === 'hostop-pid') return f.dead ? result(`${state.bootId}\nabsent\n`) : result(`${state.bootId}\n7 (node) S ${Array(18).fill('0').join(' ')} 10 more\n`);
    if (args[2] === 'request') {
      if (f.replyLost) throw new Error('fixture lost reply');
      return f.reply;
    }
    if (args[0] === '/usr/bin/systemd-run' || args[3] === 'hostop') return result();
    assert.fail('unexpected fixture command');
  } };
  return { f, transport };
}

test('uninstall launches the current release detached for either account', async () => {
  const { f, transport } = fixture();
  assert.deepEqual(buildHostOpArgv(op), argv);
  await startHostOp(transport, 'linux-root', op);
  assert.deepEqual(f.calls.at(-1), ['/usr/bin/systemd-run', `--unit=polyforge-op-${op.id}`, '--collect', '--', ...argv]);
  await startHostOp(transport, 'linux-user', op);
  assert.deepEqual(f.calls.at(-1)?.slice(3), ['hostop', ...argv]);
});

test('uninstall reads the current release, persists its intent after confirmation and then launches', async () => {
  let intent: NativeIntent | null = null;
  const order: string[] = [];
  const deps = {
    newId: () => op.id,
    async exec(args: readonly string[]) {
      if (args[0] === 'readlink') return result(`releases/${from}\n`);
      if (args.join(' ') === `cat -- ${releaseDir}/.release.json`) return result(JSON.stringify({ version: from, source }));
      return result('', 1);
    },
    readIntent: async () => intent,
    writeIntent: async (given: NativeIntent) => { intent = given; order.push('persist'); },
    start: async (given: HostOpRequest) => { assert.deepEqual(given, intent?.op); order.push('start'); },
  } as unknown as NativeDeps;
  const flow = new NativeRemote(deps);
  assert.equal(await flow.uninstallVersion(), from);
  await assert.rejects(flow.uninstall('0.3.0-rc.4', async () => true), /已变更/);
  assert.equal(await flow.uninstall(from, async () => false), false);
  assert.equal(intent, null);
  assert.equal(await flow.uninstall(from, async () => { order.push('confirm'); return true; }), true);
  assert.deepEqual(order, ['confirm', 'persist', 'start']);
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
  for (const override of [{ requestsClosed: true }, { phase: 'stuck' }]) {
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

test('terminal uninstall says the host was removed, with one warning when Serve could not be turned off', async () => {
  const { transport } = fixture();
  const committed = { ...wait, ev: 'committed' };
  const plain = nativeProgress(await inspectHostOp(transport, op, files({}, [committed])), async () => assert.fail('terminal must not replay'), op);
  assert.equal(plain.reason, '已卸载；数据、工作空间和主机列表条目保留。');
  const warned = nativeProgress(await inspectHostOp(transport, op, files({}, [{ ...wait, ev: 'skip', code: 'hostop-serve-off-failed' }, committed])),
    async () => assert.fail('terminal must not replay'), op);
  assert.match(warned.reason ?? '', /Serve 443\/8443 映射未能关闭/);
  const olderTerminal = await inspectHostOp(transport, op, files({}, [{ ...committed, attempt: 1 }]));
  assert.notEqual(olderTerminal.status, 'terminal');
});
