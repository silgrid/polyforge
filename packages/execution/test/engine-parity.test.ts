// carries: packages/workflow/src/engine/* packages/execution/src/guard/index.ts packages/execution/src/tools/index.ts packages/execution/src/tools/start.ts packages/execution/src/tools/done.ts packages/execution/src/butler/index.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import * as engine from '@polyforge/workflow/host';
import * as check from '../src/tools/check.ts';
import * as commands from '../src/tools/commands.ts';
import * as done from '../src/tools/done.ts';
import * as records from '../src/tools/records.ts';
import * as snapshot from '../src/tools/snapshot.ts';
import * as step from '../src/tools/step.ts';
import { Guard, notTurnMessage, progressMark, runTools, Slots } from '../src/index.ts';
import { open, perform, plays, stage, type Row } from './engine-parity/play.ts';

const dir = join(import.meta.dirname, 'engine-parity');
const names = ['smooth', 'rework', 'side-by-side', 'ask', 'queue', 'restart'];

test('the six samples are there, and nothing else', () => {
  assert.deepEqual(Object.keys(plays), names);
  assert.deepEqual(readdirSync(dir).filter(file => file.endsWith('.json')).sort(), names.map(name => `${name}.json`).sort());
});

test('the old entrances run on the engine, not on a copy of it', () => {
  assert.equal(Object.getPrototypeOf(Guard), engine.Guard);
  const same = (old: object, ...names: string[]) => {
    for (const name of names) assert.equal(old[name as never], engine[name as never], name);
  };
  same({ notTurnMessage, progressMark }, 'notTurnMessage', 'progressMark');
  same(records, ...Object.keys(records));
  same(commands, 'commands');
  same(step, 'activeStep');
  same(snapshot, 'frozenLane');
  same(done, 'running');
  same(check, 'checkKey', 'hasFile', 'isFresh', 'oweParts', 'owesOf');
  for (const [file, call] of [['tools/index.ts', 'runs('], ['tools/index.ts', 'serve('], ['butler/index.ts', 'runButler('], ['station/ticket-butler-session.ts', 'butlerSession(']]) {
    assert.ok(readFileSync(join(dir, '../../src', file!), 'utf8').includes(call!), `${file} ${call}`);
  }
});

test('a replan without a reason is refused before the run is looked up', async t => {
  const root = mkdtempSync(join(tmpdir(), 'parity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const guard = new Guard({ root, hub: 'test', bus: { publish() {} }, slots: new Slots({ job: 1, task: 1, heavy: 1 }), stepTimeoutMs: 60_000,
    async stop() {}, pendingwrites: { async enqueue() {} } });
  const { call } = runTools({ root, hub: 'test', guard });
  const park = (why: string) => call({ kind: 'user' }, '/run/decide', { wi: 'W0', action: 'park', why, question: 'Replan?', expect: { step: 'build', round: 1 } });
  await assert.rejects(park('replan: '), /Replan requires a reason/);
  await assert.rejects(park('replan: new goal'), /Run not open: W0/);
});

test('a slow pause stays quiet and a plain stop or a failed pause wakes the butler', async t => {
  const root = mkdtempSync(join(tmpdir(), 'parity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = await open(stage(root));
  try {
    await h.turn('run.opened', () => h.step('build'));
    h.guard.onProgress(async run => {
      if (run.awaiting === 'butler' && run.status === 'active') await new Promise(resolve => setTimeout(resolve, 1_100));
    });
    await Promise.all([h.tools.pause('W1'), h.tools.pause('W1')]);
    assert.equal(h.butler.busy, false);
    await h.tools.resume('W1');
    await h.turn('run.resumed', () => h.step('build', { resume: true }));
    await h.run('/run/stop', {});
    await h.turn('step.ended', () => h.step('build', { resume: true }));
    h.guard.onProgress(() => {});
    t.mock.method(h.guard, 'stopAll', async () => { throw new Error('stop failed'); });
    await assert.rejects(h.tools.pause('W1'), /stop failed/);
    assert.equal(h.guard.get('W1').status, 'active');
    assert.equal(h.guard.pendingPause('W1'), undefined);
    await h.turn('step.ended');
  } finally {
    h.kill();
    await h.guard.close();
  }
});

describe('a ticket goes as it did before the engine moved', { concurrency: true }, () => {
  for (const name of names) test(name, async () => {
    const before = JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8')) as Row[];
    for (const channel of plays[name]!.filled) assert.ok(before.some(([at]) => at === channel), `the sample has no ${channel}`);
    const now = await perform(name);
    assert.deepEqual(now, before);
  });
});
