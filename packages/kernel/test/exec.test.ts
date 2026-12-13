import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { envObject, environ, lookPath, lookPathSync, startErrorText } from '../src/exec/index.ts';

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

/** Both forms answer the same: the sync one and the async one. */
async function both(name: string, pathValue: string): Promise<string | null> {
  const a = lookPathSync(name, pathValue);
  assert.equal(await lookPath(name, pathValue), a, `${name} on ${pathValue}: sync and async differ`);
  return a;
}

test('lookPath: the first executable regular file in an absolute PATH directory', T, async (t) => {
  const a = tempDir(t);
  const b = tempDir(t);
  file(a, 'tool', 0o644); // not executable: skipped
  fs.mkdirSync(path.join(a, 'dir'), { mode: 0o755 }); // a directory: skipped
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

test('startErrorText: Go os/exec words for a start that failed', T, () => {
  const err = (code: string) => Object.assign(new Error('spawn x ' + code), { code });
  assert.equal(startErrorText('/bin/nope', err('ENOENT')), 'fork/exec /bin/nope: no such file or directory');
  assert.equal(startErrorText('nope', err('ENOENT')), 'exec: "nope": executable file not found in $PATH');
  assert.equal(startErrorText('/bin/x', err('EACCES')), 'fork/exec /bin/x: permission denied');
  assert.equal(startErrorText('/bin/x', err('EIO')), 'spawn x EIO');
  assert.equal(startErrorText('/bin/x', 'odd'), 'odd');
});
