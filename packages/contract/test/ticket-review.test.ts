import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ticketReviewOf, withTicketReview } from '../src/contract/index.ts';
import { submitRefusal, workRow } from '../src/index.ts';

test('the review section states its first verdict; a section without one is no review', () => {
  for (const [text, verdict] of [['审查方式：子代理\n结论：通过', 'pass'], ['**结论：改后通过**\n\n结论：通过', 'revise'], ['**结论：** 退回', 'reject'],
    ['免审查（2026-12-23，owner）：不用审', 'waived']]) {
    assert.deepEqual(ticketReviewOf(`## 背景\n\nx\n\n## 方案审查\n\n${text}\n\n## 备注\n`), { verdict, text });
  }
  for (const content of ['## 方案审查\n\n还没写完\n', '## 方案审查\n\n结论：通过｜改后通过｜退回\n', '## 方案审查\n\n结论：通过不了，要改\n', '## 背景\n\n结论：通过\n']) assert.equal(ticketReviewOf(content), null);
});

test('writing a review adds the section at the end, then replaces it in place', () => {
  const once = withTicketReview('## 背景\n\nx\n', '结论：退回');
  assert.equal(once, '## 背景\n\nx\n\n## 方案审查\n\n结论：退回\n');
  assert.equal(withTicketReview(once + '\n## 备注\n\ny\n', '结论：通过'), '## 背景\n\nx\n\n## 方案审查\n\n结论：通过\n\n## 备注\n\ny\n');
});

test('a sample of the section inside a code block is body text: kept, and no review', () => {
  const body = '## 背景\n\n```\n## 方案审查\n\n结论：通过\n```\n\n这一段不能丢\n\n## 备注\n\ny\n';
  assert.equal(ticketReviewOf(body), null);
  const once = withTicketReview(body, '结论：退回');
  assert.equal(once, body + '\n## 方案审查\n\n结论：退回\n');
  assert.equal(withTicketReview(once, '结论：改后通过'), body + '\n## 方案审查\n\n结论：改后通过\n');
});

test('a refused submit says whether the ticket was left as it was or is ready; any other failure does not', () => {
  const refused = { ok: false, outcome: 'refused', error: '前置票 p#1 没有完成', code: 'CORE-409' };
  assert.deepEqual(submitRefusal({ ...refused, stage: 'after_ready' }), { stage: 'after_ready', reason: refused.error, code: 'CORE-409' });
  assert.deepEqual(submitRefusal({ ok: false, outcome: 'refused', stage: 'before_ready', error: '缺验收' }), { stage: 'before_ready', reason: '缺验收' });
  for (const other of [refused, { ...refused, stage: 'after_ready', outcome: 'unknown' }, { ok: true, action: 'submit' }]) assert.equal(submitRefusal(other), undefined);
});

test('a work item row keeps the review its host read and drops an unknown verdict', () => {
  const row = { id: 'wi_1', slug: 'p#1', project: 'p', profile: 'public', goal: 'g', status: 'draft' };
  const review = { verdict: 'reject', text: '结论：退回' };
  assert.deepEqual(workRow({ ...row, review }, false).review, review);
  assert.equal(workRow({ ...row, review: { ...review, verdict: 'maybe' } }, false).review, undefined);
});
