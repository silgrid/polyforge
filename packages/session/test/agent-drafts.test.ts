// carries: packages/session/src/agent-drafts.ts, packages/session/src/draft-chat.ts, packages/session/src/draft-files.ts, packages/session/src/agents.ts, packages/session/src/service/pages.ts
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Agent, AgentChange, AgentHandover, AgentsReply } from '@polyforge/contract';
import { AGENT_DRAFT_RULES, agentDraftRoot, createAgents, sessions, type Adapter } from '../index.ts';
import { createAgentDrafts, authoring } from '../src/agent-drafts.ts';
import { saveAgent } from '../../../test/fixtures/agents.ts';

const owner = { kind: 'user' } as const;
const dev = { name: '开发', note: '改代码', prompt: '你负责改代码。', models: [{ harness: 'claude' }] } satisfies Partial<Agent>;

function world(t: TestContext, available: () => Promise<boolean> = async () => true, start: Adapter['start'] = async () => { throw new Error('no session starts here'); }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-drafts-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state'), drafts = join(state, 'agent-drafts');
  const adapter: Adapter = { available: async () => true, start };
  const open = () => sessions({ state, workspace: root, available, adapters: { pi: adapter, claude: adapter } });
  let service = open();
  const file = (id: string, name: string) => join(drafts, id, name);
  return {
    state, drafts, file, get service() { return service; }, reopen: () => { service = open(); },
    read: () => service.agents.read(),
    act: (input: AgentChange) => service.agents.change(owner, input),
    write: (id: string, name: 'prompt.md' | 'agent.json' | 'base.json', text: string) => writeFileSync(file(id, name), text),
    json: (id: string) => JSON.parse(readFileSync(file(id, 'agent.json'), 'utf8')),
    ensure: (draft: string) => service.ensure(owner, { type: 'ensure_session', draft }),
    made: () => saveAgent(input => service.agents.change(owner, input), dev),
  };
}
const draft = (reply: AgentsReply, id: string) => reply.drafts!.find(row => row.id === id)!;
const saved = (reply: AgentsReply, id: string) => reply.agents.find(row => row.id === id);

test('a new agent is a draft of two files until it is saved, and an untouched one is used again', async t => {
  const { act, read, write, json, file, drafts } = world(t);
  assert.deepEqual(read().drafts, []);
  const { saved: id, ...first } = await act({ action: 'draft' });
  assert.deepEqual(draft(first, id!), { id, name: '', note: '', prompt: '', fresh: true, untouched: true });
  assert.equal((await act({ action: 'draft' })).saved, id);
  write(id!, 'prompt.md', '你负责审查。\n');
  write(id!, 'agent.json', '{"name": "代审", "note": "审 PR", "models": [{"harness": "pi"}], "access": "look"}');
  assert.deepEqual(draft(read(), id!), { id, name: '代审', note: '审 PR', prompt: '你负责审查。\n', models: [{ harness: 'pi' }], access: 'look', fresh: true });
  assert.notEqual((await act({ action: 'draft' })).saved, id);

  await act({ action: 'draft-change', id: id!, change: { prompt: '你负责审查 PR。' } });
  await act({ action: 'draft-change', id: id!, change: { picks: { models: [{ harness: 'claude', effort: 'high' }] } } });
  await act({ action: 'draft-change', id: id!, change: { public: true } });
  assert.equal(readFileSync(file(id!, 'prompt.md'), 'utf8'), '你负责审查 PR。');
  assert.deepEqual(json(id!), { name: '代审', note: '审 PR', models: [{ harness: 'claude', effort: 'high' }], public: true });

  const reply = await act({ action: 'draft-save', id: id! });
  assert.equal(reply.saved, id);
  const { version, ...agent } = saved(reply, id!)!;
  assert.match(version!, /^\d{8}\.1$/);
  assert.deepEqual(agent, { id, builtin: false, name: '代审', note: '审 PR', prompt: '你负责审查 PR。', models: [{ harness: 'claude', effort: 'high' }], public: true });
  assert.deepEqual([draft(reply, id!), readdirSync(drafts).includes(id!)], [undefined, false]);
});

