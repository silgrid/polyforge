import { spawn, spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { envObject, environ, lookPath, lookPathSync, startErrorText } from '../src/exec/index.ts';
import { stopGroup } from '../src/exec/group.ts';
import { processStart } from '../src/proc/index.ts';

const T = { timeout: 30_000 };

function tempDir(t: TestContext): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-exec-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function file(dir: string, name: string, mode: number, body = '#!/bin/sh\n'): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, body, { mode });
  fs.chmodSync(p, mode);
  return p;
}

async function both(name: string, pathValue: string): Promise<string | null> {
  const a = lookPathSync(name, pathValue);
  assert.equal(await lookPath(name, pathValue), a, `${name} on ${pathValue}: sync and async differ`);
  return a;
}

test('lookPath: the first executable regular file in an absolute PATH directory', T, async (t) => {
  const a = tempDir(t);
  const b = tempDir(t);
  file(a, 'tool', 0o644);
  fs.mkdirSync(path.join(a, 'dir'), { mode: 0o755 });
  const hit = file(b, 'tool', 0o755);
  file(b, 'dir', 0o755);
  assert.equal(await both('tool', `${a}${path.delimiter}${b}`), hit);
  assert.equal(await both('dir', `${a}${path.delimiter}${b}`), path.join(b, 'dir'));
  assert.equal(await both('missing', `${a}${path.delimiter}${b}`), null);
  assert.equal(await both('tool', ''), null);
});

test('lookPath: relative and empty PATH entries never resolve a bare name', T, async (t) => {
  const a = tempDir(t);
  file(a, 'tool', 0o755);
  const cwd = process.cwd();
  process.chdir(a);
  t.after(() => process.chdir(cwd));
  assert.equal(await both('tool', `${path.delimiter}.`), null);
  assert.equal(await both('tool', `.${path.delimiter}${a}`), path.join(a, 'tool'));
});

test('lookPath: a name with a slash is checked as it is', T, async (t) => {
  const a = tempDir(t);
  const exe = file(a, 'x', 0o755);
  const plain = file(a, 'y', 0o644);
  assert.equal(await both(exe, ''), exe);
  assert.equal(await both(plain, ''), null);
  assert.equal(await both(path.join(a, 'nope'), ''), null);
});

test('envObject and environ: the KEY=VALUE list both ways, a later duplicate winning', T, () => {
  assert.deepEqual(envObject(['A=1', 'B=x=y', 'A=2', 'NOEQ', '=lead']), { A: '2', B: 'x=y' });
  assert.deepEqual(environ({ A: '1', B: undefined, C: '' }), ['A=1', 'C=']);
  assert.ok(environ().includes(`PATH=${process.env.PATH}`));
});

test('startErrorText: which program did not start, and why', T, () => {
  const err = (code: string) => Object.assign(new Error('spawn x ' + code), { code });
  assert.equal(startErrorText('/bin/nope', err('ENOENT')), 'cannot start /bin/nope: no such file or directory');
  assert.equal(startErrorText('nope', err('ENOENT')), 'cannot start nope: not found on PATH');
  assert.equal(startErrorText('/bin/x', err('EACCES')), 'cannot start /bin/x: permission denied');
  assert.equal(startErrorText('/bin/x', err('EIO')), 'cannot start /bin/x: spawn x EIO');
  assert.equal(startErrorText('/bin/x', 'odd'), 'cannot start /bin/x: odd');
});

test('stopGroup terminates a detached leader and its child even when SIGTERM is ignored', T, async (t) => {
  const dir = tempDir(t);
  const childFile = path.join(dir, 'child.pid');
  const leader = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    process.on('SIGTERM', () => {});
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(${JSON.stringify(childFile)}, String(child.pid));
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-leader.pid!, 'SIGKILL'); } catch {} });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(childFile) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  const childPid = Number(fs.readFileSync(childFile, 'utf8'));
  const alive = (pid: number) => spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().replace(/^Z.*/, '');
  assert.ok(alive(leader.pid!) && alive(childPid));
  const start = processStart(leader.pid!);
  assert.ok(start);
  await stopGroup(leader.pid!, `${start}-mismatch`, 200);
  assert.ok(alive(leader.pid!) && alive(childPid));
  const closed = new Promise<void>(resolve => leader.once('close', () => resolve()));
  await stopGroup(leader.pid!, start, 200);
  await closed;
  assert.equal(alive(leader.pid!), '');
  assert.equal(alive(childPid), '');
});

test('stopGroup treats a zombie-only process group as gone without timing out', { skip: process.platform !== 'linux', timeout: 15_000 }, async (t) => {
  const dir = tempDir(t);
  const pidFile = path.join(dir, 'zombie-leader.pid');
  const holder = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setInterval(() => {}, 1000);
  `], { stdio: 'ignore' });
  let leaderPid = 0;
  t.after(() => {
    try { process.kill(holder.pid!, 'SIGCONT'); } catch {}
    try { process.kill(holder.pid!, 'SIGKILL'); } catch {}
    if (leaderPid > 1) try { process.kill(-leaderPid, 'SIGKILL'); } catch {}
  });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  leaderPid = Number(fs.readFileSync(pidFile, 'utf8'));
  const start = processStart(leaderPid);
  assert.ok(start);
  process.kill(holder.pid!, 'SIGSTOP');
  const startedAt = Date.now();
  await stopGroup(leaderPid, start, 200);
  assert.ok(Date.now() - startedAt < 2000);
});
