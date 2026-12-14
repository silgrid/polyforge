// The atomicfile port (polyforge#286 dev.29 B2) against
// internal/common/atomicfile/atomicfile_test.go, test for test — for the
// synchronous write and for writeAsync, the same sequence on fs/promises
// the station's async writers (capsule) use — plus the TS-only cases of
// the parts Go leaves untested (the hooks, the temp name, ErrDirSync,
// readMode). Fresh temp dirs only.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { ErrDirSync, readMode, write, writeAsync, writeFileAtomic, writeHooked } from '../src/atomicfile/index.ts';

function tempDir(t: TestContext): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-atomicfile-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test('TestWriteReplacesAndSetsPerm: replaces the file, sets the mode, leaves no temp', (t) => {
  const p = path.join(tempDir(t), 'sub', 'f.json');
  for (const body of ['one', 'two']) {
    write(p, Buffer.from(body), 0o600);
    assert.equal(fs.readFileSync(p, 'utf8'), body);
  }
  assert.equal(fs.statSync(p).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(p)), ['f.json'], 'leftover temp files');
});

test('TestWriteReadonlyPerm: a read-only file is replaced', (t) => {
  const p = path.join(tempDir(t), 'ro');
  write(p, Buffer.from('x'), 0o444);
  write(p, Buffer.from('y'), 0o444);
  assert.equal(fs.readFileSync(p, 'utf8'), 'y');
});

test('TestWriteFailureLeavesNoTemp: a failed rename removes the temp', (t) => {
  const dir = tempDir(t);
  const p = path.join(dir, 'target');
  fs.mkdirSync(p, { mode: 0o755 });
  fs.writeFileSync(path.join(p, 'keep'), '');
  assert.throws(() => write(p, Buffer.from('x'), 0o644));
  assert.equal(fs.readdirSync(dir).length, 1, 'leftover temp files');
});

test('TestWriteConcurrentNoCollision: 64 concurrent writers (8 worker threads × 8), no torn content, no leftover', async (t) => {
  const p = path.join(tempDir(t), 'state.json');
  const mod = new URL('../src/atomicfile/index.ts', import.meta.url).href;
  // Go runs 64 goroutines; node:fs's sync calls block their thread, so the
  // concurrency here is between threads: 8 workers released together,
  // each writing 8 times.
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const code = `
    const { workerData, parentPort } = require('node:worker_threads');
    import(workerData.mod).then((m) => {
      Atomics.wait(workerData.gate, 0, 0);
      const errs = [];
      for (let k = 0; k < 8; k++) {
        const i = workerData.w * 8 + k;
        try { m.write(workerData.p, Buffer.from('writer-' + String(i).padStart(2, '0')), 0o644); }
        catch (e) { errs.push(String(e && e.message)); }
      }
      parentPort.postMessage(errs);
    }, (e) => parentPort.postMessage(['import: ' + e.message]));
  `;
  const workers = Array.from({ length: 8 }, (_, w) => new Worker(code, { eval: true, workerData: { mod, gate, p, w } }));
  const done = workers.map((wk) => new Promise<string[]>((resolve, reject) => {
    wk.once('message', resolve);
    wk.once('error', reject);
  }));
  await new Promise((r) => setTimeout(r, 200));
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  const errs = (await Promise.all(done)).flat();
  await Promise.all(workers.map((wk) => wk.terminate()));
  assert.deepEqual(errs, [], 'concurrent write failed');
  const got = fs.readFileSync(p, 'utf8');
  assert.ok(got.startsWith('writer-') && got.length === 'writer-00'.length, `torn content ${JSON.stringify(got)}`);
  assert.deepEqual(fs.readdirSync(path.dirname(p)), ['state.json'], 'leftover temp files');
});

// --- writeAsync: Go's cases again, on the async sequence ---

test('TestWriteReplacesAndSetsPerm (writeAsync): replaces the file, sets the mode, leaves no temp', async (t) => {
  const p = path.join(tempDir(t), 'sub', 'f.json');
  for (const body of ['one', 'two']) {
    await writeAsync(p, Buffer.from(body), 0o600);
    assert.equal(fs.readFileSync(p, 'utf8'), body);
  }
  assert.equal(fs.statSync(p).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(p)), ['f.json'], 'leftover temp files');
});