test('an agent of one\'s own is edited in one draft and keeps its place, a built-in one in its own directory', async t => {
  const { act, made, read, ensure, state, drafts } = world(t);
  const id = await made(), other = await made();
  const opened = await act({ action: 'draft', id });
  assert.equal(opened.saved, id);
  assert.deepEqual(draft(opened, id), { id, ...dev, untouched: true });
  await act({ action: 'draft-change', id, change: { name: '开发二号' } });
  assert.equal(draft(await act({ action: 'draft', id }), id).name, '开发二号');
  assert.equal(saved(read(), id)!.name, '开发');
  const reply = await act({ action: 'draft-save', id });
  assert.deepEqual(reply.agents.filter(row => !row.builtin).map(row => [row.id, row.name]), [[id, '开发二号'], [other, '开发']]);

  const own = await act({ action: 'draft', id: 'liaison' });
  const { builtin: _builtin, fixed: _fixed, ...liaison } = saved(own, 'liaison')!;
  assert.equal(own.saved, 'liaison');
  assert.deepEqual(draft(own, 'liaison'), { ...liaison, untouched: true });
  const { cwd } = await ensure('liaison');
  assert.equal(cwd, join(state, 'builtin-drafts', 'liaison'));
  assert.deepEqual([agentDraftRoot(state, cwd), agentDraftRoot(state, join(drafts, id)), agentDraftRoot(state, state)], [cwd, join(drafts, id), undefined]);
  for (const target of ['liaison', id]) for (const change of [{ name: '改' }, { note: '改' }, { prompt: '改' }]) {
    await assert.rejects(act({ action: 'change', id: target, change } as never), { httpStatus: 400, detail: '智能体请求无效。' });
  }
  await assert.rejects(act({ action: 'draft', id: 'gone' }), { httpStatus: 404 });
});

test('an opening message written and emptied again leaves the draft untouched', async t => {
  const { act, made, read, json } = world(t), id = await made();
  await act({ action: 'draft', id });
  for (const [change, emptied] of [[{ opening: '开始。' }, { opening: '' }], [{ openings: { 'gmi/网关': '看限流。' } }, { openings: { 'gmi/网关': ' \n' } }]] as const) {
    const before = json(id);
    assert.partialDeepStrictEqual(draft(await act({ action: 'draft-change', id, change }), id), change);
    assert.equal(draft(read(), id).untouched, undefined);
    assert.deepEqual(draft(await act({ action: 'draft-change', id, change: emptied }), id), { id, ...dev, untouched: true });
    assert.deepEqual(json(id), before);
  }
});

test('handover lines written and emptied again leave the draft untouched', async t => {
  const { act, made, json } = world(t), id = await made();
  await act({ action: 'draft', id });
  const before = json(id), change = (action: 'change' | 'draft-change', handover: AgentHandover) => act({ action, id, change: { handover } });
  assert.deepEqual(draft(await change('draft-change', { messages: 3000, megabytes: 0 }), id), { id, ...dev, handover: { messages: 3000, megabytes: 0 } });
  assert.deepEqual(json(id), { ...before, handover: { messages: 3000, megabytes: 0 } });
  await act({ action: 'draft-change', id, change: { picks: { models: [{ harness: 'claude' }] } } });
  assert.deepEqual(draft(await change('draft-change', { megabytes: 0 }), id).handover, { megabytes: 0 });
  assert.deepEqual(draft(await change('draft-change', {}), id), { id, ...dev, untouched: true });
  assert.deepEqual(json(id), before);

  const both = await change('change', { auto: false });
  assert.deepEqual([saved(both, id)!.handover, draft(both, id)], [{ auto: false }, { id, ...dev, handover: { auto: false }, untouched: true }]);
  assert.deepEqual(draft(await change('change', {}), id), { id, ...dev, untouched: true });
});

