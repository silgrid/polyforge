// carries: packages/ui/src/execution/{StepFlyout.tsx,ScriptProgressView.tsx,step-flyout.css,step-tool.ts,run-steps.ts,run-client.ts,TicketConversation.tsx}, packages/ui/src/session/ticket-input.ts
import { expect, test } from '@playwright/test';
import { broadcast, cardOf, openPane, routeHistory, shot, stepCell, stepFlyout, thread, wake, world } from './run-world.ts';

const steps = [{ id: 'build', run: 'tool:script', script: 'scripts/collect.ts', budget: '5m' }, { id: 'review', run: 'session' }];
const lane = { project: 'polyforge', header: { format: 1, lane: 'weekly', summary: '周报', steps } };
const log = 'evidence/script-build-1.log';
const cases = [
  { name: '跑成了', line: '构建第 1 轮已完成：整理了 3 条。', word: '已完成。', state: '已完成', event: { result: 'done', reason: '整理了 3 条' },
    done: { result: { status: 'done', exit: 0, text: '整理了 3 条', fields: { report: 'artifacts/week.md' }, log, output: '读到 3 条\n' } },
    shows: ['整理了 3 条', 'report artifacts/week.md', '读到 3 条'] },
  { name: '说没做成', line: '构建第 1 轮失败：连不上仓库。', word: '失败。', state: '已完成', event: { result: 'fail', reason: '连不上仓库' },
    done: { result: { status: 'fail', exit: 1, text: '连不上仓库', fields: { tried: '3' }, log, output: '第 3 次还是连不上\n' } },
    shows: ['连不上仓库', 'tried 3', '第 3 次还是连不上'] },
  { name: '停下来问', line: '构建第 1 轮停下来问：用哪个仓库？', word: '停下来问。', state: '已完成', event: { result: 'ask', reason: '用哪个仓库？' },
    done: { result: { status: 'ask', exit: 1, text: '用哪个仓库？', fields: {}, log, output: '找到两个候选仓库\n' } },
    shows: ['用哪个仓库？', '找到两个候选仓库'], hides: ['ask'] },
  { name: '手动停止', line: '构建第 1 轮未完成：已停止。', word: '未完成：已停止。', state: '已停止', event: { result: 'fail', cause: 'stopped' },
    done: { cause: 'stopped', result: { status: 'fail', exit: 1, text: '未完成：已停止', fields: {}, log, output: '已停止\n' } },
    shows: ['已停止'], hides: ['stopped'] },
  { name: '脚本报错了', line: '构建第 1 轮未完成：脚本报错了。', word: '未完成：脚本报错了（缺少配置）。', state: '已中断', event: { result: 'fail', cause: 'script_error' },
    done: { cause: 'script_error', result: { status: 'fail', exit: 1, text: '未完成：脚本报错了（缺少配置）', fields: {}, log, output: 'Error: 缺少配置\n' } },
    shows: ['Error: 缺少配置'], hides: ['script_error'] },
  { name: '到了时限', line: '构建第 1 轮未完成：超过了时长上限。', word: '未完成：超过了时长上限。', state: '已中断', event: { result: 'fail', cause: 'step.overtime' },
    done: { cause: 'step.overtime', result: { status: 'fail', exit: 1, text: '未完成：超过了时长上限', fields: {}, log, output: '还在等回音\n' } },
    shows: ['还在等回音'], hides: ['step.overtime'] },
  { name: '自己退出了', line: '构建第 1 轮未完成：没交结果就退出了。', word: '未完成：没交结果就退出了（退出码 4）。', state: '已中断', event: { result: 'fail', cause: 'no_result' },
    done: { cause: 'no_result', result: { status: 'fail', exit: 1, text: '未完成：没交结果就退出了（退出码 4）', fields: {}, log, output: '读到一半\n' } },
    shows: ['读到一半'], hides: ['no_result'] },
];

