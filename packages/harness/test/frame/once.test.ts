// The one-shot frames of a task run (polyforge#286 dev.29 HX2): the prompt is the whole stdin, then EOF; the
// records go to onLine; the stderr keeps its first 8 KiB. Go: task/dispatch_test.go TestExecRunnerCompletes and
// TestExecRunnerNoUsageAndFailure (the framing half; the budget, the judge and the report are E8's), against the Go
// test double's one-shot persona (`fakepi -p --model <m>`, the prompt on stdin).
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { attachOnce, TaskStderrBytes } from '@polyforge/harness/frame';
import { fakepiBin, node, start } from './helpers.ts';

const T = { timeout: 60_000 };

function oneShotEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FAKEPI_TEST_PID: String(process.pid) };
  delete env.PF_WI_ID;
  delete env.NODE_ENV;
  return env;
}

test('the Go one-shot persona reads the whole prompt from stdin and answers one line (Go TestExecRunnerCompletes, framing half)', T, async t => {
  const prompt = 'x'.repeat(200_000) + '\nanalyze this';
  const child = start(t, fakepiBin(), ['-p', '--model', 'pi-test/model'], tmpdir(), oneShotEnv());
  const lines: string[] = [];
  const stdio = attachOnce(child, prompt, line => lines.push(line));
  assert.equal(stdio.inputClosed(), true);
  const exit = await stdio.exited;
  assert.equal(exit.code, 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, new RegExp(`^w224 fake summary: model=pi-test/model, ${Buffer.byteLength(prompt)} prompt bytes on stdin, ctx=none, argv=no-prompt, pid=${child.pid}$`));
});

test('a failing run: its exit code and the first bytes of its stderr (Go TestExecRunnerNoUsageAndFailure, framing half)', T, async t => {
  const child = start(t, fakepiBin(), ['-p', '--model', 'will-fail'], tmpdir(), oneShotEnv());
  const exit = await attachOnce(child, 'p', () => {}).exited;
  assert.equal(exit.code, 1);
  assert.match(exit.stderrTail, /^w224 fake summarize dispatch failed: model=will-fail, 1 prompt bytes, exit 1 by plan, pid=\d+$/);
  // the first 8 KiB are kept (Go boundedBuf), not the last
  assert.equal(TaskStderrBytes, 8192);
  const noisy = await attachOnce(node(t, `process.stderr.write('H' + 'x'.repeat(20000) + 'T'); process.exit(2)`), '', () => {}).exited;
  assert.equal(noisy.code, 2);
  assert.equal(noisy.stderrTail, 'H' + 'x'.repeat(8191));
});

test('stream-json records reach onLine in order; a harness that stops reading early is told by its exit, not the write', T, async t => {
  const lines: string[] = [];
  const stream = node(t, `
    let text = '';
    process.stdin.on('data', d => { text += d; });
    process.stdin.on('end', () => {
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', result: text.toUpperCase() }) + '\\n');
    });`);
  const exit = await attachOnce(stream, 'report', line => lines.push(line)).exited;
  assert.equal(exit.code, 0);
  assert.deepEqual(lines, ['{"type":"system","subtype":"init"}', '{"type":"result","result":"REPORT"}']);
  // the prompt is far larger than the pipe and the process never reads it
  const early = await attachOnce(node(t, 'process.exit(5)'), 'y'.repeat(1 << 22), () => {}, { log: () => {} }).exited;
  assert.equal(early.code, 5);
});