test('a switch turned on and off again leaves the draft untouched', async t => {
  const { act, made, json } = world(t), id = await made();
  await act({ action: 'draft', id });
  const before = json(id), change = (action: 'change' | 'draft-change', callable: boolean) => act({ action, id, change: { callable } });
  assert.deepEqual(draft(await change('draft-change', true), id), { id, ...dev, callable: true });
  assert.deepEqual(json(id), { ...before, callable: true });
  await act({ action: 'draft-change', id, change: { picks: { models: [{ harness: 'claude' }] } } });
  assert.equal(json(id).callable, true);
  assert.deepEqual(draft(await change('draft-change', false), id), { id, ...dev, untouched: true });
  assert.deepEqual(json(id), before);

  const both = await change('change', true);
  assert.deepEqual([saved(both, id)!.callable, draft(both, id)], [true, { id, ...dev, callable: true, untouched: true }]);
  assert.deepEqual(draft(await change('change', false), id), { id, ...dev, untouched: true });
});

test('a broken agent.json says why, is not saved, and leaves the saved agent and its settings alone', async t => {
  const { act, made, read, write, file } = world(t);
  const own = await made(), fresh = (await act({ action: 'draft' })).saved!;
  await act({ action: 'draft', id: own });
  for (const [text, problem] of [
    ['{"name": "开发",', /^agent\.json 不是有效的 JSON（.+）$/], ['[]', /^agent\.json 不是有效的 JSON（要写成一个对象）$/],
    [`{"name": "${'字'.repeat(61)}"}`, /^名称须为一行文字，1 到 60 个字$/], ['{"name": "开发", "access": "root"}', /^没有这个权限档：root$/],
    ['{"name": "开发", "models": [{"harness": "antigravity", "effort": "high"}]}', /^models 写得不对$/], ['{"name": "开发", "public": "yes"}', /^公开状态无效$/],
    ['{"name": "开发", "handover": {"messages": 50}}', /^消息条数（handover\.messages）不对。请输入 100 到 100000 之间的整数，填 0 就不看这一条$/],
  ] as const) {
    for (const id of [own, fresh]) write(id, 'agent.json', text);
    write(own, 'prompt.md', '新的提示词');
    const reply = read();
    assert.match(draft(reply, own).problem!, problem);
    assert.deepEqual([draft(reply, own).name, draft(reply, own).models?.[0]!.harness, draft(reply, own).prompt], ['开发', 'claude', '新的提示词']);
    assert.equal(draft(reply, fresh).name, '未命名');
    await assert.rejects(act({ action: 'draft-save', id: own }), { httpStatus: 400, message: /设置读不出来：/ });
    await assert.rejects(act({ action: 'draft-change', id: own, change: { note: '改' } }), { httpStatus: 400, message: /设置读不出来：/ });
    await act({ action: 'draft-change', id: own, change: { prompt: '用户自己写的' } });
    const changed = await act({ action: 'change', id: own, change: { picks: { models: [{ harness: 'pi' }] } } });
    assert.equal(saved(changed, own)!.models?.[0]!.harness, 'pi');
    assert.equal(readFileSync(file(own, 'agent.json'), 'utf8'), text);
    await act({ action: 'change', id: own, change: { picks: { models: [{ harness: 'claude' }] } } });
  }
  rmSync(file(own, 'agent.json'));
  assert.equal(draft(read(), own).problem, '没有 agent.json');
  rmSync(file(own, 'prompt.md'));
  assert.equal(draft(read(), own).prompt, '');
});

