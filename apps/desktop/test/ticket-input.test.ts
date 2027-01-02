// carries: packages/ui/src/session/ticket-input.ts, packages/contract/src/liaison-letter.ts, packages/session/src/supervise/contract.ts, packages/session/src/exit-cause.ts, packages/session/src/service/turns.ts, packages/execution/src/tools/start.ts, packages/workflow/src/engine/start.ts, packages/execution/src/guard/index.ts, packages/workflow/src/engine/guard.ts, packages/execution/src/station/ticket-mail.ts, packages/execution/src/station/step-events.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cameId, cameText, handoverText, letterText, passedId, passedText, type LetterSender } from '@polyforge/contract';
import { membersIn, readTicketInput, turnGiven, type TicketInput } from '@polyforge/ui/session/model';

const review = '0faf1898-ea66-41bb-8a09-6fa48381bdee', butler = '1faf1898-ea66-41bb-8a09-6fa48381bdee';
const book = `## 地址簿\n\n| 成员 | 地址 | 职责 |\n| --- | --- | --- |\n| review | agent:${review}@localhost | 审查代码 |\n| butler | agent:${butler}@localhost | 启动智能体 |`;
const handbook = `---\nname: butler-ticket\ndescription: 启动智能体的执行与交接手册。\n---\n\n# 启动智能体手册\n\n按车道推进。\n\n${book}`;
const labels: Record<string, string> = { build: '构建', review: '审查' };
const words = { stepLabel: (id: string) => labels[id] ?? id, title: '把完整门禁改成跑本地全套门禁',
  roundOf: (step: string, turn: number) => step === 'build' && turn === 5 ? 2 : undefined };
const members = membersIn([handbook]);
const read = (text: string, requestId?: string) => readTicketInput({ text, ...requestId ? { requestId } : {} }, words, members);
const shown = (rows: TicketInput[]) => rows.map(({ from, who, line }) => [from, who, line]);
const events = (...list: object[]) => JSON.stringify({ hub: 'red', project: 'demo', events: list });

test('a dispatch says its step, its round and the ticket; its whole text stays readable', () => {
  const body = 'wi_7x · build@5\n\n回复简短。\n\n---\nlane: develop\n---';
  for (const text of [body, `Language: Simplified Chinese (zh-CN).\n\n${body}`]) {
    assert.deepEqual(read(text), [{ from: 'system', who: '系统 · 派发任务', line: '构建 · 第 2 轮：把完整门禁改成跑本地全套门禁', raw: text, more: '查看全文' }]);
  }
  assert.equal(read('wi_7x · build@9\n\n说明')[0]!.line, '构建：把完整门禁改成跑本地全套门禁');
  assert.equal(read('还没正式轮到你，是 butler 的消息叫醒了你。\n\nLanguage: English.\n\nwi_7x · review@0\n\n说明')[0]!.line,
    '审查 · 还没轮到，启动智能体的消息先叫醒了它：把完整门禁改成跑本地全套门禁');
});

test('a step woken ahead of its turn is told when it is up', () => {
  for (const label of ['启动智能体附言', '管家附言', '执行者附言']) {
    assert.deepEqual(shown(read(`正式轮次 5，当前步骤 build；${label}：先看审查意见。`)),
      [['system', '系统 · 轮到这一步', '构建 · 第 2 轮。启动智能体附言：先看审查意见']], label);
  }
  const rows = read('正式轮次 5，当前步骤 build。\n\nwi_7x · build@0\n\n说明');
  assert.deepEqual(shown(rows), [['system', '系统 · 轮到这一步', '构建 · 第 2 轮']]);
  assert.match(rows[0]!.raw!, /说明$/);
});

