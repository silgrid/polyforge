// carries: apps/workstation/service/pi-extensions/common.ts apps/workstation/hostop/state/platform.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { parseProcStat, procStartTime, procStat } from '../common.ts';

const tail = '0 1 1 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 123456 1000 10';

test('parseProcStat: state and start time come after the last parenthesis of the command name', () => {
  const vectors: [string, { state: string; start: string } | null][] = [
    [`42 (sleep) S ${tail}`, { state: 'S', start: '123456' }],
    [`42 (a) (b c) R ${tail}\n`, { state: 'R', start: '123456' }],
    [`42 (x)) Z ${tail}`, { state: 'Z', start: '123456' }],
    [`42 (new\nline) D ${tail}`, { state: 'D', start: '123456' }],
    [`42 () S ${tail}`, { state: 'S', start: '123456' }],
    [`42 (sleep) S ${tail.replace('123456', '-1')}`, null],
    [`42 (sleep) S ${tail.replace('123456', '')}`, null],
    ['42 (sleep) S 0 1 1', null],
    ['', null],
  ];
  for (const [text, want] of vectors) assert.deepEqual(parseProcStat(text), want, JSON.stringify(text));
});

test('procStat reads a live process past a command name holding spaces and parentheses', { skip: process.platform !== 'linux' }, async t => {
  assert.equal(procStat(0), null);
  assert.equal(procStat(-1), null);
  assert.equal(procStat(2 ** 22 + 1), null);
  assert.equal(procStartTime(2 ** 22 + 1), null);
  const dir = mkdtempSync(join(tmpdir(), 'pf-proc-stat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const name = join(dir, 'a) (b c');
  symlinkSync('/usr/bin/sleep', name);
  const child = spawn(name, ['30'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const pid = child.pid!;
  for (let i = 0; !(readFileSync(`/proc/${pid}/stat`, 'utf8').includes('(a) (b c)') && procStat(pid)?.state === 'S'); i++) {
    assert.ok(i < 250, 'the process never slept under its name');
    await delay(20);
  }
  const start = procStat(pid)!.start;
  assert.equal(String(procStartTime(pid)), start);
  // Field 22 counts clock ticks (100 a second on Linux) from boot: a shifted field would not land near now.
  const boot = Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))![1]);
  assert.ok(Math.abs(boot + Number(start) / 100 - Date.now() / 1000) < 30, `start ${start} is no start time`);
});