test('a broken base.json is the problem of its draft and of no other', async t => {
  const { act, made, read, write } = world(t);
  const broken = await made(), other = await made();
  for (const id of [broken, other]) await act({ action: 'draft', id });
  for (const [text, problem] of [['{"note": ', /^base\.json 不是有效的 JSON（.+）$/], ['null', /^base\.json 不是有效的 JSON（要写成一个对象）$/]] as const) {
    write(broken, 'base.json', text);
    assert.match(draft(read(), broken).problem!, problem);
    assert.deepEqual(draft(read(), other), { id: other, ...dev, untouched: true });
    await assert.rejects(act({ action: 'draft-save', id: broken }), { httpStatus: 400, message: /设置读不出来：base\.json/ });
  }
  assert.deepEqual((await act({ action: 'draft-drop', id: broken })).drafts.map(({ id }) => id), [other]);
});

test('a draft without a name or a prompt stays a draft', async t => {
  const { act, read } = world(t), id = (await act({ action: 'draft' })).saved!;
  await assert.rejects(act({ action: 'draft-save', id }), { httpStatus: 400, detail: '名称须为一行文字，1 到 60 个字。' });
  await act({ action: 'draft-change', id, change: { name: '代审' } });
  await assert.rejects(act({ action: 'draft-save', id }), { httpStatus: 400, detail: '提示词须有 1 到 20000 个字。' });
  await act({ action: 'draft-change', id, change: { name: '' } });
  assert.equal(draft(read(), id).untouched, true);
  await assert.rejects(act({ action: 'draft-change', id, change: { name: '字'.repeat(61) } }), { httpStatus: 400 });
  await assert.rejects(act({ action: 'draft-change', id, change: {} } as never), { httpStatus: 400, detail: '智能体请求无效。' });
  for (const action of ['draft-save', 'draft-drop'] as const) {
    await assert.rejects(act({ action, id: '..' }), { httpStatus: 404, detail: '这份草稿已经不在了。' });
  }
});

test('a save cut off after agents.json is written leaves one agent and nothing to list', async t => {
  const { act, reopen, read, state, drafts } = world(t);
  const { saved: id } = await act({ action: 'draft' });
  for (const change of [{ name: '代审' }, { prompt: '你负责审查。' }, { picks: { access: 'look' } }]) await act({ action: 'draft-change', id: id!, change });
  const { fresh: _fresh, ...content } = draft(read(), id!);
  const { access, ...row } = content;
  writeFileSync(join(state, 'agents.json'), JSON.stringify({ builtin: {}, own: [{ ...row, picks: { access } }] }));
  reopen();
  const reply = read();
  assert.equal(reply.agents.filter(agent => agent.id === id).length, 1);
  assert.deepEqual(draft(reply, id!), { ...content, untouched: true });
  assert.deepEqual(readdirSync(drafts), [id]);
});

test('the settings of the detail page go into an open draft too', async t => {
  const { act, made } = world(t), id = await made();
  await act({ action: 'draft', id });
  await act({ action: 'draft-change', id, change: { note: '新的说明' } });
  await act({ action: 'change', id, change: { picks: { models: [{ harness: 'pi' }], access: 'ask' } } });
  const reply = await act({ action: 'change', id, change: { public: false } });
  const { version } = saved(reply, id)!;
  const next = version!.replace(/\.1$/, '.2');
  assert.deepEqual(draft(reply, id), { id, name: '开发', note: '新的说明', prompt: dev.prompt, models: [{ harness: 'pi' }], access: 'ask', public: false, save: { next, overwrite: version } });
  assert.equal(saved(reply, id)!.note, '改代码');
});

test('one editing session belongs to a draft: a second open finds it, two at once make one, and it is in no list', async t => {
  const w = world(t), { act, ensure, drafts } = w;
  const id = (await act({ action: 'draft' })).saved!;
  const [one, two] = await Promise.all([ensure(id), ensure(id)]);
  const { store } = w.service, session = store.sessions.get(one.sessionId)!;
  assert.equal(one.sessionId, two.sessionId);
  assert.deepEqual(one, { success: true, sessionId: session.id, harness: 'pi', cwd: join(drafts, id) });
  assert.deepEqual([session.agent, session.public, session.kind], [{ id: 'authoring', name: '编辑智能体', prompt: AGENT_DRAFT_RULES }, false, undefined]);
  assert.deepEqual(w.service.rows(owner).sessions, []);
  await assert.rejects(ensure('gone'), { httpStatus: 404, detail: '这份草稿已经不在了。' });
  w.reopen();
  assert.equal((await ensure(id)).sessionId, one.sessionId);
});

