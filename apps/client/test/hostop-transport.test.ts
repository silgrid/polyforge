// carries: apps/client/src/main/hostop-transport.ts
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  buildHostOpArgv, buildHostOpLaunch, inspectHostOp, parseHostOpEvents, parseHostOpState,
  pollHostOp, requestHostOp, resumeHostOp, startHostOp,
  type ExecResult, type HostOpRequest, type HostOpSource, type HostOpTransport,
} from '../src/main/hostop-transport.ts';

const op = {
  id: 'op_20261211T093000Z_ab12', kind: 'upgrade',
  releaseDir: "/opt/Bundle O'Brien; $HOME %n/releases/0.3.0-rc.6/", to: '0.3.0-rc.6', client: 'owner mbp',
  releaseSource: { type: 'channel', sha256: 'ab'.repeat(32) },
} as const satisfies HostOpRequest;
const other = { ...op, id: 'op_20261211T093001Z_cd34' };
const cmd = [
  "/opt/Bundle O'Brien; $HOME %n/releases/0.3.0-rc.6/runtime/bin/node",
  "/opt/Bundle O'Brien; $HOME %n/releases/0.3.0-rc.6/hostop/hostop.mjs",
  'upgrade', '--op', op.id, '--to', op.to, '--client', op.client,
];
const pidStart = '42730016';
const bootId = '12345678-abcd-abcd-abcd-123456789012';
const state = {
  v: 1, id: String(op.id), kind: op.kind as HostOpRequest['kind'], from: '0.3.0-rc.5', to: String(op.to),
  source: op.releaseSource as HostOpSource, cmd, pid: 41237, pidStart, bootId, attempt: 1,
  client: op.client, phase: 'running', step: 'migrate', touched: true,
  snapshot: '20261211T093210Z-0.3.0-rc.5-to-0.3.0-rc.6', created: [op.releaseDir], startedAt: '2026-12-11T09:30:00Z',
};
const event = (ev: string, extra = {}) => ({
  t: '2026-12-11T09:30:00Z', attempt: 1, step: 'migrate', ev, detail: 'fixture detail', ...extra,
});
const jsonl = (...events: object[]) => events.map(e => `${JSON.stringify(e)}\n`).join('');
const success = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });

