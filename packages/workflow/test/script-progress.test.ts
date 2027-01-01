// carries: packages/workflow/src/engine/script-progress.ts, packages/workflow/src/engine/script.ts, packages/workflow/src/engine/guard.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  SCRIPT_LOG_TAIL_BYTES,
  SCRIPT_LOG_TAIL_LINES,
  freezeHeader,
  readLogTail,
  readScriptProgress,
  readScriptRecordLog,
  type LaneSnapshot,
} from '@polyforge/workflow/host';
import { engine, id, project, stage } from './engine-world.ts';
import { until } from './stand-ins.ts';

const T = { timeout: 30_000 };

function place(t: TestContext, body: string) {
  const on = stage(t);
  const scripts = join(on.dir, 'lane', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, 'verify.ts'), body);
  const header = freezeHeader({
    lane: 'check',
    done: [{ evidence: 'suite' }],
    steps: [
      { id: 'write', run: 'session', brief: 'write.md' },
      { id: 'verify', run: 'scripts/verify.ts', budget: '1m', owes: [{ evidence: 'suite' }] },
    ],
  } as unknown as Parameters<typeof freezeHeader>[0]);
  return Object.assign(on, { lane: { project, header } as unknown as LaneSnapshot });
}

test('readLogTail reads only the bounded end of a large log file using the shared tail limits', t => {
  const on = stage(t);
  const manyLines = join(on.dir, 'many.log');
  const lines = Array.from({ length: SCRIPT_LOG_TAIL_LINES + 15 }, (_, index) => `line-${index + 1}`);
  writeFileSync(manyLines, `${lines.join('\n')}\n`);
  const byLines = readLogTail(manyLines);
  assert.equal(byLines.truncated, true);
  assert.equal(byLines.output.split('\n').length, SCRIPT_LOG_TAIL_LINES);
  assert.equal(byLines.output.split('\n')[0], 'line-16');
  assert.equal(byLines.output.split('\n').at(-1), `line-${SCRIPT_LOG_TAIL_LINES + 15}`);

  const huge = join(on.dir, 'huge.log');
  writeFileSync(huge, `${'a'.repeat(SCRIPT_LOG_TAIL_BYTES * 3)}\nfinal-line\n`);
  const byBytes = readLogTail(huge);
  assert.equal(byBytes.truncated, true);
  assert.ok(Buffer.byteLength(byBytes.output, 'utf8') <= SCRIPT_LOG_TAIL_BYTES);
  assert.match(byBytes.output, /final-line$/);

  const small = join(on.dir, 'small.log');
  writeFileSync(small, 'hello\nworld\n');
  assert.deepEqual(readLogTail(small), { output: 'hello\nworld', truncated: false });
  assert.deepEqual(readLogTail(join(on.dir, 'missing.log')), { output: '', truncated: false });
});

test('readScriptProgress exposes live records and log tail while running and excludes host evidence after finish', T, async t => {
  const on = place(t, `
    import { existsSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export default async ({ dir, record, log }) => {
      log('step-started-line');
      await record('suite', [process.execPath, '-e', 'console.log("ok-1")'], { unit: 'one' });
      const second = await record('suite', [process.execPath, '-e', 'console.error("bad-2"); process.exit(2)'], { unit: 'two' });
      log('after-two-commands');
      writeFileSync(join(dir, 'artifacts', 'paused'), '1');
      while (!existsSync(join(dir, 'artifacts', 'continue'))) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      await record('suite', [process.execPath, '-e', 'console.log("ok-3")'], { unit: 'three' });
      log('all-three-done');
      return { status: second.exit === 0 ? 'done' : 'fail', text: '1 of 3 failed' };
    };
  `);
  const e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.dispatch('verify');
  await until(() => existsSync(join(on.dir, 'artifacts', 'paused')));

  const live = readScriptProgress(e.guard.dir(id), e.guard.get(id), e.guard.ledger(id), 'verify');
  assert.ok(live);
  assert.equal(live.running, true);
  assert.equal(live.records.length, 2);
  assert.deepEqual(live.records.map(r => [r.label, r.unit, r.exit, r.passed]), [
    ['suite', 'one', 0, true],
    ['suite', 'two', 2, false],
  ]);
  assert.match(live.output, /step-started-line/);
  assert.match(live.output, /after-two-commands/);

  const secondLog = readScriptRecordLog(e.guard.dir(id), e.guard.get(id), e.guard.ledger(id), { step: 'verify', recordId: live.records[1]!.id });
  assert.ok(secondLog);
  assert.match(secondLog.output, /bad-2/);

  writeFileSync(join(on.dir, 'artifacts', 'continue'), '1');
  await until(() => !e.guard.get(id).tool);

  const done = readScriptProgress(e.guard.dir(id), e.guard.get(id), e.guard.ledger(id), 'verify');
  assert.ok(done);
  assert.equal(done.running, false);
  assert.equal(done.records.length, 3);
  assert.deepEqual(done.records.map(r => r.unit), ['one', 'two', 'three']);
  assert.equal(readScriptRecordLog(e.guard.dir(id), e.guard.get(id), e.guard.ledger(id), { step: 'verify', recordId: 'missing' }), undefined);
  assert.equal(readScriptProgress(e.guard.dir(id), e.guard.get(id), e.guard.ledger(id), 'write'), undefined);
  await e.die();
});

test('readScriptProgress pins reads to the requested ledger turn and returns empty before the new round writes files', T, async t => {
  const on = place(t, `
    import { existsSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export default async ({ dir, record, log }) => {
      const round = existsSync(join(dir, 'artifacts', 'second')) ? 'r2' : 'r1';
      log('script-' + round);
      await record('suite', [process.execPath, '-e', 'console.log("' + round + '-cmd")'], { unit: round });
      return { status: 'done', text: round };
    };
  `);
  const e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.dispatch('verify');
  await until(() => !e.guard.get(id).tool);
  const firstTurn = e.guard.get(id).round;
  assert.equal(firstTurn, 1);

  const unseen = readScriptProgress(e.guard.dir(id), e.guard.get(id), e.guard.ledger(id), 'verify', 3);
  assert.deepEqual(unseen, { step: 'verify', round: 3, running: false, output: '', truncated: false, records: [] });

  await e.decide('rework', 'redo verify', { target: 'verify' });
  writeFileSync(join(on.dir, 'artifacts', 'second'), '1');
  await e.dispatch('verify');
  await until(() => !e.guard.get(id).tool);
  const secondTurn = e.guard.get(id).round;
  assert.equal(secondTurn, 3);

  const first = readScriptProgress(e.guard.dir(id), e.guard.get(id), e.guard.ledger(id), 'verify', firstTurn);
  const second = readScriptProgress(e.guard.dir(id), e.guard.get(id), e.guard.ledger(id), 'verify', secondTurn);
  assert.equal(first?.round, firstTurn);
  assert.match(first?.output ?? '', /script-r1/);
  assert.deepEqual(first?.records.map(r => r.unit), ['r1']);
  assert.equal(second?.round, secondTurn);
  assert.match(second?.output ?? '', /script-r2/);
  assert.deepEqual(second?.records.map(r => r.unit), ['r2']);
  assert.equal(readScriptRecordLog(e.guard.dir(id), e.guard.get(id), e.guard.ledger(id), { step: 'verify', recordId: second!.records[0]!.id, round: firstTurn }), undefined);
  assert.match(readScriptRecordLog(e.guard.dir(id), e.guard.get(id), e.guard.ledger(id), { step: 'verify', recordId: first!.records[0]!.id, round: firstTurn })?.output ?? '', /r1-cmd/);
  await e.die();
});
