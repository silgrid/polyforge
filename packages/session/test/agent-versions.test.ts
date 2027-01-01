// carries: packages/session/src/versions.ts, packages/session/src/agents.ts, packages/session/src/agent-drafts.ts, packages/session/src/service/pages.ts
import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentChange } from '@polyforge/contract';
import { sessions, type Adapter } from '../index.ts';
import { officialOf } from '../src/agents.ts';

const idle: Adapter = { available: async () => true, start: async () => { throw new Error('no session starts here'); } };
const user = { kind: 'user' } as const;

function world(t: TestContext, now = '2026-12-31T10:00:00') {
  const state = mkdtempSync(join(tmpdir(), 'agent-versions-'));
  const file = join(state, 'agents.json');
  t.after(() => rmSync(state, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });

  const start = () => sessions({ state, workspace: state, adapters: { pi: idle, claude: idle } });
  let host = start();
  const restart = () => { host = start(); };
  const act = (input: AgentChange) => host.agents.change(user, input);
  const stored = () => JSON.parse(readFileSync(file, 'utf8'));
  const store = (all: object) => writeFileSync(file, JSON.stringify(all));
  const versions = (id: string) => host.agents.versions(id);

  async function begin(id: string, prompt: string) {
    await act({ action: 'draft', id });
    await act({ action: 'draft-change', id, change: { prompt } });
  }
  async function save(id: string, prompt: string) {
    await begin(id, prompt);
    await act({ action: 'draft-save', id });
  }
  function update(id: string, officialBefore: string) {
    const all = stored();
    all.builtin.versions[id].official = { ...all.builtin.versions[id].official, at: '2026-12-01 09:00', prompt: officialBefore };
    store(all);
    restart();
  }

  return {
    state, file, act, stored, store, restart, versions, begin, save, update,
    get host() { return host; },
    clock: (at: string) => t.mock.timers.setTime(new Date(at).getTime()),
    agent: (id: string) => host.agents.read().agents.find(row => row.id === id)!,
    draft: (id: string) => host.agents.read().drafts.find(row => row.id === id)!,
    names: (id: string) => versions(id).versions.map(({ version }) => version),
    use: (id: string, version?: string) => act({ action: 'use', id, version }),
    olderHost(own: object = {}) {
      store({ builtin: {}, own: [{ id: 'a', name: '甲', note: '', prompt: '一', picks: {}, ...own }] });
      restart();
    },
    async make(name: string, prompt: string, note = '') {
      const id = (await act({ action: 'draft' })).saved!;
      await act({ action: 'draft-change', id, change: { name } });
      if (note) await act({ action: 'draft-change', id, change: { note } });
      await act({ action: 'draft-change', id, change: { prompt } });
      await act({ action: 'draft-save', id });
      return id;
    },
  };
}

test('new sessions take the version in use and open ones keep theirs', async t => {
  const w = world(t);
  const id = await w.make('写代码', '官方写代码');
  const open = async () => {
    const { sessionId } = await w.host.ensure(user, { agent: id, cwd: w.state });
    return () => JSON.parse(readFileSync(join(w.state, 'sessions', sessionId, 'meta.json'), 'utf8')).agent.prompt;
  };
  const before = await open();
  const initial = before();
  await w.save(id, '我的');
  const after = await open();
  assert.deepEqual([before(), after()], [initial, '我的']);
  assert.deepEqual([w.agent(id).builtin, w.agent(id).name], [false, '写代码']);
});

test('settings make no version, keep the text in use and follow the official ones', async t => {
  const w = world(t);
  const review = await w.make('代码审查', '官方审查');
  await w.save(review, '一');
  await w.save(review, '二');
  await w.act({ action: 'draft', id: review });
  await w.act({ action: 'draft-change', id: review, change: { callable: true } });
  await w.use(review, '20261231.2');
  await w.act({ action: 'draft-save', id: review });
  const { version, prompt, callable } = w.agent(review);
  assert.deepEqual([version, prompt, callable, w.names(review).length], ['20261231.2', '一', true, 3]);

  await w.act({ action: 'draft', id: 'liaison' });
  await w.act({ action: 'draft-change', id: 'liaison', change: { picks: { models: [{ harness: 'pi' }], access: 'look' } } });
  await w.act({ action: 'draft-save', id: 'liaison' });
  assert.deepEqual([w.agent('liaison').models, w.agent('liaison').version, w.names('liaison')], [[{ harness: 'pi' }], undefined, []]);
  assert.equal('prompt' in w.stored().builtin.liaison, false);
});

