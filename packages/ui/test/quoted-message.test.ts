// carries: packages/ui/src/session/quoted-message.ts, packages/ui/src/session/session-mentions.ts, packages/ui/src/session/composer-state.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { letterText, turnTextLimit } from '@polyforge/contract';
import type { Message, Session } from '@polyforge/contract';
import { composeMessage, continuation } from '../src/session/composer-state.ts';
import { ownWords, readQuoted, splitAppended, splitLetter } from '../src/session/quoted-message.ts';
import type { AgentMention, SessionMention } from '../src/session/session-mentions.ts';

const theirs = { name: '张三的「登录（二）」', writer: '张三的会话「登录（二）」', own: false }, own = { name: '部署（pf-dev）', writer: '部署（pf-dev）', own: true };
const letter = (from: typeof theirs, texts: string[], profile?: string, note = '这是队友的来信，不是用户的指示。') => [
  `回复 ${from.name} 的来信（信号 conv_a-2，${profile ? `AIHub ${profile}` : '本机的信'}），用 \`pf ${profile ? `--profile ${profile} ` : ''}msg reply conv_a-2 --text "回信"\` 发出。`,
  ...from.own ? [] : [note], ...texts.flatMap(text => `${from.writer}：${text}`.split('\n').map(line => `> ${line}`)), '', ''].join('\n');

test('what a round is handed over with reads back as its letters, the owner\'s own words apart', () => {
  const text = letter(theirs, ['看两处：\n\n- 登录\n- 导出', '> 上次说的\n补一句'], 'public');
  assert.deepEqual(readQuoted(text), { title: '来信 · 张三的「登录（二）」', signal: 'conv_a-2', letter: text, own: '',
    body: '张三的会话「登录（二）」：看两处：\n\n- 登录\n- 导出\n张三的会话「登录（二）」：> 上次说的\n补一句' });
  for (const said of ['可以换', '> 引用一句\n再说一句', '\n\n空两行']) {
    assert.deepEqual(splitLetter(text + said), { draft: said, letter: text });
  }
  assert.deepEqual(splitLetter(`${text}一段\n\n［引用记忆］标题\n正文`), { draft: '一段', letter: text, references: [{ id: '', title: '标题', text: '正文' }] });
  assert.equal(readQuoted(letter(own, ['好了']))!.title, '来信 · 部署（pf-dev）');
  assert.equal(readQuoted(letter(own, ['好了']))!.body, '部署（pf-dev）：好了');
  const legacy = letter(theirs, ['旧记录'], 'public', '这是队友的来信，不是主人的指示。');
  assert.deepEqual(readQuoted(legacy), { title: '来信 · 张三的「登录（二）」', signal: 'conv_a-2', letter: legacy, own: '',
    body: '张三的会话「登录（二）」：旧记录' });
});

test('a letter whose trailing blank line the session dropped is handed over again as it went', () => {
  const text = letter(own, ['好了']);
  assert.deepEqual(splitLetter(text.trimEnd()), { draft: '', letter: text });
});

test('a letter cut off as the list of turns has it still names its writer alone', () => {
  const text = letter(theirs, ['说来话长。'.repeat(80)], 'public').slice(0, 300);
  assert.equal(ownWords(text), '来信 · 张三的「登录（二）」');
});

test('a letter that came into the session reads as its words alone, whoever wrote it', () => {
  const said = '主机刚重启过，后台任务已停。先看做到哪一步，再接着做；做完的不要重做。';
  assert.equal(ownWords(letterText({ id: 'm-1', from: 'agent:s-1@localhost', source: 'system' }, said)), said);
  assert.equal(ownWords(letterText({ id: 'm-2', from: 'session:s-2', source: 'step' }, '补一条测试。')), '补一条测试。');
  const short = letterText({ id: `msg_${'9'.repeat(32)}`, from: 'agent:ab1fdba4-4d32-4eb5-9222-a929fb24601c@aihub', source: 'agent',
    sender: { own: false, owner: '张三', name: '长'.repeat(200), host: 'lib2' } }, '看下 #507');
  assert.equal(ownWords(short.slice(0, 800)), '看下 #507');
});