test('a draft dropped while its session was opening gets none', async t => {
  let arrived = () => {}, go = () => {};
  const asked = new Promise<void>(done => { arrived = done; }), ready = new Promise<boolean>(done => { go = () => done(true); });
  const w = world(t, () => { arrived(); return ready; });
  const id = (await w.act({ action: 'draft' })).saved!, opening = w.ensure(id);
  await asked;
  await w.act({ action: 'draft-drop', id });
  go();
  await assert.rejects(opening, { httpStatus: 404 });
  assert.equal(w.service.store.sessions.size, 0);
});

function talking(t: TestContext) {
  const gone = new Set<string>(), started: { id: string; cwd: string; there: boolean }[] = [];
  const w = world(t, undefined, async ({ id, cwd, onExit }) => {
    started.push({ id, cwd, there: existsSync(cwd) });
    if (gone.has(id)) throw new Error('no rollout found');
    return { async prompt() {}, async deliver() {}, async abort() {}, close() { setImmediate(() => onExit()); } } as Awaited<ReturnType<Adapter['start']>>;
  });
  let at = Date.now() - 60_000;
  const { act, ensure } = w;
  return { ...w, gone, started, sessionDir: (session: string) => join(w.state, 'sessions', session),
    async edit(id?: string) {
      const draft = (await act({ action: 'draft', id })).saved!;
      return (await ensure(draft)).sessionId;
    },
    say(session: string, text: string) {
      const { store } = w.service;
      store.append(session, { role: 'user', content: [{ type: 'text', text }] });
      store.update(store.sessions.get(session)!, { firstMessage: text });
      at += 1_000;
      utimesSync(store.historyFile(session), at / 1_000, at / 1_000);
    },
    text: (session: string) => JSON.stringify(w.service.store.history(session, 50).messages) };
}

test('editing an agent again goes on with the last conversation about it, on the new files, after a restart too', async t => {
  const { act, made, edit, say, text, write, file, drafts, started, reopen, service } = talking(t), id = await made();
  const first = await edit(id);
  say(first, '审查写得短一点');
  write(id, 'prompt.md', '改过的提示词');
  await act({ action: 'draft-save', id });
  assert.equal(service.store.sessions.get(first)!.archived, true);
  reopen();
  assert.equal(await edit(id), first);
  assert.match(text(first), /审查写得短一点/);
  assert.deepEqual(started, [{ id: first, cwd: join(drafts, id), there: true }]);
  assert.equal(readFileSync(file(id, 'prompt.md'), 'utf8'), '改过的提示词');
});

test('of several conversations, as an older host left them, the last one said something in goes on', async t => {
  const { made, act, edit, say, drafts, service: { store } } = talking(t), id = await made();
  await act({ action: 'draft', id });
  const [older, latest, blank, other] = [1, 2, 3, 4].map(() => store.create('pi', join(drafts, id), { agent: authoring }).id);
  say(older!, '第一次');
  say(latest!, '第二次');
  say(other!, '别的会话');
  store.update(store.sessions.get(blank!)!, { firstMessage: '没发出去的一句' });
  store.sessions.get(other!)!.agent = { id: 'review', name: '代码审查', prompt: '审。' };
  for (const session of [older, latest, blank, other]) store.update(store.sessions.get(session!)!, { archived: true });
  assert.equal(await edit(id), latest);
  assert.deepEqual([older, blank, other].map(session => store.sessions.get(session!)!.archived), [true, true, true]);
});

