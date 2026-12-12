import assert from 'node:assert/strict';
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { LedgerEntry, Run } from '../../src/guard/index.ts';

const cuts = [
  'opening ledger', 'live session', 'lease granted', 'sync running', 'merge applied',
  'decision ledger', 'decision snapshot', 'comment delivered',
];

for (const scenario of cuts) test(`SIGKILL / ${scenario} / restart twice`, { timeout: 60000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'guard-restart-'));
  const env = { HOME: cwd, TMPDIR: cwd };
  const children = new Set<ChildProcess>();
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        child.kill('SIGKILL');
        await closed;
      }
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  const read = (file: string) => readFileSync(join(cwd, file), 'utf8');
  const lines = (file: string) => read(file).trim().split('\n').map(line => JSON.parse(line));
  let session: ChildProcess | undefined;
  if (scenario === 'live session') {
    // The fixture owns the orphan across both worker processes.
    session = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdout.write("ready")'], { env, cwd });
    children.add(session);
    await once(session.stdout!, 'data');
  }
  let first: Run | undefined;
  for (const mode of ['crash', 'restart', 'verify']) {
    const worker = fork(new URL('./worker.ts', import.meta.url), [mode, scenario], {
      env, cwd, execArgv: ['--conditions=source'],
    });
    children.add(worker);
    const closed = once(worker, 'close');
    let cut = '';
    worker.on('message', (message: { cut?: string; stop?: string }) => {
      if (message.cut && mode === 'crash') {
        cut = message.cut;
        worker.kill('SIGKILL');
      }
      if (message.stop === 'child' && session) {
        session.once('close', () => worker.send('stopped'));
        session.kill('SIGTERM');
      }
    });
    if (mode === 'crash') {
      assert.deepEqual(await closed, [null, 'SIGKILL']);
      assert.equal(cut, scenario);
      if (session) assert.equal(session.signalCode, null);
      if (scenario === 'lease granted' || scenario === 'sync running') assert.ok(existsSync(join(cwd, 'grant')));
      if (scenario === 'decision ledger') assert.equal(JSON.parse(read('runs/w/run.json')).seq, 1);
      if (scenario === 'decision snapshot') assert.equal(JSON.parse(read('runs/w/run.json')).seq, 2);
      if (scenario === 'comment delivered') assert.equal(lines('comments').length, 1);
      continue;
    }
    assert.deepEqual(await closed, [0, null]);
    const run: Run = JSON.parse(read('runs/w/run.json'));
    if (first) assert.deepEqual(run, first);
    first = run;
    const ledger: LedgerEntry[] = lines('runs/w/ledger.jsonl');
    assert.deepEqual(ledger.map(e => e.seq), Array.from({ length: run.seq }, (_, n) => n + 1));
    assert.equal(run.awaiting, 'butler');
    assert.equal(run.session, undefined);
    assert.equal(run.tool, undefined);
    assert.equal(run.settings.model, 'local');
    const events = lines('events');
    assert.equal(events.filter(e => e.kind === 'run.recovered').length, mode === 'restart' ? 1 : 2);
    if (session) {
      assert.equal(session.signalCode, 'SIGTERM');
      assert.equal(read('stops'), 'w/child\n');
      assert.deepEqual(ledger[2].change, { kind: 'step.ended', cause: 'station_restart', session: 'child' });
    } else if (scenario === 'lease granted' || scenario === 'sync running') {
      assert.equal(existsSync(join(cwd, 'grant')), false);
      assert.equal(events.filter(e => e.kind === 'landing.lost').length, 1);
      assert.deepEqual(ledger[2].change, { kind: 'tool.done', tool: 'sync', cause: 'station_restart' });
    } else if (scenario === 'merge applied') {
      assert.deepEqual(lines('landings'), [{ wi: 'w' }]);
      assert.deepEqual(ledger[2].change, { kind: 'tool.done', tool: 'merge', cause: 'station_restart' });
      assert.equal(ledger.length, 5);
    } else if (scenario === 'opening ledger') assert.equal(ledger.length, 1);
    else {
      assert.equal(run.step, 'b');
      assert.deepEqual(lines('comments').map(c => c.ledgerSeq), [2]);
      assert.equal(ledger.length, 2);
    }
  }
});
