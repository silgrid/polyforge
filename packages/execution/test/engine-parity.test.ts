// carries: packages/workflow/src/engine/* packages/execution/src/guard/index.ts packages/execution/src/tools/index.ts packages/execution/src/tools/start.ts packages/execution/src/tools/done.ts packages/execution/src/butler/index.ts
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import * as engine from '@polyforge/workflow/host';
import * as check from '../src/tools/check.ts';
import * as commands from '../src/tools/commands.ts';
import * as done from '../src/tools/done.ts';
import * as records from '../src/tools/records.ts';
import * as snapshot from '../src/tools/snapshot.ts';
import * as step from '../src/tools/step.ts';
import { Guard, notTurnMessage, progressMark } from '../src/index.ts';
import { perform, plays, type Row } from './engine-parity/play.ts';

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

describe('a ticket goes as it did before the engine moved', { concurrency: true }, () => {
  for (const name of names) test(name, async () => {
    const before = JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8')) as Row[];
    for (const channel of plays[name]!.filled) assert.ok(before.some(([at]) => at === channel), `the sample has no ${channel}`);
    const now = await perform(name);
    const at = now.findIndex((row, i) => JSON.stringify(row) !== JSON.stringify(before[i]));
    assert.deepEqual(now[at], before[at], `call ${at}`);
    assert.equal(now.length, before.length);
  });
});
