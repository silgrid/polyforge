import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { files, readImages, readSessionFiles, createPreview, createWww, frame, shellSize, WorkspaceShell } from '../src/index.ts';

const principal = { kind: 'user' } as const;
const { signal } = new AbortController();
async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(await realpath(tmpdir()), 'session-file-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'doc'), 'hello');
  return { workspace: cwd, cwd, query: '?path=doc', verify() {} };
}

test('the panel lists, previews and saves a nested file without procfs', async t => {
  const input = await fixture(t);
  const { workspace, cwd } = input;
  await mkdir(join(cwd, 'folder'));
  await writeFile(join(cwd, 'folder', 'note'), 'before');
  const open = fs.open;
  const mock = t.mock.method(fs, 'open', (...args: Parameters<typeof open>) => {
    assert.ok(!String(args[0]).startsWith('/proc/'), String(args[0]));
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const folder = await readSessionFiles(workspace, cwd, '?path=folder', 'files');
  assert.ok('entries' in folder);
  assert.deepEqual(folder.entries, [{ name: 'note', path: 'folder/note', kind: 'file' }]);
  const query = '?path=folder/note';
  const preview = await readSessionFiles(workspace, cwd, query, 'file-preview');
  assert.ok('version' in preview && preview.version && preview.writable);
  await files.save(principal, { ...input, query, match: preview.version, text: Buffer.from('after') }, signal);
  assert.equal(await readFile(join(cwd, 'folder', 'note'), 'utf8'), 'after');
});

test('on darwin a saved preview version cannot overwrite a subsequent edit', async t => {
  const input = await fixture(t);
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  t.after(() => { Object.defineProperty(process, 'platform', { value: platform }); });
  const preview = await readSessionFiles(input.workspace, input.cwd, input.query, 'file-preview');
  assert.ok('version' in preview && preview.version);
  await writeFile(join(input.cwd, 'doc'), 'newer');
  await assert.rejects(files.save(principal, { ...input, text: Buffer.from('mine'), match: preview.version }, signal),
    { httpStatus: 412 });
  assert.equal(await readFile(join(input.cwd, 'doc'), 'utf8'), 'newer');
});

test('a resumed transfer streams only its requested span, and checks the login again before delivery', async t => {
  const input = await fixture(t);
  let checked = 0;
  await files.download(principal, { ...input, range: 'bytes=1-2', verify() { checked++; }, async send(meta, chunks) {
    assert.equal(meta.size, 5);
    assert.deepEqual(meta.range, { start: 1, end: 2 });
    const received = [];
    for await (const chunk of chunks) received.push(chunk);
    assert.equal(Buffer.concat(received).toString(), 'el');
  } }, signal);
  assert.ok(checked >= 2);
});

test('HEAD, a mismatched validator and a range past EOF do not produce partial data', async t => {
  const input = await fixture(t);
  for (const [options, expected, size] of [
    [{ head: true, range: 'bytes=2-' }, undefined, 0],
    [{ ifRange: 'old', range: 'bytes=-1' }, undefined, 5],
    [{ range: 'bytes=5-' }, 'unsatisfiable', 0],
  ] as const) {
    await files.download(principal, { ...input, ...options, async send(meta, chunks) {
      assert.equal(meta.range, expected);
      let count = 0;
      for await (const chunk of chunks) count += chunk.length;
      assert.equal(count, size);
    } }, signal);
  }
});

test('entry changes preserve existing names and reject invalid relative paths', async t => {
  const input = { ...await fixture(t), query: '' };
  const body = { parent: '', name: 'new', kind: 'directory' };
  await files.entry(principal, { ...input, op: 'create', body }, signal);
  await assert.rejects(files.entry(principal, { ...input, op: 'rename', body: { path: 'doc', name: 'new' } }, signal), { code: 'HTTP-409' });
  await assert.rejects(files.entry(principal, { ...input, op: 'delete', query: '?path=..' }, signal), { code: 'HTTP-400' });
  await files.entry(principal, { ...input, op: 'delete', query: '?path=new' }, signal);
  assert.equal(await readFile(join(input.cwd, 'doc'), 'utf8'), 'hello');
});

test('a stale editor cannot replace new text; an explicit overwrite still checks workspace access', async t => {
  const input = await fixture(t);
  const text = Buffer.from('other');
  await assert.rejects(files.save(principal, { ...input, text, match: '0'.repeat(64) }, signal), { code: 'HTTP-412' });
  await assert.rejects(files.save(principal, { ...input, text, match: '*', verify() { throw new PfError('HTTP-409', 'removed'); } }, signal), { detail: 'removed' });
  assert.equal(await readFile(join(input.cwd, 'doc'), 'utf8'), 'hello');
  await files.save(principal, { ...input, text, match: '*' }, signal);
  assert.equal(await readFile(join(input.cwd, 'doc'), 'utf8'), 'other');
});

test('image and terminal refusals are domain errors with the original status and fields', () => {
  assert.throws(() => readImages([{}]), (e: unknown) => e instanceof PfError && e.httpStatus === 400 && e.extra?.text === '{"accepted":false}');
  assert.throws(() => shellSize({ cols: 0, rows: 2 }), { code: 'HTTP-400' });
});

test('a terminal that no longer exists reports its wire code and does not re-open', async t => {
  const { cwd } = await fixture(t);
  const shells = new WorkspaceShell(cwd, () => true);
  const sink = { send: () => true, end() {}, throttle() {} };
  assert.throws(() => shells.attach(sink, 'login', 'missing', 0),
    (e: unknown) => e instanceof PfError && e.httpStatus === 404 && e.extra?.text === '{"code":"terminal-gone"}');
  assert.equal(shells.running, 0);
  await shells.close();
});

test('static pages resolve only a unique workspace’s www tree, with directory redirects and index files', async t => {
  const { cwd } = await fixture(t);
  const tree = join(cwd, 'demo', 'www');
  await mkdir(tree, { recursive: true });
  await writeFile(join(tree, 'index.html'), 'test');
  await symlink(join(cwd, 'doc'), join(tree, 'outside'));
  const roots = [{ path: join(cwd, 'demo') }];
  const { find } = createWww({ workspaces: () => roots });
  assert.deepEqual(await find('/files/demo'), { kind: 'slash' });
  assert.deepEqual(await find('/files/demo/'), { kind: 'file', path: join(tree, 'index.html'), size: 4 });
  assert.deepEqual(await find('/files/demo/outside'), { kind: 'missing' });
  roots.push({ path: join(cwd, 'other', 'demo') });
  assert.deepEqual(await find('/files/demo/'), { kind: 'shared', name: 'demo' });
});

test('the preview list and frame use opposite ends of the configured origin pair', async t => {
  const { cwd } = await fixture(t);
  const home = new URL('https://host.test');
  const preview = createPreview({ denied: [], workspace: cwd, proc: cwd, previewOf: url => url.origin === home.origin ? new URL('https://preview.test') : undefined });
  assert.deepEqual(await preview.list(principal, { origin: home, query: '' }, signal), { ports: [], origin: 'https://preview.test' });
  assert.match(frame('/frame/', home).body, /content="https:\/\/host.test"/);
});
