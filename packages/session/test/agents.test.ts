// carries: packages/session/src/agents.ts, skills/polyforge/verbs/agent-format.md
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentModel, AgentPicks } from '@polyforge/contract';
import { reviewVerdict } from '@polyforge/contract/host';
import { saveHandoverSettings } from '@polyforge/settings/host';
import { createAgents, sessions, type Adapter } from '../index.ts';
import { WORKTREES_DIR } from '../src/pi-extensions/subagents/worktree.ts';
import { saveAgent } from '../../../test/fixtures/agents.ts';

const idle: Adapter = { available: async () => true, start: async () => { throw new Error('no session starts here'); } };

function home(t: TestContext) {
  const state = mkdtempSync(join(tmpdir(), 'agents-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const drafts = () => sessions({ state, workspace: state, adapters: { pi: idle, claude: idle } }).agents;
  return { state, file: join(state, 'agents.json'), agents: createAgents(state), reopen: () => createAgents(state).read(), drafts,
    save: (agent: Parameters<typeof saveAgent>[1], id?: string) => saveAgent(input => drafts().change({ kind: 'user' }, input), agent, id) };
}
type Home = ReturnType<typeof home>;
const row = (rows: ReturnType<Home['agents']['read']>, id: string) => rows.find(agent => agent.id === id)!;
const unversioned = ({ version: _version, ...agent }: ReturnType<typeof row>) => agent;
const own = { name: '整理发布说明', note: '把改动写成大白话', prompt: '把上一版到现在的改动整理成发布说明。\n\n- 每条一句话。' };

test('a host starts with five built-in agents and the liaison, those that only look on 只看, and reading them writes nothing', t => {
  const { state, agents } = home(t);
  assert.deepEqual(agents.read().map(({ id, builtin, name, note, access, callable }) => [id, builtin, name, note, access, callable]), [
    ['coder', true, '写代码', '按要求改代码，在单独的工作副本里做', undefined, true],
    ['review', true, '代码审查', '只看不改，把问题列出来', 'look', true],
    ['plan-review', true, '审方案', '动工前对照最新代码挑漏洞', 'look', true],
    ['debug', true, '排查问题', '查清原因，不改代码', 'look', true],
    ['docs', true, '写文档', '按现有代码写说明', undefined, undefined],
    ['liaison', true, '联络员', '收下队友没写给哪个会话的信，转给对的会话', 'look', undefined],
  ]);
  for (const agent of agents.read()) {
    assert.ok(agent.prompt.length > 0);
    assert.deepEqual([agent.models, agent.public, agent.onDuty], agent.id === 'liaison' ? [undefined, true, true] : [undefined, undefined, undefined]);
  }
  assert.deepEqual(readdirSync(state), []);
});

test('the command in the prompt of 写代码 makes a copy of its own', async t => {
  const { state, agents } = home(t), workspace = join(state, 'my work'), repo = join(workspace, '.repo', 'app');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'one');
  const start = git(repo, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'a.txt'), 'two');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'two');
  writeFileSync(join(repo, 'a.txt'), 'the user is still writing');
  const [, command] = /`(git -C .* worktree add .*)`/.exec(row(agents.read(), 'coder').prompt)!;
  const run = (name: string) => new Promise<boolean>(done => execFile('sh', ['-c', Object.entries({ 仓库目录: repo, 工作空间: workspace, 仓库名: 'app', 短名: name, 起点提交号: start })
    .reduce((text, [word, value]) => text.replaceAll(`<${word}>`, value), command!)], error => done(!error)));

  assert.deepEqual(await Promise.all(['7-a', '7-b'].map(run)), [true, true]);
  for (const name of ['7-a', '7-b']) {
    const copy = join(workspace, WORKTREES_DIR, `app-${name}`);
    assert.deepEqual([git(copy, 'rev-parse', 'HEAD'), git(copy, 'branch', '--show-current')], [start, `coder/${name}`]);
  }
  assert.equal(await run('7-a'), false);
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'the user is still writing');
  assert.equal(git(repo, 'status', '--porcelain'), 'M a.txt');
});