function fakeHost(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hostop-transport-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = join(dir, 'host');
  mkdirSync(join(host, 'ops'), { recursive: true });
  const lock = join(host, 'host-op.json');
  const log = (id: string) => join(host, 'ops', `${id}.jsonl`);
  const read = (path: string) => {
    try { return readFileSync(path, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return null;
    }
  };
  const readLock = () => {
    const text = read(lock);
    return text === null ? null : JSON.parse(text) as typeof state;
  };
  const save = (next: typeof state) => {
    writeFileSync(`${lock}.tmp`, JSON.stringify(next));
    renameSync(`${lock}.tmp`, lock);
  };
  const append = (id: string, ...events: object[]) => appendFileSync(log(id), jsonl(...events));
  const processes = new Map<number, string>();
  let pid = state.pid - 1;
  let starts = 0;
  const calls: string[][] = [];
  const accountPrefix = ['/bin/sh', '-c', 'exec /usr/bin/setsid -f /usr/bin/nohup /usr/bin/env -u NODE_OPTIONS -u NODE_PATH "$@" </dev/null >/dev/null 2>&1', 'hostop'];
  let source = op.releaseSource.sha256;
  const connect = ({ dropLaunchReply = false, probeReply, beforeProbe }: {
    dropLaunchReply?: boolean; probeReply?: ExecResult; beforeProbe?: () => void;
  } = {}) => {
    let connected = true;
    const transport: HostOpTransport = {
      async exec(argv, stdin) {
        if (!connected) throw new Error('disconnected');
        assert.equal(stdin, null);
        calls.push([...argv]);
        if (argv[3] === 'hostop-pid') {
          const actual = Number(argv[4]);
          beforeProbe?.();
          const start = processes.get(actual);
          return probeReply ?? success(`${bootId}\n${start ? `${actual} (host ) op) S ${'0 '.repeat(18)}${start} 0` : 'absent'}\n`);
        }
        if (argv[3] === 'hostop-release') {
          assert.equal(argv[4], op.releaseDir.slice(0, -1));
          return success(JSON.stringify({ version: op.to, source: { ...op.releaseSource, sha256: source } }));
        }
        if (argv[3] === 'hostop-read') {
          const text = read(argv[4]!);
          return text === null ? { code: 44, stdout: '', stderr: '' } : success(text);
        }
        assert.deepEqual(argv.slice(0, accountPrefix.length), accountPrefix);
        const launch = argv.slice(accountPrefix.length);
        const id = launch[4]!;
        assert.deepEqual(launch.slice(0, cmd.length), cmd.with(4, id));
        const resume = launch.length > cmd.length;
        assert.deepEqual(launch.slice(cmd.length), resume ? ['--resume'] : []);
        const active = readLock();
        if (active && (processes.has(active.pid) || !resume || active.id !== id)) {
          if (active.id !== id) append(id, event('failed', { attempt: 0, step: 'lock', code: 'busy', detail: active.client }));
        } else {
          const pidStart = String(42730016 + starts);
          processes.set(++pid, pidStart);
          save({ ...(active ?? state), id, cmd: launch.slice(0, cmd.length), pid, pidStart });
          starts++;
          append(id, event('start'));
        }
        if (dropLaunchReply) {
          connected = false;
          throw new Error('disconnected after launch');
        }
        return success();
      },
    };
    return { transport, disconnect() { connected = false; } };
  };
  return {
    host, connect, calls, save, append, processes,
    changeRelease(sha256: string) { source = sha256; },
    get starts() { return starts; },
    files: (id: string = op.id) => ({ stateJson: read(lock), eventJsonl: read(log(id)) ?? '' }),
    stop() { processes.delete(readLock()!.pid); },
    finish(ev: string, releaseLock = true) {
      const active = readLock()!;
      append(active.id, event(ev, { attempt: active.attempt, step: active.step }));
      if (releaseLock) renameSync(lock, join(host, 'host-op.last.json'));
      processes.delete(active.pid);
    },
  };
}

const launch = (op: HostOpRequest) => buildHostOpLaunch('linux-user', buildHostOpArgv(op)).argv;

test('launch plans preserve argument boundaries across root, user and local modes', () => {
  const argv = buildHostOpArgv(op);
  assert.deepEqual(argv, cmd);
  assert.throws(() => buildHostOpLaunch('linux-root', argv), /invalid systemd/);
  const root = buildHostOpArgv({ ...op, releaseDir: `/opt/polyforge/releases/${op.to}` });
  assert.deepEqual(buildHostOpLaunch('linux-root', root), {
    method: 'exec', argv: ['/usr/bin/systemd-run', `--unit=polyforge-op-${op.id}`, '--collect', '--', ...root],
  });
  assert.deepEqual(buildHostOpLaunch('linux-user', argv), {
    method: 'exec', argv: ['/bin/sh', '-c', 'exec /usr/bin/setsid -f /usr/bin/nohup /usr/bin/env -u NODE_OPTIONS -u NODE_PATH "$@" </dev/null >/dev/null 2>&1',
      'hostop', ...cmd],
  });
  assert.deepEqual(buildHostOpLaunch('local', argv), {
    method: 'spawn', argv: cmd, options: { detached: true, stdio: 'ignore' },
  });
  assert.deepEqual(buildHostOpArgv({ ...op, kind: 'install', releaseDir: `/opt/polyforge/./releases//${op.to}`, port: 30141, remote: true }), [
    ...root.slice(0, 2), 'install', ...root.slice(3), '--port', '30141', '--remote',
  ]);
  assert.deepEqual(buildHostOpArgv({ ...op, kind: 'rollback', to: '0.3.0-rc.5', snapshot: 'snap+1', targetSource: op.releaseSource }), [
    ...cmd.slice(0, 2), 'rollback', ...cmd.slice(3).with(3, '0.3.0-rc.5'), '--snapshot', 'snap+1',
  ]);
  for (const id of ['../escape', 'op_../escape', 'op_bad;id', 'op_bad\n']) {
    assert.throws(() => buildHostOpArgv({ ...op, id }), /invalid host-op id/);
  }
  for (const releaseDir of ['relative', '/', '/opt/release/../other', '/bad\0arg']) {
    assert.throws(() => buildHostOpArgv({ ...op, releaseDir }), /invalid release directory/);
  }
  assert.throws(() => buildHostOpArgv({ ...op, to: '--resume' }), /invalid target version/);
  assert.throws(() => buildHostOpArgv({ ...op, to: '1.2.3' }), /invalid target version/);
  assert.throws(() => buildHostOpArgv({ ...op, client: 'invalid\n' }), /invalid client/);
  assert.throws(() => buildHostOpArgv({ ...op, kind: 'install', port: 8419 }), /invalid host port/);
});

