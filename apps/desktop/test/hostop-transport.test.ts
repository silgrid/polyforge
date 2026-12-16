// carries: apps/desktop/src/main/hostop-transport.ts
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  buildHostOpArgv, buildHostOpLaunch, inspectHostOp, parseHostOpEvents, parseHostOpState,
  pollHostOp, resumeHostOp, startHostOp,
  type ExecResult, type HostOpRequest, type HostOpTransport,
} from '../src/main/hostop-transport.ts';
import type { HostOpSource } from '@polyforge/host';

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
  const systemd = buildHostOpLaunch('linux-root', root);
  assert.match(systemd.argv[1]!, new RegExp(`^--unit=polyforge-op-${op.id}-[0-9a-f]{8}$`));
  assert.deepEqual(systemd, { method: 'exec', argv: ['/usr/bin/systemd-run', systemd.argv[1], '--collect', '--', ...root] });
  // Two launches of one operation (a rerun from two clients) are two units; the host's claim picks the one that runs.
  assert.notEqual(buildHostOpLaunch('linux-root', root).argv[1], systemd.argv[1]);
  assert.deepEqual(buildHostOpLaunch('linux-user', argv), {
    method: 'exec', argv: ['/bin/sh', '-c', 'exec /usr/bin/setsid -f /usr/bin/nohup /usr/bin/env -u NODE_OPTIONS -u NODE_PATH "$@" </dev/null >/dev/null 2>&1',
      'hostop', ...cmd],
  });
  assert.deepEqual(buildHostOpLaunch('local', argv), {
    method: 'spawn', argv: cmd, options: { detached: true, stdio: 'ignore' },
  });
  assert.deepEqual(buildHostOpArgv({ ...op, kind: 'install', releaseDir: `/opt/polyforge/./releases//${op.to}`, address: '192.0.2.10:8443', port: 30141, aihubPort: 8420 }), [
    ...root.slice(0, 2), 'install', ...root.slice(3), '--address', '192.0.2.10:8443', '--port', '30141', '--aihub-port', '8420',
  ]);
  // The Mac app's own install names no address; hostop accepts any free port, the only constraint is the three
  // listeners differ (P, P+1 and the AIHub port).
  assert.deepEqual(buildHostOpArgv({ ...op, kind: 'install', releaseDir: `/opt/polyforge/releases/${op.to}` }),
    [...root.slice(0, 2), 'install', ...root.slice(3)]);
  assert.throws(() => buildHostOpArgv({ ...op, kind: 'install', address: '192.0.2.10:99999:' }), /invalid host address/);
  assert.throws(() => buildHostOpArgv({ ...op, kind: 'install', address: 'bad host' }), /invalid host address/);
  // A readdress names its address, optionally with a certificate rotation; `from` is the release whose script runs.
  const readdress = { id: op.id, kind: 'readdress', from: op.to, releaseDir: op.releaseDir, client: op.client,
    releaseSource: op.releaseSource, address: 'box.example', rotateCert: true } as const satisfies HostOpRequest;
  assert.deepEqual(buildHostOpArgv(readdress), [
    ...cmd.slice(0, 2), 'readdress', '--op', op.id, '--client', op.client, '--address', 'box.example', '--rotate-cert',
  ]);
  assert.deepEqual(buildHostOpArgv({ ...readdress, rotateCert: undefined, address: '192.0.2.10:8443' }).slice(-2),
    ['--address', '192.0.2.10:8443']);
  assert.throws(() => buildHostOpArgv({ ...readdress, address: 'not a host' }), /invalid host address/);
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
  for (const port of [1023, 65535, 8420.5]) assert.throws(() => buildHostOpArgv({ ...op, kind: 'install', port }), /invalid host port/);
  for (const aihubPort of [1023, 65535]) assert.throws(() => buildHostOpArgv({ ...op, kind: 'install', aihubPort }), /invalid AIHub port/);
  for (const aihubPort of [30141, 30142]) assert.throws(() => buildHostOpArgv({ ...op, kind: 'install', port: 30141, aihubPort }), /invalid AIHub port/);
});