test('the form in the prompt of 审方案 is one pf file review takes', t => {
  const [, form = ''] = /^最后一段回答只写结论.*\n\n([^]*?)\n\n不改代码、/m.exec(row(home(t).agents.read(), 'plan-review').prompt)!;
  assert.equal(reviewVerdict(form), null);
  assert.deepEqual(['通过', '改后通过', '退回'].map(word => reviewVerdict(form.replace(/<[^>]*选一个>/, word))), ['pass', 'revise', 'reject']);
  assert.match(form, /^审查方式：智能体$/m);
  assert.ok(!form.split('\n').some(line => /^#{1,2} /.test(line.trim())), 'a heading cuts the section of the review short');
});

test('an agent made, changed, copied and deleted is the same after a restart', async t => {
  const { agents, save, reopen } = home(t);
  const id = await save({ ...own, name: '  整理发布说明 ' });
  assert.deepEqual(unversioned(reopen().at(-1)!), { id, builtin: false, ...own });

  const text = { name: '发布说明', note: '', prompt: '只写用户看得到的变化。\n' }, picks = { models: [{ harness: 'claude', model: { id: 'opus' }, effort: 'high' }], access: 'guard' } satisfies AgentPicks;
  assert.equal(await save(text, id), id);
  for (const change of [{ public: false }, { picks }]) {
    agents.change({ action: 'change', id, change });
    assert.deepEqual(reopen(), agents.read());
  }
  const changed = { ...text, public: false, ...picks };
  assert.deepEqual(unversioned(row(reopen(), id)), { id, builtin: false, ...changed });

  const copy = await save(changed);
  assert.notEqual(copy, id);
  assert.deepEqual(unversioned(row(reopen(), copy)), { id: copy, builtin: false, ...changed });

  agents.change({ action: 'change', id, change: { picks: { access: 'ask' } } });
  assert.deepEqual(unversioned(row(reopen(), id)), { id, builtin: false, ...text, public: false, access: 'ask' });
  agents.change({ action: 'delete', id });
  assert.deepEqual(reopen().map(agent => agent.id), ['coder', 'review', 'plan-review', 'debug', 'docs', 'liaison', copy]);
  for (const input of [{ action: 'delete', id }, { action: 'change', id, change: { public: true } }]) {
    assert.throws(() => agents.change(input), { httpStatus: 404, detail: '这个智能体已经不在了。' });
  }
});

test('a built-in agent takes its four settings as one set, 公开 and its handover lines on their own, and nothing else', t => {
  const { agents, reopen } = home(t);
  agents.change({ action: 'change', id: 'review', change: { public: false } });
  assert.deepEqual([row(reopen(), 'review').public, row(reopen(), 'review').access], [false, 'look']);
  agents.change({ action: 'change', id: 'review', change: { picks: { models: [{ harness: 'pi' }] } } });
  const review = row(reopen(), 'review');
  assert.deepEqual([review.models, review.access, review.public, review.name], [[{ harness: 'pi' }], undefined, false, '代码审查']);
  agents.change({ action: 'change', id: 'review', change: { handover: { auto: false } } });
  assert.deepEqual(row(reopen(), 'review'), { ...review, handover: { auto: false } });
  agents.change({ action: 'change', id: 'review', change: { handover: {} } });
  agents.change({ action: 'change', id: 'debug', change: { picks: {} } });
  assert.equal(row(reopen(), 'debug').access, undefined);
  assert.throws(() => agents.change({ action: 'delete', id: 'review' }), { httpStatus: 400, detail: '内置的智能体不能删除。' });
  for (const change of [{ name: '审查' }, { note: '审查' }, { prompt: '审查' }]) {
    assert.throws(() => agents.change({ action: 'change', id: 'review', change }), { httpStatus: 400, detail: '智能体请求无效。' });
  }
  assert.deepEqual(row(reopen(), 'review'), review);
});

test('an agent keeps its own handover lines, each on its own', async t => {
  const { state, file, agents, drafts, reopen, save } = home(t), made = await save({ ...own, models: [{ harness: 'pi' }] });
  const set = (id: string, handover: object) => agents.change({ action: 'change', id, change: { handover } });
  for (const id of ['review', made]) {
    const before = row(reopen(), id);
    for (const handover of [{ auto: false }, { auto: true }, { messages: 3000 }, { megabytes: 0 }, { auto: false, messages: 100, megabytes: 100_000 }]) {
      set(id, handover);
      assert.deepEqual(row(reopen(), id), { ...before, handover });
    }
    for (const change of [{ picks: { models: [{ harness: 'claude' }], access: 'look' } }, { public: false }]) agents.change({ action: 'change', id, change });
    const { handover, models, public: shared } = row(reopen(), id);
    assert.deepEqual([handover, models, shared], [{ auto: false, messages: 100, megabytes: 100_000 }, [{ harness: 'claude' }], false]);
    set(id, { megabytes: 100_000 });
    assert.deepEqual(row(reopen(), id).handover, { megabytes: 100_000 });
  }
  await drafts().change({ kind: 'user' }, { action: 'draft', id: 'review' });
  await drafts().change({ kind: 'user' }, { action: 'draft-save', id: 'review' });
  assert.deepEqual(row(reopen(), 'review').handover, { megabytes: 100_000 });
  await save({ ...own, name: '改名', models: [{ harness: 'claude' }] }, made);
  assert.deepEqual([row(reopen(), made).name, row(reopen(), made).handover], ['改名', { megabytes: 100_000 }]);

  const kept = readFileSync(file, 'utf8'), range = (max: number, min: number) => `请输入 ${min} 到 ${max} 之间的整数，填 0 就不看这一条。`;
  for (const [handover, detail] of [
    [{ messages: 99 }, `消息条数（handover.messages）不对。${range(100_000, 100)}`], [{ messages: 100_001 }, `消息条数（handover.messages）不对。${range(100_000, 100)}`],
    [{ messages: '3000' }, `消息条数（handover.messages）不对。${range(100_000, 100)}`], [{ megabytes: 9 }, `文件大小（handover.megabytes）不对。${range(100_000, 10)}`],
    [{ auto: true, megabytes: 10.5 }, `文件大小（handover.megabytes）不对。${range(100_000, 10)}`], [{ auto: 'yes' }, '会话自动交接（handover.auto）只能写 true 或 false。'],
    ['3000', '交接条件要写成 {"auto": false, "messages": 3000, "megabytes": 0}，三项都可以不写。'],
  ] as const) {
    assert.throws(() => set('review', handover as object), { httpStatus: 400, detail });
    assert.throws(() => drafts().place({ prompt: '写', agent: JSON.stringify({ name: '写', handover }) }), { httpStatus: 400, detail });
  }
  assert.equal(readFileSync(file, 'utf8'), kept);

  for (const id of ['review', made]) {
    set(id, {});
    assert.ok(!Object.hasOwn(row(reopen(), id), 'handover'));
  }
  assert.ok(!readFileSync(file, 'utf8').includes('"handover"'));

  assert.deepEqual(drafts().read().handover, { auto: true, messages: 1800, megabytes: 300 });
  saveHandoverSettings(state, { messages: 0 });
  assert.deepEqual(drafts().read().handover, { auto: true, messages: 0, megabytes: 300 });
});

test('an agent is on the list of the sessions as its switch says', async t => {
  const { state, file, agents, drafts, reopen, save } = home(t), user = { kind: 'user' } as const;
  const listed = () => reopen().filter(({ callable }) => callable).map(({ id }) => id), set = (id: string, callable: unknown) => agents.change({ action: 'change', id, change: { callable } });
  assert.deepEqual(listed(), ['coder', 'review', 'plan-review', 'debug']);
  assert.deepEqual(readdirSync(state), []);

  const made = await save(own);
  assert.ok(!listed().includes(made));
  set('review', false);
  set('docs', true);
  set(made, true);
  assert.deepEqual(listed(), ['coder', 'plan-review', 'debug', 'docs', made]);
  set('review', true);
  assert.ok(listed().includes('review'));

  await save({ ...own, name: '改名' }, made);
  for (const change of [{ picks: { models: [{ harness: 'pi' }], access: 'look' } }, { public: false }, { handover: { auto: false } }]) {
    for (const id of ['review', made]) agents.change({ action: 'change', id, change });
  }
  assert.deepEqual(unversioned(row(reopen(), made)), { id: made, builtin: false, ...own, name: '改名', models: [{ harness: 'pi' }], access: 'look', public: false, handover: { auto: false }, callable: true });
  assert.ok(listed().includes('review'));
  set(made, false);
  assert.ok(!Object.hasOwn(row(reopen(), made), 'callable'));

  const { id: written } = drafts().place({ prompt: '写', agent: '{"name": "写", "callable": true}' });
  assert.ok(!listed().includes(written));
  await drafts().change(user, { action: 'draft-save', id: written });
  assert.ok(listed().includes(written));
  await drafts().change(user, { action: 'draft', id: 'coder' });
  await drafts().change(user, { action: 'draft-save', id: 'coder' });
  assert.ok(listed().includes('coder'));

  const kept = readFileSync(file, 'utf8'), wrong = { httpStatus: 400, detail: '「会话可以自己派它」（callable）只能写 true 或 false。' };
  for (const value of ['yes', null, 1]) {
    for (const id of ['review', made]) assert.throws(() => set(id, value), wrong);
    assert.throws(() => drafts().place({ prompt: '写', agent: JSON.stringify({ name: '写', callable: value }) }), wrong);
  }
  assert.equal(readFileSync(file, 'utf8'), kept);
});

test('an agent past its limits, or with settings that do not go together, is refused and nothing is written', async t => {
  const { state, file, agents, drafts, save } = home(t), { place } = drafts(), kept = readFileSync(file, 'utf8');
  const name = '名字须为一行文字，1 到 60 个字。', note = '说明须为一行文字，最多 120 个字。', prompt = '提示词须有 1 到 20000 个字。';
  const picks = 'models 写得不对。';
  for (const [change, detail] of [
    [{ name: '' }, name], [{ name: ' ' }, name], [{ name: '字'.repeat(61) }, name], [{ name: '一行\n两行' }, name], [{ name: undefined }, name],
    [{ note: '字'.repeat(121) }, note], [{ note: '一行\n两行' }, note],
    [{ prompt: '' }, prompt], [{ prompt: ' \n' }, prompt], [{ prompt: '字'.repeat(20_001) }, prompt],
    ...[{ harness: 'antigravity', effort: 'high' }, { model: { id: 'opus' } }, { effort: 'high' }, { harness: 'pi', model: { id: 'opus' } }, { harness: 'claude', effort: 'minimal' },
      { harness: 'codex', model: { provider: 'openai', id: 'gpt' } }].map(model => [{ models: [model] }, picks] as const),
    [{ access: 'custom' }, '没有这个权限档：custom。'],
    [{ public: 'yes' }, '公开状态无效。'], [{ onDuty: 'yes' }, '长期值守（onDuty）只能写 true 或 false。'],
  ] as const) {
    const { prompt, ...settings } = { ...own, ...change };
    assert.throws(() => place({ prompt, agent: JSON.stringify(settings) }), { httpStatus: 400, detail }, JSON.stringify(change).slice(0, 80));
  }
  for (const wrong of [{ models: [{ harness: 'antigravity', effort: 'high' }] }, { models: [{ effort: 'high' }] }, { models: [{ harness: 'pi', model: { id: 'opus' } }] }, { access: 'custom' }]) {
    assert.throws(() => agents.change({ action: 'change', id: 'review', change: { picks: wrong } }), { httpStatus: 400, detail: '智能体的设置无效。' });
  }
  for (const input of [{}, { action: 'save' }, { action: 'create', agent: own }, { action: 'change', id: 'review' }, { action: 'change', id: 'review', change: {} },
    { action: 'change', id: 'review', change: { public: true, picks: {} } }]) {
    assert.throws(() => agents.change(input), { httpStatus: 400, detail: '智能体请求无效。' }, JSON.stringify(input));
  }
  assert.deepEqual([readFileSync(file, 'utf8'), existsSync(join(state, 'agent-drafts'))], [kept, false]);
  await save({ name: '字'.repeat(60), note: '字'.repeat(120), prompt: '𠮷'.repeat(20_000) });
});

test('an agent keeps its opening message, the default one and those of its projects, one by one', async t => {
  const { state, file, agents, drafts, reopen, save } = home(t), id = await save(own);
  const { change, place } = drafts(), user = { kind: 'user' } as const;
  const edit = async (...changes: object[]) => {
    await change(user, { action: 'draft', id });
    for (const value of changes) await change(user, { action: 'draft-change', id, change: value });
    await change(user, { action: 'draft-save', id });
    return row(reopen(), id);
  };
  const opening = '整理这一版的改动。\n先看升级说明。\n';
  const said = await edit({ opening }, { openings: { 'gmi/网关': '看限流。' } }, { openings: { 'default/网关': '看文档。' } });
  assert.deepEqual([said.opening, said.openings], [opening, { 'gmi/网关': '看限流。', 'default/网关': '看文档。' }]);
  for (const setting of [{ picks: { models: [{ harness: 'pi' }] } }, { public: false }]) agents.change({ action: 'change', id, change: setting });
  assert.deepEqual(row(reopen(), id), { ...said, models: [{ harness: 'pi' }], public: false });

  const less = await edit({ opening: ' \n' }, { openings: { 'gmi/网关': '' } });
  assert.deepEqual([Object.hasOwn(less, 'opening'), less.openings], [false, { 'default/网关': '看文档。' }]);
  await edit({ openings: { 'default/网关': ' ' } });
  assert.ok(!JSON.stringify(JSON.parse(readFileSync(file, 'utf8')).own).includes('opening'));

  const wrong = { httpStatus: 400, detail: '开场消息最多 2000 个字。' }, long = '字'.repeat(2001);
  await change(user, { action: 'draft', id });
  for (const value of [{ opening: long }, { openings: { 'gmi/网关': long } }]) {
    await assert.rejects(change(user, { action: 'draft-change', id, change: value }), wrong);
    assert.throws(() => place({ prompt: '写', agent: JSON.stringify({ name: '写', ...value }) }), wrong);
  }
  assert.throws(() => place({ prompt: '写', agent: '{"name": "写", "openings": "看"}' }), { httpStatus: 400, detail: '各个项目的开场消息要写成 {"AIHub/项目名": 文字}。' });
  const { id: placed } = place({ prompt: '写', agent: JSON.stringify({ name: '写', opening: '字'.repeat(2000), openings: { 'gmi/网关': '看限流。', 'gmi/ieops': ' ' } }) });
  const written = drafts().read().drafts.find(draft => draft.id === placed)!;
  assert.deepEqual([written.opening!.length, written.openings], [2000, { 'gmi/网关': '看限流。' }]);
  assert.ok(!readFileSync(join(state, 'agent-drafts', placed, 'agent.json'), 'utf8').includes('ieops'));
});

test('a session of an agent keeps its project, on another harness too; one opened without has none', async t => {
  const { state } = home(t), user = { kind: 'user' } as const;
  const service = sessions({ state, workspace: state, adapters: { pi: idle, claude: idle } });
  const { prompt } = row(service.agents.read().agents, 'review'), project = 'gmi/网关';
  const made = await service.ensure(user, { agent: 'review', cwd: state, project });
  assert.deepEqual('agent' in made && made.agent, { id: 'review', name: '代码审查', project });
  const moved = await service.ensure(user, { harness: 'claude', cwd: state, replaces: made.sessionId });
  const plain = await service.ensure(user, { agent: 'review', cwd: state });
  const saved = (id: string) => JSON.parse(readFileSync(join(state, 'sessions', id, 'meta.json'), 'utf8')).agent;
  for (const { sessionId } of [made, moved]) {
    assert.deepEqual(saved(sessionId), { id: 'review', name: '代码审查', project,
      prompt: `${prompt}\n\n这次做的项目：网关（AIHub：gmi）。用户没说别的，就按它来；pf 命令要写项目时用它。` });
    assert.equal(service.rows(user).sessions.find(session => session.id === sessionId)!.agent!.project, project);
  }
  assert.deepEqual(saved(plain.sessionId), { id: 'review', name: '代码审查', prompt });
  assert.deepEqual(service.rows(user).sessions.find(session => session.id === plain.sessionId)!.agent, { id: 'review', name: '代码审查' });
});

test('a file that does not read is reported and kept as it is', t => {
  const { file, agents } = home(t);
  for (const text of ['{"own": [', '[]', '{"builtin": {}}']) {
    writeFileSync(file, text);
    const failure = { httpStatus: 500, detail: `智能体的文件读不出来，没有改动它：${file}` };
    assert.throws(() => agents.read(), failure);
    assert.throws(() => agents.put({ id: 'a1', ...own }), failure);
    assert.throws(() => agents.change({ action: 'change', id: 'review', change: { public: true } }), failure);
    assert.equal(readFileSync(file, 'utf8'), text);
  }
});

test('the examples of the authoring skill save as they are', async t => {
  const { drafts, reopen } = home(t), { place, change } = drafts();
  const skill = readFileSync(new URL('../../../skills/agent-authoring/SKILL.md', import.meta.url), 'utf8');
  const examples = skill.split(/^## 例子/m).slice(1).map(text =>
    [/^```json\n(.*?)^```$/ms, /^```markdown\n(.*?)^```$/ms].map(block => block.exec(text)![1]!) as [string, string]);
  for (const [agent, prompt] of examples) {
    await change({ kind: 'user' }, { action: 'draft-save', id: place({ agent, prompt }).id });
    const { id: _id, ...saved } = unversioned(reopen().at(-1)!);
    assert.deepEqual(saved, { ...JSON.parse(agent), prompt, builtin: false });
  }
  assert.deepEqual(reopen().filter(agent => !agent.builtin).map(({ name }) => name), ['开发', '代审']);
});

test('the settings examples of the agent format article save as they are', async t => {
  const { drafts, reopen } = home(t), { place, change } = drafts();
  const format = readFileSync(new URL('../../../skills/polyforge/verbs/agent-format.md', import.meta.url), 'utf8');
  const examples = [...format.matchAll(/^```json\n([\s\S]*?)^```$/gm)].map(match => JSON.parse(match[1]!) as Record<string, unknown>);
  assert.ok(examples.length >= 2);
  for (const example of examples) {
    const agent = JSON.stringify('name' in example ? example : { name: '写', ...example });
    await change({ kind: 'user' }, { action: 'draft-save', id: place({ agent, prompt: '写' }).id });
  }
  assert.equal(reopen().filter(agent => !agent.builtin).length, examples.length);
});

test('an agent keeps its models in order', async t => {
  const { file, agents, drafts, save, reopen } = home(t);
  const models: AgentModel[] = [{ harness: 'codex', model: { id: 'big' }, effort: 'ultra' }, { harness: 'claude' }, { harness: 'codex', effort: 'persistent' }, { harness: 'antigravity', model: { id: 'gemini-4-neon-low' } }];
  const id = await save({ ...own, models, access: 'look' });
  assert.deepEqual([row(reopen(), id).models, row(reopen(), id).access], [models, 'look']);
  const turned = models.toReversed();
  for (const agent of [id, 'review']) {
    agents.change({ action: 'change', id: agent, change: { picks: { models: turned } } });
    assert.deepEqual([row(reopen(), agent).models, row(reopen(), agent).access], [turned, undefined]);
  }
  const kept = readFileSync(file, 'utf8'), { place } = drafts();
  for (const [wrong, detail] of [[[models[0], { ...models[0], effort: 'high' }], '同一个模型写了两次。'], [[{ harness: 'claude' }, { harness: 'claude', effort: 'high' }], '同一个模型写了两次。'],
    [[{ harness: 'claude', effort: 'ultra' }], '智能体的设置无效。'], [[{ model: { id: 'big' } }], '智能体的设置无效。'], ['codex', '智能体的设置无效。']] as const) {
    assert.throws(() => agents.change({ action: 'change', id, change: { picks: { models: wrong } } }), { httpStatus: 400, detail });
    assert.throws(() => place({ prompt: own.prompt, agent: JSON.stringify({ name: '甲', models: wrong }) }), { httpStatus: 400, detail: 'models 写得不对。' });
  }
  assert.equal(readFileSync(file, 'utf8'), kept);
  agents.change({ action: 'change', id, change: { picks: { models: [] } } });
  assert.equal(Object.hasOwn(row(reopen(), id), 'models'), false);
});

test('two providers may each have a model of the same name', async t => {
  const { save, reopen } = home(t), models: AgentModel[] = ['a', 'b'].map(provider => ({ harness: 'pi', model: { provider, id: 'glm' } }));
  const id = await save({ ...own, models });
  assert.deepEqual(row(reopen(), id).models, models);
});

test('an older agents file reads as one model each and is written anew by the next save', t => {
  const { file, agents, reopen } = home(t);
  const old = { builtin: { review: { picks: { harness: 'pi', effort: 'high', access: 'look' } } }, own: [{ id: 'a', ...own, picks: { harness: 'codex', model: { id: 'big' }, effort: 'high' } }, { id: 'b', ...own, picks: {} }, { id: 'c', ...own, picks: { harness: 'claude' } }] };
  writeFileSync(file, JSON.stringify(old));
  assert.deepEqual(row(agents.read(), 'review').models, [{ harness: 'pi', effort: 'high' }]);
  assert.deepEqual(row(agents.read(), 'a').models, [{ harness: 'codex', model: { id: 'big' }, effort: 'high' }]);
  assert.equal(row(agents.read(), 'b').models, undefined);
  assert.deepEqual(row(agents.read(), 'c').models, [{ harness: 'claude' }]);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), old, 'reading writes nothing');
  agents.change({ action: 'change', id: 'b', change: { public: true } });
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(saved.builtin.review.picks, { models: [{ harness: 'pi', effort: 'high' }], access: 'look' });
  assert.deepEqual(saved.own[0].picks, { models: [{ harness: 'codex', model: { id: 'big' }, effort: 'high' }] });
  assert.deepEqual([saved.own[1].picks, saved.own[2].picks], [{}, { models: [{ harness: 'claude' }] }]);
  assert.deepEqual(row(reopen(), 'a').models, [{ harness: 'codex', model: { id: 'big' }, effort: 'high' }]);
});