test('the input that opens a round names the run\'s turn by the start of its text', () => {
  const start = (text: string) => turnGiven(text.slice(0, 300));
  assert.equal(start('wi_7x · build@5\n\n说明'), 5);
  assert.equal(start(`Language: Simplified Chinese (zh-CN).\n\nwi_7x · build@17\n\n${'说明。'.repeat(200)}`), 17);
  assert.equal(start('正式轮次 5，当前步骤 build。\n\nwi_7x · build@0\n\n说明'), 5);
  assert.equal(start(`正式轮次 17，当前步骤 build；管家附言：${'先看审查意见。'.repeat(60)}。\n\n说明`), 17);
  assert.equal(start('还没正式轮到你，是 butler 的消息叫醒了你。\n\nLanguage: English.\n\nwi_7x · review@0\n\n说明'), 0);
  for (const other of ['审查还要多久？', '跑一遍 wi_7x · build@5', letterText({ id: 'm-1', from: `session:${review}`, source: 'step' }, 'wi_7x · build@5'),
    events({ kind: 'step.handed_off', data: { step: 'build', round: 5 } })]) assert.equal(start(other), undefined, other);
});

test('an event reads as a sentence, several as several, one the page does not know by its own name', () => {
  const one = events({ kind: 'step.handed_off', wi: 'wi_7x', data: { wi: 'wi_7x', seq: 6, status: 'active', step: 'build', round: 5 } });
  const text = `${one}\n\n# wi_7x — /runs/wi_7x/lane/LANE.md`;
  assert.deepEqual(read(text), [{ from: 'system', who: '系统 · 步骤交接', line: '构建第 2 轮交接完成。', raw: text, more: '查看原文' }]);
  assert.deepEqual(shown(read(events({ kind: 'step.stalled', wi: 'wi_7x', data: { step: 'review' } }, { kind: 'run.recovered', wi: 'wi_7x', data: { step: 'build', round: 8 } }))),
    [['system', '系统 · 2 件事', '审查太久没有动静。\n主机重启后继续执行，停在构建。']]);
  assert.deepEqual(shown(read(events({ kind: 'step.ended', data: { step: 'review', cause: 'station_restart' } }))), [['system', '系统 · 步骤结束', '审查未交接就停了：主机重启。']]);
  assert.deepEqual(shown(read(events({ kind: 'step.handed_off', data: { seq: 6, status: 'active' } }))), [['system', '系统 · 步骤交接', '步骤交接完成。']]);
  assert.deepEqual(shown(read(events({ kind: 'run.moved', data: {} }))), [['system', '系统 · 事件', 'run.moved']]);
});

test('a script that ended says how, a program step cut short says why', () => {
  const line = (data: object) => read(events({ kind: 'tool.done', data: { step: 'build', ...data } }))[0]!.line;
  assert.equal(line({ tool: 'script', result: 'done', reason: '整理了 3 条' }), '构建已完成：整理了 3 条。');
  assert.equal(line({ tool: 'script', result: 'fail', reason: '连不上' }), '构建失败：连不上。');
  assert.equal(line({ tool: 'script', result: 'ask', reason: '用哪个仓库？' }), '构建停下来问：用哪个仓库？');
  assert.equal(line({ tool: 'script', result: 'fail', cause: 'step.overtime' }), '构建未完成：超过了时长上限。');
  assert.equal(line({ tool: 'script', result: 'fail', cause: 'script_error' }), '构建未完成：脚本报错了。');
  assert.equal(line({ tool: 'sync', cause: 'station_restart' }), '构建未完成：主机重启。');
});

test('the owner\'s formal answer that wakes the butler is said in the owner\'s words', () => {
  const text = `${events({ kind: 'run.recovered', wi: 'wi_7x', data: { step: 'build' } })}\n\n# wi_7x — /runs/LANE.md\n\n# 正式答复 wi_7x — m-9\n跑一遍。\n再交。\n冻结车道：{"lane":"develop"}`;
  assert.deepEqual(shown(read(text)), [['system', '系统 · 你的正式答复', '你的正式答复：跑一遍。\n再交。']]);
});

