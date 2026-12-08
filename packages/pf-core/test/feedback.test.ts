// feedback.test.ts — the reviewed draft as a GitHub issue: its title and body, the secret scan, and the prefilled
// new-issue link with a body cut to the link's budget, the cut-off rest handed back whole.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fb from '../src/feedback/index.ts';

const T = { timeout: 20_000 };

const draft = (): fb.Draft => ({
  kind: 'bug',
  summary: '  the step hung\nsecond line  ',
  expected: 'it finishes',
  error_code: 'DAEMON-410',
  versions: { pf: 'v0.3.0-rc.3', empty: '' },
  items: [fb.item('system', 'System', 'os: linux'), { id: 'chat', label: 'Chat', content: 'secret talk', keep: false }],
});

function bodyOf(url: string): string {
  return new URL(url).searchParams.get('body') ?? '';
}

test('a reviewed draft becomes a title and a body: removed and keep:false items stay out, empty versions drop', T, () => {
  const is = fb.issueOf(draft());
  assert.equal(is.title, 'the step hung');
  assert.ok(is.body.includes('the step hung\nsecond line'), is.body);
  assert.ok(is.body.includes('it finishes') && is.body.includes('DAEMON-410') && is.body.includes('v0.3.0-rc.3'));
  assert.ok(is.body.includes('os: linux'));
  assert.ok(!is.body.includes('secret talk'), 'a keep:false item is left out');
  assert.ok(!is.body.includes('empty'), 'an empty version is left out');
  assert.throws(() => fb.issueOf({ ...draft(), summary: ' ' }), /no summary/);
  assert.throws(() => fb.issueOf({ ...draft(), kind: 'rant' }), /bug or suggestion/);
  assert.throws(() => fb.issueOf({ ...draft(), items: [{ id: 'x', label: 'X' } as fb.DraftItem] }), /id and a content/);
  const long = fb.issueOf({ ...draft(), summary: 'w'.repeat(500) });
  assert.ok(long.title.length <= fb.TITLE_MAX_CHARS && long.title.endsWith('…'));
});

test('an item\'s fence outlasts any backtick run in its content', T, () => {
  const is = fb.issueOf({ summary: 's', items: [fb.item('log', 'Log', 'before\n````\ninside\n````\nafter')] });
  assert.ok(is.body.includes('`````\nbefore'), is.body);
});

test('a body over GitHub\'s bound is refused, naming the bound', T, () => {
  const items = Array.from({ length: 3 }, (_, i) => fb.item(`log-${i}`, 'Log', 'x'.repeat(30_000)));
  assert.throws(() => fb.issueOf({ summary: 's', items }), /over the 65536-character bound/);
});

test('an item keeps the last 200 lines and at most 32 KB, whole characters', T, () => {
  const lines = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n') + '\n';
  const t = fb.tail(lines);
  assert.equal(t.split('\n').length, 200);
  assert.ok(t.startsWith('line 300\n') && t.endsWith('line 499'));
  const wide = fb.tail('é'.repeat(40_000));
  assert.ok(Buffer.byteLength(wide) <= fb.ITEM_MAX_BYTES);
  assert.ok(!wide.includes('�'));
  assert.equal(fb.item('x', 'X', 'abc').bytes, 3);
});

test('the secret scan names the field holding a credential shape; a clean draft passes', T, () => {
  assert.equal(fb.scanDraft(draft()), null);
  const d = draft();
  d.items!.push(fb.item('log', 'Log tail', 'token: ghp_' + 'a'.repeat(36)));
  assert.deepEqual(fb.scanDraft(d), { where: 'items.log', pattern: 'github_token' });
  const off = draft();
  off.items!.push({ id: 'gone', label: 'Gone', content: 'ghp_' + 'a'.repeat(36), keep: false });
  assert.equal(fb.scanDraft(off), null, 'an item the user left out is not scanned');
});

test('a short issue: the whole body rides in the new-issue link, nothing is left over', T, () => {
  const is = fb.issueOf(draft());
  const { url, rest } = fb.issueURL(is);
  assert.ok(url.startsWith(fb.ISSUE_NEW_URL + '?'), url);
  const u = new URL(url);
  assert.equal(u.searchParams.get('title'), is.title);
  assert.equal(bodyOf(url), is.body);
  assert.equal(rest, '');
});

test('a long issue: the link carries the head within budget, cut at a line, and the rest comes back whole', T, () => {
  const items = Array.from({ length: 4 }, (_, i) => fb.item(`log-${i}`, 'Log', Array.from({ length: 150 }, (_, j) => `日志 ${i}-${j} ${'x'.repeat(40)}`).join('\n')));
  const is = fb.issueOf({ summary: 'long', items });
  const { url, rest } = fb.issueURL(is);
  const encoded = new URL(url).search.split('&').find((p) => p.startsWith('body='))!.slice('body='.length);
  assert.ok(encoded.length <= fb.BODY_BUDGET, `${encoded.length} encoded chars`);
  assert.ok(url.length <= fb.BODY_BUDGET + 600, `${url.length} chars in all`);
  const head = bodyOf(url);
  assert.ok(head.endsWith(fb.REST_MARKER), 'the head says where the rest goes');
  const kept = head.slice(0, -fb.REST_MARKER.length);
  assert.ok(kept.endsWith('\n'), 'cut after a whole line');
  assert.equal(kept + rest, is.body, 'head and rest are the body, nothing lost');
  assert.ok(!head.includes('�') && !rest.includes('�'));
});

test('one line longer than the budget is cut at a whole character', T, () => {
  const is = { title: 't', body: '字'.repeat(5_000) };
  const { url, rest } = fb.issueURL(is);
  const kept = bodyOf(url).slice(0, -fb.REST_MARKER.length);
  assert.ok(kept.length > 0 && rest.length > 0);
  assert.equal(kept + rest, is.body);
});

test('the user\'s own issues list is a fixed link', T, () => {
  assert.ok(fb.MY_ISSUES_URL.startsWith('https://github.com/silgrid/polyforge/issues?'));
  assert.equal(new URL(fb.MY_ISSUES_URL).searchParams.get('q'), 'is:issue author:@me');
});