test('a conversation the harness does not take up again stays archived and a new one opens; two pages at once get one', async t => {
  const { made, act, edit, ensure, say, gone, service: { store } } = talking(t), id = await made(), first = await edit(id);
  say(first, '审查写得短一点');
  await act({ action: 'draft-save', id });
  gone.add(first);
  const second = await edit(id);
  assert.notEqual(second, first);
  assert.deepEqual([first, second].map(session => store.sessions.get(session)!.archived), [true, undefined]);
  say(second, '再短一点');
  await act({ action: 'draft-save', id });
  await act({ action: 'draft', id });
  assert.deepEqual((await Promise.all([ensure(id), ensure(id)])).map(({ sessionId }) => sessionId), [second, second]);

  await act({ action: 'draft-save', id });
  gone.add(second);
  await act({ action: 'draft', id });
  const [third, same] = (await Promise.all([ensure(id), ensure(id)])).map(({ sessionId }) => sessionId);
  assert.equal(third, same);
  assert.deepEqual([second, third].map(session => store.sessions.get(session!)!.archived), [true, undefined]);
});

test('changes discarded while the last conversation was being taken up again leave none open and keep it', async t => {
  let arrived = () => {}, go = () => {};
  const asked = new Promise<void>(done => { arrived = done; }), ready = new Promise<void>(done => { go = done; });
  const w = world(t, undefined, async ({ onExit }) => {
    arrived();
    await ready;
    return { async prompt() {}, async deliver() {}, async abort() {}, close() { setImmediate(() => onExit()); } } as Awaited<ReturnType<Adapter['start']>>;
  }), { act, ensure, made, read } = w, id = await made(), { store } = w.service;
  await act({ action: 'draft', id });
  const { sessionId } = await ensure(id);
  store.append(sessionId, { role: 'user', content: [{ type: 'text', text: '审查写得短一点' }] });
  await act({ action: 'draft-save', id });
  await act({ action: 'draft', id });
  const opening = ensure(id).catch(() => undefined);
  await asked;
  const dropped = act({ action: 'draft-drop', id });
  go();
  await Promise.all([dropped, opening]);
  assert.deepEqual([...store.sessions.values()].filter(session => !session.archived), []);
  assert.deepEqual([store.sessions.get(sessionId)!.archived, read().drafts], [true, []]);
});

test('discarding the changes of a saved agent keeps the conversation; a new draft and a deleted agent lose all of theirs', async t => {
  const { act, made, edit, say, read, drafts, sessionDir, service: { store } } = talking(t), id = await made();
  const first = await edit(id);
  say(first, '审查写得短一点');
  await act({ action: 'draft-drop', id });
  assert.deepEqual([store.sessions.get(first)!.archived, read().drafts], [true, []]);
  assert.equal(await edit(id), first);
  await act({ action: 'draft-save', id });

  const fresh = await edit(), { cwd } = store.sessions.get(fresh)!;
  say(fresh, '建一个新的');
  await act({ action: 'draft-drop', id: cwd.slice(drafts.length + 1) });
  assert.deepEqual([existsSync(sessionDir(fresh)), existsSync(sessionDir(first))], [false, true]);

  const older = store.create('pi', join(drafts, id), { agent: authoring }).id;
  store.update(store.sessions.get(older)!, { archived: true });
  await act({ action: 'delete', id });
  assert.deepEqual([first, older].map(session => existsSync(sessionDir(session))), [false, false]);
});

