import assert from 'node:assert/strict';
import test from 'node:test';
import { diffContent } from '../src/workflow/model.ts';

test('diffContent compares step, brief and body content', () => {
  const header = { format: 1 as const, lane: 'a', summary: 'old', steps: [{ id: 'work', run: 'session' as const, brief: 'do.md' }] };
  const before = { name: 'a', summary: 'old', header, body: 'old', files: { 'do.md': 'one' } };
  const after = { ...before, summary: 'new', body: 'new', files: { 'do.md': 'two' } };
  const lines = diffContent(before, after);
  assert.ok(lines.includes('说明：old → new'));
  assert.ok(lines.includes('说明 do.md 第 1 行：one → two'));
  assert.ok(lines.includes('正文 第 1 行：old → new'));
});
