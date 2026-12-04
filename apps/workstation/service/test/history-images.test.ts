// carries: apps/workstation/service/history-images.ts apps/workstation/service/store.ts
// The history's pictures (owner 2026-12-04): a user message's images and a tool result's are kept under the session's
// directory by their sha256, the history row keeps the reference; over a limit the row says why instead.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { imageSize, maxHistoryImageBytes, maxSessionImageBytes } from '../history-images.ts';
import { SessionStore, projectMessage } from '../store.ts';

const options = { timeout: 30_000 };
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function stateDir(t: TestContext) {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'pf-history-images-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  return state;
}

/** A PNG's signature and IHDR (all a size reader needs), then `fill` bytes of noise up to `length` when given. */
function png(width: number, height: number, length = 0): Buffer {
  const header = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(header);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header.set([8, 6, 0, 0, 0], 24);
  return length > header.length ? Buffer.concat([header, randomBytes(length - header.length)]) : header;
}

const raw = (bytes: Buffer, mimeType = 'image/png') => ({ mimeType, data: bytes.toString('base64') });
const images = (state: string, id: string) => readdir(join(state, 'sessions', id, 'images')).then(names => names.sort(), () => []);

test('a user message\'s image is kept once under its session by its sha256, with its size; the history row keeps the reference', options, async t => {
  const state = await stateDir(t);
  const store = new SessionStore(state);
  const session = store.create('pi', '/work');
  const bytes = png(640, 480, 2_000);
  const ref = store.saveImage(session.id, raw(bytes));
  const expected = { type: 'image', sha256: sha(bytes), mimeType: 'image/png', size: bytes.length, width: 640, height: 480 } as const;
  assert.deepEqual(ref, expected);
  // The same bytes again (a steer repeating the picture, a fork's copy) are the same file.
  assert.deepEqual(store.saveImage(session.id, raw(bytes)), expected);
  assert.deepEqual(await images(state, session.id), [`${sha(bytes)}.png`]);
  const file = join(state, 'sessions', session.id, 'images', `${sha(bytes)}.png`);
  assert.deepEqual(await readFile(file), bytes);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(state, 'sessions', session.id, 'images'))).mode & 0o777, 0o700);
  assert.equal(store.imagePath(session.id, `${sha(bytes)}.png`), file);
  assert.equal(store.imagePath('00000000-0000-4000-8000-000000000000', `${sha(bytes)}.png`), undefined);

  store.append(session.id, { role: 'user', content: [{ type: 'text', text: '看图' }, ref] });
  store.appendTool(session.id, { type: 'tool', toolKey: 'c0ffee00-0000-4000-8000-000000000001', toolName: 'read', ended: true,
    isError: false, output: 'Read image file [image/png]\n[图片]', images: [expected] });
  const page = store.history(session.id, 50);
  assert.deepEqual(page.messages, [
    { role: 'user', content: [{ type: 'text', text: '看图' }, expected] },
    { type: 'tool', toolKey: 'c0ffee00-0000-4000-8000-000000000001', toolName: 'read', ended: true, isError: false,
      output: 'Read image file [image/png]\n[图片]', images: [expected] },
  ]);
  // A row an older version wrote keeps its bare marker; the first message is still the text.
  store.append(session.id, { role: 'user', content: [{ type: 'image' }] });
  assert.deepEqual(store.history(session.id, 1).messages, [{ role: 'user', content: [{ type: 'image' }] }]);
});