test('saving archives the editing session; dropping a draft archives it too, deleting its agent erases it, and nothing else', async t => {
  const w = world(t), { act, ensure, made, read, drafts } = w;
  const id = await made(), kept = await made();
  await act({ action: 'draft', id });
  const first = (await ensure(id)).sessionId, sessionDir = (session: string) => join(w.state, 'sessions', session);
  await act({ action: 'draft-save', id });
  assert.equal(w.service.store.sessions.get(first)!.archived, true);

  await act({ action: 'draft', id });
  await act({ action: 'draft', id: kept });
  const beside = w.service.store.create('pi', join(drafts, id), { agent: { id: 'review', name: '代码审查', prompt: '审。' }, startedBy: first }).id;
  const second = (await ensure(id)).sessionId, other = (await ensure(kept)).sessionId;
  assert.notEqual(second, first);
  await act({ action: 'draft-drop', id });
  assert.deepEqual([existsSync(sessionDir(second)), existsSync(sessionDir(first)), existsSync(sessionDir(other)), existsSync(sessionDir(beside))], [true, true, true, true]);
  assert.deepEqual([readdirSync(drafts), saved(read(), id)?.name], [[kept], '开发']);

  const reply = await act({ action: 'delete', id: kept });
  assert.deepEqual([saved(reply, kept), reply.drafts, existsSync(sessionDir(other))], [undefined, [], false]);
  assert.ok(saved(await act({ action: 'delete', id }), id) === undefined);
  assert.deepEqual([first, second, beside].map(session => existsSync(sessionDir(session))), [false, false, true]);
});

test('a save whose editing session does not stop changes nothing; what the AI wrote until it stopped is saved', async t => {
  const { act, made, state, service, read, write } = world(t), id = await made();
  await act({ action: 'draft', id });
  await act({ action: 'draft-change', id, change: { name: '开发二号' } });
  let stop = async (): Promise<void> => { throw new Error('会话没能停止'); };
  const { store } = service;
  const drafts = createAgentDrafts<typeof owner>({ state, agents: createAgents(state), store, erase: () => stop(),
    restore: async () => {}, archive: async (_principal, session) => { await stop(); store.update(store.sessions.get(session)!, { archived: true }); },
    start: async () => ({ harness: 'pi', start: { agent: authoring } }) });
  await drafts.ensure(owner, id);
  await assert.rejects(drafts.change(owner, { action: 'draft-save', id }), { message: '会话没能停止' });
  await assert.rejects(drafts.change(owner, { action: 'draft-drop', id }), { message: '会话没能停止' });
  assert.deepEqual([saved(read(), id)!.name, draft(read(), id).name], ['开发', '开发二号']);
  stop = async () => write(id, 'prompt.md', '最后一句');
  assert.equal(saved(await drafts.change(owner, { action: 'draft-save', id }), id)!.prompt, '最后一句');
});

test('a page that opens the draft while its session stops leaves no session behind', async t => {
  for (const action of ['draft-save', 'draft-drop'] as const) {
    const w = world(t), { act, made } = w, { store } = w.service;
    const id = (await act({ action: 'draft', ...(action === 'draft-save' && { id: await made() }) })).saved!;
    let opened = 0;
    const end = async (session: string, over: () => void) => {
      if (action === 'draft-save') over();
      if (!opened++) await drafts.ensure(owner, id);
      if (action === 'draft-drop') over();
    };
    const drafts = createAgentDrafts<typeof owner>({ state: w.state, agents: createAgents(w.state), store, restore: async () => {},
      archive: (_principal, session) => end(session, () => store.update(store.sessions.get(session)!, { archived: true })),
      erase: (_principal, session) => end(session, () => { store.sessions.delete(session); }),
      start: async () => ({ harness: 'pi', start: { agent: authoring } }) });
    await drafts.ensure(owner, id);
    if (action === 'draft-drop') store.create('pi', join(w.drafts, id), { agent: authoring });
    await drafts.change(owner, { action, id });
    assert.deepEqual([[...store.sessions.values()].filter(row => !row.archived), opened], [[], 2], action);
  }
});

test('of two pages that save a draft at once one saves it and the other hears that it is gone', async t => {
  const { act, made, ensure } = world(t), id = await made();
  await act({ action: 'draft', id });
  await ensure(id);
  const both = await Promise.allSettled([act({ action: 'draft-save', id }), act({ action: 'draft-save', id })]);
  const [refused, ...more] = both.filter(result => result.status === 'rejected');
  assert.equal(more.length, 0);
  assert.equal(refused!.reason.detail, '这份草稿已经不在了。');
});