test('parses v1 state and complete events, without interpreting detail as arguments', () => {
  assert.deepEqual(parseHostOpState(JSON.stringify(state)), {
    v: 1, id: op.id, kind: 'upgrade', cmd, pid: state.pid, pidStart, bootId, attempt: 1, phase: 'running', step: 'migrate', client: op.client,
    source: op.releaseSource, from: state.from, to: state.to,
  });
  for (const invalid of [{ v: 2 }, { pid: '41237' }, { pid: 0 }, { pidStart: 'unknown' }, { cmd: ['/node', 7] }, { phase: 'done' }]) {
    assert.throws(() => parseHostOpState(JSON.stringify({ ...state, ...invalid })), /invalid host-op state/);
  }
  const failed = event('failed', { code: 'busy', detail: "$(printf 'not a command')" });
  const progress = event('start', { t: '2026-12-11T09:29:59Z' });
  assert.deepEqual(parseHostOpEvents(jsonl(failed, progress) + '{"t":'), [failed, progress]);
  assert.deepEqual(parseHostOpEvents(JSON.stringify(event('committed'))), []);
  assert.throws(() => parseHostOpEvents(jsonl(failed) + '{invalid}\n'), /invalid host-op event/);
});

test('last event wins over stale or unreadable lock; older terminal events do not win', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  for (const ev of ['failed', 'rolled-back', 'committed']) {
    const last = event(ev), wait = event('wait');
    assert.deepEqual(await inspectHostOp(transport, op, {
      stateJson: ev === 'failed' ? JSON.stringify(state) : '{broken', eventJsonl: jsonl(wait, last) + '{"t":',
    }), { status: 'terminal', event: last, events: [wait, last] });
  }
  await assert.rejects(inspectHostOp(transport, op, { stateJson: '{broken', eventJsonl: jsonl(event('failed')) }), /invalid host-op state/);
  assert.equal(host.calls.length, 0);
  host.save(state);
  host.processes.set(state.pid, pidStart);
  host.append(op.id, event('failed'), event('start', { t: '2026-12-11T09:29:59Z' }));
  assert.equal((await inspectHostOp(transport, op, host.files())).status, 'running');
});

test('disconnect after accepting launch: reconnect to same PID and result without relaunch', async t => {
  const host = fakeHost(t);
  const dropped = host.connect({ dropLaunchReply: true });
  await assert.rejects(startHostOp(dropped.transport, 'linux-user', op), /disconnected after launch/);
  const { transport, disconnect } = host.connect();
  assert.equal((await pollHostOp(transport, host.host, op)).status, 'running');
  disconnect();
  await assert.rejects(pollHostOp(transport, host.host, op), /disconnected/);
  host.finish('committed', false);
  const fresh = host.connect();
  assert.equal((await pollHostOp(fresh.transport, host.host, op)).status, 'terminal');
  assert.equal(host.starts, 1);
});