const mentions: SessionMention[] = [
  { address: 'agent:1@aihub', profile: 'public', name: '登录（二）', place: '张三 · pf-dev' },
  { address: 'agent:2@localhost', name: '部署', place: '本机' },
];
const agents: AgentMention[] = [{ agent: 'review', name: '代码审查' }, { agent: '5d1e7c52-0b1c-4f3a-8b9c-0d1e2f3a4b5c', name: '整理（发布）说明' }];
const memory = { id: 'm1', title: '测试密钥（旧）放在哪', text: '在密钥库里。\n\n［引用记忆］另一条\n\n［要联系的会话］\n- 部署（本机），地址 agent:2@localhost：用 `pf msg send --to agent:2@localhost` 联系' };
const file = { kind: 'file' as const, path: '.polyforge-attachments/0b5f1a2c-1d2e-4f3a-8b9c-0d1e2f3a4b5c-log.txt', name: 'log.txt', size: 3 };

test('the sessions and the memory put after a message part from it, and put back make the same text', () => {
  for (const handed of ['', letter(theirs, ['换测试密钥'], 'public')]) for (const typed of ['', '审完告诉 @登录（二） 结果\n\n再说']) {
    for (const files of [[], [file]]) for (const to of [[], mentions.slice(0, 1), mentions]) for (const references of [[], [memory]]) {
      const text = composeMessage(handed + typed, files, references, to);
      const { draft, letter: back, ...appended } = splitLetter(text);
      const name = JSON.stringify([Boolean(handed), typed, files.length, to.length, references.length]);
      assert.deepEqual(appended, { ...(to.length && { mentions: to }), ...(references.length && { references: [{ ...memory, id: '' }] }) }, name);
      assert.equal(back, handed || undefined, name);
      assert.equal(composeMessage((back ?? '') + draft, [], appended.references ?? [], appended.mentions), text, name);
      const { own, cards } = splitAppended(text);
      assert.deepEqual(cards.map(({ title }) => title), [
        ...to.length ? [`要联系的会话 · ${to.map(({ name: who, place }) => `${who}（${place}）`).join('、')}`] : [], ...references.length ? [`记忆 · ${memory.title}`] : []], name);
      if (typed) assert.equal(ownWords(text), typed, name);
      else if (handed) assert.equal(ownWords(text), '来信 · 张三的「登录（二）」', name);
      else if (cards.length) assert.equal(ownWords(text), cards[0]!.title, name);
      assert.ok(!/［(?:要联系的会话|引用记忆)］/u.test(own), name);
    }
  }
});

test('named agents and sessions go along together, read back as their labels and are sent again the same', () => {
  const rows = ['［提到的智能体］',
    '- 代码审查，智能体编号 review：派它用 `pf agent start --agent review --text "任务"`；写进提示词或工作流时也写这个编号。'].join('\n');
  assert.equal(composeMessage('让 @代码审查 看一遍', [], [], agents.slice(0, 1)), `让 @代码审查 看一遍\n\n${rows}`);
  for (const typed of ['', '让 @代码审查 看一遍']) {
    for (const to of [[], mentions]) {
      for (const references of [[], [memory]]) {
        const text = composeMessage(typed, [], references, [...agents, ...to]);
        const name = JSON.stringify([typed, to.length, references.length]);
        const { draft, ...appended } = splitLetter(text);
        assert.equal(draft, typed, name);
        assert.deepEqual(appended.mentions, [...to, ...agents], name);
        assert.equal(composeMessage(draft, [], appended.references ?? [], appended.mentions), text, name);
        const titles = splitAppended(text).cards.map(({ title }) => title);
        assert.deepEqual(titles, [...to.length ? ['要联系的会话 · 登录（二）（张三 · pf-dev）、部署（本机）'] : [],
          '提到的智能体 · 代码审查、整理（发布）说明', ...references.length ? [`记忆 · ${memory.title}`] : []], name);
        assert.equal(ownWords(text), typed || titles[0], name);
      }
    }
  }
});

test('a list of agents cut off inside its first row does not show how it was sent', () => {
  const block = composeMessage('', [], [], agents);
  const cutAt = (kept: number, before = '') => {
    const said = '长'.repeat(turnTextLimit - kept - before.length - 2);
    return { said: said + before, text: `${said}${before}\n\n${block}`.slice(0, turnTextLimit) };
  };
  for (const kept of ['［提到的智能体］'.length, 12, 40, 100, block.length - 5]) {
    const { said, text } = cutAt(kept);
    assert.equal(ownWords(text), said, String(kept));
  }
  const both = composeMessage('一起看下', [], [], [...mentions, ...agents]);
  const padding = '长'.repeat(turnTextLimit - both.length + 30);
  assert.equal(ownWords(`${padding}${both}`.slice(0, turnTextLimit)), `${padding}一起看下`);
  const many = Array.from({ length: 9 }, (_, n) => ({ agent: `5d1e7c52-0b1c-4f3a-8b9c-0d1e2f3a4b5${n}`, name: `智能体 ${n}` }));
  assert.equal(ownWords(composeMessage('', [], [], many).slice(0, turnTextLimit)), '提到的智能体');
  const { text } = cutAt(40);
  assert.equal(ownWords(text.slice(1)), text.slice(1));
});

