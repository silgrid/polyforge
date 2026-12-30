// carries: packages/ui/src/execution/{StepFlyout.tsx,step-flyout.css,step-tool.ts,run-steps.ts}, packages/ui/src/session/ticket-input.ts
import { expect, test } from '@playwright/test';
import { cardOf, openPane, routeHistory, shot, stepCell, stepFlyout, thread, wake, world } from './run-world.ts';

const steps = [{ id: 'build', run: 'tool:script', script: 'scripts/collect.ts', budget: '5m' }, { id: 'review', run: 'session' }];
const lane = { project: 'polyforge', header: { format: 1, lane: 'weekly', summary: '周报', steps } };
const log = 'evidence/script-build-1.log';
const cases = [
  { name: '跑成了', line: '构建第 1 轮跑完了：整理了 3 条。', word: '跑完了。', state: '完成', event: { result: 'done', reason: '整理了 3 条' },
    done: { result: { status: 'done', exit: 0, text: '整理了 3 条', fields: { report: 'artifacts/week.md' }, log, output: '读到 3 条\n' } },
    shows: ['整理了 3 条', 'report artifacts/week.md', '读到 3 条'] },
  { name: '说没做成', line: '构建第 1 轮没做成：连不上仓库。', word: '没做成。', state: '完成', event: { result: 'fail', reason: '连不上仓库' },
    done: { result: { status: 'fail', exit: 0, text: '连不上仓库', fields: { tried: '3' }, log, output: '第 3 次还是连不上\n' } },
    shows: ['连不上仓库', 'tried 3', '第 3 次还是连不上'] },
  { name: '到了时限', line: '构建第 1 轮没跑完：超过了时长上限。', word: '没跑完：超过了时长上限。', state: '已中断', event: { result: 'fail', cause: 'step.overtime' },
    done: { cause: 'step.overtime', result: { status: 'fail', exit: 1, text: '没跑完：超过了时长上限', fields: {}, log, output: '还在等回音\n' } },
    shows: ['还在等回音'] },
  { name: '自己退出了', line: '构建第 1 轮没跑完：没交结果就退出了。', word: '没跑完：没交结果就退出了（退出码 4）。', state: '已中断', event: { result: 'fail', cause: 'no_result' },
    done: { cause: 'no_result', result: { status: 'fail', exit: 1, text: '没跑完：没交结果就退出了（退出码 4）', fields: {}, log, output: '读到一半\n' } },
    shows: ['读到一半'] },
];

for (const { name, line, word, state, event, done, shows } of cases) test(`脚本步骤${name}: 会话里一行和步骤浮框说的一样，浮框里看得到结果和日志`, async ({ page }) => {
  const changes = [{ kind: 'run.opened', lane, settings: {} }, { kind: 'tool.started', tool: 'script', step: 'build' }, { kind: 'tool.done', tool: 'script', ...done }];
  await page.route('**/api/polyforge/runs/wi_a?*', route => route.fulfill({ json: {
    run: { wi: 'wi_a', step: 'build', round: 1, lane, status: 'active', awaiting: 'butler' }, members: { agents: {}, butler: '', woken: {} },
    ledger: changes.map((change, index) => ({ seq: index + 1, at: new Date(Date.now() - (10 - index) * 60_000).toISOString(), change })) } }));
  await routeHistory(page, 'butler-wi_a', [{ role: 'user', text: wake('tool.done', { step: 'build', round: 1, tool: 'script', ...event }) }, { role: 'assistant', text: '看过了。' }]);
  await openPane(page, world({ wi: 'wi_a' }));
  await cardOf(page, 'polyforge#500').click();
  await expect(thread(page)).toContainText(line);

  await stepCell(page, '构建').click();
  const box = stepFlyout(page);
  await expect(box.locator('.step-flyout-state')).toHaveText(state);
  await expect(box.locator('.step-flyout-note')).toContainText(word);
  for (const part of [...shows, log]) await expect(box).toContainText(part);
  await shot(page, `script-${event.cause ?? event.result}`);
});
