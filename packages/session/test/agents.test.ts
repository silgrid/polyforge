// carries: packages/session/src/agents.ts
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAgents, sessions, type Adapter } from '../index.ts';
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
const own = { name: '整理发布说明', note: '把改动写成大白话', prompt: '把上一版到现在的改动整理成发布说明。\n\n- 每条一句话。' };

test('a host starts with three built-in agents, the first two on 只看, and writes nothing until one is changed', t => {
  const { state, agents } = home(t);
  assert.deepEqual(agents.read().map(({ id, builtin, name, note, access }) => [id, builtin, name, note, access]), [
    ['review', true, '代码审查', '只看不改，把问题列出来', 'look'],
    ['debug', true, '排查问题', '查清原因，不改代码', 'look'],
    ['docs', true, '写文档', '按现有代码写说明', undefined],
  ]);
  for (const agent of agents.read()) {
    assert.ok(agent.prompt.length > 0);
    assert.deepEqual([agent.harness, agent.model, agent.effort, agent.public], [undefined, undefined, undefined, undefined]);
  }
  assert.deepEqual(readdirSync(state), []);
});

test('an agent made, changed, copied and deleted is the same after a restart', async t => {
  const { agents, save, reopen } = home(t);
  const id = await save({ ...own, name: '  整理发布说明 ' });
  assert.deepEqual(reopen().at(-1), { id, builtin: false, ...own });

  const text = { name: '发布说明', note: '', prompt: '只写用户看得到的变化。\n' }, picks = { harness: 'claude', model: { id: 'opus' }, effort: 'high', access: 'guard' } as const;
  assert.equal(await save(text, id), id);
  for (const change of [{ public: false }, { picks }]) {
    agents.change({ action: 'change', id, change });
    assert.deepEqual(reopen(), agents.read());
  }
  const changed = { ...text, public: false, ...picks };
  assert.deepEqual(row(reopen(), id), { id, builtin: false, ...changed });

  const copy = await save(changed);
  assert.notEqual(copy, id);
  assert.deepEqual(row(reopen(), copy), { id: copy, builtin: false, ...changed });

  agents.change({ action: 'change', id, change: { picks: { access: 'ask' } } });
  assert.deepEqual(row(reopen(), id), { id, builtin: false, ...text, public: false, access: 'ask' });
  agents.change({ action: 'delete', id });
  assert.deepEqual(reopen().map(agent => agent.id), ['review', 'debug', 'docs', copy]);
  for (const input of [{ action: 'delete', id }, { action: 'change', id, change: { public: true } }]) {
    assert.throws(() => agents.change(input), { httpStatus: 404, detail: '这个智能体已经不在了。' });
  }
});

test('a built-in agent takes its four settings as one set and 公开 on its own, and nothing else', t => {
  const { agents, reopen } = home(t);
  agents.change({ action: 'change', id: 'review', change: { public: false } });
  assert.deepEqual([row(reopen(), 'review').public, row(reopen(), 'review').access], [false, 'look']);
  agents.change({ action: 'change', id: 'review', change: { picks: { harness: 'pi' } } });
  const review = row(reopen(), 'review');
  assert.deepEqual([review.harness, review.access, review.public, review.name], ['pi', undefined, false, '代码审查']);
  agents.change({ action: 'change', id: 'debug', change: { picks: {} } });
  assert.equal(row(reopen(), 'debug').access, undefined);
  assert.throws(() => agents.change({ action: 'delete', id: 'review' }), { httpStatus: 400, detail: '内置的智能体不能删除。' });
  for (const change of [{ name: '审查' }, { note: '审查' }, { prompt: '审查' }]) {
    assert.throws(() => agents.change({ action: 'change', id: 'review', change }), { httpStatus: 400, detail: '智能体请求无效。' });
  }
  assert.deepEqual(row(reopen(), 'review'), review);
});

test('an agent past its limits, or with settings that do not go together, is refused and nothing is written', async t => {
  const { state, file, agents, drafts, save } = home(t), { place } = drafts();
  const name = '名字须为一行文字，1 到 60 个字。', note = '说明须为一行文字，最多 120 个字。', prompt = '提示词须有 1 到 20000 个字。';
  const picks = 'harness、model 或 effort 写得不对。';
  for (const [change, detail] of [
    [{ name: '' }, name], [{ name: ' ' }, name], [{ name: '字'.repeat(61) }, name], [{ name: '一行\n两行' }, name], [{ name: undefined }, name],
    [{ note: '字'.repeat(121) }, note], [{ note: '一行\n两行' }, note],
    [{ prompt: '' }, prompt], [{ prompt: ' \n' }, prompt], [{ prompt: '字'.repeat(20_001) }, prompt],
    [{ harness: 'antigravity', effort: 'high' }, picks], [{ model: { id: 'opus' } }, picks], [{ effort: 'high' }, picks],
    [{ harness: 'pi', model: { id: 'opus' } }, picks], [{ harness: 'claude', effort: 'minimal' }, picks], [{ harness: 'codex', model: { provider: 'openai', id: 'gpt' } }, picks], [{ access: 'custom' }, '没有这个权限档：custom。'],
    [{ public: 'yes' }, '公开状态无效。'],
  ] as const) {
    const { prompt, ...settings } = { ...own, ...change };
    assert.throws(() => place({ prompt, agent: JSON.stringify(settings) }), { httpStatus: 400, detail }, JSON.stringify(change).slice(0, 80));
  }
  for (const wrong of [{ harness: 'antigravity', effort: 'high' }, { effort: 'high' }, { harness: 'pi', model: { id: 'opus' } }, { access: 'custom' }]) {
    assert.throws(() => agents.change({ action: 'change', id: 'review', change: { picks: wrong } }), { httpStatus: 400, detail: '智能体的设置无效。' });
  }
  for (const input of [{}, { action: 'save' }, { action: 'create', agent: own }, { action: 'change', id: 'review' }, { action: 'change', id: 'review', change: {} },
    { action: 'change', id: 'review', change: { public: true, picks: {} } }]) {
    assert.throws(() => agents.change(input), { httpStatus: 400, detail: '智能体请求无效。' }, JSON.stringify(input));
  }
  assert.deepEqual([existsSync(file), existsSync(join(state, 'agent-drafts'))], [false, false]);
  await save({ name: '字'.repeat(60), note: '字'.repeat(120), prompt: '𠮷'.repeat(20_000) });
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
    const { id: _id, ...saved } = reopen().at(-1)!;
    assert.deepEqual(saved, { ...JSON.parse(agent), prompt, builtin: false });
  }
  assert.deepEqual(reopen().slice(3).map(({ name }) => name), ['开发', '代审']);
});
