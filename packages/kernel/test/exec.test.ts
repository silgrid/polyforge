// The shared process-start helpers (polyforge#286 dev.30 M3): exec.LookPath over a PATH value (sync and async, one
// rule), the KEY=VALUE environment list both ways, Go's start-error text, and the step scripts' interpreter
// (config/python.ts resolvePython). Fresh temp dirs only.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { envObject, environ, lookPath, lookPathSync, startErrorText } from '../src/exec/index.ts';
import { probePython, resolvePython } from '../../settings/src/config/python.ts';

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

function fakePython(dir: string, name: string, version: string): string {
  return file(dir, name, 0o755, `#!/bin/sh\necho '${version}'\n`);
}

test('TestResolvePythonRule: [daemon] python, else python3 on PATH, at least 3.12, naming why and the remedy', T, async (t) => {
  const dir = tempDir(t);
  const onPath = fakePython(dir, 'python3', '3.12.3');
  const conf = fakePython(tempDir(t), 'py312', '3.12.0');
  const old = fakePython(tempDir(t), 'py311', '3.11.9');
  const junk = fakePython(tempDir(t), 'junk', 'Python?');
  const probe = probePython(process.env);
  const look = (d: string) => (name: string) => lookPathSync(name, d);
  assert.deepEqual(await resolvePython('', look(dir), probe), { path: onPath, version: '3.12.3', source: 'python3 on PATH' });
  assert.deepEqual(await resolvePython(conf, look(dir), probe), { path: conf, version: '3.12.0', source: '[daemon] python' });
  // the async lookPath serves as well
  assert.deepEqual(await resolvePython('', (name) => lookPath(name, dir), probe), { path: onPath, version: '3.12.3', source: 'python3 on PATH' });
  for (const c of [
    { name: 'configured too old', configured: old, path: dir, want: ['[daemon] python', old, 'Python 3.11.9', 'older than 3.12'] },
    { name: 'configured missing (no fallback to PATH)', configured: path.join(dir, 'nope'), path: dir, want: ['[daemon] python', 'does not answer its version'] },
    { name: 'configured answers junk', configured: junk, path: dir, want: ['answered "Python?", not a Python version'] },
    { name: 'PATH has no python3', configured: '', path: tempDir(t), want: ['python3 is not on PATH'] },
  ]) {
    await assert.rejects(resolvePython(c.configured, look(c.path), probe), (e: Error) => {
      for (const w of [...c.want, 'pf config set python']) assert.ok(e.message.includes(w), `${c.name}: ${e.message} lacks ${w}`);
      return true;
    });
  }
  for (const [v, ok] of Object.entries({ '3.12.0': true, '3.13.1': true, '4.0': true, '3.11.99': false, '3.9.0': false, '2.7.18': false, '3': false, '3.x.1': false, '3.-1': false })) {
    const r = await resolvePython(fakePython(tempDir(t), 'p', v), () => null, probe).then(() => true, () => false);
    assert.equal(r, ok, v);
  }
});

test('probePython: a silent failure reads as Go names the exit', T, async (t) => {
  const dir = tempDir(t);
  const fails = file(dir, 'fails', 0o755, '#!/bin/sh\nexit 3\n');
  const says = file(dir, 'says', 0o755, '#!/bin/sh\necho broken >&2\nexit 1\n');
  const probe = probePython(process.env);
  await assert.rejects(probe(fails), { message: `${fails} does not answer its version: exit status 3` });
  await assert.rejects(probe(says), { message: `${says} does not answer its version: broken` });
  await assert.rejects(probe(path.join(dir, 'nope')), { message: `${path.join(dir, 'nope')} does not answer its version: fork/exec ${path.join(dir, 'nope')}: no such file or directory` });
});
