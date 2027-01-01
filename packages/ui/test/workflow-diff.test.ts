import assert from 'node:assert/strict';
import test from 'node:test';
import { diffContent, runText } from '../src/workflow/model.ts';

test('diffContent compares step, brief and body content', () => {
  const header = { format: 1 as const, lane: 'a', summary: 'old', steps: [{ id: 'work', run: 'session' as const, brief: 'do.md' }] };
  const before = { name: 'a', summary: 'old', header, body: 'old', files: { 'do.md': 'one' } };
  const after = { ...before, summary: 'new', body: 'new', files: { 'do.md': 'two' } };
  const lines = diffContent(before, after);
  assert.ok(lines.includes('说明：old → new'));
  assert.ok(lines.includes('说明 do.md 第 1 行：one → two'));
  assert.ok(lines.includes('正文 第 1 行：old → new'));
});

test('runText looks up action labels by name and falls back to the raw action name', () => {
  assert.equal(runText({ id: 'a', run: 'session' }), '会话');
  assert.equal(runText({ id: 'b', run: 'scripts/collect.ts' }), '脚本 · collect.ts');
  assert.equal(runText({ id: 'c', run: 'tool:sync' }), '工具 · 同步');
  assert.equal(runText({ id: 'd', run: 'tool:publish' }), '工具 · 发布');
  assert.equal(runText({ id: 'e', run: 'tool:merge' }), '工具 · 合入');
  assert.equal(runText({ id: 'f', run: 'tool:fetch-news' as never }), '工具 · fetch-news');
});