test('a setting changed back to the official one follows it again', async t => {
  const w = world(t);
  const official = officialOf('liaison')!;
  const prevPicks = official.picks;
  t.after(() => { official.picks = prevPicks; });
  await w.act({ action: 'change', id: 'liaison', change: { picks: { models: [{ harness: 'pi' }], access: 'look' } } });
  await w.act({ action: 'change', id: 'liaison', change: { picks: { access: 'look' } } });
  assert.deepEqual(w.stored().builtin.liaison, {});
  official.picks = { models: [{ harness: 'claude' }], access: 'look' };
  assert.deepEqual(w.agent('liaison').models, [{ harness: 'claude' }]);
});

test('a setting a draft leaves as it was follows the agent', async t => {
  const w = world(t);
  const official = officialOf('liaison')!;
  const prevPicks = official.picks;
  t.after(() => { official.picks = prevPicks; });
  await w.act({ action: 'draft', id: 'liaison' });
  official.picks = { models: [{ harness: 'claude' }], access: 'look' };
  assert.deepEqual([w.draft('liaison').models, w.draft('liaison').untouched], [[{ harness: 'claude' }], true]);

  await w.act({ action: 'draft-change', id: 'liaison', change: { prompt: '我的' } });
  await w.act({ action: 'draft-change', id: 'liaison', change: { note: '新说明' } });
  official.picks = prevPicks;
  assert.equal(w.draft('liaison').models, undefined, 'another change of the draft does not settle it');
  official.picks = { models: [{ harness: 'claude' }], access: 'look' };
  await w.act({ action: 'draft-save', id: 'liaison' });
  const { prompt, models, note } = w.agent('liaison');
  assert.deepEqual([prompt, models, note], ['我的', [{ harness: 'claude' }], '新说明']);
  assert.equal('picks' in w.stored().builtin.liaison, false);

  official.picks = prevPicks;
  await w.act({ action: 'draft', id: 'liaison' });
  official.picks = { models: [{ harness: 'claude' }], access: 'look' };
  await w.act({ action: 'draft-change', id: 'liaison', change: { picks: { access: 'look' } } });
  assert.equal(w.draft('liaison').models, undefined, 'its user may choose what it began with');
  await w.act({ action: 'draft-save', id: 'liaison' });
  assert.equal(w.agent('liaison').models, undefined);
});

test('a save cut off or sent again makes one version', async t => {
  const w = world(t);
  await w.begin('liaison', '一');
  await w.act({ action: 'draft-change', id: 'liaison', change: { note: ' 改过 ' } });
  const dir = join(w.state, 'builtin-drafts', 'liaison');
  const files = readdirSync(dir).map(name => [join(dir, name), readFileSync(join(dir, name), 'utf8')] as const);
  await w.act({ action: 'draft-save', id: 'liaison' });
  await assert.rejects(w.act({ action: 'draft-save', id: 'liaison' }), { httpStatus: 404, detail: '这份草稿已经不在了。' });

  await w.act({ action: 'draft', id: 'liaison' });
  for (const [path, text] of files) writeFileSync(path, text);
  w.restart();
  assert.deepEqual([w.draft('liaison').note, w.draft('liaison').untouched], [' 改过 ', true]);
  await w.act({ action: 'draft-save', id: 'liaison' });
  assert.deepEqual([w.names('liaison'), w.agent('liaison').note, w.draft('liaison')], [['20261231.1'], '改过', undefined]);
});