test('an agent is deleted with a draft another page opens meanwhile, and not at all while its session does not stop', async t => {
  const w = world(t), { act, made, read } = w, { store } = w.service, id = await made(), cwd = join(w.drafts, id);
  const old = store.create('pi', cwd, { agent: authoring }).id;
  store.update(store.sessions.get(old)!, { archived: true });
  let stop = async (): Promise<unknown> => { throw new Error('会话没能停止'); };
  const drafts = createAgentDrafts<typeof owner>({ state: w.state, agents: createAgents(w.state), store, restore: async () => {},
    archive: async () => {}, erase: async (_principal, session) => { if (!store.sessions.get(session)!.archived) await stop(); store.sessions.delete(session); },
    start: async () => ({ harness: 'pi', start: { agent: authoring } }) });
  await act({ action: 'draft', id });
  await drafts.ensure(owner, id);
  await assert.rejects(drafts.change(owner, { action: 'delete', id }), { message: '会话没能停止' });
  assert.deepEqual([store.sessions.has(old), saved(read(), id)!.name], [true, '开发']);
  rmSync(cwd, { recursive: true });
  stop = async () => await drafts.change(owner, { action: 'draft', id });
  await drafts.change(owner, { action: 'delete', id });
  assert.deepEqual([[...store.sessions.values()].filter(row => row.cwd === cwd), read().drafts, saved(read(), id)], [[], [], undefined]);
});

test('files handed over become a new draft; what is wrong is refused and nothing is left', t => {
  const { service, drafts } = world(t);
  const prompt = '你负责审查。', agent = '{"name": "代审", "note": "审 PR", "access": "look"}';
  const { id, name } = service.agents.place({ prompt, agent });
  assert.equal(name, '代审');
  assert.deepEqual(service.agents.read().drafts, [{ id, name, note: '审 PR', prompt, access: 'look', fresh: true }]);
  assert.notEqual(service.agents.place({ prompt, agent }).id, id);
  for (const [input, message] of [
    [{ prompt: ' ', agent }, /提示词须有 1 到 20000 个字/], [{ prompt, agent: '{}' }, /名称须为一行文字/],
    [{ prompt, agent: '{"name": "代审", "access": "root"}' }, /没有这个权限档：root/], [{ prompt, agent: '代审' }, /不是有效的 JSON/],
  ] as const) assert.throws(() => service.agents.place(input), { httpStatus: 400, message });
  assert.equal(readdirSync(drafts).length, 2);
});

test('an older draft reads as one model', async t => {
  const { act, read, write, json } = world(t), id = (await act({ action: 'draft' })).saved!;
  write(id, 'prompt.md', '你负责审查。');
  write(id, 'agent.json', '{"name": "代审", "harness": "codex", "model": {"id": "big"}, "effort": "high", "access": "look"}');
  const models = [{ harness: 'codex', model: { id: 'big' }, effort: 'high' }];
  assert.deepEqual([draft(read(), id).models, draft(read(), id).access], [models, 'look']);
  await act({ action: 'draft-change', id, change: { note: '审 PR' } });
  assert.deepEqual(json(id), { name: '代审', note: '审 PR', models, access: 'look' });
  assert.deepEqual(saved(await act({ action: 'draft-save', id }), id)!.models, models);
});

test('a draft keeps the name and the note as they are typed; what is saved has no space around it', async t => {
  const { act } = world(t), id = (await act({ action: 'draft' })).saved!;
  for (const change of [{ name: ' ' }, { note: ' ' }, { name: '代 审 ' }, { note: ' 审 PR ' }, { prompt: '你负责审查。\n' }]) {
    assert.partialDeepStrictEqual(draft(await act({ action: 'draft-change', id, change }), id), change);
  }
  assert.partialDeepStrictEqual(saved(await act({ action: 'draft-save', id }), id), { name: '代 审', note: '审 PR', prompt: '你负责审查。\n' });
});