test('TestWriteReadonlyPerm (writeAsync): a read-only file is replaced', async (t) => {
  const p = path.join(tempDir(t), 'ro');
  await writeAsync(p, Buffer.from('x'), 0o444);
  await writeAsync(p, Buffer.from('y'), 0o444);
  assert.equal(fs.readFileSync(p, 'utf8'), 'y');
});

test('TestWriteFailureLeavesNoTemp (writeAsync): a failed rename removes the temp', async (t) => {
  const dir = tempDir(t);
  const p = path.join(dir, 'target');
  fs.mkdirSync(p, { mode: 0o755 });
  fs.writeFileSync(path.join(p, 'keep'), '');
  await assert.rejects(writeAsync(p, Buffer.from('x'), 0o644));
  assert.equal(fs.readdirSync(dir).length, 1, 'leftover temp files');
});

test('TestWriteConcurrentNoCollision (writeAsync): 64 concurrent writers, no torn content, no leftover', async (t) => {
  const p = path.join(tempDir(t), 'state.json');
  const errs: string[] = [];
  await Promise.all(Array.from({ length: 64 }, (_, i) =>
    writeAsync(p, Buffer.from('writer-' + String(i).padStart(2, '0')), 0o644).catch((e: Error) => { errs.push(e.message); })));
  assert.deepEqual(errs, [], 'concurrent write failed');
  const got = fs.readFileSync(p, 'utf8');
  assert.ok(got.startsWith('writer-') && got.length === 'writer-00'.length, `torn content ${JSON.stringify(got)}`);
  assert.deepEqual(fs.readdirSync(path.dirname(p)), ['state.json'], 'leftover temp files');
});

test('TS (writeAsync): the same .<base>.<decimal uint32>.tmp temp and hooks; Go\'s rename and mkdir error words', async (t) => {
  const dir = tempDir(t);
  const p = path.join(dir, 'state.json');
  fs.writeFileSync(p, 'old');
  const seen: string[] = [];
  await writeAsync(p, Buffer.from('new'), 0o640, async () => {
    const names = fs.readdirSync(dir).sort();
    assert.equal(names.length, 2);
    const tmp = names.find((n) => n !== 'state.json')!;
    assert.match(tmp, /^\.state\.json\.(\d+)\.tmp$/);
    assert.ok(Number(/\d+/.exec(tmp)![0]) <= 0xffffffff);
    assert.equal(fs.readFileSync(path.join(dir, tmp), 'utf8'), 'new');
    assert.equal(fs.statSync(path.join(dir, tmp)).mode & 0o777, 0o640);
    assert.equal(fs.readFileSync(p, 'utf8'), 'old');
    seen.push('before');
  }, () => {
    assert.equal(fs.readFileSync(p, 'utf8'), 'new');
    seen.push('after');
  });
  assert.deepEqual(seen, ['before', 'after']);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  const target = path.join(dir, 'target');
  fs.mkdirSync(path.join(target, 'sub'), { recursive: true });
  await assert.rejects(writeAsync(target, Buffer.from('x'), 0o644), (err: Error) => {
    assert.match(err.message, new RegExp(`^rename ${dir}/\\.target\\.\\d+\\.tmp ${target}: file exists$`));
    return !(err instanceof ErrDirSync);
  });
  fs.writeFileSync(path.join(dir, 'file'), 'x');
  await assert.rejects(writeAsync(path.join(dir, 'file', 'a', 'b'), Buffer.from('x'), 0o644), {
    message: `mkdir ${dir}/file: not a directory`,
  });
});

// --- TS-only: the parts Go's tests leave to the callers ---

test('TS: the temp is .<base>.<decimal uint32>.tmp beside the target, hooks run around the rename', (t) => {
  const dir = tempDir(t);
  const p = path.join(dir, 'state.json');
  fs.writeFileSync(p, 'old');
  const seen: string[] = [];
  writeHooked(p, Buffer.from('new'), 0o640, () => {
    const names = fs.readdirSync(dir).sort();
    assert.equal(names.length, 2);
    const tmp = names.find((n) => n !== 'state.json')!;
    assert.match(tmp, /^\.state\.json\.(\d+)\.tmp$/);
    assert.ok(Number(/\d+/.exec(tmp)![0]) <= 0xffffffff);
    assert.equal(fs.readFileSync(path.join(dir, tmp), 'utf8'), 'new');
    assert.equal(fs.statSync(path.join(dir, tmp)).mode & 0o777, 0o640);
    assert.equal(fs.readFileSync(p, 'utf8'), 'old');
    seen.push('before');
  }, () => {
    assert.equal(fs.readFileSync(p, 'utf8'), 'new');
    assert.deepEqual(fs.readdirSync(dir), ['state.json']);
    seen.push('after');
  });
  assert.deepEqual(seen, ['before', 'after']);
});