test('parses v1 state and complete events, without interpreting detail as arguments', () => {
  assert.deepEqual(parseHostOpState(JSON.stringify(state)), state);
  for (const invalid of [{ v: 2 }, { id: 'bad id' }]) {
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
    assert.deepEqual(await inspectHostOp(transport, host.host, op, {
      stateJson: ev === 'failed' ? JSON.stringify(state) : '{broken', eventJsonl: jsonl(wait, last) + '{"t":',
    }), { status: 'terminal', event: last, events: [wait, last] });
  }
  await assert.rejects(inspectHostOp(transport, host.host, op, { stateJson: '{broken', eventJsonl: jsonl(event('failed')) }), /invalid host-op state/);
  assert.equal(host.calls.length, 0);
  host.save(state);
  host.processes.set(state.pid, pidStart);
  host.append(op.id, event('failed'), event('start', { t: '2026-12-11T09:29:59Z' }));
  assert.equal((await inspectHostOp(transport, host.host, op, host.files())).status, 'running');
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

test('a dead owner is resumable with the recorded command and the same recovery budget', async t => {
  const host = fakeHost(t);
  host.save(state);
  const { transport } = host.connect();
  const budget = { id: op.id, attempt: 1, step: 'migrate', attempts: 2 };
  const result = await pollHostOp(transport, host.host, op, budget);
  if (result.status !== 'resume') return assert.fail(`expected resume, got ${result.status}`);
  assert.deepEqual(result.argv, [...cmd, '--resume']);
  assert.deepEqual(result.recovery, { ...budget, attempts: 3 });
  assert.deepEqual(host.calls.map(argv => argv[3]), ['hostop-read', 'hostop-read', 'hostop-pid']);
  assert.equal((await pollHostOp(transport, host.host, op, result.recovery)).status, 'retry-limit');
});

test('an older successful terminal cannot shadow an active attempt for that id', async t => {
  const host = fakeHost(t);
  host.save({ ...state, attempt: 2 });
  host.processes.set(state.pid, pidStart);
  host.append(op.id, event('rolled-back', { attempt: 1 }));
  const { transport } = host.connect();
  assert.equal((await pollHostOp(transport, host.host, op)).status, 'running');
});

test('PID reuse replays the recorded argv, and only three attempts in the same step', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  await transport.exec(launch(op), null);
  host.processes.set(state.pid, '42730018');
  const first = await inspectHostOp(transport, host.host, op, host.files());
  assert.equal(first.status, 'resume');
  if (first.status !== 'resume') return;
  assert.deepEqual(first.argv, [...cmd, '--resume']);
  host.stop();
  let recovery = first.recovery;
  for (let n = 1; n <= 3; n++) {
    let decision = first;
    if (n > 1) {
      const next = await inspectHostOp(transport, host.host, op, host.files(), recovery);
      assert.equal(next.status, 'resume');
      if (next.status !== 'resume') return;
      assert.deepEqual(next.argv, first.argv);
      recovery = next.recovery;
      decision = next;
    }
    assert.deepEqual(recovery, { id: op.id, attempt: 1, step: 'migrate', attempts: n });
    await resumeHostOp(transport, 'linux-user', decision, host.host);
    host.stop();
  }
  assert.equal((await inspectHostOp(transport, host.host, op, host.files(), recovery)).status, 'retry-limit');
  host.save({ ...state, phase: 'rolling-back', step: 'restore' });
  const advanced = await inspectHostOp(transport, host.host, op, host.files(), recovery);
  assert.equal(advanced.status, 'resume');
  if (advanced.status !== 'resume') return;
  assert.deepEqual(advanced.recovery, { id: op.id, attempt: 1, step: 'restore', attempts: 1 });
});

test('ambiguous probes and a stuck lock never authorize recovery', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  assert.equal((await inspectHostOp(transport, host.host, op, host.files())).status, 'waiting');
  host.save(state);
  for (const result of [success(), success('not a ps timestamp'), { code: 1, stdout: '', stderr: 'permission denied' },
    { code: 127, stdout: '', stderr: '' }]) {
    assert.equal((await inspectHostOp(host.connect({ probeReply: result }).transport, host.host, op, host.files())).status, 'pid-unknown');
  }
  host.save({ ...state, phase: 'stuck' });
  assert.equal((await inspectHostOp(transport, host.host, op, host.files())).status, 'interrupted');
  host.processes.set(state.pid, pidStart);
  assert.equal((await inspectHostOp(transport, host.host, op, host.files())).status, 'stuck');
});

test('a foreign operation reads as busy while its owner lives, and an interruption once it does not', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  host.save(state);
  host.append(state.id, event('start', { step: 'stop' }));
  // The dead owner (no live process) is an interruption to show, not a busy operation — even with a different id.
  const dead = await inspectHostOp(transport, host.host, other, host.files(other.id));
  assert.deepEqual(dead, { status: 'interrupted', state, events: [event('start', { step: 'stop' })] });
  // A live owner keeps the operation busy, and the card follows that operation's own event log.
  host.processes.set(state.pid, pidStart);
  const alive = await inspectHostOp(transport, host.host, other, host.files(other.id));
  assert.deepEqual(alive, { status: 'busy', state, events: [event('start', { step: 'stop' })] });
  // An ambiguous probe stays busy: it may still be running.
  assert.equal((await inspectHostOp(host.connect({ probeReply: { code: 127, stdout: '', stderr: '' } }).transport,
    host.host, other, host.files(other.id))).status, 'busy');
});

test('concurrent clients: only the fake host owns the lock and admits one resume', async t => {
  const host = fakeHost(t);
  const a = host.connect().transport;
  const b = host.connect().transport;
  await Promise.all([a.exec(launch(op), null), b.exec(launch(other), null)]);
  assert.equal(host.starts, 1);
  const refused = await inspectHostOp(b, host.host, other, host.files(other.id));
  const busy = event('failed', { attempt: 0, step: 'lock', code: 'busy', detail: state.client });
  assert.deepEqual(refused, { status: 'terminal', event: busy, events: [busy] });
  host.stop();
  const snapshot = host.files();
  const decisions = await Promise.all([inspectHostOp(a, host.host, op, snapshot), inspectHostOp(b, host.host, op, snapshot)]);
  for (const decision of decisions) assert.equal(decision.status, 'resume');
  await Promise.all(decisions.map((decision, i) => {
    if (decision.status !== 'resume') throw new Error('expected resume');
    return resumeHostOp(i === 0 ? a : b, 'linux-user', decision, host.host);
  }));
  assert.equal(host.starts, 2);
  host.finish('rolled-back');
  const final = await inspectHostOp(b, host.host, op, host.files());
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
});

