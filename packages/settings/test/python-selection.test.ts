import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { lookPath, lookPathSync } from '@polyforge/kernel';
import { probePython, resolvePython } from '../src/index.ts';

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

function fakePython(dir: string, name: string, version: string): string {
  return file(dir, name, 0o755, `#!/bin/sh\necho '${version}'\n`);
}

test('[daemon] python, else python3 on PATH, at least 3.12, naming why and the remedy', T, async (t) => {
  const dir = tempDir(t);
  const onPath = fakePython(dir, 'python3', '3.12.3');
  const conf = fakePython(tempDir(t), 'py312', '3.12.0');
  const old = fakePython(tempDir(t), 'py311', '3.11.9');
  const junk = fakePython(tempDir(t), 'junk', 'Python?');
  const probe = probePython(process.env);
  const look = (d: string) => (name: string) => lookPathSync(name, d);
  assert.deepEqual(await resolvePython('', look(dir), probe), { path: onPath, version: '3.12.3', source: 'python3 on PATH' });
  assert.deepEqual(await resolvePython(conf, look(dir), probe), { path: conf, version: '3.12.0', source: '[daemon] python' });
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