for (const { name, line, word, state, event, done, shows, hides = [] } of cases) test(`脚本步骤${name}: 会话里一行和步骤浮框说的一样，浮框里看得到结果和日志`, async ({ page }) => {
  const changes = [{ kind: 'run.opened', lane, settings: {} }, { kind: 'tool.started', tool: 'script', step: 'build' }, { kind: 'tool.done', tool: 'script', ...done }];
  await page.route('**/api/polyforge/runs/wi_a?*', route => route.fulfill({ json: {
    run: { wi: 'wi_a', step: 'build', round: 1, lane, status: 'active', awaiting: 'butler' }, members: { agents: {}, butler: '', woken: {} },
    ledger: changes.map((change, index) => ({ seq: index + 1, at: new Date(Date.now() - (10 - index) * 60_000).toISOString(), change })) } }));
  await page.route('**/api/polyforge/runs/wi_a/script?*', route => route.fulfill({
    json: { step: 'build', round: 1, running: false, log, output: done.result.output, truncated: false, records: [] },
  }));
  await routeHistory(page, 'butler-wi_a', [{ role: 'user', text: wake('tool.done', { step: 'build', round: 1, tool: 'script', ...event }) }, { role: 'assistant', text: '看过了。' }]);
  await openPane(page, world({ wi: 'wi_a' }));
  await cardOf(page, 'polyforge#500').click();
  await expect(thread(page)).toContainText(line);

  await stepCell(page, '构建').click();
  const box = stepFlyout(page);
  await expect(box.locator('.step-flyout-state')).toHaveText(state);
  await expect(box.locator('.step-flyout-note')).toContainText(word);
  for (const part of [...shows, log]) await expect(box).toContainText(part);
  for (const hidden of hides) await expect(box).not.toContainText(hidden);
  await shot(page, `script-${event.cause ?? event.result}`);
});

test('脚本在跑时显示已有记录和日志末尾，自动更新且每条记录的日志可点开', async ({ page }) => {
  const changes = [{ kind: 'run.opened', lane, settings: {} }, { kind: 'tool.started', tool: 'script', step: 'build' }];
  await page.route('**/api/polyforge/runs/wi_a?*', route => route.fulfill({ json: {
    run: { wi: 'wi_a', step: 'build', round: 1, lane, status: 'active', awaiting: 'tool', tool: 'script' },
    members: { agents: {}, butler: '', woken: {} },
    ledger: changes.map((change, index) => ({ seq: index + 1, at: new Date(Date.now() - (5 - index) * 60_000).toISOString(), change })),
  } }));
  let polls = 0;
  const baseRecords = [
    { id: '2', label: 'plan-light', unit: 'contract', argv: ['npm', 'run', 'test:unit', '-w', '@polyforge/contract'], exit: 0, passed: true, started: '2027-01-01T08:00:00Z', ended: '2027-01-01T08:00:03Z', durationMs: 3000, log: 'artifacts/runs/2.log' },
    { id: '3', label: 'plan-light', unit: 'workflow', argv: ['npm', 'run', 'test:unit', '-w', '@polyforge/workflow'], exit: 1, passed: false, started: '2027-01-01T08:00:03Z', ended: '2027-01-01T08:00:11Z', durationMs: 8000, log: 'artifacts/runs/3.log' },
  ];
  const thirdRecord = { id: '4', label: 'plan-light', unit: 'ui', argv: ['npm', 'run', 'test:unit', '-w', '@polyforge/ui'], exit: 0, passed: true, started: '2027-01-01T08:00:11Z', ended: '2027-01-01T08:00:15Z', durationMs: 4000, log: 'artifacts/runs/4.log' };
  const recordLogs: Record<string, string> = {
    '2': '✔ 32 tests passed\n',
    '3': '✖ expected 200 to equal 404\n1 failing test\n',
    '4': '✔ 26 tests passed\n',
  };
  await page.route('**/api/polyforge/runs/wi_a/script?*', route => {
    const url = new URL(route.request().url());
    const rec = url.searchParams.get('record');
    if (rec) {
      return route.fulfill({ json: { id: rec, log: `artifacts/runs/${rec}.log`, output: recordLogs[rec] ?? '', truncated: false } });
    }
    polls += 1;
    const records = polls >= 2 ? [...baseRecords, thirdRecord] : baseRecords;
    const output = polls >= 2
      ? '开始检查 3 个包\ncontract 通过\nworkflow 失败（退出码 1）\nui 通过\n正在整理报告…'
      : '开始检查 3 个包\ncontract 通过\nworkflow 失败（退出码 1）';
    return route.fulfill({ json: { step: 'build', round: 1, running: true, log: 'artifacts/runs/1.log', output, truncated: false, records } });
  });
  await routeHistory(page, 'butler-wi_a', [{ role: 'assistant', text: '已派发构建脚本。' }]);
  await openPane(page, world({ wi: 'wi_a' }));
  await cardOf(page, 'polyforge#500').click();
  await stepCell(page, '构建').click();
  const box = stepFlyout(page);
  await expect(box.locator('.step-flyout-state')).toHaveText('运行中');
  await expect(box).toContainText('已有的记录（2）');
  await expect(box).toContainText('contract');
  await expect(box).toContainText('workflow');
  await expect(box).toContainText('正在整理报告…', { timeout: 6_000 });
  await expect(box).toContainText('已有的记录（3）');
  const rows = box.locator('.step-script-record');
  await expect(rows).toHaveCount(3);
  await rows.nth(1).locator('summary').click();
  await expect(rows.nth(1)).toContainText('expected 200 to equal 404');
  await expect(rows.nth(1)).toContainText('退出码 1');
});