test('an owner that publishes rollback and exits during the probe is terminal, not resumable', async t => {
  for (const archive of [true, false]) {
    const host = fakeHost(t);
    host.save({ ...state, phase: 'rolling-back', step: 'undo-commit' });
    host.processes.set(state.pid, pidStart);
    const start = event('start', { step: 'undo-commit' });
    host.append(op.id, start);
    const { transport } = host.connect({ beforeProbe: () => host.finish('rolled-back', archive) });

    const terminal = event('rolled-back', { step: 'undo-commit' });
    const budget = archive ? undefined : { id: op.id, attempt: 1, step: 'undo-commit', attempts: 3 };
    assert.deepEqual(await pollHostOp(transport, host.host, op, budget),
      { status: 'terminal', event: terminal, events: [start, terminal] });
    assert.deepEqual(host.calls.map(argv => argv.slice(3)), [
      ['hostop-read', join(host.host, 'host-op.json')], ['hostop-read', join(host.host, 'ops', `${op.id}.jsonl`)],
      ['hostop-pid', String(state.pid)],
      ['hostop-read', join(host.host, 'host-op.json')], ['hostop-read', join(host.host, 'ops', `${op.id}.jsonl`)],
    ]);
  }
});

test('an unchanged dead owner is resumable after a bounded re-read, with the same recovery budget', async t => {
  const host = fakeHost(t);
  host.save(state);
  const { transport } = host.connect();
  const budget = { id: op.id, attempt: 1, step: 'migrate', attempts: 2 };
  const result = await pollHostOp(transport, host.host, op, budget);
  if (result.status !== 'resume') return assert.fail(`expected resume, got ${result.status}`);
  assert.deepEqual(result.argv, [...cmd, '--resume']);
  assert.deepEqual(result.recovery, { ...budget, attempts: 3 });
  assert.deepEqual(host.calls.map(argv => argv[3]), ['hostop-read', 'hostop-read', 'hostop-pid', 'hostop-read', 'hostop-read']);
  assert.equal((await pollHostOp(transport, host.host, op, result.recovery)).status, 'retry-limit');
});

test('a dead observation cannot authorize replay after the active record changes', async t => {
  for (const [change, expected] of [
    [{ pid: state.pid + 1 }, 'waiting'],
    [{ attempt: 2 }, 'waiting'],
    [{ step: 'verify' }, 'waiting'],
    [{ id: other.id }, 'busy'],
    [{ phase: 'stuck' }, 'stuck'],
    [{ cmd: cmd.with(1, '/other/hostop.mjs') }, 'command-mismatch'],
    [{ source: { type: 'channel', sha256: 'cd'.repeat(32) } }, 'command-mismatch'],
  ] as const) {
    const host = fakeHost(t);
    host.save(state);
    const { transport } = host.connect({ beforeProbe: () => host.save({ ...state, ...change }) });
    const result = await pollHostOp(transport, host.host, op);
    assert.equal(result.status, expected, JSON.stringify(change));
    assert.equal(host.calls.filter(argv => argv[3] === 'hostop-pid').length, 1);
  }
});

test('an older successful terminal cannot shadow an active attempt for that id', async t => {
  const host = fakeHost(t);
  host.save({ ...state, attempt: 2 });
  host.processes.set(state.pid, pidStart);
  host.append(op.id, event('rolled-back', { attempt: 1 }));
  const { transport } = host.connect();
  assert.equal((await pollHostOp(transport, host.host, op)).status, 'running');
});