test('stuck failure is visible but cannot trigger automatic replay', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  host.save({ ...state, phase: 'stuck' });
  host.append(op.id, event('failed'));
  // A live owner is only kept here to exercise the snapshot branch; hostop itself exits right after writing stuck.
  host.processes.set(state.pid, pidStart);
  const result = await pollHostOp(transport, host.host, op);
  assert.equal(result.status, 'stuck');
  assert.deepEqual(result.events, [event('failed')]);
  assert.equal(host.calls.some(argv => argv[3] === 'hostop-pid'), true);
});

test('a real stuck record with a failed event and a dead owner reads as an interruption', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  host.save({ ...state, phase: 'stuck' });
  host.append(op.id, event('failed'));
  // hostop writes stuck + failed and exits, so the owner is dead: never resumed, shown as an interruption with its events.
  const result = await pollHostOp(transport, host.host, op);
  assert.equal(result.status, 'interrupted');
  assert.deepEqual(result.events, [event('failed')]);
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

test('a replay runs the command recorded on the host, not one rebuilt from the client intent', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  host.save({ ...state, cmd: cmd.with(8, 'another client') });
  const result = await pollHostOp(transport, host.host, op);
  assert.equal(result.status, 'resume');
  if (result.status !== 'resume') return;
  assert.deepEqual(result.argv, [...cmd.with(8, 'another client'), '--resume']);
});

test('an uninstall waiting for sudo is reported, not replayed', async t => {
  const host = fakeHost(t);
  const { transport } = host.connect();
  host.save({ ...state, step: 'uninstall-system' });
  host.append(op.id, event('wait', { step: 'uninstall-system', code: 'needs-sudo' }));
  assert.equal((await pollHostOp(transport, host.host, op)).status, 'needs-sudo');
  host.append(op.id, event('start', { step: 'uninstall-system' }));
  assert.equal((await pollHostOp(transport, host.host, op)).status, 'resume');
});

test('an uninstall whose bundle is gone is finished by the client: rm -rf, committed, record archived', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hostop-finish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const install = join(dir, 'home/.local/lib/polyforge'), entry = join(dir, 'home/.local/bin/pf'), hostDir = join(dir, 'state/host');
  const runtime = join(install, 'releases/0.3.0-rc.5/runtime/bin/node'), script = join(install, 'releases/0.3.0-rc.5/hostop/hostop.mjs');
  mkdirSync(join(hostDir, 'ops'), { recursive: true });
  mkdirSync(join(install, 'releases/0.3.0-rc.5/hostop'), { recursive: true });
  mkdirSync(join(dir, 'home/.local/bin'), { recursive: true });
  writeFileSync(entry, 'wrapper');
  const uninstall = parseHostOpState(JSON.stringify({ ...state, kind: 'uninstall', step: 'uninstall-files', cmd: [runtime, script, 'uninstall', '--op', op.id] }));
  writeFileSync(join(hostDir, 'host-op.json'), JSON.stringify(uninstall));
  writeFileSync(join(hostDir, 'ops', `${op.id}.jsonl`), jsonl(event('start', { step: 'uninstall-files' })));
  const launched: string[][] = [];
  const transport: HostOpTransport = {
    async exec(argv) {
      if (argv[0] !== '/bin/sh' || argv[3] !== 'hostop-finish') { launched.push([...argv]); return success(); }
      const { spawnSync } = await import('node:child_process');
      const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' });
      return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
    },
  };
  mkdirSync(join(install, 'releases/0.3.0-rc.5/runtime/bin'), { recursive: true });
  writeFileSync(runtime, '', { mode: 0o755 });
  writeFileSync(script, '');
  await resumeHostOp(transport, 'linux-user', { state: uninstall }, hostDir);
  assert.equal(launched.length, 1);
  assert.deepEqual(launched[0]!.slice(-6), [runtime, script, 'uninstall', '--op', op.id, '--resume']);
  rmSync(join(install, 'releases/0.3.0-rc.5/runtime'), { recursive: true });
  await resumeHostOp(transport, 'linux-user', { state: uninstall }, hostDir);
  assert.equal(launched.length, 1);
  for (const gone of [install, entry, join(hostDir, 'host-op.json')]) assert.throws(() => readFileSync(gone), /ENOENT|EISDIR/);
  assert.equal(JSON.parse(readFileSync(join(hostDir, 'host-op.last.json'), 'utf8')).id, op.id);
  assert.equal(parseHostOpEvents(readFileSync(join(hostDir, 'ops', `${op.id}.jsonl`), 'utf8')).at(-1)?.ev, 'committed');
});