test('versions are numbered by the day they were saved', async t => {
  const w = world(t);
  await w.save('liaison', '一');
  await w.save('liaison', '二');
  assert.deepEqual([w.names('liaison'), w.agent('liaison').version], [['20261231.1', '20261231.2'], '20261231.2']);
  w.clock('2027-01-01T00:01:00');
  await w.save('liaison', '三');
  assert.deepEqual([w.agent('liaison').version, w.agent('liaison').prompt], ['20270101.1', '三']);
});

test('a save after going back takes the next number, also with a text saved before', async t => {
  const w = world(t);
  await w.save('liaison', 'A');
  await w.save('liaison', 'B');
  await w.use('liaison', '20261231.1');
  await w.save('liaison', 'B');
  assert.deepEqual(w.names('liaison'), ['20261231.1', '20261231.2', '20261231.3']);
  assert.equal(w.agent('liaison').version, '20261231.3');

  await w.use('liaison', '20261231.1');
  await w.save('liaison', 'C');
  await w.save('liaison', 'A');
  assert.deepEqual([w.names('liaison').length, w.agent('liaison').version, w.agent('liaison').prompt], [5, '20261231.5', 'A']);
});

test('the day is that of the host', async t => {
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  process.env.TZ = 'Asia/Shanghai';
  const w = world(t, '2026-12-31T17:00:00Z');
  await w.save('liaison', '一');
  assert.deepEqual(w.versions('liaison').versions.map(({ version, at }) => [version, at]), [['20270101.1', '2027-01-01 01:00']]);
});

test('an agent never changed takes the new official text', async t => {
  const w = world(t);
  const official = w.agent('liaison').prompt;
  w.update('liaison', '旧的');
  assert.deepEqual([w.agent('liaison').prompt, w.agent('liaison').news], [official, undefined]);
  assert.equal(w.versions('liaison').official!.at, '2026-12-31 10:00');
  w.clock('2027-02-02T10:00:00');
  w.restart();
  assert.equal(w.versions('liaison').official!.at, '2026-12-31 10:00');
});

test('a changed one keeps its whole text and tells of the update until it is answered', async t => {
  const w = world(t);
  const { prompt: official, note } = w.agent('liaison');
  const gone = () => w.versions('liaison').news!.flatMap(({ lines }) => lines).filter(({ change }) => change === 'remove').map(({ text }) => text);
  await w.save('liaison', '我的');
  w.update('liaison', '旧的');
  assert.deepEqual([w.agent('liaison').prompt, w.agent('liaison').news], ['我的', true]);
  assert.deepEqual(gone(), ['旧的']);
  w.update('liaison', '更新过一次的');
  assert.deepEqual(gone(), ['旧的'], 'a second update is told from what its user knew');

  await w.act({ action: 'keep', id: 'liaison' });
  w.restart();
  assert.deepEqual([w.agent('liaison').prompt, w.agent('liaison').news, w.versions('liaison').news], ['我的', undefined, undefined]);

  w.update('liaison', '旧的');
  await w.use('liaison');
  assert.deepEqual([w.agent('liaison').prompt, w.agent('liaison').news, w.agent('liaison').version], [official, undefined, undefined]);

  await w.save('liaison', '我的二');
  const all = w.stored();
  all.builtin.versions.liaison.seen = { note, prompt: official };
  w.store(all);
  w.update('liaison', '改过去又改回来的');
  assert.equal(w.agent('liaison').news, undefined);
});

test('an official opening message stays out of a local version', async t => {
  const w = world(t);
  const official = officialOf('liaison')!;
  t.after(() => { delete official.opening; });
  await w.save('liaison', '我的');
  official.opening = '官方开场。';
  w.restart();
  assert.deepEqual([w.agent('liaison').opening, w.agent('liaison').news], [undefined, true]);
  await w.use('liaison');
  assert.equal(w.agent('liaison').opening, '官方开场。');
  await w.use('liaison', '20261231.1');
  assert.equal(w.agent('liaison').opening, undefined);
});