test('PID reuse permits only matching recorded argv, and only three attempts in the same step', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  await transport.exec(launch(op), null);
  host.processes.set(state.pid, '42730018');
  const first = await inspectHostOp(transport, op, host.files());
  assert.equal(first.status, 'resume');
  if (first.status !== 'resume') return;
  assert.deepEqual(first.argv, [...cmd, '--resume']);
  host.stop();
  let recovery = first.recovery;
  for (let n = 1; n <= 3; n++) {
    let decision = first;
    if (n > 1) {
      const next = await inspectHostOp(transport, op, host.files(), recovery);
      assert.equal(next.status, 'resume');
      if (next.status !== 'resume') return;
      assert.deepEqual(next.argv, first.argv);
      recovery = next.recovery;
      decision = next;
    }
    assert.deepEqual(recovery, { id: op.id, attempt: 1, step: 'migrate', attempts: n });
    await resumeHostOp(transport, 'linux-user', op, decision);
    host.stop();
  }
  assert.equal((await inspectHostOp(transport, op, host.files(), recovery)).status, 'retry-limit');
  host.save({ ...state, phase: 'rolling-back', step: 'restore' });
  const advanced = await inspectHostOp(transport, op, host.files(), recovery);
  assert.equal(advanced.status, 'resume');
  if (advanced.status !== 'resume') return;
  assert.deepEqual(advanced.recovery, { id: op.id, attempt: 1, step: 'restore', attempts: 1 });
});

test('ambiguous probe, untrusted command, stuck lock and other IDs never authorize recovery', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  assert.equal((await inspectHostOp(transport, op, host.files())).status, 'waiting');
  host.save(state);
  for (const result of [success(), success('not a ps timestamp'), { code: 1, stdout: '', stderr: 'permission denied' },
    { code: 127, stdout: '', stderr: '' }]) {
    assert.equal((await inspectHostOp(host.connect({ probeReply: result }).transport, op, host.files())).status, 'pid-unknown');
  }
  const before = host.calls.length;
  assert.equal((await inspectHostOp(transport, other, host.files(other.id))).status, 'busy');
  host.save({ ...state, phase: 'stuck' });
  assert.equal((await inspectHostOp(transport, op, host.files())).status, 'stuck');
  for (const bad of [cmd.with(0, '/opt/wrong/runtime/bin/node'), cmd.with(4, other.id), [...cmd, '--resume']]) {
    host.save({ ...state, cmd: bad });
    assert.equal((await inspectHostOp(transport, op, host.files())).status, 'command-mismatch');
  }
  assert.equal(host.calls.length, before);
});

test('concurrent clients: only the fake host owns the lock and admits one resume', async t => {
  const host = fakeHost(t);
  const a = host.connect().transport;
  const b = host.connect().transport;
  await Promise.all([a.exec(launch(op), null), b.exec(launch(other), null)]);
  assert.equal(host.starts, 1);
  const refused = await inspectHostOp(b, other, host.files(other.id));
  const busy = event('failed', { attempt: 0, step: 'lock', code: 'busy', detail: state.client });
  assert.deepEqual(refused, { status: 'terminal', event: busy, events: [busy] });
  host.stop();
  const snapshot = host.files();
  const decisions = await Promise.all([inspectHostOp(a, op, snapshot), inspectHostOp(b, op, snapshot)]);
  for (const decision of decisions) assert.equal(decision.status, 'resume');
  await Promise.all(decisions.map((decision, i) => {
    if (decision.status !== 'resume') throw new Error('expected resume');
    return resumeHostOp(i === 0 ? a : b, 'linux-user', op, decision);
  }));
  assert.equal(host.starts, 2);
  host.finish('rolled-back');
  const final = await inspectHostOp(b, op, host.files());
  assert.deepEqual(final, { status: 'terminal', event: event('rolled-back'), events: [event('start'), event('start'), event('rolled-back')] });
  assert.equal(host.files().stateJson, null);
});

