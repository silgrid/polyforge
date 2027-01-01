// carries: packages/ui/src/workflow/page/lane-analysis-client.ts, packages/contract/src/lane.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LaneTrial, LaneTrialWords } from '@polyforge/contract';
import { trialPrompt } from '../src/workflow/page/lane-analysis-client.ts';

const ticketWords: LaneTrialWords = {
  paths: { normal: '正常', rework: '返工', failed: '有一步失败', empty: '没东西可做' },
  engine: '真工单的检查',
  checked: '只查产出、证据、交接和合并、完成时的检查对不对得上。',
  unchecked: '说明文字、同步冲突、排队、发布和 PR 检查会不会过、收尾登记、项目里跳过的步骤、人工合并、权限、时限',
};

test('trialPrompt uses non-ticket wording by default and ticket wording when words are provided', () => {
  const missingPlain = trialPrompt({ ok: false, missing: true, paths: [], problems: [] });
  assert.match(missingPlain, /退回重写（rework）/);
  assert.doesNotMatch(missingPlain, /返工|工单/);

  const missingTicket = trialPrompt({ ok: false, missing: true, paths: [], problems: [], words: ticketWords });
  assert.match(missingTicket, /返工（rework）/);

  const failRow = {
    path: 'rework' as const,
    status: 'fail' as const,
    at: 'deliver',
    steps: ['fetch', 'summarize', 'deliver'],
    engine: ['退回超过 1 次，引擎停下'],
    extra: ['少交了 file:artifacts/summary.md'],
    mergeChecks: 0,
  };
  const plainFail: LaneTrial = { ok: false, missing: false, paths: [failRow], problems: [] };
  const plainText = trialPrompt(plainFail);
  assert.match(plainText, /退回重写：停在 deliver/);
  assert.match(plainText, /- 正式运行的检查：退回超过 1 次，引擎停下/);
  assert.doesNotMatch(plainText, /真工单|返工/);

  const ticketText = trialPrompt({ ...plainFail, words: ticketWords });
  assert.match(ticketText, /返工：停在 deliver/);
  assert.match(ticketText, /- 真工单的检查：退回超过 1 次，引擎停下/);
});
