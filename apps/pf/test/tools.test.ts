import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toolCommand } from '../src/verbs/run/index.ts';

test('run decide keeps citations, expected round and owner message together', async () => {
  const result = await toolCommand(['run', 'decide', 'a', '--next', 'b', '--why', 'ok', '--expect', 'a@2', '--evidence', '1', '2', '--per-owner', 'm'], async (path, input) => ({ path, input }));
  assert.deepEqual(result.value, { path: '/run/decide', input: { wi: 'a', action: 'next', target: 'b', why: 'ok', expect: { step: 'a', round: 2 }, evidence: ['1', '2'], perOwner: 'm' } });
  await assert.rejects(toolCommand(['run', 'decide', 'a', '--park'], async () => {}), /expect|why/);
});

test('step run executes direct argv in this shell environment and returns its actual exit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'commands-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const log = join(dir, 'test.log');
  const calls: unknown[] = [];
  const args = ['step', 'run', '--heavy', '--label', 'test', '--unit', 'x', '--expect', 'fail', '--', process.execPath, '-e', 'console.log(process.env.PF_TEST_PASSED);console.error(process.argv[1]);process.exitCode=9', 'a b'];
  process.env.PF_TEST_PASSED = 'parent';
  t.after(() => { delete process.env.PF_TEST_PASSED; });
  const result = await toolCommand(args, async (path, body) => { calls.push([path, body]); return { path: log, cwd: dir, id: '3' }; });
  assert.equal(result.exit, 9);
  assert.equal(readFileSync(log, 'utf8'), 'parent\na b\n');
  assert.deepEqual(calls.at(-1), ['/step/run', { phase: 'end', id: '3', exit: 9 }]);
  writeFileSync(join(dir, 'handoff.md'), 'report');
  const hand = await toolCommand(['step', 'handoff', '--status', 'ask', '--body', '@' + join(dir, 'handoff.md')], async (_, body) => body);
  assert.deepEqual(hand.value, { status: 'ask', body: 'report' });
});

test('agent start reads role flags and an @file context', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-start-'));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, 'ctx.md'), 'context body');
  const r = await toolCommand(['agent', 'start', '--role', 'ticket-butler', 'w', '--harness', 'pi', '--model', 'p/m',
    '--cwd', dir, '--context', '@' + join(dir, 'ctx.md')], async (path, input) => ({ path, input }));
  assert.deepEqual(r.value, { path: '/agent/start', input: { role: 'ticket-butler', wi: 'w', harness: 'pi', model: 'p/m', cwd: dir, context: 'context body' } });
  await assert.rejects(toolCommand(['agent', 'start', 'w'], async () => {}), /role/);
});

test('run decide passes --accept and a rework note, refusing misplaced notes', async () => {
  const accepted = await toolCommand(['run', 'decide', 'a', '--accept', '--why', 'delivered', '--expect', 'a@2'], async (path, input) => ({ path, input }));
  assert.deepEqual(accepted.value, { path: '/run/decide', input: { wi: 'a', action: 'accept', why: 'delivered', expect: { step: 'a', round: 2 } } });
  const noted = await toolCommand(['run', 'decide', 'a', '--rework', 'b', '--note', '缺证据', '--why', 'acceptance: missing', '--expect', 'a@2'], async (path, input) => ({ path, input }));
  assert.deepEqual(noted.value, { path: '/run/decide', input: {
    wi: 'a', action: 'rework', target: 'b', note: '缺证据', why: 'acceptance: missing', expect: { step: 'a', round: 2 },
  } });
  await assert.rejects(toolCommand(['run', 'decide', 'a', '--next', 'b', '--note', 'x', '--why', 'ok', '--expect', 'a@2'], async () => {}), /Unexpected --note/);
  await assert.rejects(toolCommand(['run', 'decide', 'a', '--rework', 'b', '--note', ' ', '--why', 'ok', '--expect', 'a@2'], async () => {}), /Expected --note text/);
});
