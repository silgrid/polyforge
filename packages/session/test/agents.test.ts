// carries: packages/session/src/agents.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAgents } from '../index.ts';

function home(t: TestContext) {
  const state = mkdtempSync(join(tmpdir(), 'agents-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  return { state, file: join(state, 'agents.json'), agents: createAgents(state), reopen: () => createAgents(state).read() };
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

test('an agent made, changed, copied and deleted is the same after a restart', t => {
  const { agents, reopen } = home(t);
  const made = agents.change({ action: 'create', agent: { ...own, name: '  整理发布说明 ' } });
  const id = made.saved!;
  assert.deepEqual(row(made.agents, id), { id, builtin: false, ...own });
  assert.equal(made.agents.at(-1)!.id, id);
  assert.deepEqual(reopen(), made.agents);

  for (const change of [{ name: '发布说明' }, { note: '' }, { prompt: '只写用户看得到的变化。\n' }, { public: false },
    { picks: { harness: 'claude', model: { id: 'opus' }, effort: 'high', access: 'guard' } }]) {
    const { agents: rows, saved } = agents.change({ action: 'change', id, change });
    assert.equal(saved, undefined);
    assert.deepEqual(reopen(), rows);
  }
  const changed = { name: '发布说明', note: '', prompt: '只写用户看得到的变化。\n', public: false,
    harness: 'claude', model: { id: 'opus' }, effort: 'high', access: 'guard' };
  assert.deepEqual(row(reopen(), id), { id, builtin: false, ...changed });

  const copy = agents.change({ action: 'create', agent: changed });
  assert.notEqual(copy.saved, id);
  assert.deepEqual(row(reopen(), copy.saved!), { id: copy.saved, builtin: false, ...changed });

  agents.change({ action: 'change', id, change: { picks: { access: 'ask' } } });
  assert.deepEqual(row(reopen(), id), { id, builtin: false, name: '发布说明', note: '', prompt: '只写用户看得到的变化。\n', public: false, access: 'ask' });
  assert.deepEqual(agents.change({ action: 'delete', id }).agents.map(agent => agent.id), ['review', 'debug', 'docs', copy.saved]);
  assert.equal(row(reopen(), id), undefined);
  for (const input of [{ action: 'delete', id }, { action: 'change', id, change: { name: '再改' } }]) {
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
  for (const input of [{ action: 'delete', id: 'review' },
    ...[{ name: '审查' }, { note: '审查' }, { prompt: '审查' }].map(change => ({ action: 'change', id: 'review', change }))]) {
    assert.throws(() => agents.change(input), { httpStatus: 400, detail: '内置的智能体只能改四项设置和公开。' });
  }
  assert.deepEqual(row(reopen(), 'review'), review);
});

test('an agent past its limits, or with settings that do not go together, is refused and nothing is written', t => {
  const { state, agents } = home(t);
  const name = '名字须为一行文字，1 到 60 个字。', note = '说明须为一行文字，最多 120 个字。', prompt = '提示词须有 1 到 20000 个字。';
  const picks = '智能体的设置无效。';
  for (const [change, detail] of [
    [{ name: '' }, name], [{ name: ' ' }, name], [{ name: '字'.repeat(61) }, name], [{ name: '一行\n两行' }, name], [{ name: undefined }, name],
    [{ note: '字'.repeat(121) }, note], [{ note: '一行\n两行' }, note],
    [{ prompt: '' }, prompt], [{ prompt: ' \n' }, prompt], [{ prompt: '字'.repeat(20_001) }, prompt],
    [{ harness: 'antigravity' }, picks], [{ model: { id: 'opus' } }, picks], [{ effort: 'high' }, picks],
    [{ harness: 'pi', model: { id: 'opus' } }, picks], [{ harness: 'claude', effort: 'minimal' }, picks], [{ harness: 'codex', model: { provider: 'openai', id: 'gpt' } }, picks], [{ access: 'custom' }, picks],
    [{ public: 'yes' }, '公开状态无效。'],
  ] as const) {
    assert.throws(() => agents.change({ action: 'create', agent: { ...own, ...change } }), { httpStatus: 400, detail }, JSON.stringify(change).slice(0, 80));
  }
  for (const input of [{}, { action: 'save' }, { action: 'create' }, { action: 'change', id: 'review' }, { action: 'change', id: 'review', change: {} },
    { action: 'change', id: 'review', change: { public: true, picks: {} } }]) {
    assert.throws(() => agents.change(input), { httpStatus: 400, detail: '智能体请求无效。' }, JSON.stringify(input));
  }
  assert.deepEqual(readdirSync(state), []);
  agents.change({ action: 'create', agent: { name: '字'.repeat(60), note: '字'.repeat(120), prompt: '𠮷'.repeat(20_000) } });
});

test('a file that does not read is reported and kept as it is', t => {
  const { file, agents } = home(t);
  for (const text of ['{"own": [', '[]', '{"builtin": {}}']) {
    writeFileSync(file, text);
    const failure = { httpStatus: 500, detail: `智能体的文件读不出来，没有改动它：${file}` };
    assert.throws(() => agents.read(), failure);
    assert.throws(() => agents.change({ action: 'create', agent: own }), failure);
    assert.equal(readFileSync(file, 'utf8'), text);
  }
});