test('an image over 5 MiB, or one past the session\'s 100 MiB, is left out and the row says why; a kept one still answers', options, async t => {
  const state = await stateDir(t);
  const store = new SessionStore(state);
  const session = store.create('claude', '/work');
  assert.equal(maxHistoryImageBytes, 5 * 1024 * 1024);
  assert.equal(maxSessionImageBytes, 100 * 1024 * 1024);
  assert.deepEqual(store.saveImage(session.id, raw(png(10, 10, maxHistoryImageBytes + 1))), { type: 'image', omitted: 'too-large' });
  assert.deepEqual(await images(state, session.id), []);

  // Twenty pictures of exactly 5 MiB fill the session to its limit, and are all kept.
  const kept: Buffer[] = [];
  for (let index = 0; index < maxSessionImageBytes / maxHistoryImageBytes; index++) {
    const bytes = png(100 + index, 100, maxHistoryImageBytes);
    kept.push(bytes);
    assert.equal(store.saveImage(session.id, raw(bytes)).type, 'image');
    assert.ok('sha256' in store.saveImage(session.id, raw(bytes)));
  }
  assert.equal((await images(state, session.id)).length, 20);
  const small = png(1, 1);
  assert.deepEqual(store.saveImage(session.id, raw(small)), { type: 'image', omitted: 'session-limit' });
  // One the session already holds costs nothing and is still answered.
  assert.equal((store.saveImage(session.id, raw(kept[3])) as { sha256?: string }).sha256, sha(kept[3]));
  // A restart counts what the directory holds.
  const again = new SessionStore(state);
  assert.deepEqual(again.saveImage(session.id, raw(small)), { type: 'image', omitted: 'session-limit' });
  assert.equal((await images(state, session.id)).length, 20);

  // The row keeps the reason; the page names it.
  again.append(session.id, { role: 'user', content: [{ type: 'image', omitted: 'session-limit' }, { type: 'image', omitted: 'too-large' }] });
  assert.deepEqual(again.history(session.id, 1).messages[0], {
    role: 'user', content: [{ type: 'image', omitted: 'session-limit' }, { type: 'image', omitted: 'too-large' }],
  });
});

test('an image the store cannot read as one of the four types stays the bare marker and writes nothing', options, async t => {
  const state = await stateDir(t);
  const store = new SessionStore(state);
  const session = store.create('pi', '/work');
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
  for (const input of [
    { mimeType: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') },
    { mimeType: 'image/png', data: 'fixture' },
    { mimeType: 'image/png', data: jpeg.toString('base64') },
    { mimeType: 'image/png', data: '' },
    { mimeType: 'image/png' },
    'image', null,
  ]) assert.deepEqual(store.saveImage(session.id, input), { type: 'image' });
  assert.deepEqual(await images(state, session.id), []);
  // A session gone meanwhile gets no directory back.
  store.remove(session.id);
  assert.deepEqual(store.saveImage(session.id, raw(png(2, 2))), { type: 'image' });
  assert.equal(existsSync(join(state, 'sessions', session.id)), false);
});

test('the projection keeps a reference only in its own shape: anything else is the bare marker', options, () => {
  const sha256 = 'a'.repeat(64);
  const project = (block: unknown) => projectMessage({ role: 'user', content: [block] })?.content;
  assert.deepEqual(project({ type: 'image', sha256, mimeType: 'image/webp', size: 12, width: 3, height: 4, data: 'dropped' }),
    [{ type: 'image', sha256, mimeType: 'image/webp', size: 12, width: 3, height: 4 }]);
  assert.deepEqual(project({ type: 'image', sha256, mimeType: 'image/gif', size: 12, width: 0 }), [{ type: 'image', sha256, mimeType: 'image/gif', size: 12 }]);
  for (const block of [
    { type: 'image', sha256: 'A'.repeat(64), mimeType: 'image/png', size: 1 },
    { type: 'image', sha256: `${sha256}/..`, mimeType: 'image/png', size: 1 },
    { type: 'image', sha256, mimeType: 'image/svg+xml', size: 1 },
    { type: 'image', sha256, mimeType: 'image/png', size: 0 },
    { type: 'image', omitted: 'other' },
    // Pi's native block, its bytes inline.
    { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
  ]) assert.deepEqual(project(block), [{ type: 'image' }]);
});

test('removing a session removes its images', options, async t => {
  const state = await stateDir(t);
  const store = new SessionStore(state);
  const session = store.create('pi', '/work');
  store.saveImage(session.id, raw(png(5, 5)));
  assert.equal((await images(state, session.id)).length, 1);
  store.remove(session.id);
  assert.equal(existsSync(join(state, 'sessions', session.id)), false);
});

test('a fork keeps the rows before its prompt with their images, and its anchor still matches a native prompt with images', options, async t => {
  const state = await stateDir(t);
  const store = new SessionStore(state);
  const source = store.create('pi', '/work');
  const picture = png(30, 20);
  const shot = png(40, 10);
  const ref = store.saveImage(source.id, raw(picture));
  const toolRef = store.saveImage(source.id, raw(shot));
  store.append(source.id, { role: 'user', content: [{ type: 'text', text: '看图' }, ref] });
  const tool = { type: 'tool', toolKey: 'c0ffee00-0000-4000-8000-000000000002', toolName: 'read' } as const;
  store.appendTool(source.id, tool);
  store.appendTool(source.id, { ...tool, ended: true, isError: false, output: '[图片]', images: [toolRef as never] });
  store.append(source.id, { role: 'assistant', content: [{ type: 'text', text: '看过了' }] });
  store.append(source.id, { role: 'user', content: [ref] });
  // The native prefix (pi-fork.ts, claude-fork.ts) knows images by their marker alone.
  const prefix = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: '看图' }, { type: 'image' as const }] },
    { role: 'assistant' as const, content: [{ type: 'text' as const, text: '看过了' }] },
  ];
  const anchors: unknown[] = [];
  const rows = store.forkHistory(source.id, prefix, message => {
    anchors.push(message.content);
    return JSON.stringify(message.content) === JSON.stringify([{ type: 'image' }]);
  });
  assert.deepEqual(anchors, [[{ type: 'image' }]]);
  // The source's own rows, tool rows included (a rebuilt prefix would have none).
  assert.equal(rows.length, 4);
  const child = store.stage('pi', '/work');
  const forked = child.publish(rows, source.id);
  assert.deepEqual(await images(state, forked.id), [`${sha(picture)}.png`, `${sha(shot)}.png`].sort());
  assert.deepEqual(await readFile(join(state, 'sessions', forked.id, 'images', `${sha(shot)}.png`)), shot);
  const [last] = store.history(source.id, 1).entryIds;
  assert.deepEqual(store.history(forked.id, 50).messages, store.history(source.id, 50, last).messages);
  // The source keeps its own; removing it leaves the fork's.
  store.remove(source.id);
  assert.equal((await images(state, forked.id)).length, 2);
  assert.equal(forked.firstMessage, '看图');
});