test('TS: a rename over a directory is Go\'s "rename <tmp> <path>: file exists"; MkdirAll\'s error names the file in the way', (t) => {
  const dir = tempDir(t);
  const p = path.join(dir, 'target');
  fs.mkdirSync(path.join(p, 'sub'), { recursive: true });
  assert.throws(() => write(p, Buffer.from('x'), 0o644), (err: Error) => {
    assert.match(err.message, new RegExp(`^rename ${dir}/\\.target\\.\\d+\\.tmp ${p}: file exists$`));
    return !(err instanceof ErrDirSync);
  });
  fs.writeFileSync(path.join(dir, 'file'), 'x');
  assert.throws(() => write(path.join(dir, 'file', 'a', 'b'), Buffer.from('x'), 0o644), {
    message: `mkdir ${dir}/file: not a directory`,
  });
});

test('TS: writeFileAtomic keeps its callers\' options — 0600 by default, `mode` exact, `tempName`, a throwing `beforeRename` removes the temp', (t) => {
  const dir = tempDir(t);
  const p = path.join(dir, 'f.json');
  writeFileAtomic(p, 'one\n');
  assert.equal(fs.readFileSync(p, 'utf8'), 'one\n');
  assert.equal(fs.statSync(p).mode & 0o777, 0o600);
  writeFileAtomic(p, 'two\n', { mode: 0o640 });
  assert.equal(fs.readFileSync(p, 'utf8'), 'two\n');
  assert.equal(fs.statSync(p).mode & 0o777, 0o640);
  assert.deepEqual(fs.readdirSync(dir), ['f.json'], 'leftover temp files');
  const bomb = Object.assign(new Error('conflict'), { code: 'HTTP-409' });
  assert.throws(() => writeFileAtomic(p, 'three\n', { tempName: 'staged.tmp', beforeRename: () => { throw bomb; } }), (err: Error) => err === bomb);
  assert.equal(fs.readFileSync(p, 'utf8'), 'two\n');
  assert.deepEqual(fs.readdirSync(dir), ['f.json'], 'the temp of a failed beforeRename is removed');
  fs.writeFileSync(path.join(dir, 'staged.tmp'), 'kept');
  assert.throws(() => writeFileAtomic(p, 'four\n', { tempName: 'staged.tmp' }), (err: Error) =>
    err.message === `open ${path.join(dir, 'staged.tmp')}: file exists`);
  assert.equal(fs.readFileSync(path.join(dir, 'staged.tmp'), 'utf8'), 'kept', 'a busy tempName is left alone');
  fs.rmSync(path.join(dir, 'staged.tmp'));
  writeFileAtomic(p, 'five\n', { tempName: 'staged.tmp', mode: 0o600 });
  assert.equal(fs.readFileSync(p, 'utf8'), 'five\n');
  assert.deepEqual(fs.readdirSync(dir), ['f.json'], 'the named temp is renamed into place');
});

test('TS: ErrDirSync carries Go\'s %w text and is instanceof-checkable', () => {
  const e = new ErrDirSync('open dir: open /x: permission denied');
  assert.ok(e instanceof ErrDirSync && e instanceof Error);
  assert.equal(e.message, 'atomicfile: rename committed but directory fsync failed: open dir: open /x: permission denied');
  assert.equal(new ErrDirSync().message, 'atomicfile: rename committed but directory fsync failed');
});

test('TS: readMode answers the permission bits, and undefined (Go: ok=false) for a missing file', (t) => {
  const dir = tempDir(t);
  const p = path.join(dir, 'f');
  assert.equal(readMode(p), undefined);
  write(p, Buffer.from('x'), 0o604);
  assert.equal(readMode(p), 0o604);
  fs.chmodSync(p, 0);
  assert.equal(readMode(p), 0, 'a mode-000 file is ok with mode 0');
});