test('a letter is from the member that wrote it', () => {
  const letter = (from: string, source?: string) => letterText({ id: 'm-1', from, ...source ? { source } : {} }, '补一条测试。');
  assert.deepEqual(read(letter(`session:${review}`, 'step'), 'm-1'), [{ from: 'other', who: '审查', line: '补一条测试。', letter: true }]);
  assert.deepEqual(shown(read(letter(`session:${butler}`, 'butler'), 'm-1')), [['other', '启动智能体', '补一条测试。']]);
  assert.deepEqual(shown(read(letter('butler:red/demo'), 'm-1')), [['other', '启动智能体', '补一条测试。']]);
  assert.deepEqual(shown(read(letter('user:owner@localhost', 'user'), 'm-1')), [['you', '你', '补一条测试。']]);
  assert.deepEqual(shown(read(letter('owner', 'agent'), 'm-1')), [['you', '你', '补一条测试。']]);
  assert.deepEqual(shown(read(letter('session:2faf1898-ea66-41bb-8a09-6fa48381bdee', 'step'), 'm-1')), [['other', '其他步骤', '补一条测试。']]);
  assert.deepEqual(shown(read(letter('session:2faf1898-ea66-41bb-8a09-6fa48381bdee', 'agent'), 'm-1')), [['other', '其他会话', '补一条测试。']]);
  assert.deepEqual(shown(read(letter('user:bob@aihub'), 'm-1')), [['other', 'bob', '补一条测试。']]);
  assert.deepEqual(shown(read(`还没轮到你\n${letter(`session:${review}`, 'step')}`, 'm-1')), [['other', '审查 · 还没轮到这一步', '补一条测试。']]);
});

test('a letter that says who stands behind it is named by its session, a teammate\'s by its owner too', () => {
  const who = (from: string, source: string, sender: LetterSender) => shown(read(letterText({ id: 'm-1', from, source, sender }, '看下'), 'm-1'))[0]!.slice(1);
  const other = 'agent:2faf1898-ea66-41bb-8a09-6fa48381bdee@aihub';
  assert.deepEqual(who(other, 'agent', { own: false, owner: '王五', name: '排查 401', host: 'lib2' }), ['王五的会话「排查 401」', '看下']);
  assert.deepEqual(who(other, 'agent', { own: false, owner: '王五' }), ['王五的会话', '看下']);
  assert.deepEqual(who(other, 'agent', { own: true, owner: '我', name: '排查 401' }), ['会话「排查 401」', '看下']);
  assert.deepEqual(who('butler:wi_9@aihub', 'butler', { own: false, owner: '王五' }), ['王五的启动智能体', '看下']);
});

test('what the owner types, and a formal answer to a step, are the owner\'s', () => {
  for (const text of ['审查还要多久？', '跑一遍。', events({ kind: 'step.stalled' })]) assert.deepEqual(read(text, 'r-1'), [{ from: 'you', who: '你', line: text }]);
});

test('words the owner types that open like the host\'s own stay the owner\'s, whole', () => {
  const updated = '手册已更新：以下面这份为准，前文里的旧手册作废。';
  for (const text of ['手册已更新：你重新读一遍', updated, `${updated}\n\n记得先读第二节`, `${updated}\n\n${handbook.split('\n\n## 地址簿')[0]}`,
    '---\nname: butler-ticket\n---\n这个开头要不要改？', `这张表对吗？\n\n${book}`, book, '交接说明，来自上一代票管家。\n\n没写完，你接着看', '[local message id=handover:一 from=session:一 source=system]\n没写完',
    '还没轮到你\n先等审查', '正式轮次 5，当前步骤 build。', 'wi_7x · build@5\n看这一轮', `# 正式答复 wi_7x — m-9\n跑一遍`,
    `${letterText({ id: 'm-1', from: `session:${review}`, source: 'step' }, '补一条测试。')}`, '[local message id=r-1 from=owner]']) {
    assert.deepEqual(read(text, 'r-1'), [{ from: 'you', who: '你', line: text }], text);
  }
});

test('the run names the members of a letter whose address book the page has not read', () => {
  const letter = (from: string, source: string) => readTicketInput({ text: letterText({ id: 'm-1', from, source }, '在吗'), requestId: 'm-1' },
    { ...words, members: new Map([[review, 'review'], [butler, 'butler']]) }, membersIn([]))[0]!.who;
  assert.equal(letter(`session:${review}`, 'step'), '审查');
  assert.equal(letter(`session:${butler}`, 'agent'), '启动智能体');
  assert.equal(letter('session:2faf1898-ea66-41bb-8a09-6fa48381bdee', 'step'), '其他步骤');
});