test('an update with the very text of the user leaves the local version in use', async t => {
  const w = world(t);
  const { note, prompt } = w.agent('liaison');
  await w.save('liaison', '我的');
  const all = w.stored();
  Object.assign(all.builtin.versions.liaison.versions[0], { note, prompt });
  w.store(all);
  w.update('liaison', '旧的');
  await w.act({ action: 'draft', id: 'liaison' });
  await w.act({ action: 'draft-change', id: 'liaison', change: { picks: { models: [{ harness: 'pi' }], access: 'look' } } });
  await w.act({ action: 'draft-save', id: 'liaison' });
  assert.deepEqual([w.agent('liaison').version, w.names('liaison')], ['20261231.1', ['20261231.1']]);
});

test('any version can be used again and none goes', async t => {
  const w = world(t);
  const official = w.agent('liaison').prompt;
  await w.save('liaison', '一');
  await w.save('liaison', '二');
  await w.use('liaison');
  assert.deepEqual([w.agent('liaison').prompt, w.agent('liaison').version], [official, undefined]);
  await w.act({ action: 'draft', id: 'liaison' });
  assert.equal(w.draft('liaison').prompt, official);
  await w.use('liaison', '20261231.1');
  assert.deepEqual([w.agent('liaison').prompt, w.names('liaison')], ['一', ['20261231.1', '20261231.2']]);

  await assert.rejects(w.use('liaison', '20200101.1'), { httpStatus: 404, detail: '没有这个版本。' });
  await assert.rejects(w.use('gone'), { httpStatus: 404, detail: '这个智能体已经不在了。' });
  assert.throws(() => w.versions('gone'), { httpStatus: 404, detail: '这个智能体已经不在了。' });
});

test('a built-in agent keeps its name, whatever the AI writes, and cannot be deleted', async t => {
  const w = world(t);
  await w.begin('liaison', '我的');
  await assert.rejects(w.act({ action: 'draft-change', id: 'liaison', change: { name: '联络' } }),
    { httpStatus: 409, detail: '内置的不能改名：别的智能体和技能按这个名字派它。' });
  for (const name of ['联络', 7, '一行\n两行']) {
    writeFileSync(join(w.state, 'builtin-drafts/liaison/agent.json'), JSON.stringify({ name, note: '收下队友没写给哪个会话的信，转给对的会话' }));
    assert.deepEqual([w.draft('liaison').name, w.draft('liaison').problem], ['联络员', undefined]);
  }
  await w.act({ action: 'draft-save', id: 'liaison' });
  assert.deepEqual([w.agent('liaison').name, w.agent('liaison').prompt], ['联络员', '我的']);
  await assert.rejects(w.act({ action: 'delete', id: 'liaison' }), { httpStatus: 400, detail: '内置的智能体不能删除。' });
});

test('the liaison has versions like the others, but its text is in them alone', async t => {
  const w = world(t);
  const official = w.agent('liaison').prompt;
  await w.save('liaison', '一');
  await w.save('liaison', '二');
  await w.use('liaison', '20261231.1');
  assert.deepEqual([w.agent('liaison').prompt, w.agent('liaison').version], ['一', '20261231.1']);
  await w.act({ action: 'change', id: 'liaison', change: { picks: { models: [{ harness: 'pi' }] } } });
  assert.deepEqual([w.agent('liaison').models, w.agent('liaison').access], [[{ harness: 'pi' }], 'look']);
  assert.equal(w.stored().builtin.liaison.prompt, undefined);
  await w.use('liaison');
  assert.equal(w.agent('liaison').prompt, official);
});

test('a draft only looked at follows the agent', async t => {
  const w = world(t);
  await w.save('liaison', '一');
  await w.save('liaison', '二');
  await w.act({ action: 'draft', id: 'liaison' });
  await w.use('liaison', '20261231.1');
  assert.deepEqual([w.draft('liaison').untouched, w.draft('liaison').moved], [true, undefined]);
  await w.act({ action: 'draft', id: 'liaison' });
  assert.equal(w.draft('liaison').prompt, '一');
});

