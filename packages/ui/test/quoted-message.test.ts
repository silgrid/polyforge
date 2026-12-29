// carries: packages/ui/src/session/quoted-message.ts, packages/ui/src/messaging/agent-round.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { letterText } from '@polyforge/contract';
import type { AgentParty } from '@polyforge/contract';
import { takingWords } from '../src/messaging/agent-round.ts';
import { ownWords, readQuoted, splitLetter } from '../src/session/quoted-message.ts';

const theirs: AgentParty = { mine: false, person: '张三', agent: 'session', name: '登录（二）' };
const own: AgentParty = { mine: true, agent: 'session', name: '部署', host: 'pf-dev' };
const letter = (from: AgentParty, texts: string[], profile?: string) => takingWords({ round: { from, lastId: 'conv_a-2', ...(profile && { profile }) },
  letters: texts.map((text, n) => ({ id: `conv_a-${n + 1}`, from, text })) });

test('what a round is handed over with reads back as its letters, the owner\'s own words apart', () => {
  const text = letter(theirs, ['看两处：\n\n- 登录\n- 导出', '> 上次说的\n补一句'], 'public');
  assert.deepEqual(readQuoted(text), { title: '来信 · 张三的「登录（二）」', signal: 'conv_a-2', letter: text, own: '',
    body: '张三的会话「登录（二）」：看两处：\n\n- 登录\n- 导出\n张三的会话「登录（二）」：> 上次说的\n补一句' });
  for (const said of ['可以换', '> 引用一句\n再说一句', '\n\n空两行', '一段\n\n［引用记忆］标题\n正文']) {
    assert.deepEqual(splitLetter(text + said), { draft: said, letter: text });
  }
  assert.equal(readQuoted(letter(own, ['好了']))!.title, '来信 · 部署（pf-dev）');
  assert.equal(readQuoted(letter(own, ['好了']))!.body, '部署（pf-dev）：好了');
});

test('a letter whose trailing blank line the session dropped is handed over again as it went', () => {
  const text = letter(own, ['好了']);
  assert.deepEqual(splitLetter(text.trimEnd()), { draft: '', letter: text });
});

test('a letter cut off as the list of turns has it still names its writer alone', () => {
  const text = letter(theirs, ['说来话长。'.repeat(80)], 'public').slice(0, 300);
  assert.equal(ownWords(text), '来信 · 张三的「登录（二）」');
});

test('a letter from the system reads as its words alone, a step\'s letter as it came', () => {
  const said = '主机刚重启过，后台任务已停。先看做到哪一步，再接着做；做完的不要重做。';
  assert.equal(ownWords(letterText({ id: 'm-1', from: 'agent:s-1@localhost', source: 'system' }, said)), said);
  const step = letterText({ id: 'm-2', from: 'session:s-2', source: 'step' }, '补一条测试。');
  assert.equal(ownWords(step), step);
});

test('any other text stands as it is written', () => {
  for (const text of ['看一下', '回复 张三 的来信', '> 引用', '我和 张三 的聊天里说过', '']) {
    assert.equal(readQuoted(text), undefined);
    assert.equal(ownWords(text), text);
    assert.deepEqual(splitLetter(text), { draft: text });
  }
});
