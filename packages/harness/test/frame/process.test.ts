// The harness-neutral stdio core (polyforge#286 dev.29 HX2): stdout lines, the stderr copy, the stdin channel and
// the exit report with its catch-ups. Go: runtime/spawn_test.go TestSpawnOnRecordFeedsEveryStdoutRecord,
// TestSpawnExitInfoCarriesCodeStderrAndTailRecords; spawn_exit_watch_test.go
// TestExitWatcherReportsExitWhileGrandchildHoldsPipes; spawn_message_test.go TestPiCloseStdinIsOrderlyShutdown.
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { ExitInfo } from '@polyforge/pf-engine/spawn';
import { attachStdio, goSignalName, StderrTailBytes } from '@polyforge/harness/frame';
import { tmpdir } from 'node:os';
import { logLines, node, start, until } from './helpers.ts';

const T = { timeout: 30_000 };

test('every non-blank stdout line reaches onLine in order, the last ones before the exit report (Go TestSpawnOnRecordFeedsEveryStdoutRecord, TestSpawnExitInfoCarriesCodeStderrAndTailRecords)', T, async t => {
  // the records written right before the exit (an error turn's agent_end) decide the exit's class
  const child = node(t, `
    for (let i = 0; i < 2000; i++) process.stdout.write('{"type":"r","n":' + i + '}\\n');
    process.stdout.write('\\n   \\nnot json\\n{"type":"agent_end"}');
    process.stderr.write('boom: the provider said no\\n');
    process.exitCode = 3;`);
  const lines: string[] = [];
  let atExit = -1;
  const stdio = attachStdio(child, line => lines.push(line), { onExit: () => { atExit = lines.length; } });
  const info = await stdio.exited;
  assert.equal(lines.length, 2002);
  assert.equal(lines[1999], '{"type":"r","n":1999}');
  assert.deepEqual(lines.slice(2000), ['not json', '{"type":"agent_end"}']);
  assert.equal(atExit, 2002, 'onExit ran before every line was handed on');
  assert.deepEqual(info, { code: 3, signal: '', stderrTail: 'boom: the provider said no', stderrIncomplete: false, stdoutIncomplete: false });
  assert.equal(stdio.done(), true);
  assert.deepEqual(stdio.exitInfo(), info);
});

test('a busy consumer still sees every record the dead process left before the exit report', T, async t => {
  // the sink blocks the event loop longer than the catch-up's probe interval at every record
  const child = node(t, `
    let n = 0;
    const tick = () => { process.stdout.write('{"n":' + n + '}\\n'); if (++n < 30) setTimeout(tick, 1); else process.exit(0); };
    tick();`);
  const lines: string[] = [];
  let atExit = -1;
  const stdio = attachStdio(child, line => {
    lines.push(line);
    const until = Date.now() + 40;
    while (Date.now() < until) { /* busy */ }
  }, { onExit: () => { atExit = lines.length; } });
  const info = await stdio.exited;
  assert.equal(atExit, 30);
  assert.equal(info.stdoutIncomplete, false);
});

test('onExit runs once, before done() turns true and exited settles', T, async t => {
  const child = node(t, 'process.exit(0)');
  const order: string[] = [];
  let calls = 0;
  let stdio: ReturnType<typeof attachStdio> | undefined = undefined;
  stdio = attachStdio(child, () => {}, {
    onExit: info => {
      calls++;
      order.push(`onExit done=${stdio!.done()} code=${info.code}`);
    },
  });
  assert.deepEqual(stdio.exitInfo(), { code: -1, signal: '', stderrTail: '', stderrIncomplete: false, stdoutIncomplete: false });
  await stdio.exited.then(() => order.push(`exited done=${stdio!.done()}`));
  assert.deepEqual(order, ['onExit done=false code=0', 'exited done=true']);
  assert.equal(calls, 1);
});

test('a signal death reads as code -1 with Go\'s signal name', T, async t => {
  const child = node(t, 'setInterval(() => {}, 1000); process.stdout.write("up\\n")');
  const lines: string[] = [];
  const stdio = attachStdio(child, line => lines.push(line));
  await until('the child never came up', () => lines.length === 1);
  process.kill(child.pid!, 'SIGTERM');
  assert.deepEqual(await stdio.exited, { code: -1, signal: 'terminated', stderrTail: '', stderrIncomplete: false, stdoutIncomplete: false });
  assert.equal(goSignalName('SIGKILL'), 'killed');
  assert.equal(goSignalName('SIGSEGV'), 'segmentation fault');
  assert.equal(goSignalName(null), '');
  assert.equal(goSignalName('40'), 'signal 40');
});

test('the stderr copy keeps its last bytes (or the first, head mode) and mirrors every chunk', T, async t => {
  const script = `process.stderr.write('A'.repeat(5000) + 'B'.repeat(100) + '\\n  ')`;
  const mirror = new PassThrough();
  const mirrored: Buffer[] = [];
  mirror.on('data', chunk => mirrored.push(chunk));
  const tail = await attachStdio(node(t, script), () => {}, { stderrMirror: mirror }).exited;
  assert.equal(StderrTailBytes, 4096);
  assert.equal(tail.stderrTail, 'A'.repeat(4096 - 103) + 'B'.repeat(100));
  assert.equal(Buffer.concat(mirrored).length, 5103);
  const head = await attachStdio(node(t, script), () => {}, { stderrKeep: 'head', stderrBytes: 10 }).exited;
  assert.equal(head.stderrTail, 'A'.repeat(10));
});