test('the pixel size reads from each type\'s header, and nothing from a header too short', options, () => {
  assert.deepEqual(imageSize(png(7, 9), 'image/png'), { width: 7, height: 9 });
  const gif = Buffer.from('GIF89a\x0c\x00\x22\x00\x00\x00\x00', 'latin1');
  assert.deepEqual(imageSize(gif, 'image/gif'), { width: 12, height: 34 });
  // JPEG: SOI, an APP0 segment, then a baseline frame (SOF0) with height 300 and width 500.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0xf4, 0x03]);
  assert.deepEqual(imageSize(jpeg, 'image/jpeg'), { width: 500, height: 300 });
  const riff = (chunk: string, body: number[]) => Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'), Buffer.from(chunk, 'latin1'),
    Buffer.alloc(4), Buffer.from(body)]);
  // VP8X: 24-bit width and height minus one; VP8L: 14 bits each minus one after the signature; VP8: a key frame's 14 bits.
  assert.deepEqual(imageSize(riff('VP8X', [0, 0, 0, 0, 0x1f, 0x03, 0x00, 0xc7, 0x00, 0x00]), 'image/webp'), { width: 800, height: 200 });
  assert.deepEqual(imageSize(riff('VP8L', [0x2f, 0x63, 0xc0, 0x18, 0x00]), 'image/webp'), { width: 100, height: 100 });
  assert.deepEqual(imageSize(riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, 0x40, 0x01, 0xf0, 0x00]), 'image/webp'), { width: 320, height: 240 });
  assert.equal(imageSize(png(7, 9).subarray(0, 20), 'image/png'), undefined);
  assert.equal(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg'), undefined);
  assert.equal(imageSize(png(0, 9), 'image/png'), undefined);
});