test('一步里跑 3 条命令其中 1 条失败：跑完后页面看到 3 条记录，各有日志', async ({ page }) => {
  const changes = [
    { kind: 'run.opened', lane, settings: {} },
    { kind: 'tool.started', tool: 'script', step: 'build' },
    {
      kind: 'tool.done', tool: 'script',
      result: { status: 'fail', exit: 1, text: '没过：workflow', fields: { red: '1' }, log: 'artifacts/runs/1.log', output: 'workflow 退出码 1（证据 3）\n' },
    },
  ];
  await page.route('**/api/polyforge/runs/wi_a?*', route => route.fulfill({ json: {
    run: { wi: 'wi_a', step: 'build', round: 1, lane, status: 'active', awaiting: 'butler' },
    members: { agents: {}, butler: '', woken: {} },
    ledger: changes.map((change, index) => ({ seq: index + 1, at: new Date(Date.now() - (5 - index) * 60_000).toISOString(), change })),
  } }));
  const records = [
    { id: '2', label: 'plan-light', unit: 'contract', argv: ['npm', 'run', 'test:unit', '-w', '@polyforge/contract'], exit: 0, passed: true, started: '2027-01-01T08:00:00Z', ended: '2027-01-01T08:00:03Z', durationMs: 3000, log: 'artifacts/runs/2.log' },
    { id: '3', label: 'plan-light', unit: 'workflow', argv: ['npm', 'run', 'test:unit', '-w', '@polyforge/workflow'], exit: 2, passed: false, started: '2027-01-01T08:00:03Z', ended: '2027-01-01T08:00:12Z', durationMs: 9000, log: 'artifacts/runs/3.log' },
    { id: '4', label: 'plan-light', unit: 'ui', argv: ['npm', 'run', 'test:unit', '-w', '@polyforge/ui'], exit: 0, passed: true, started: '2027-01-01T08:00:12Z', ended: '2027-01-01T08:00:16Z', durationMs: 4000, log: 'artifacts/runs/4.log' },
  ];
  const logs: Record<string, string> = {
    '2': 'contract ok\n',
    '3': 'workflow assertion failed\n',
    '4': 'ui ok\n',
  };
  await page.route('**/api/polyforge/runs/wi_a/script?*', route => {
    const rec = new URL(route.request().url()).searchParams.get('record');
    if (rec) return route.fulfill({ json: { id: rec, log: `artifacts/runs/${rec}.log`, output: logs[rec] ?? '', truncated: false } });
    return route.fulfill({ json: { step: 'build', round: 1, running: false, log: 'artifacts/runs/1.log', output: 'workflow 退出码 1（证据 3）', truncated: false, records } });
  });
  await routeHistory(page, 'butler-wi_a', [{ role: 'user', text: wake('tool.done', { step: 'build', round: 1, tool: 'script', result: 'fail', reason: '没过：workflow' }) }]);
  await openPane(page, world({ wi: 'wi_a' }));
  await cardOf(page, 'polyforge#500').click();
  await stepCell(page, '构建').click();
  const box = stepFlyout(page);
  await expect(box).toContainText('没做成。');
  await expect(box).toContainText('没过：workflow');
  const rows = box.locator('.step-script-record');
  await expect(rows).toHaveCount(3);
  for (let i = 0; i < 3; i += 1) {
    await rows.nth(i).locator('summary').click();
  }
  await expect(rows.nth(0)).toContainText('contract ok');
  await expect(rows.nth(1)).toContainText('workflow assertion failed');
  await expect(rows.nth(2)).toContainText('ui ok');
});

