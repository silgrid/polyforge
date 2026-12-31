// carries: packages/contract/src/handover.ts packages/contract/src/letter.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handoverPrompt, handoverText, readHandover, readLetter } from '@polyforge/contract';

const from = '0faf1898-ea66-41bb-8a09-6fa48381bdee';
const note = '在做：修「登录超时」。\n\n还没做完：\n- 手机宽度';
const next = { from, note, session: { name: '修「登录」超时', history: `/state/sessions/${from}/history.jsonl` } };

test('a note for the next session reads back alone, with the session it came from', () => {
  const text = handoverText(next);
  assert.deepEqual(readHandover(text), { from, name: '修「登录」超时', note, rest: '' });
  assert.deepEqual(readLetter(text)!.source, 'system');
});

test('what the next session is told besides the note', () => {
  assert.equal(handoverText({ ...next, note: '说明' }), `[local message id=handover:${from} from=session:${from} source=system]
交接说明，来自上一个会话「修「登录」超时」（agent:${from}@localhost）。它已经归档，写给它的信会转给你。

说明

交接说明到这里。它的完整记录在 /state/sessions/${from}/history.jsonl，一行一条 JSON，可能很大：要查原话时用 grep 或 tail，不要整份读。
先读完说明。有在等用户回答的，先把那个问题再问一遍，等用户回答，别自己往下做；没有就接着做没做完的；都没有，就用一两句话说你接上了，等用户说话。`);
});

test("a ticket butler's note has no more than the note, and what follows it in the same message stays apart", () => {
  const text = handoverText({ from, note });
  assert.match(text, /交接说明，来自上一代启动智能体。/);
  assert.deepEqual(readHandover(text), { from, note, rest: '' });
  assert.deepEqual(readHandover(`${text}\n\n{"hub":"red"}`), { from, note, rest: '\n\n{"hub":"red"}' });
  assert.deepEqual(readHandover(`${text}\n\n审查还要多久？`), { from, note, rest: '\n\n审查还要多久？' });
  const old = text.replace('来自上一代启动智能体', '来自上一代票管家');
  assert.deepEqual(readHandover(old), { from, note, rest: '' });
  assert.deepEqual(readHandover(`${old}\n\n{"hub":"red"}`), { from, note, rest: '\n\n{"hub":"red"}' });
});

test('no other text is a note', () => {
  for (const text of ['交接说明，来自上一个会话「甲」', handoverPrompt, `x${handoverText(next)}`,
    handoverText(next).replace('source=system', 'source=agent')]) assert.equal(readHandover(text), undefined);
});

test('the old session is asked for the six things the next one needs, and for nothing but the note', () => {
  assert.match(handoverPrompt, /^请写一份交接说明，[^]*1\. 在做什么[^]*5\. 定时任务：[^]*6\. 最后在等用户回答什么：[^]*只写说明，不要改任何东西，也不要接着做。$/u);
});