test('a draft is not saved over another version unless its user says so', async t => {
  const w = world(t);
  const refused = { httpStatus: 409, detail: '开始编辑以后，在用的内容换过了，没有保存。' };
  const id = await w.make('写代码', '初版');
  await w.save(id, '一');
  await w.save(id, '二');
  await w.begin(id, '二加');
  await w.use(id, '20261231.2');
  assert.equal(w.draft(id).moved, true);
  await assert.rejects(w.act({ action: 'draft-save', id }), refused);
  assert.deepEqual([w.agent(id).prompt, w.draft(id).prompt], ['一', '二加']);
  await w.act({ action: 'draft-save', id, anyway: true });
  assert.deepEqual([w.agent(id).version, w.agent(id).prompt], ['20261231.4', '二加']);

  await w.begin('liaison', '我的');
  w.update('liaison', '旧的');
  assert.equal(w.draft('liaison').moved, undefined, 'it began with the official text that is in use');
  const base = join(w.state, 'builtin-drafts/liaison/base.json');
  writeFileSync(base, JSON.stringify({ ...JSON.parse(readFileSync(base, 'utf8')), prompt: '旧的' }));
  await assert.rejects(w.act({ action: 'draft-save', id: 'liaison' }), refused);
});

test('a draft from an older host does not say what it began with, so its user is asked', async t => {
  const w = world(t);
  w.olderHost();
  await w.act({ action: 'draft', id: 'a' });
  rmSync(join(w.state, 'agent-drafts/a/base.json'));
  assert.deepEqual([w.draft('a').untouched, w.draft('a').moved], [true, undefined]);
  await w.act({ action: 'draft-change', id: 'a', change: { prompt: '一加' } });
  assert.equal(w.draft('a').moved, true);
  await assert.rejects(w.act({ action: 'draft-save', id: 'a' }), { httpStatus: 409 });
  assert.deepEqual([w.agent('a').prompt, w.draft('a').prompt], ['一', '一加']);
  await w.act({ action: 'draft-save', id: 'a', anyway: true });
  assert.deepEqual([w.agent('a').prompt, w.agent('a').version], ['一加', '20261231.2']);
});

test('a draft with only a setting or the name changed is not written again', async t => {
  const w = world(t);
  w.olderHost();
  const other = await w.make('乙', '二');
  const changes = [[other, { public: false }], ['a', { name: '丙' }]] as const;
  for (const [id, change] of changes) {
    await w.act({ action: 'draft', id });
    await w.act({ action: 'draft-change', id, change });
    await w.act({ action: 'draft', id });
    assert.partialDeepStrictEqual(w.draft(id), change);
    assert.equal(w.draft(id).untouched, undefined);
  }
  await w.act({ action: 'draft-save', id: 'a' });
  assert.deepEqual([w.agent('a').name, w.names('a').length], ['丙', 1]);
  assert.equal('callable' in w.stored().own.find((row: { id: string }) => row.id === 'a'), false, 'an older host would call its draft unsaved');
});

test('an agent of one\'s own from an older host has its text as the first version', async t => {
  const w = world(t);
  w.olderHost({ opening: '开始' });
  w.clock('2027-01-01T10:00:00');
  w.restart();
  await w.save('a', '二');
  assert.deepEqual([w.names('a'), w.agent('a').version], [['20261231.1', '20270101.1'], '20270101.1']);
  const [first, second] = w.versions('a').versions;
  assert.deepEqual(first!.text, { note: '', prompt: '一', opening: '开始' });
  assert.deepEqual([first!.changes.map(({ part }) => part), second!.changes, w.versions('a').official], [['prompt'], [], undefined]);
  await w.act({ action: 'delete', id: 'a' });
  assert.equal('a' in w.stored().builtin.versions, false);
});