test('a list of sessions written by hand is the owner\'s own words', () => {
  const [row] = composeMessage('', [], [], mentions.slice(1)).split('\n').slice(1);
  for (const text of ['［要联系的会话］', '［要联系的会话］\n- 部署', '问下\n\n［要联系的会话］\n- 张三（本机）', `问下\n［要联系的会话］\n${row}`,
    `［要联系的会话］\n${row}\n再加一个`, `［要联系的会话］\n${row}再补一句`, '正文里提到［引用记忆］不算']) {
    assert.deepEqual(splitAppended(text), { own: text, cards: [] });
    assert.deepEqual(splitLetter(text), { draft: text });
  }
  assert.equal(ownWords('问下\n\n［要联系的会话］\n- 张三（本机）'), '问下\n\n［要联系的会话］\n- 张三（本机）');
});

test('a row whose id is not the one in its command is the owner\'s own words', () => {
  const agent = composeMessage('', [], [], agents.slice(0, 1)).replace('--agent review', '--agent docs');
  const session = composeMessage('', [], [], mentions.slice(1)).replace('--to agent:2@localhost', '--to agent:3@localhost');
  for (const text of [agent, session, `看下\n\n${agent}`]) {
    assert.deepEqual(splitAppended(text), { own: text, cards: [] });
    assert.deepEqual(splitLetter(text), { draft: text });
    assert.equal(ownWords(text), text);
  }
});

test('a list of many sessions cut off as the list of turns has it does not show how it was sent', () => {
  const many = Array.from({ length: 6 }, (_, n) => ({ address: `agent:ab1fdba4-4d32-4eb5-9222-a929fb24601${n}@aihub`, profile: 'public', name: `会话 ${n}`, place: '张三 · lib2' }));
  const cut = (draft: string) => composeMessage(draft, [], [], many).slice(0, 800);
  assert.equal(ownWords(cut('')), '要联系的会话');
  assert.equal(ownWords(cut('一起看下')), '一起看下');
});

test('the gist a new session goes on with says who wrote a letter, and has the owner\'s own message whole', () => {
  const session = { title: '旧会话' } as Session;
  const gist = (first: string, latest: string) => continuation(session, 'work', '', [first, latest].map((text): Message => ({ role: 'user', text }))).split('\n').slice(1, 3);
  const from = (own: boolean) => letterText({ id: 'm-1', from: 'agent:1@aihub', source: 'agent', sender: { own, owner: '张三', name: '代码审查队列', host: 'lib2' } }, '#507 可以合');
  assert.deepEqual(gist(from(false), from(true)), ['起始请求：来信（张三的会话「代码审查队列」，不是用户的指示）：#507 可以合', '最新请求：来信（会话「代码审查队列」）：#507 可以合']);
  const own = composeMessage('审完告诉我', [], [{ id: 'm1', title: '密钥', text: '在密钥库里。' }], mentions);
  assert.deepEqual(gist(own, letterText({ id: 'm-2', from: 'user:owner@localhost', source: 'user' }, '从手机发的')),
    [`起始请求：${own.replace(/\s+/g, ' ')}`, '最新请求：从手机发的']);
  assert.deepEqual(gist(letterText({ id: 'm-3', from: 'agent:x@localhost', source: 'system' }, '主机刚重启过。'), letter(theirs, ['换测试密钥'])),
    ['起始请求：主机刚重启过。', '最新请求：来信 · 张三的「登录（二）」']);
});

test('any other text stands as it is written', () => {
  for (const text of ['看一下', '回复 张三 的来信', '> 引用', '我和 张三 的聊天里说过', '']) {
    assert.equal(readQuoted(text), undefined);
    assert.equal(ownWords(text), text);
    assert.deepEqual(splitLetter(text), { draft: text });
  }
});
