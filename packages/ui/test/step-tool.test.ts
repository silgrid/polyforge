// carries: packages/ui/src/execution/step-tool.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RunStepsInput } from '../src/execution/run-steps.ts';
import { isScriptRun, stepTool, toolLines } from '../src/execution/step-tool.ts';

type LedgerEntry = RunStepsInput['ledger'][number];

const ledger = (...changes: LedgerEntry['change'][]): LedgerEntry[] => changes.map((change, index) => ({ seq: index + 1, at: '2026-12-23T10:00:00Z', change }));
const lines = (tool: 'sync' | 'publish' | 'merge', repo: object) =>
  toolLines({ kind: 'tool.done', tool, result: { status: 'x', repos: [{ name: 'app', head: '8c07d5e1111', base: 'b', ...repo }] } });

test('a program step reads its own last run of the ledger, undefined while that one runs', () => {
  const rows = ledger({ kind: 'tool.started', tool: 'sync', step: 'sync' }, { kind: 'tool.done', tool: 'sync', cause: 'station_restart' },
    { kind: 'tool.started', tool: 'publish', step: 'publish' }, { kind: 'tool.done', tool: 'publish', result: { status: 'published', repos: [] } },
    { kind: 'tool.started', tool: 'sync', step: 'sync' });
  assert.deepEqual([stepTool(rows, 'sync'), stepTool(rows, 'publish')?.tool, stepTool(rows, 'merge')], [undefined, 'publish', undefined]);
  assert.equal(stepTool(rows.slice(0, 2), 'sync')?.cause, 'station_restart');
});

test('a script says whether it ran to its end, and why not', () => {
  const end = (status: 'done' | 'fail' | 'ask', cause?: string, text = 't') => toolLines({ kind: 'tool.done', tool: 'script', ...(cause && { cause }),
    result: { status, exit: 0, text, fields: {}, log: '', output: '' } })[0]!.text;
  assert.deepEqual([
    end('done'),
    end('fail'),
    end('ask'),
    end('fail', 'step.overtime', '没跑完：超过了时长上限'),
    end('fail', 'no_result', '没跑完：没交结果就退出了（退出码 4）'),
    end('fail', 'script_error', '没跑完：脚本报错了（TypeError: boom）'),
    end('fail', 'stopped', '没跑完：被停下了'),
  ], [
    '跑完了。',
    '没做成。',
    '停下来问。',
    '没跑完：超过了时长上限。',
    '没跑完：没交结果就退出了（退出码 4）。',
    '没跑完：脚本报错了（TypeError: boom）。',
    '没跑完：被停下了。',
  ]);
  assert.equal(toolLines({ kind: 'tool.done', tool: 'script', cause: 'station_restart' })[0]!.text, '没跑完：主机重启。');
  assert.equal(toolLines({ kind: 'tool.done', tool: 'script', cause: 'script_error' })[0]!.text, '没跑完：脚本报错了。');
  assert.equal(isScriptRun('tool:script'), true);
  assert.equal(isScriptRun('scripts/verify.ts'), true);
  assert.equal(isScriptRun('tool:sync'), false);
  assert.equal(isScriptRun('session'), false);
});

test('the recorded result reads in words, a line for each repository', () => {
  assert.deepEqual(toolLines(undefined), [{ text: '正在执行，还没有结果。' }]);
  assert.deepEqual(toolLines({ kind: 'tool.done', tool: 'sync', cause: 'station_restart' }), [{ text: '主机重启，这次没跑完。' }]);
  assert.deepEqual(toolLines({ kind: 'tool.done', tool: 'merge', cause: 'Sync required' }), [{ text: '没有成功：Sync required' }]);
  assert.deepEqual(toolLines({ kind: 'tool.done', tool: 'merge' }), [{ text: '已执行，没有写下结果。' }]);
  assert.deepEqual(toolLines({ kind: 'tool.done', tool: 'sync', result: { status: 'waiting', repos: [] } }), [{ text: '别的工单正在合并，排队等合并锁，轮到了自动接着跑。' }]);
  assert.deepEqual(lines('sync', { status: 'ff' }), [{ repo: 'app', text: '已是最新，没有冲突。', commit: '8c07d5e1111' }]);
  assert.match(lines('sync', { status: 'merged' })[0]!.text, /^已合入目标分支的新提交/);
  assert.equal(lines('sync', { status: 'conflict', files: ['a.ts', 'b.ts'] })[0]!.text, '有冲突，要先解决。 a.ts、b.ts');
  assert.deepEqual(lines('publish', { status: 'published', pr: 'https://git.test/pr/1' })[0], { repo: 'app', text: 'PR 已建好。', commit: '8c07d5e1111', link: 'https://git.test/pr/1' });
  assert.deepEqual(lines('merge', { status: 'merged', commit: 'abcdef0999' })[0], { repo: 'app', text: '已合入。', commit: 'abcdef0999' });
  assert.equal(lines('merge', { status: 'later' })[0]!.text, 'later');
});
