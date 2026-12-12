// carries: apps/workstation/service/tool-projection.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backgroundTask as pageTask } from '../../../../packages/contract/src/wire/client/wire.ts';
import { argumentDiff, backgroundTask, toolDiff } from '../tool-projection.ts';

const counts = (patch: string) => {
  const diff = toolDiff(patch);
  return diff && { added: diff.added, removed: diff.removed };
};

test('a multi-file patch counts hunk lines only, never the next file\'s headers', () => {
  const patch = [
    'diff --git a/notes.md b/notes.md', '--- a/notes.md', '+++ b/notes.md',
    '@@ -1,3 +1,3 @@', ' # Notes', '-old line', '+new line', ' tail',
    'diff --git a/todo.md b/todo.md', '--- a/todo.md', '+++ b/todo.md',
    '@@ -1 +1,2 @@', ' first', '+second',
    '@@ -9,2 +10 @@', '--- a removed line that looks like a header', ' kept',
    '\\ No newline at end of file',
  ].join('\n');
  assert.deepEqual(counts(patch), { added: 2, removed: 2 });
  // Pi's edit patch: one file, a trailing newline.
  assert.deepEqual(counts('--- notes.md\n+++ notes.md\n@@ -1,2 +1,2 @@\n # Notes\n-old line\n+new line\n'), { added: 1, removed: 1 });
  assert.equal(toolDiff('--- notes.md\n+++ notes.md'), undefined);
});

test('a write reports its lines without a removed count; an edit built from arguments keeps both', () => {
  const write = argumentDiff('Write', { file_path: 'notes.md', content: 'first\nsecond\n' });
  assert.equal(write, '@@\n+first\n+second');
  assert.deepEqual(toolDiff(write), { patch: '@@\n+first\n+second', added: 2 });
  assert.equal('removed' in toolDiff(write)!, false);

  const edit = argumentDiff('Edit', { file_path: 'notes.md', old_string: '# Notes\nold line\ntail', new_string: '# Notes\nnew line\ntail' });
  assert.deepEqual(counts(edit!), { added: 1, removed: 1 });
  // An insertion still names what it replaced or kept, so it never reads as a write.
  assert.deepEqual(counts(argumentDiff('Edit', { old_string: '', new_string: 'added' })!), { added: 1, removed: 1 });
  assert.deepEqual(counts(argumentDiff('Edit', { old_string: 'a', new_string: 'a\nb' })!), { added: 1, removed: 0 });
  const edits = argumentDiff('MultiEdit', { edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd\ne' }] });
  assert.deepEqual(counts(edits!), { added: 3, removed: 2 });
});

test('a waiting sub-agent\'s commands pass to the page bounded, and only on a running agent', () => {
  const tasks = Array.from({ length: 20 }, (_, n) => ({ taskId: `cmd-${n}`, label: `  跑\n第 ${n} 个  `, startedAt: 1_000 + n, status: n ? 'running' : 'completed' }));
  const agent = { taskId: 'a1', kind: 'agent', status: 'running', label: '跑门禁', waiting: { since: 5_000, tasks: [...tasks, { taskId: 'bad id', label: 'x', status: 'running' }] } };
  const host = backgroundTask(agent);
  assert.equal(host?.waiting?.since, 5_000);
  assert.equal(host?.waiting?.tasks.length, 16);
  assert.deepEqual(host?.waiting?.tasks[0], { taskId: 'cmd-0', label: '跑 第 0 个', startedAt: 1_000, status: 'completed' });
  assert.deepEqual(pageTask(host)?.waiting, host?.waiting);
  assert.equal(backgroundTask({ ...agent, status: 'completed' })?.waiting, undefined);
  assert.equal(backgroundTask({ ...agent, kind: 'bash' })?.waiting, undefined);
  assert.equal(pageTask({ ...agent, status: 'completed' })?.waiting, undefined);
});
