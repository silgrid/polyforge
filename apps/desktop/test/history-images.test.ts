// carries: packages/contract/src/wire/client/wire.ts apps/desktop/src/renderer/history-images.ts
// The history's pictures (owner 2026-12-04): a user message's and a tool result's images come as the host keeps them
// (packages/session/src/history-images.ts) — a reference the page shows, or the reason one was left out; a row written
// before them keeps its 「[图片]」 marker.
import assert from 'node:assert/strict';
import test from 'node:test';
import { historyImageLabel, historyImageName, historyImageUrl } from '../src/renderer/history-images.ts';
import { agentEvent, historyTool, message } from '../../../packages/contract/src/index.ts';

const sha256 = 'ab'.repeat(32);
const block = { type: 'image', sha256, mimeType: 'image/png', size: 70, width: 1, height: 1 };
const stored = { sha256, mimeType: 'image/png', size: 70, width: 1, height: 1 };
const toolKey = 'c0ffee00-0000-4000-8000-000000000001';

test('a message keeps its kept images apart from its text; a marker or a reference it cannot read stays 「[图片]」', { timeout: 5_000 }, () => {
  assert.deepEqual(message({ role: 'user', content: [{ type: 'text', text: '看图' }, block] }), { role: 'user', text: '看图', images: [stored] });
  // An image alone is a message of its own.
  assert.deepEqual(message({ role: 'user', content: [block, { ...block, width: undefined, height: undefined }] }),
    { role: 'user', text: '', images: [stored, { sha256, mimeType: 'image/png', size: 70 }] });
  assert.deepEqual(message({ role: 'user', content: [{ type: 'image', omitted: 'too-large' }, { type: 'image', omitted: 'session-limit' }] }),
    { role: 'user', text: '', images: [{ omitted: 'too-large' }, { omitted: 'session-limit' }] });
  // A row of an older host, or one this page cannot read, keeps the marker in its text.
  for (const image of [{ type: 'image' }, { ...block, sha256: 'AB'.repeat(32) }, { ...block, mimeType: 'image/svg+xml' }, { ...block, size: 0 },
    { type: 'image', omitted: 'other' }]) {
    assert.deepEqual(message({ role: 'user', content: [{ type: 'text', text: '看图' }, image] }), { role: 'user', text: '看图\n[图片]' }, JSON.stringify(image));
  }
  // A pixel size it cannot read only leaves the size unknown.
  assert.deepEqual(message({ role: 'user', content: [{ ...block, width: 1.5 }] })?.images, [{ sha256, mimeType: 'image/png', size: 70 }]);
  assert.deepEqual(agentEvent({ type: 'message_end', message: { role: 'user', content: [block], timestamp: 1_700_000_000_000 } }, 's'),
    { type: 'message', message: { role: 'user', text: '', images: [stored], timestamp: 1_700_000_000_000 } });
});

test('a tool row and a live tool end carry their images, and only those it can show', { timeout: 5_000 }, () => {
  const images = [block, { type: 'image', omitted: 'session-limit' }, { type: 'image' }, { ...block, sha256: '../x' }];
  assert.deepEqual(historyTool({ type: 'tool', toolKey, toolName: 'read', ended: true, isError: false, output: '[图片]', images }, 'row-1'), {
    entryId: 'row-1', key: toolKey, name: 'read', ended: true, status: 'success', result: '[图片]', images: [stored, { omitted: 'session-limit' }],
  });
  assert.deepEqual(historyTool({ type: 'tool', toolKey, toolName: 'read', ended: true, isError: false, output: 'x' }, 'row-1')?.images, undefined);
  assert.deepEqual(agentEvent({ type: 'tool_execution_end', toolCallId: 'call', toolName: 'read', toolKey, isError: false,
    result: { content: [{ type: 'text', text: 'Read image file' }, { type: 'image' }] }, images }, 's'), {
    type: 'tool', toolCallId: 'call', toolName: 'read', toolKey, phase: 'end', output: 'Read image file\n[图片]', isError: false,
    images: [stored, { omitted: 'session-limit' }],
  });
});

test('an image is read from its session\'s route by name, saved under a name of its own, and its absence explained', { timeout: 5_000 }, () => {
  assert.equal(historyImageUrl('seed-pi', { sha256, mimeType: 'image/jpeg' }), `/api/sessions/seed-pi/images/${sha256}.jpg`);
  assert.equal(historyImageUrl('a b', { sha256, mimeType: 'image/webp' }), `/api/sessions/a%20b/images/${sha256}.webp`);
  assert.equal(historyImageName({ sha256, mimeType: 'image/gif' }), `图片-${sha256.slice(0, 8)}.gif`);
  assert.equal(historyImageLabel('too-large'), '图片未保存：超过单张 5 MB');
  assert.equal(historyImageLabel('session-limit'), '图片未保存：本会话的图片已满 100 MB');
});
