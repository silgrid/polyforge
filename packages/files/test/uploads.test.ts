// carries: packages/files/src/uploads.ts
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HttpError } from '../../../apps/workstation/service/http.ts';
import { maxUploadBytes, storeUpload } from '../src/uploads.ts';

const dirName = '.polyforge-attachments';
const linux = { skip: process.platform !== 'linux' };

async function setup(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pf-upload-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const cwd = join(workspace, 'nested', 'project');
  const outside = `${workspace}-outside`;
  await mkdir(cwd, { recursive: true });
  await mkdir(outside);
  return { workspace, cwd, outside, attachments: join(cwd, dirName) };
}

function status(expected: number) {
  return (error: unknown) => error instanceof HttpError && error.status === expected;
}

function mockOpen(t: TestContext, hook: (original: typeof fs.open, ...args: Parameters<typeof fs.open>) => ReturnType<typeof fs.open>) {
  const original = fs.open;
  const mock = t.mock.method(fs, 'open', (...args: Parameters<typeof fs.open>) => hook(original, ...args));
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

test('saves opaque bytes under cwd and allocates distinct paths for concurrent duplicate names', linux, async t => {
  const { workspace, cwd, attachments } = await setup(t);
  const input = [Buffer.from([0, 0xff, 2]), Buffer.from('different bytes')];
  const paths = await Promise.all(input.map(body => storeUpload(workspace, cwd, '资料 @ report.pdf', body)));
  assert.notEqual(paths[0], paths[1]);
  for (const [index, path] of paths.entries()) {
    assert.match(path, /^\.polyforge-attachments\/[\da-f-]{36}-资料___report\.pdf$/u);
    assert.deepEqual(await readFile(join(cwd, path)), input[index]);
    assert.equal((await stat(join(cwd, path))).mode & 0o077, 0);
  }
  assert.equal((await stat(attachments)).mode & 0o077, 0);
  assert.deepEqual((await readdir(attachments)).sort(), paths.map(path => basename(path)).sort());
});

test('enforces the 10 MiB limit and accepts a bounded UTF-8 name at the workspace root', linux, async t => {
  const { workspace, cwd } = await setup(t);
  assert.equal(maxUploadBytes, 10 * 1024 * 1024);
  await assert.rejects(storeUpload(workspace, cwd, 'data.bin', Buffer.alloc(maxUploadBytes + 1)), status(413));
  assert.deepEqual(await readdir(cwd), []);
  const path = await storeUpload(workspace, workspace, `${'文'.repeat(72)}.x`, Buffer.alloc(maxUploadBytes));
  assert.equal(Buffer.byteLength(basename(path)), 255);
  assert.equal((await stat(join(workspace, path))).size, maxUploadBytes);
});

test('rejects invalid names without creating an attachment directory', async t => {
  const { workspace, cwd } = await setup(t);
  for (const name of ['', '  ', '.', '..', '../a', '/a', 'a/b', 'a\\b', 'nul\0', 'a\nb', 'a\x7f', 'a\u0085', 'a\u202e', '文'.repeat(73), 'a'.repeat(219)]) {
    await assert.rejects(storeUpload(workspace, cwd, name, Buffer.alloc(0)), status(400), JSON.stringify(name));
  }
  assert.deepEqual(await readdir(cwd), []);
});

test('rejects missing, relative, outside and symlink-alias working directories', async t => {
  const { workspace, cwd, outside } = await setup(t);
  const aliases = [join(workspace, 'alias'), join(workspace, 'escape')];
  await symlink(cwd, aliases[0]);
  await symlink(outside, aliases[1]);
  for (const candidate of ['.', outside, join(workspace, 'missing'), ...aliases]) {
    await assert.rejects(storeUpload(workspace, candidate, 'a.txt', Buffer.from('data')), status(403));
  }
  assert.deepEqual(await readdir(outside), []);
  assert.deepEqual(await readdir(cwd), []);
});

test('rejects both an attachment directory symlink and a preexisting file there', linux, async t => {
  const { workspace, cwd, outside, attachments } = await setup(t);
  await symlink(outside, attachments);
  await assert.rejects(storeUpload(workspace, cwd, 'a.txt', Buffer.from('data')), status(409));
  assert.deepEqual(await readdir(outside), []);
  await rm(attachments);
  await writeFile(attachments, 'user file');
  await assert.rejects(storeUpload(workspace, cwd, 'a.txt', Buffer.from('data')), status(409));
  assert.equal(await readFile(attachments, 'utf8'), 'user file');
});

test('retries a collision without following or replacing an existing user entry', linux, async t => {
  const { workspace, cwd, outside, attachments } = await setup(t);
  const sentinel = join(outside, 'sentinel');
  await writeFile(sentinel, 'keep');
  let collided = '';
  mockOpen(t, async (original, path, flags, mode) => {
    if (typeof flags === 'number' && flags & constants.O_EXCL && !collided) {
      collided = basename(String(path));
      await symlink(sentinel, join(attachments, collided));
    }
    return original(path, flags, mode);
  });
  const path = await storeUpload(workspace, cwd, 'a.txt', Buffer.from('data'));
  assert.ok(collided);
  assert.notEqual(basename(path), collided);
  assert.equal(await readFile(join(cwd, path), 'utf8'), 'data');
  assert.equal(await readFile(join(attachments, collided), 'utf8'), 'keep');
  assert.equal(await readFile(sentinel, 'utf8'), 'keep');
});

test('detects a cwd replacement between its initial stat and directory open', linux, async t => {
  const { workspace, cwd } = await setup(t);
  const moved = join(workspace, 'moved');
  mockOpen(t, async (original, path, flags, mode) => {
    if (String(path).endsWith('/project')) {
      await rename(cwd, moved);
      await mkdir(cwd);
    }
    return original(path, flags, mode);
  });
  await assert.rejects(storeUpload(workspace, cwd, 'a.txt', Buffer.from('data')), status(409));
  assert.deepEqual(await readdir(cwd), []);
  assert.deepEqual(await readdir(moved), []);
});

test('an attachment directory redirected during creation does not redirect the upload', linux, async t => {
  const { workspace, cwd, outside, attachments } = await setup(t);
  const moved = join(workspace, 'moved');
  mockOpen(t, async (original, path, flags, mode) => {
    if (typeof flags === 'number' && flags & constants.O_EXCL) {
      await rename(attachments, moved);
      await symlink(outside, attachments);
    }
    return original(path, flags, mode);
  });
  await assert.rejects(storeUpload(workspace, cwd, 'a.txt', Buffer.from('data')), status(409));
  assert.deepEqual(await readdir(outside), []);
  const [leaf, ...rest] = await readdir(moved);
  assert.ok(leaf);
  assert.deepEqual(rest, []);
  assert.equal((await stat(join(moved, leaf))).size, 0);
});

test('checks file identity after writing and leaves a replacement user file untouched', linux, async t => {
  const { workspace, cwd, attachments } = await setup(t);
  let replacement = '';
  mockOpen(t, async (original, path, flags, mode) => {
    const file = await original(path, flags, mode);
    if (typeof flags === 'number' && flags & constants.O_EXCL) {
      replacement = join(attachments, basename(String(path)));
      const originalWrite = file.writeFile.bind(file);
      t.mock.method(file, 'writeFile', async (...args: Parameters<typeof file.writeFile>) => {
        await rename(replacement, join(attachments, 'moved'));
        await writeFile(replacement, 'user file');
        return originalWrite(...args);
      });
    }
    return file;
  });
  await assert.rejects(storeUpload(workspace, cwd, 'a.txt', Buffer.from('data')), status(409));
  assert.equal(await readFile(replacement, 'utf8'), 'user file');
  assert.equal(await readFile(join(attachments, 'moved'), 'utf8'), 'data');
});

test('a cwd moved out of the workspace during write keeps the original inode and fails verification', linux, async t => {
  const { workspace, cwd, outside } = await setup(t);
  const moved = join(outside, 'moved');
  let leaf = '';
  mockOpen(t, async (original, path, flags, mode) => {
    const file = await original(path, flags, mode);
    if (typeof flags === 'number' && flags & constants.O_EXCL) {
      leaf = basename(String(path));
      const originalWrite = file.writeFile.bind(file);
      t.mock.method(file, 'writeFile', async (...args: Parameters<typeof file.writeFile>) => {
        await rename(cwd, moved);
        await mkdir(cwd);
        return originalWrite(...args);
      });
    }
    return file;
  });
  await assert.rejects(storeUpload(workspace, cwd, 'a.txt', Buffer.from('data')), status(409));
  assert.deepEqual(await readdir(cwd), []);
  assert.equal(await readFile(join(moved, dirName, leaf), 'utf8'), 'data');
});