test('同一浮层从运行到结束保留已有记录与展开状态、重跑按台账轮号请求，读取失败显示提示', async ({ page }) => {
  const runningChanges = [
    { kind: 'run.opened', lane, settings: {} },
    { kind: 'tool.started', tool: 'script', step: 'build' },
    { kind: 'tool.done', tool: 'script', result: { status: 'fail', exit: 1, text: '上一轮失败', fields: {}, log: 'artifacts/runs/0.log', output: 'old\n' } },
    { kind: 'decision', action: 'rework', target: 'build', why: '重跑一次' },
    { kind: 'tool.started', tool: 'script', step: 'build' },
  ];
  const endedChanges = [
    ...runningChanges,
    {
      kind: 'tool.done', tool: 'script',
      result: { status: 'fail', exit: 1, text: '没过：workflow', fields: { red: '1' }, log: 'artifacts/runs/1.log', output: 'workflow 失败\n' },
    },
  ];
  let finished = false;
  await page.route('**/api/polyforge/runs/wi_a?*', route => {
    const changes = finished ? endedChanges : runningChanges;
    return route.fulfill({ json: {
      run: {
        wi: 'wi_a', step: 'build', round: 3, lane, status: 'active',
        awaiting: finished ? 'butler' : 'tool', ...(finished ? {} : { tool: 'script' }),
      },
      members: { agents: {}, butler: '', woken: {} },
      ledger: changes.map((change, index) => ({ seq: index + 1, at: new Date(Date.now() - (10 - index) * 60_000).toISOString(), change })),
    } });
  });
  const baseRecords = [
    { id: '2', label: 'plan-light', unit: 'contract', argv: ['npm', 'run', 'test:unit', '-w', '@polyforge/contract'], exit: 0, passed: true, started: '2027-01-01T08:00:00Z', ended: '2027-01-01T08:00:03Z', durationMs: 3000, log: 'artifacts/runs/2.log' },
    { id: '3', label: 'plan-light', unit: 'workflow', argv: ['npm', 'run', 'test:unit', '-w', '@polyforge/workflow'], exit: 2, passed: false, started: '2027-01-01T08:00:03Z', ended: '2027-01-01T08:00:12Z', durationMs: 9000, log: 'artifacts/runs/3.log' },
  ];
  const thirdRecord = { id: '4', label: 'plan-light', unit: 'ui', argv: ['npm', 'run', 'test:unit', '-w', '@polyforge/ui'], exit: 0, passed: true, started: '2027-01-01T08:00:12Z', ended: '2027-01-01T08:00:16Z', durationMs: 4000, log: 'artifacts/runs/4.log' };
  const roundsSeen: string[] = [];
  let holdFinishRead!: () => void;
  let finishReadArrived!: () => void;
  const finishGate = new Promise<void>(resolve => { holdFinishRead = resolve; });
  const finishStarted = new Promise<void>(resolve => { finishReadArrived = resolve; });
  let failNextProgress = false;
  await page.route('**/api/polyforge/runs/wi_a/script?*', async route => {
    const url = new URL(route.request().url());
    const round = url.searchParams.get('round') ?? '';
    roundsSeen.push(round);
    const rec = url.searchParams.get('record');
    if (rec) {
      return route.fulfill({ json: { id: rec, log: `artifacts/runs/${rec}.log`, output: 'workflow assertion failed\n', truncated: false } });
    }
    if (failNextProgress) {
      failNextProgress = false;
      return route.fulfill({ status: 500, json: { error: '暂时读不到进度' } });
    }
    if (finished) {
      finishReadArrived();
      await finishGate;
      return route.fulfill({ json: { step: 'build', round: 3, running: false, log: 'artifacts/runs/1.log', output: 'workflow 失败', truncated: false, records: [...baseRecords, thirdRecord] } });
    }
    return route.fulfill({ json: { step: 'build', round: 3, running: true, log: 'artifacts/runs/1.log', output: '正在跑第 3 条…', truncated: false, records: baseRecords } });
  });
  await routeHistory(page, 'butler-wi_a', [{ role: 'assistant', text: '正在跑第 2 轮构建脚本。' }]);
  await openPane(page, world({ wi: 'wi_a' }));
  await cardOf(page, 'polyforge#500').click();
  await stepCell(page, '构建').click();
  const box = stepFlyout(page);
  await expect(box).toContainText('第 2 轮');
  await expect(box.locator('.step-flyout-state')).toHaveText('运行中');
  const rows = box.locator('.step-script-record');
  await expect(rows).toHaveCount(2);
  await rows.nth(1).locator('summary').click();
  await expect(rows.nth(1)).toHaveAttribute('open', '');
  await expect(rows.nth(1)).toContainText('workflow assertion failed');
  expect(roundsSeen.every(value => value === '3')).toBe(true);

  finished = true;
  await broadcast(page);
  await finishStarted;
  await expect(box.locator('.step-flyout-state')).toHaveText('已完成');
  await expect(box).toContainText('失败。');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toHaveAttribute('open', '');
  await expect(rows.nth(1)).toContainText('workflow assertion failed');

  holdFinishRead();
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(1)).toHaveAttribute('open', '');
  await expect(rows.nth(1)).toContainText('workflow assertion failed');

  failNextProgress = true;
  await stepCell(page, '构建').click();
  await stepCell(page, '构建').click();
  await expect(box.getByRole('alert')).toContainText('无法读取脚本进度');
  await expect(box.getByRole('button', { name: '重试', exact: true })).toBeVisible();
});