test('every reason the host ends a step with reads in Chinese', () => {
  const written = (file: string, ...patterns: RegExp[]) => {
    const source = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
    return patterns.flatMap(pattern => { const found = [...source.matchAll(pattern)].map(match => match[1]!); assert.ok(found.length, `${file} ${pattern}`); return found; });
  };
  const endCauses = written('packages/session/src/service/turns.ts', /const endCause = ([^;\n]+);/g)
    .flatMap(expr => [...expr.matchAll(/'([^']+)'/g)].map(match => match[1]!));
  assert.ok(endCauses.length >= 2);
  const causes = new Set([
    ...written('packages/session/src/supervise/contract.ts', /const Cause\w+ = '([^']+)'/g),
    ...written('packages/session/src/exit-cause.ts', /const Fail\w+ = '([^']+)'/g, /'(exit_\w+)'/g),
    ...endCauses,
    ...written('packages/session/src/service/turns.ts', /\? '(aborted)'/g, /exitCause \?\? '([^']+)'/g),
    ...written('packages/workflow/src/engine/start.ts', /cause: '([^']+)'/g, /startupExit \?\? '([^']+)'/g),
    ...written('packages/workflow/src/engine/guard.ts', /cause: '([^']+)'/g),
    ...written('packages/workflow/src/engine/script.ts', /cause: '([^']+)'/g, /stopJob\(job, '([^']+)'\)/g),
    ...written('packages/workflow/src/engine/script-run.ts', /cause: '([^']+)'/g),
    ...written('packages/execution/src/station/ticket-mail.ts', /\.ended\([^']*'([^']+)'\)/g),
    ...written('packages/execution/src/station/step-events.ts', /cause \?\? '([^']+)'/g),
    'step.overtime', 'step.stalled', 'exit_0',
  ]);
  assert.ok(causes.size >= 18);
  for (const cause of causes) {
    const [{ line }] = read(events({ kind: 'step.ended', data: { step: 'review', cause } })) as [TicketInput];
    assert.match(line, /^审查未交接就停了：[^A-Za-z_]+。$/, `${cause}: ${line}`);
  }
  assert.equal(read(events({ kind: 'member.failed', data: { step: 'review', reason: 'No model' } }))[0]!.line, '审查尚未轮到就停了：No model。');
});

test('a butler\'s first input parts from the handbook and the handover ahead of it', () => {
  const handover = handoverText({ from: butler, note: '第一行\n\n第二行' });
  const event = events({ kind: 'run.opened', data: { step: '', round: 0 } });
  assert.deepEqual(shown(read(`${handbook}\n\n${event}`)), [['system', '系统 · 启动智能体手册', '手册和通讯录'], ['system', '系统 · 执行', '已开始执行，从第一步开始。']]);
  const typed = read(`手册已更新：以下面这份为准，前文里的旧手册作废。\n\n${handbook}\n\n${handover}\n\n审查还要多久？`, 'r-1');
  assert.deepEqual(shown(typed), [['system', '系统 · 启动智能体手册', '手册更新了，前面的旧手册作废'], ['system', '交接说明 · 来自上一代启动智能体', '第一行\n\n第二行'], ['you', '你', '审查还要多久？']]);
  assert.equal(typed[0]!.raw, `手册已更新：以下面这份为准，前文里的旧手册作废。\n\n${handbook}`);
  assert.equal(typed[1]!.raw, handover);
  assert.deepEqual(shown(read(`${handbook}\n\n${letterText({ id: 'm-1', from: `session:${review}`, source: 'step' }, '在吗')}`, 'm-1')).at(-1), ['other', '审查', '在吗']);
  assert.deepEqual(shown(read(handbook)), [['system', '系统 · 启动智能体手册', '手册和通讯录']]);
});

test('a system text of no known shape shows its first line', () => {
  assert.deepEqual(read('记一下。'), [{ from: 'system', who: '系统 · 输入', line: '记一下。' }]);
  assert.deepEqual(read('\n{"hub":"red"\n乱码'), [{ from: 'system', who: '系统 · 输入', line: '{"hub":"red"', raw: '\n{"hub":"red"\n乱码', more: '查看原文' }]);
  assert.deepEqual(shown(read('')), [['system', '系统 · 输入', '']]);
});

