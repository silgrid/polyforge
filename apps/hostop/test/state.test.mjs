import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseProcStat } from '../../../packages/kernel/index.ts';
import { currentOwner, isHostOpOwnerAlive, lockCommand, lockHeldExit } from '@polyforge/host';
import { claimHostOp, readHostOp, readHostOpEvents, requestHostOp } from '../state.ts';

const id = 'op_fault';
const begin = { id, kind: 'upgrade', cmd: ['node', 'hostop.mjs', 'upgrade', '--op', id], client: 'test' };
const again = { id, resume: true };
const statePath = (dir) => join(dir, 'host-op.json');
const journalPath = (dir) => join(dir, 'ops', `${id}.jsonl`);

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'hostop-state-'));
  const children = [];
  t.after(async () => {
    for (const { proc } of children) proc.kill('SIGKILL');
    try {
      await Promise.all(children.map(({ exit }) => exit));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const spawn = (mode, ...args) => {
    const proc = fork(new URL('./state-worker.mjs', import.meta.url), [mode, root, ...args], {
      execArgv: ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const exit = once(proc, 'exit');
    const receive = () => new Promise((resolve, reject) => {
      const onMessage = (msg) => { proc.off('exit', onExit); resolve(msg); };
      const onExit = (code, signal) => {
        proc.off('message', onMessage);
        reject(new Error(`${mode}: exited before checkpoint (${code ?? signal})`));
      };
      proc.once('message', onMessage);
      proc.once('exit', onExit);
    });
    const child = { proc, exit, receive, ready: receive() };
    children.push(child);
    return child;
  };
  return { dir: join(root, 'host'), spawn };
}

function go(child) {
  const next = child.receive();
  child.proc.send('go');
  return next;
}

async function kill(child) {
  assert.equal(child.proc.kill('SIGKILL'), true);
  assert.deepEqual(await child.exit, [null, 'SIGKILL']);
}

function started(result, status = 'started') {
  assert.equal(result.status, status);
  return result.run;
}

const fault = { timeout: 15_000 };

test('SIGKILL at migrate: parallel replays grant one executor and keep the cursor and force', fault, async (t) => {
  const { dir, spawn } = sandbox(t);
  const original = spawn('checkpoint');
  assert.equal(await original.ready, 'migrate');
  const before = readHostOp(dir);
  assert.equal(isHostOpOwnerAlive(before), true);
  assert.equal(requestHostOp(dir, id, before.attempt, 'force'), true);
  assert.equal(claimHostOp(dir, again).status, 'busy');
  assert.equal(claimHostOp(dir, { ...begin, id: 'another' }).status, 'busy');
  assert.equal(readHostOpEvents(dir, 'another').at(-1).code, 'busy');
  assert.equal(readHostOpEvents(dir, id).at(-1).ev, 'start');
  await kill(original);
  assert.equal(isHostOpOwnerAlive(before), false);
  assert.equal(claimHostOp(dir, { ...begin, id: 'different' }).status, 'blocked');
  assert.equal(claimHostOp(dir, begin).status, 'blocked');

  const pair = [spawn('replay'), spawn('replay')];
  assert.deepEqual(await Promise.all(pair.map((child) => child.ready)), ['ready', 'ready']);
  const outcomes = await Promise.all(pair.map(go));
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), ['busy', 'resumed']);
  const winner = outcomes.findIndex(({ status }) => status === 'resumed');
  assert.deepEqual(outcomes[winner].cursor, ['migrate', 'snap-A', true, 'force', before.attempt]);
  assert.equal(await go(pair[winner]), 'committed');
  assert.deepEqual(await Promise.all(pair.map(({ exit }) => exit)), [[0, null], [0, null]]);
  assert.equal(readFileSync(join(dir, 'fake-migrate'), 'utf8'), 'migrate\n');
  const events = readHostOpEvents(dir, id);
  assert.deepEqual(events.map(({ step, ev }) => [step, ev]), [['migrate', 'start'], ['migrate', 'done'], ['migrate', 'committed']]);
  assert.equal(claimHostOp(dir, again).status, 'finished');
  assert.equal(readHostOp(dir), null);
});

test('reboot surrogate: the same live PID and birth ticks from another boot do not block replay', fault, async (t) => {
  const { dir, spawn } = sandbox(t);
  const original = spawn('checkpoint');
  assert.equal(await original.ready, 'migrate');
  const before = readHostOp(dir);
  assert.equal(isHostOpOwnerAlive({ ...before, pidStart: String(BigInt(before.pidStart) + 1n) }), false);
  const oldBoot = { ...before, bootId: '00000000-0000-4000-8000-000000000001' };
  assert.notEqual(oldBoot.bootId, before.bootId);
  writeFileSync(statePath(dir), JSON.stringify(oldBoot));
  assert.equal(isHostOpOwnerAlive(oldBoot), false);
  assert.equal(isHostOpOwnerAlive(before), true);
  const run = started(claimHostOp(dir, again), 'resumed');
  assert.equal(run.read().bootId, before.bootId);
  assert.equal(await go(original), 'ownership-lost');
  assert.deepEqual(await original.exit, [0, null]);
  run.finish({ ev: 'committed' });
});

test('an install takes over a stuck record whose process died before it wrote its last event', t => {
  const { dir } = sandbox(t);
  started(claimHostOp(dir, begin), 'started').update({ phase: 'stuck' });
  const install = { ...begin, kind: 'install' };
  assert.equal(claimHostOp(dir, { ...install, id: 'op_early' }).status, 'busy');
  writeFileSync(statePath(dir), JSON.stringify({ ...readHostOp(dir), bootId: '00000000-0000-4000-8000-000000000001' }));
  assert.equal(claimHostOp(dir, { ...begin, id: 'op_upgrade', kind: 'upgrade' }).status, 'blocked');
  assert.equal(claimHostOp(dir, { ...install, id: 'op_install' }).status, 'started');
});

test('SIGKILL after terminal sync, before archive: replay repairs the archive without another step or terminal', fault, async (t) => {
  const { dir, spawn } = sandbox(t);
  const worker = spawn('before-archive');
  assert.deepEqual(await worker.ready, 'finishing');
  assert.deepEqual(await worker.exit, [null, 'SIGKILL']);
  assert.equal(existsSync(join(dir, 'host-op.last.json')), false);
  assert.equal(readHostOp(dir).step, 'verify');
  assert.equal(readHostOpEvents(dir, id).at(-1).ev, 'committed');
  assert.equal(requestHostOp(dir, id, readHostOp(dir).attempt, 'cancel'), false);
  const result = claimHostOp(dir, again);
  assert.equal(result.status, 'finished');
  assert.equal(result.terminal.ev, 'committed');
  assert.equal(readHostOp(dir), null);
  assert.equal(JSON.parse(readFileSync(join(dir, 'host-op.last.json'), 'utf8')).step, 'verify');
  assert.deepEqual(readHostOpEvents(dir, id).map(({ ev }) => ev), ['done', 'committed']);
});

test('SIGKILL before terminal fsync: replay must sync the visible terminal before archive', fault, async (t) => {
  const { dir, spawn } = sandbox(t);
  const worker = spawn('before-terminal-sync');
  assert.equal(await worker.ready, 'finishing');
  assert.deepEqual(await worker.exit, [null, 'SIGKILL']);
  assert.equal(readHostOpEvents(dir, id).at(-1).ev, 'committed');
  const sync = fs.fsyncSync;
  fs.fsyncSync = (fd) => {
    if (fs.readlinkSync(`/proc/self/fd/${fd}`) === journalPath(dir)) throw new Error('fault: journal sync failed');
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => claimHostOp(dir, again), /fault: journal sync failed/);
    assert.equal(readHostOp(dir).id, id);
    assert.equal(existsSync(join(dir, 'host-op.last.json')), false);
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
  }
  assert.equal(claimHostOp(dir, { ...begin, id: 'next' }).status, 'started');
  assert.equal(claimHostOp(dir, again).status, 'finished');
  assert.deepEqual(readHostOpEvents(dir, id).map(({ ev }) => ev), ['done', 'committed']);
});

test('a request racing a cursor write or decision survives; cancellation wins and closure persists', fault, async (t) => {
  const { dir, spawn } = sandbox(t);
  const worker = spawn('request');
  assert.equal(await worker.ready, 'read');
  const { attempt } = readHostOp(dir);
  assert.equal(requestHostOp(dir, id, attempt - 1, 'force'), false);
  assert.equal(requestHostOp(dir, 'other', attempt, 'force'), false);
  assert.equal(requestHostOp(dir, id, attempt, 'force'), true);
  assert.equal(await go(worker), 'changed');
  assert.deepEqual([readHostOp(dir).step, readHostOp(dir).request], ['drain', 'force']);
  assert.equal(requestHostOp(dir, id, attempt, 'cancel'), true);
  assert.equal(requestHostOp(dir, id, attempt, 'force'), false);
  assert.equal(await go(worker), 'closed');
  assert.equal(requestHostOp(dir, id, attempt, 'cancel'), false);
  await kill(worker);
  const run = started(claimHostOp(dir, again), 'resumed');
  assert.equal(run.read().request, 'cancel');
  assert.equal(run.read().requestsClosed, true);
  assert.equal(run.closeRequests('cancel'), true);
  run.finish({ ev: 'rolled-back', detail: 'cancelled' });
});

test('a torn JSONL tail is invisible and the next writer restores the append boundary', (t) => {
  const { dir } = sandbox(t);
  const run = started(claimHostOp(dir, begin));
  run.append({ ev: 'start', step: 'verify' });
  appendFileSync(journalPath(dir), '{"t":"torn');
  assert.deepEqual(readHostOpEvents(dir, id).map(({ ev }) => ev), ['start']);
  run.finish({ ev: 'committed' });
  assert.deepEqual(readHostOpEvents(dir, id).map(({ ev }) => ev), ['start', 'committed']);
});

test('a stuck failure stays active; retry filters the prior terminal and a new install inherits the snapshot', fault, async (t) => {
  const { dir, spawn } = sandbox(t);
  const original = spawn('stuck');
  assert.equal(await original.ready, 'stuck');
  assert.deepEqual(await original.exit, [0, null]);
  const failed = readHostOp(dir);
  assert.equal(failed.phase, 'stuck');
  assert.equal(readHostOpEvents(dir, id).at(-1).attempt, failed.attempt);
  const retry = spawn('retry-stuck');
  assert.equal(await retry.ready, 'resumed');
  assert.equal(readHostOp(dir).attempt, failed.attempt + 1);
  assert.equal(readHostOpEvents(dir, id).at(-1).attempt, failed.attempt);
  assert.equal(claimHostOp(dir, again).status, 'busy');
  assert.equal(requestHostOp(dir, id, failed.attempt, 'cancel'), false);
  assert.equal(await go(retry), 'stuck');
  assert.deepEqual(await retry.exit, [0, null]);
  const install = started(claimHostOp(dir, { ...begin, id: 'repair', kind: 'install' }));
  assert.equal(install.read().snapshot, 'snap-A');
  assert.equal(claimHostOp(dir, again).status, 'finished');
  install.finish({ ev: 'committed' });
});

test('a poll on an unused host is read-only and operation ids cannot escape their directory', (t) => {
  const { dir } = sandbox(t);
  assert.equal(readHostOp(dir), null);
  assert.deepEqual(readHostOpEvents(dir, id), []);
  assert.equal(existsSync(dir), false);
  for (const unsafe of ['../another', 'a/b', 'a\n', '.', '..', '__/abc']) {
    assert.throws(() => readHostOpEvents(dir, unsafe));
    assert.throws(() => claimHostOp(dir, { ...begin, id: unsafe }));
  }
  assert.equal(existsSync(dir), false);
});

test('an owner whose command name holds spaces and parentheses is read past them, and ends as a zombie', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hostop-comm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const name = join(dir, 'a) (b c');
  symlinkSync('/usr/bin/sleep', name);
  // The owner's parent never reaps it, so once killed it stays a zombie.
  const parent = spawn('/bin/sh', ['-c', '"$0" 30 & echo $!; exec /usr/bin/sleep 30', name], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => parent.kill('SIGKILL'));
  const [line] = await once(parent.stdout.setEncoding('utf8'), 'data');
  const pid = Number(line.trim());
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } });
  const stat = () => readFileSync(`/proc/${pid}/stat`, 'utf8');
  for (let i = 0; !stat().includes('(a) (b c) S '); i++) {
    assert.ok(i < 250, 'the command name never showed');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const owner = { pid, pidStart: parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8')).start, bootId: currentOwner().bootId };
  assert.equal(isHostOpOwnerAlive(owner), true);
  assert.equal(isHostOpOwnerAlive({ ...owner, pidStart: String(Number(owner.pidStart) + 1) }), false);
  process.kill(pid, 'SIGKILL');
  for (let i = 0; !stat().includes(') Z '); i++) {
    assert.ok(i < 250, 'the owner never became a zombie');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(isHostOpOwnerAlive(owner), false);
});

for (const mac of [false, true]) test(`the ${mac ? 'Mac' : 'Linux'} lock command locks the descriptor it inherits until that is closed`, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hostop-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'host-op.lock'), fd = fs.openSync(path, 'a', 0o600);
  const free = () => spawnSync('/usr/bin/flock', ['-n', path, 'true']).status === 0;
  try {
    assert.equal(free(), true);
    const [file, args] = lockCommand(mac);
    const result = spawnSync(file, args, { stdio: ['ignore', 'ignore', 'pipe', fd], encoding: 'utf8' });
    assert.deepEqual([result.status, result.stderr], [0, '']);
    assert.equal(free(), false);
    const other = fs.openSync(path, 'a', 0o600);
    try {
      const [again, now] = lockCommand(mac, false);
      const refused = spawnSync(again, now, { stdio: ['ignore', 'ignore', 'pipe', other], encoding: 'utf8' });
      assert.deepEqual([refused.status, refused.stderr], [lockHeldExit, ''], 'without waiting, a held lock is refused');
    } finally { fs.closeSync(other); }
  } finally { fs.closeSync(fd); }
  assert.equal(free(), true);
});