test('the exit is reported while a grandchild still holds the pipes (Go #92, TestExitWatcherReportsExitWhileGrandchildHoldsPipes)', T, async t => {
  // the harness leaves a descendant holding stdout and stderr open, then exits
  const child = node(t, `
    require('node:child_process').spawn('sleep', ['30'], { stdio: ['ignore', 'inherit', 'inherit'] });
    process.stdout.write('{"type":"last"}\\n');
    setTimeout(() => process.exit(0), 50);`);
  const lines: string[] = [];
  const started = Date.now();
  const stdio = attachStdio(child, line => lines.push(line));
  const info = await stdio.exited;
  assert.ok(Date.now() - started < 3000, `the exit waited ${Date.now() - started}ms on the descendant`);
  assert.deepEqual(lines, ['{"type":"last"}']);
  assert.equal(info.code, 0);
  assert.equal(info.stdoutIncomplete, false);
  assert.equal(info.stderrIncomplete, false);
});

test('a descendant that keeps writing holds the report up to the bound, then the exit is marked incomplete', T, async t => {
  // The flood never pauses (yes blocks only on a full pipe, so every read finds more), and the harness exits only
  // once the flood has reached the reader: no quiet stretch as long as the catch-up's probe, however loaded the host.
  const child = node(t, `
    require('node:child_process').spawn('yes', ['flood'], { stdio: ['ignore', 'inherit', 'inherit'] });
    process.stdin.once('data', () => process.exit(0));`);
  const { log, lines } = logLines();
  let asked = 0;
  const stdio = attachStdio(child, () => {
    if (asked) return;
    asked = Date.now();
    void stdio.writeLine('exit');
  }, { stdoutDrainMs: 300, stderrDrainMs: 300, log });
  const info = await stdio.exited;
  const waited = Date.now() - asked;
  assert.ok(waited >= 300 && waited < 3000, `waited ${waited}ms`);
  assert.equal(info.stdoutIncomplete, true);
  assert.match(lines.join('\n'), /stdout reader had not caught up 300ms later/);
});

test('stdin: lines go out in order; closeInput is the orderly shutdown request; later writes fail (Go TestPiCloseStdinIsOrderlyShutdown, TestPiTerminateClosesCommandChannel)', T, async t => {
  const child = node(t, `
    let text = '';
    process.stdin.on('data', d => { text += d; });
    process.stdin.on('end', () => { process.stdout.write(JSON.stringify(text) + '\\n'); process.exit(0); });`);
  const lines: string[] = [];
  const stdio = attachStdio(child, line => lines.push(line));
  await Promise.all([stdio.writeLine('one'), stdio.writeLine('two')]);
  assert.equal(stdio.inputClosed(), false);
  stdio.closeInput();
  stdio.closeInput();
  assert.equal(stdio.inputClosed(), true);
  await assert.rejects(stdio.writeLine('late'), { message: 'runtime: agent stdio closed' });
  const info = await stdio.exited;
  assert.deepEqual(lines, [JSON.stringify('one\ntwo\n')]);
  assert.equal(info.code, 0);
  assert.equal(info.signal, '');
});

test('a write into a process that stopped reading fails as "not accepting commands"', T, async t => {
  const child = start(t, 'sh', ['-c', 'exec 0<&-; echo closed; exec sleep 30'], tmpdir(), process.env);
  const lines: string[] = [];
  const stdio = attachStdio(child, line => lines.push(line));
  await until('the reader never closed its stdin', () => lines.length === 1);
  // a large write cannot land in the pipe buffer of a closed reader
  await assert.rejects(stdio.writeLine('x'.repeat(1 << 20)), /^Error: runtime: agent not accepting commands: /);
  assert.equal(stdio.inputClosed(), true);
});

test('an overlong stdout line is dropped and logged; the reading goes on', T, async t => {
  const child = node(t, `process.stdout.write('x'.repeat(5000) + '\\n{"type":"after"}\\n')`);
  const lines: string[] = [];
  const { log, lines: logged } = logLines();
  let overlong = 0;
  await attachStdio(child, line => lines.push(line), { maxLineBytes: 1024, log, onOverlong: () => overlong++ }).exited;
  assert.deepEqual(lines, ['{"type":"after"}']);
  assert.equal(overlong, 1);
  assert.deepEqual(logged, ['runtime: stdout line over 1024 bytes dropped: runtime: stdout line exceeded the bounded reader limit']);
});

test('a sink that throws is logged and does not stop the reader', T, async t => {
  const child = node(t, `process.stdout.write('a\\nb\\n')`);
  const lines: string[] = [];
  const { log, lines: logged } = logLines();
  await attachStdio(child, line => {
    lines.push(line);
    if (line === 'a') throw new Error('sink bug');
  }, { log }).exited;
  assert.deepEqual(lines, ['a', 'b']);
  assert.deepEqual(logged, ["harness: a stdout record's consumer failed: sink bug"]);
});

test('a spawn that failed reports an exit (code -1) instead of hanging', T, async t => {
  const { spawn } = await import('node:child_process');
  const child = spawn('/nonexistent/hx2/harness', [], { stdio: 'pipe' });
  const { log, lines } = logLines();
  const stdio = attachStdio(child, () => {}, { log });
  const info: ExitInfo = await stdio.exited;
  assert.equal(info.code, -1);
  assert.equal(stdio.pid(), 0);
  assert.match(lines.join('\n'), /runtime: harness start failed: .*ENOENT/);
  await assert.rejects(stdio.writeLine('x'), { message: 'runtime: agent stdio closed' });
  void t;
});