test('a standalone runner note keeps its whole text across lines and paragraphs', () => {
  for (const label of ['启动智能体附言', '管家附言', '执行者附言']) {
    assert.deepEqual(read(`${label}：第一行\n第二行`),
      [{ from: 'system', who: '系统 · 启动智能体附言', line: '第一行\n第二行' }], label);
    assert.deepEqual(read(`${label}：wi_7x · build@5\n第二行`),
      [{ from: 'system', who: '系统 · 启动智能体附言', line: 'wi_7x · build@5\n第二行' }], label);
    assert.equal(turnGiven(`${label}：wi_7x · build@5\n第二行`), undefined, label);
  }
  assert.deepEqual(read('启动智能体附言：只看这一句'),
    [{ from: 'system', who: '系统 · 启动智能体附言', line: '只看这一句' }]);
  assert.deepEqual(read('启动智能体附言：第一段\n\n第二段'),
    [{ from: 'system', who: '系统 · 启动智能体附言', line: '第一段\n\n第二段' }]);
  assert.deepEqual(read('未识别的系统提示第一行\n第二行'),
    [{ from: 'system', who: '系统 · 输入', line: '未识别的系统提示第一行', raw: '未识别的系统提示第一行\n第二行', more: '查看原文' }]);
});

test('a letter the liaison got or gave shows what its writer wrote, and the note, not what the host put around it', () => {
  const from = { mine: false, person: '张三', agent: 'session' as const, name: '接口：联调' }, sender = { own: false, owner: '张三', name: '接口：联调' };
  const given = { hub: 'red', signal: 'msg_2', letters: [{ from, text: '登录 502\n\n> 日志在这' }, { from, text: '附言：还没好\n原文 · 见下' }] };
  const row = (id: string, text: string) => shown(read(letterText({ id, from: 'agent:2faf1898-ea66-41bb-8a09-6fa48381bdee@aihub', source: 'system', sender }, text), id))[0];
  assert.deepEqual(row(cameId('red', 'msg_2'), cameText(given, ['demo'], ['/state/liaison/red__demo.md'])),
    ['other', '张三的会话「接口：联调」', '登录 502\n\n> 日志在这\n\n附言：还没好\n原文 · 见下']);
  assert.deepEqual(row(passedId('red', '1'), passedText({ ...given, letters: given.letters.slice(0, 1) }, '你管登录\n> 他说过一次')),
    ['other', '张三的会话「接口：联调」', '登录 502\n\n> 日志在这\n\n附言：你管登录\n> 他说过一次']);
});

test('the host\'s word of how a run or a ticket ended leads to it, a session\'s answer does not', () => {
  const about = (id: string, source = 'system') => readTicketInput({ text: letterText({ id, from: `session:${butler}`, source }, '做完了。'), requestId: id }, words, members)[0]!.about;
  assert.deepEqual(['result:run_7', 'stopped:run_7:12', 'result:wi_ab:9', 'start:wi_ab:2026-12-30T01:02:03Z'].map(id => about(id)),
    [{ wi: 'run_7', run: true }, { wi: 'run_7', run: true }, { wi: 'wi_ab', run: true }, { wi: 'wi_ab', run: false }]);
  assert.deepEqual([about('result:run_7', 'agent'), about('result:0faf1898-ea66-41bb-8a09-6fa48381bdee'), about('stopped:m-1')], [undefined, undefined, undefined]);
});

test('the agent of a workflow is named so where a ticket has its butler, and old address book roles still match', () => {
  const of = { ...words, run: true };
  for (const role of ['启动智能体', '票管家', '执行者']) {
    const own = book.replace('启动智能体', role);
    const parts = readTicketInput({ text: `工作流的提示词。\n\n${own}\n\n${events({ kind: 'run.resumed' })}` }, of, membersIn([own]));
    assert.deepEqual(shown(parts), [['system', '系统 · 启动智能体手册', '手册和通讯录'], ['system', '系统 · 继续', '已继续执行。']], role);
  }
});