test('one\'s own agent saved by an older host keeps its versions and gets one more', async t => {
  const w = world(t);
  w.olderHost();
  await w.save('a', '二');
  const all = w.stored();
  all.own.find((row: { id: string }) => row.id === 'a').prompt = '旧版存的';
  w.store(all);
  w.clock('2027-01-01T10:00:00');
  w.restart();
  assert.deepEqual([w.names('a'), w.agent('a').version], [['20261231.1', '20261231.2', '20270101.1'], '20270101.1']);
  assert.equal(w.agent('a').prompt, '旧版存的');
  await w.use('a', '20261231.1');
  assert.equal(w.agent('a').prompt, '一');
  await assert.rejects(w.use('a'), { httpStatus: 404, detail: '没有这个版本。' });
});

test('the list reads the agents once, however many drafts there are', async t => {
  const w = world(t);
  const one = await w.make('甲', '一');
  const two = await w.make('乙', '二');
  for (const id of ['liaison', one, two]) await w.act({ action: 'draft', id });
  const reads = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  t.after(() => {
    reads.mock.restore();
    syncBuiltinESMExports();
  });
  assert.equal(w.host.agents.read().drafts.length, 3);
  assert.equal(reads.mock.calls.filter(({ arguments: [path] }) => path === w.file).length, 1);
});

test('an item put into a numbered list is one added line', async t => {
  const w = world(t);
  const basePrompt = '按步骤做：\n\n1. 先看改了什么。\n2. 再看边界。\n3. 跑检查。\n4. 写结论。';
  const id = await w.make('步骤助手', basePrompt);
  const lines = basePrompt.split('\n');
  const third = lines.findIndex(line => line.startsWith('3. '));
  const renumbered = lines.slice(third).map(line => line.replace(/^\d+/, number => `${Number(number) + 1}`));
  await w.save(id, [...lines.slice(0, third), '3. 新的一条', ...renumbered].join('\n'));
  const [change, ...more] = w.versions(id).versions[0]!.changes;
  assert.deepEqual([change!.part, more], ['prompt', []]);
  assert.deepEqual(change!.lines.filter(line => line.change), [{ change: 'add', text: '3. 新的一条' }]);
  assert.equal(change!.lines.length, lines.length + 1);
});

test('a file that does not read stays as it is and does not hold back the host', t => {
  const w = world(t);
  writeFileSync(w.file, '{"own": [');
  w.restart();
  assert.throws(() => w.host.agents.read(), { httpStatus: 500 });
  assert.equal(readFileSync(w.file, 'utf8'), '{"own": [');
});

test('overwriting the official text is refused and the draft only offers a new version', async t => {
  const w = world(t);
  await w.begin('liaison', '一');
  assert.deepEqual(w.draft('liaison').save, { next: '20261231.1' });
  await assert.rejects(w.act({ action: 'draft-save', id: 'liaison', overwrite: true }), { httpStatus: 409 });
  assert.deepEqual([w.agent('liaison').version, w.draft('liaison').prompt], [undefined, '一']);
  await w.act({ action: 'draft-save', id: 'liaison' });
  assert.deepEqual([w.agent('liaison').version, w.agent('liaison').prompt], ['20261231.1', '一']);
});

test('overwriting a local version replaces its text while keeping version count, name and date', async t => {
  const w = world(t);
  await w.save('liaison', '一');
  const beforeAt = w.versions('liaison').versions[0]!.at;
  w.clock('2027-01-01T12:00:00');
  await w.begin('liaison', '一改');
  assert.deepEqual(w.draft('liaison').save, { next: '20270101.1', overwrite: '20261231.1' });
  await w.act({ action: 'draft-save', id: 'liaison', overwrite: true });
  assert.deepEqual(w.names('liaison'), ['20261231.1']);
  assert.deepEqual([w.agent('liaison').version, w.agent('liaison').prompt], ['20261231.1', '一改']);
  assert.equal(w.versions('liaison').versions[0]!.at, beforeAt);
});

