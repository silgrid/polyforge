import assert from 'node:assert/strict';
import { test } from 'node:test';
import { threadComment } from '../src/wire/client/jobs-wire.ts';

test('a comment shows its author by name and says when AI wrote it', () => {
  const row = { id: 'cmt_1', author: 'usr_1', author_name: '林', body: '要', created_at: '2026-12-29T10:20:00Z' };
  assert.deepEqual(threadComment(row), { id: 'cmt_1', author: '林', body: '要', createdAt: row.created_at });
  assert.deepEqual(threadComment({ ...row, ai_drafted: true, reply_to: 'cmt_0' }),
    { id: 'cmt_1', author: '林', body: '要', createdAt: row.created_at, aiDrafted: true, replyTo: 'cmt_0' });
});