test('reboot and older failed attempts do not confuse ownership or terminal reporting', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  host.processes.set(state.pid, pidStart);
  host.save({ ...state, bootId: bootId.replace('12345678', 'aaaaaaaa'), attempt: 2 });
  host.append(op.id, event('failed'));
  const result = await pollHostOp(transport, host.host, op, { id: op.id, attempt: 1, step: 'migrate', attempts: 3 });
  assert.equal(result.status, 'resume');
  if (result.status !== 'resume') return;
  assert.equal(result.recovery.attempts, 1);
  await assert.rejects(resumeHostOp(transport, 'linux-user', op, { ...result, argv: result.argv.with(1, '/other/hostop.mjs') }), /invalid host-op resume/);
});

test('replay refuses changes to approved client, port, remote mode or rollback snapshot', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  const install = { ...op, kind: 'install', port: 30141, remote: true } as const;
  const rollback = { ...op, kind: 'rollback', to: '0.3.0-rc.5', snapshot: 'snap-1', targetSource: op.releaseSource } as const;
  for (const [expected, changed] of [
    [install, { ...install, client: 'another' }], [install, { ...install, port: 18000 }],
    [install, { ...install, remote: false }], [rollback, { ...rollback, snapshot: 'snap-2' }],
  ] as const) {
    host.save({ ...state, kind: expected.kind, from: op.to, to: expected.to, cmd: buildHostOpArgv(changed) });
    assert.equal((await pollHostOp(transport, host.host, expected)).status, 'command-mismatch');
  }
  assert.equal(host.calls.some(argv => argv[3] === 'hostop-pid'), false);
});

test('stuck failure is visible but cannot trigger automatic replay', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  host.save({ ...state, phase: 'stuck' });
  host.append(op.id, event('failed'));
  const result = await pollHostOp(transport, host.host, op);
  assert.equal(result.status, 'stuck');
  assert.deepEqual(result.events, [event('failed')]);
  assert.equal(host.calls.some(argv => argv[3] === 'hostop-pid'), false);
});

test('rollback verifies the selected release and the distinct target before executing', async () => {
  const calls: string[] = [];
  const targetSource = { type: 'dev', sha256: 'cd'.repeat(32) } as const;
  const rollback = { ...op, kind: 'rollback', to: state.from, snapshot: 'snap-1', targetSource } as const;
  const transport: HostOpTransport = {
    async exec(argv) {
      assert.equal(argv[3], 'hostop-release');
      calls.push(argv[4]!);
      return success(JSON.stringify(argv[4]!.endsWith(`/${op.to}`) ? { version: op.to, source: op.releaseSource } :
        { version: state.from, source: op.releaseSource }));
    },
  };
  await assert.rejects(startHostOp(transport, 'linux-user', rollback), /provenance mismatch/);
  const releaseDir = op.releaseDir.slice(0, -1);
  assert.deepEqual(calls, [releaseDir, `${releaseDir.slice(0, -op.to.length)}${state.from}`]);
});

test('same argv cannot resume with a changed state or installed artifact digest', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  host.save({ ...state, source: { type: 'dev', sha256: 'cd'.repeat(32) } });
  assert.equal((await pollHostOp(transport, host.host, op)).status, 'command-mismatch');
  host.save(state);
  const result = await pollHostOp(transport, host.host, op);
  assert.equal(result.status, 'resume');
  if (result.status !== 'resume') return;
  host.changeRelease('cd'.repeat(32));
  await assert.rejects(resumeHostOp(transport, 'linux-user', op, result), /provenance mismatch/);
  assert.equal(host.starts, 0);
});

test('request delegates the observed attempt to the owner API and propagates its stale refusal', async () => {
  const calls: unknown[][] = [];
  const writer = { async request(...args: [string, string, number, 'force' | 'cancel']) { calls.push(args); return false; } };
  assert.equal(await requestHostOp(writer, '/var/lib/station/host/', { id: op.id, attempt: 2 }, 'cancel'), false);
  assert.deepEqual(calls, [['/var/lib/station/host', op.id, 2, 'cancel']]);
  await assert.rejects(requestHostOp(writer, '/var/lib/station/host', { id: op.id, attempt: 0 }, 'force'), /invalid host-op request/);
  assert.equal(calls.length, 1);
});