test('overwriting a middle version from the same day leaves the other version names and texts intact', async t => {
  const w = world(t);
  await w.save('liaison', '一');
  await w.save('liaison', '二');
  await w.save('liaison', '三');
  await w.use('liaison', '20261231.2');
  const beforeAt = w.versions('liaison').versions[1]!.at;
  await w.begin('liaison', '二改');
  await w.act({ action: 'draft-save', id: 'liaison', overwrite: true });
  assert.deepEqual(w.names('liaison'), ['20261231.1', '20261231.2', '20261231.3']);
  assert.deepEqual(w.versions('liaison').versions.map(({ text }) => text.prompt), ['一', '二改', '三']);
  assert.deepEqual([w.agent('liaison').version, w.versions('liaison').versions[1]!.at], ['20261231.2', beforeAt]);
});

test('overwriting is refused when the version in use changed mid-edit, while saving a new version succeeds', async t => {
  const w = world(t);
  await w.save('liaison', '一');
  await w.save('liaison', '二');
  await w.begin('liaison', '中途换版');
  await w.use('liaison', '20261231.1');
  assert.deepEqual(w.draft('liaison').save, { next: '20261231.3' });
  await assert.rejects(w.act({ action: 'draft-save', id: 'liaison', overwrite: true }), { httpStatus: 409 });
  await assert.rejects(w.act({ action: 'draft-save', id: 'liaison', overwrite: true, anyway: true }), { httpStatus: 409 });
  assert.deepEqual([w.agent('liaison').version, w.agent('liaison').prompt], ['20261231.1', '一']);
  await w.act({ action: 'draft-save', id: 'liaison', anyway: true });
  assert.deepEqual([w.agent('liaison').version, w.agent('liaison').prompt], ['20261231.3', '中途换版']);

  const own = (await w.act({ action: 'draft' })).saved!;
  await w.act({ action: 'draft-change', id: own, change: { name: '助手' } });
  await w.act({ action: 'draft-change', id: own, change: { prompt: '初版' } });
  await w.act({ action: 'draft-save', id: own });
  await w.begin(own, '同时编辑');
  const all = w.stored();
  all.own[0].prompt = '别处覆盖的';
  all.builtin.versions[own].versions[0].prompt = '别处覆盖的';
  w.store(all);
  assert.deepEqual([w.draft(own).moved, w.draft(own).save], [true, { next: '20261231.2' }]);
  await assert.rejects(w.act({ action: 'draft-save', id: own, overwrite: true }), { httpStatus: 409 });
  await w.act({ action: 'draft-save', id: own, anyway: true });
  assert.deepEqual([w.agent(own).prompt, w.names(own)], ['同时编辑', ['20261231.1', '20261231.2']]);
});

test('a setting-only or fresh draft carries no save choices and fresh refuses overwrite', async t => {
  const w = world(t);
  const fresh = (await w.act({ action: 'draft' })).saved!;
  await w.act({ action: 'draft-change', id: fresh, change: { name: '新助手' } });
  await w.act({ action: 'draft-change', id: fresh, change: { prompt: '初版' } });
  assert.equal(w.draft(fresh).save, undefined);
  await assert.rejects(w.act({ action: 'draft-save', id: fresh, overwrite: true }), { httpStatus: 409 });
  await w.act({ action: 'draft-save', id: fresh });
  assert.deepEqual([w.agent(fresh).version, w.names(fresh)], ['20261231.1', ['20261231.1']]);

  await w.act({ action: 'draft', id: fresh });
  await w.act({ action: 'draft-change', id: fresh, change: { callable: true } });
  assert.equal(w.draft(fresh).save, undefined);
  await w.act({ action: 'draft-save', id: fresh });
  assert.deepEqual([w.agent(fresh).callable, w.names(fresh)], [true, ['20261231.1']]);
});

test('overwriting a published version is refused with the unified save-as-new-version message', async t => {
  const w = world(t);
  const id = await w.make('共享助手', '初版');
  w.host.agents.shares.mark(id, '20261231.1', { hub: 'team', hash: 'sha256:abc' });
  await w.begin(id, '改版');
  await assert.rejects(
    w.act({ action: 'draft-save', id, overwrite: true }),
    { httpStatus: 409, detail: '公开过的版本不能覆盖，请保存为新版本。' },
  );
});
