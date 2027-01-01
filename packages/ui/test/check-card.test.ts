// carries: packages/ui/src/session/check-card.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCheck } from '../src/session/check-card.ts';

const fixed = `完成检查没过，缺 4 项
- 缺 idle：步骤 build 还在运行
- 缺 evidence:plan-light：最后一次跑在 3f2a91c，现在是 8c07d5e
- 缺 file:artifacts/verify/report.md：没有这个文件
- 缺 merge:polyforge：合入的提交 3f2a91c 没有验证过
- 有 handoff:verdict
- 有 evidence:plan-full：当前计划里没有要跑的命令
- 有 wrap_report`;
const claude = `Exit code 1\npf: DAEMON-409: ${fixed}`;
const pi = `pf: DAEMON-409: ${fixed}\n\n\nCommand exited with code 1`;

test('the fixed lines of a refused completion read as what is missing and what is there, in Claude and in Pi', () => {
  for (const output of [fixed, claude, pi]) {
    const check = parseCheck(output)!;
    assert.deepEqual(check.missing.map(item => [item.key, item.label, item.text]), [
      ['idle', '还有步骤或工具运行中', '步骤 build 还在运行'],
      ['evidence:plan-light', 'plan-light 的证据', '最后一次跑在 3f2a91c，现在是 8c07d5e'],
      ['file:artifacts/verify/report.md', '文件 artifacts/verify/report.md', '没有这个文件'],
      ['merge:polyforge', 'polyforge 合入的提交', '合入的提交 3f2a91c 没有验证过'],
    ]);
    assert.deepEqual(check.present.map(item => [item.label, item.text]),
      [['交接里的 verdict', undefined], ['plan-full 的证据', '当前计划里没有要跑的命令'], ['收尾报告已登记', undefined]]);
    assert.equal(check.other, false);
  }
  assert.equal(parseCheck('完成检查没过，缺 1 项\n- 缺 wrap_report：还没登记收尾，先执行 pf run wrap')!.missing[0]!.label, '收尾报告');
  assert.deepEqual(
    parseCheck('完成检查没过，缺 1 项\n- 缺 evidence:plan-light：这个仓库没有检查配置')!.missing[0],
    { key: 'evidence:plan-light', label: 'plan-light 的证据', text: '这个仓库没有检查配置' },
  );
  assert.equal(parseCheck('完成检查没过，缺 1 项\n- 缺 later：说明')!.missing[0]!.label, 'later');
});

test('output beside the check is told, so the command keeps its card', () => {
  assert.equal(parseCheck(`Exit code 1\n收尾已登记\npf: DAEMON-409: ${fixed}`)!.other, true);
  assert.equal(parseCheck(`${claude}\n再试一次`)!.other, true);
});

test('anything but the fixed lines is no check', () => {
  for (const output of [undefined, '', 'ok', '完成检查没过', '完成检查没过，缺 0 项\n- 有 wrap_report',
    '完成检查没过，缺 2 项\n- 缺 wrap_report：还没登记收尾', '完成检查没过，缺 1 项\n- 缺 wrap_report', '完成检查没过，缺 1 项\n缺 wrap_report：还没登记收尾',
    '完成检查没过，缺 2 项\n- 缺 a：b\n- 有 c\n- 缺 d：e',
    `他说：${fixed}`, fixed.replace(/^/gm, '12\t'), JSON.stringify({ code: 'DAEMON-409', detail: fixed })]) {
    assert.equal(parseCheck(output), undefined, output);
  }
});
