import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { files, readImages, createPreview, frame, shellSize } from '../src/index.ts';

const principal = { kind: 'user' } as const;
const { signal } = new AbortController();
async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'session-file-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'doc'), 'hello');
  return { workspace: cwd, cwd, query: '?path=doc', verify() {} };
}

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

test('the preview list and frame use opposite ends of the configured origin pair', async t => {
  const { cwd } = await fixture(t);
  const home = new URL('https://host.test');
  const preview = createPreview({ denied: [], workspace: cwd, proc: cwd, previewOf: url => url.origin === home.origin ? new URL('https://preview.test') : undefined });
  assert.deepEqual(await preview.list(principal, { origin: home, query: '' }, signal), { ports: [], origin: 'https://preview.test' });
  assert.match(frame('/frame/', home).body, /content="https:\/\/host.test"/);
});
