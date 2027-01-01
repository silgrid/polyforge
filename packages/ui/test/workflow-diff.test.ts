import assert from 'node:assert/strict';
import test from 'node:test';
import { diffContent, isTicketLane, runText } from '../src/workflow/model.ts';

test('diffContent compares step, brief and body content', () => {
  const header = { format: 1 as const, lane: 'a', summary: 'old', steps: [{ id: 'work', run: 'session' as const, brief: 'do.md' }] };
  const before = { name: 'a', summary: 'old', header, body: 'old', files: { 'do.md': 'one' } };
  const after = { ...before, summary: 'new', body: 'new', files: { 'do.md': 'two' } };
  const lines = diffContent(before, after);
  assert.ok(lines.includes('说明：old → new'));
  assert.ok(lines.includes('说明 do.md 第 1 行：one → two'));
  assert.ok(lines.includes('正文 第 1 行：old → new'));
});

test('diffContent uses standalone return wording unless the lane requires a ticket', () => {
  const standaloneBefore = {
    format: 1 as const,
    lane: 'weekly',
    summary: '周报',
    acceptance: 'none' as const,
    steps: [
      { id: 'collect', run: 'scripts/collect.ts' as const, budget: '10m' },
      { id: 'write', run: 'session' as const, brief: 'steps/write.md' },
    ],
  };
  const standaloneAfter = {
    ...standaloneBefore,
    steps: [
      standaloneBefore.steps[0]!,
      { id: 'write', run: 'session' as const, brief: 'steps/write.md', back: ['collect'] },
    ],
  };
  assert.equal(isTicketLane(standaloneAfter), false);
  const standaloneDiff = diffContent(
    { name: 'weekly', summary: '周报', header: standaloneBefore, body: '', files: {} },
    { name: 'weekly', summary: '周报', header: standaloneAfter, body: '', files: {} },
  );
  assert.ok(standaloneDiff.some(line => line.includes('退回 无 → collect')), standaloneDiff.join('\n'));
  assert.ok(standaloneDiff.every(line => !line.includes('返工')), standaloneDiff.join('\n'));

  const ticketBefore = {
    format: 1 as const,
    lane: 'develop',
    summary: '开发',
    steps: [
      { id: 'build', run: 'session' as const, brief: 'steps/build.md' },
      { id: 'review', run: 'session' as const, brief: 'steps/review.md' },
      { id: 'merge', run: 'tool:merge' as const },
    ],
  };
  const ticketAfter = {
    ...ticketBefore,
    steps: [
      ticketBefore.steps[0]!,
      { id: 'review', run: 'session' as const, brief: 'steps/review.md', back: ['build'] },
      ticketBefore.steps[2]!,
    ],
  };
  assert.equal(isTicketLane(ticketAfter), true);
  const ticketDiff = diffContent(
    { name: 'develop', summary: '开发', header: ticketBefore, body: '', files: {} },
    { name: 'develop', summary: '开发', header: ticketAfter, body: '', files: {} },
  );
  assert.ok(ticketDiff.some(line => line.includes('返工 无 → build')), ticketDiff.join('\n'));
});

test('runText looks up action labels by name and falls back to the raw action name', () => {
  assert.equal(runText({ id: 'a', run: 'session' }), '会话');
  assert.equal(runText({ id: 'b', run: 'scripts/collect.ts' }), '脚本 · collect.ts');
  assert.equal(runText({ id: 'c', run: 'tool:sync' }), '工具 · 同步');
  assert.equal(runText({ id: 'd', run: 'tool:publish' }), '工具 · 发布');
  assert.equal(runText({ id: 'e', run: 'tool:merge' }), '工具 · 合入');
  assert.equal(runText({ id: 'f', run: 'tool:fetch-news' as never }), '工具 · fetch-news');
});
