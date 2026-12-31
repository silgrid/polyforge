// carries: packages/session/src/versions.ts, packages/session/src/agents.ts, packages/session/src/agent-drafts.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { hasNews, type AgentChange, type ShareOrigin, type ShareRow } from '@polyforge/contract';
import { sessions, type Adapter } from '../index.ts';

const idle: Adapter = { available: async () => true, start: async () => { throw new Error('no session starts here'); } };
const user = { kind: 'user' } as const;

function originOf(overrides: Partial<ShareOrigin> = {}): ShareOrigin {
  return {
    hub: 'team',
    user: 'usr_a',
    item: 'team-review',
    by: '小满',
    version: '20261230.1',
    at: '2026-12-30T08:00:00Z',
    hash: 'hash-v1',
    ...overrides,
  };
}

function rowOf(origin: ShareOrigin, overrides: Partial<ShareRow> = {}): ShareRow {
  return {
    hub: origin.hub,
    kind: 'agent',
    user_id: origin.user,
    user_name: origin.by,
    item: origin.item,
    name: '接口审阅',
    note: '上线前审阅接口',
    version: origin.version,
    hash: origin.hash,
    shared_at: origin.at,
    mine: false,
    removable: false,
    ...overrides,
  };
}

function world(t: TestContext, now = '2026-12-31T10:00:00') {
  const state = mkdtempSync(join(tmpdir(), 'shared-agents-'));
  const file = join(state, 'agents.json');
  t.after(() => rmSync(state, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });

  const open = () => sessions({ state, workspace: state, adapters: { pi: idle, claude: idle } });
  let host = open();
  const restart = () => { host = open(); };
  const act = (input: AgentChange) => host.agents.change(user, input);
  const versions = (id: string) => host.agents.versions(id);

  async function begin(id: string, prompt: string) {
    await act({ action: 'draft', id });
    await act({ action: 'draft-change', id, change: { prompt } });
  }
  async function save(id: string, prompt: string) {
    await begin(id, prompt);
    await act({ action: 'draft-save', id });
  }
  async function createOwn(name: string, prompt: string, extra: Record<string, unknown> = {}) {
    const id = (await act({ action: 'draft' })).saved!;
    await act({ action: 'draft-change', id, change: { name } });
    await act({ action: 'draft-change', id, change: { prompt } });
    for (const [key, value] of Object.entries(extra)) {
      await act({ action: 'draft-change', id, change: { [key]: value } as never });
    }
    await act({ action: 'draft-save', id });
    return id;
  }

  return {
    state, file, act, restart, versions, begin, save, createOwn,
    get host() { return host; },
    get shares() { return host.agents.shares; },
    agent: (id: string) => host.agents.read().agents.find(row => row.id === id)!,
    draft: (id: string) => host.agents.read().drafts.find(row => row.id === id)!,
    names: (id: string) => versions(id).versions.map(({ version }) => version),
    use: (id: string, version?: string) => act({ action: 'use', id, version }),
  };
}

test('published agent versions cannot be overwritten even after replacement, while unpublished versions still can', async t => {
  const w = world(t);
  const ownId = await w.createOwn('发布助手', '初版提示词', { note: '帮我核对发布' });
  await w.save('coder', '我的写代码一');

  for (const id of [ownId, 'coder']) {
    await w.begin(id, '覆盖前的改写');
    assert.deepEqual(w.draft(id).save, { next: '20261231.2', overwrite: '20261231.1' });
    await w.act({ action: 'draft-save', id, overwrite: true });
    assert.deepEqual(w.names(id), ['20261231.1']);

    w.shares.mark(id, '20261231.1', { hub: 'team', hash: 'h1' });
    w.shares.mark(id, '20261231.1', { hub: 'team', hash: 'h1' });
    w.shares.mark(id, '20261231.1', { hub: 'lab', hash: 'h1' });

    assert.deepEqual(w.versions(id).versions[0]!.shared, [
      { hub: 'team', hash: 'h1' },
      { hub: 'lab', hash: 'h1' },
    ]);
    assert.deepEqual(w.agent(id).shared, [
      { hub: 'team', hash: 'h1' },
      { hub: 'lab', hash: 'h1' },
    ]);

    await w.begin(id, '公开后再改');
    assert.deepEqual(w.draft(id).save, { next: '20261231.2' });
    await assert.rejects(w.act({ action: 'draft-save', id, overwrite: true }), { httpStatus: 409 });
    await w.act({ action: 'draft-save', id });
    assert.deepEqual(w.names(id), ['20261231.1', '20261231.2']);

    await w.begin(id, '第二版覆盖');
    assert.deepEqual(w.draft(id).save, { next: '20261231.3', overwrite: '20261231.2' });
    await w.act({ action: 'draft-save', id, overwrite: true });
    assert.equal(w.agent(id).prompt, '第二版覆盖');

    w.shares.mark(id, '20261231.2', { hub: 'team', hash: 'h2' });
    w.restart();
    await w.use(id, '20261231.1');
    await w.begin(id, '退回第一版后再改');
    assert.deepEqual(w.draft(id).save, { next: '20261231.3' });
    await assert.rejects(w.act({ action: 'draft-save', id, overwrite: true }), { httpStatus: 409 });
    await w.act({ action: 'draft-drop', id });
  }

  assert.throws(() => w.shares.mark('missing', '20261231.1', { hub: 'team', hash: 'h' }), { httpStatus: 404 });
  assert.throws(() => w.shares.mark(ownId, '20990101.1', { hub: 'team', hash: 'h' }), { httpStatus: 404 });
});

test('installed agent behaves as official across edits, rollback, adopt, keep, restart and delete', async t => {
  const w = world(t);
  const origin1 = originOf();
  const content1 = { note: '审阅接口', prompt: '官方第一版', opening: '请审阅接口' };

  const installed = w.shares.install({ name: '接口审阅', content: content1, origin: origin1 });
  assert.equal(installed.id, 'team-review');
  assert.deepEqual(w.shares.origin('team-review'), origin1);

  const row1 = w.agent('team-review');
  assert.equal(row1.builtin, false);
  assert.equal(row1.version, undefined);
  assert.deepEqual(row1.origin, origin1);
  assert.deepEqual([row1.name, row1.note, row1.prompt, row1.opening], ['接口审阅', '审阅接口', '官方第一版', '请审阅接口']);
  assert.deepEqual([row1.models, row1.access, row1.callable, row1.public, row1.onDuty, row1.handover], [undefined, undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual(w.versions('team-review').versions, []);
  assert.deepEqual(w.versions('team-review').official, { at: origin1.at, text: content1 });

  w.restart();
  assert.equal(w.agent('team-review').version, undefined);
  assert.deepEqual(w.versions('team-review').versions, []);
  assert.deepEqual(w.agent('team-review').origin, origin1);

  await w.act({ action: 'draft', id: 'team-review' });
  await w.act({ action: 'draft-change', id: 'team-review', change: { callable: true } });
  await w.act({ action: 'draft-save', id: 'team-review' });
  assert.equal(w.agent('team-review').callable, true);
  assert.equal(w.agent('team-review').version, undefined);
  assert.deepEqual(w.agent('team-review').origin, origin1);

  await w.begin('team-review', '我的本地修改');
  assert.deepEqual(w.draft('team-review').save, { next: '20261231.1' });
  await assert.rejects(w.act({ action: 'draft-save', id: 'team-review', overwrite: true }), { httpStatus: 409 });
  await w.act({ action: 'draft-save', id: 'team-review' });

  assert.equal(w.agent('team-review').version, '20261231.1');
  assert.equal(w.agent('team-review').prompt, '我的本地修改');
  assert.deepEqual(w.agent('team-review').origin, origin1);
  assert.deepEqual(w.versions('team-review').official?.text, content1);
  assert.deepEqual(w.versions('team-review').versions[0]!.changes.map(({ part }) => part), ['prompt']);

  await w.use('team-review');
  assert.equal(w.agent('team-review').version, undefined);
  assert.equal(w.agent('team-review').prompt, '官方第一版');

  await w.use('team-review', '20261231.1');
  assert.equal(w.agent('team-review').prompt, '我的本地修改');

  const content2 = { note: '审阅接口与兼容', prompt: '官方第二版', opening: '请审阅接口' };
  const origin2 = originOf({ version: '20261231.2', at: '2026-12-31T09:00:00Z', hash: 'hash-v2' });
  const diff = w.shares.compare('team-review', content2);
  assert.deepEqual(diff.news.map(({ part }) => part), ['note', 'prompt']);
  assert.deepEqual(diff.mine.map(({ part }) => part), ['note', 'prompt']);
  assert.equal(w.agent('team-review').prompt, '我的本地修改');

  w.shares.keep('team-review', 'hash-v2');
  assert.equal(hasNews('agent', w.agent('team-review').origin, [rowOf(origin2)]), undefined);
  assert.equal(hasNews('agent', w.agent('team-review').origin, [rowOf(originOf({ hash: 'hash-v3' }))])?.hash, 'hash-v3');

  w.restart();
  assert.equal(w.agent('team-review').origin?.seen, 'hash-v2');
  assert.equal(hasNews('agent', w.agent('team-review').origin, [rowOf(origin2)]), undefined);

  w.shares.adopt('team-review', content2, origin2);
  assert.equal(w.agent('team-review').version, undefined);
  assert.equal(w.agent('team-review').prompt, '官方第二版');
  assert.equal(w.agent('team-review').note, '审阅接口与兼容');
  assert.deepEqual(w.agent('team-review').origin, origin2);
  assert.equal(w.agent('team-review').origin?.seen, undefined);
  assert.deepEqual(w.names('team-review'), ['20261231.1']);
  assert.deepEqual(w.versions('team-review').official, { at: origin2.at, text: content2 });

  w.restart();
  assert.equal(w.agent('team-review').version, undefined);
  assert.equal(w.agent('team-review').prompt, '官方第二版');
  assert.deepEqual(w.names('team-review'), ['20261231.1']);

  await w.act({ action: 'delete', id: 'team-review' });
  assert.equal(w.host.agents.read().agents.find(row => row.id === 'team-review'), undefined);
  assert.throws(() => w.versions('team-review'), { httpStatus: 404 });
});

test('agent take strips private settings, install checks collisions and ids, and invalid content writes nothing', async t => {
  const w = world(t);
  const id = await w.createOwn('接口审阅', '第一版提示词', {
    note: '审阅接口',
    opening: '默认开场',
    openings: { 'team/demo': '只给 demo 的开场' },
    callable: true,
    public: true,
    picks: { models: [{ harness: 'pi' }], access: 'look' },
  });
  await w.save(id, '第二版提示词');

  const takenV1 = w.shares.take(id, '20261231.1');
  assert.deepEqual(takenV1, {
    item: id,
    name: '接口审阅',
    note: '审阅接口',
    content: { note: '审阅接口', prompt: '第一版提示词', opening: '默认开场' },
  });
  assert.equal('openings' in takenV1.content, false);
  assert.equal('models' in takenV1.content, false);
  assert.equal('access' in takenV1.content, false);
  assert.equal('callable' in takenV1.content, false);

  await w.save('liaison', '改过联络员');
  assert.throws(() => w.shares.take('liaison', '20261231.1'), { httpStatus: 409 });
  assert.throws(() => w.shares.take('coder', 'official'), { httpStatus: 404 });
  assert.throws(() => w.shares.take('missing', '20261231.1'), { httpStatus: 404 });

  const beforeFile = readFileSync(w.file, 'utf8');
  const isTaken = (error: unknown) => {
    const err = error as { httpStatus?: number; extra?: { toJSON(): { reason?: string } } };
    return err.httpStatus === 409 && err.extra?.toJSON().reason === 'taken';
  };
  assert.throws(
    () => w.shares.install({ name: '写代码', content: { note: '', prompt: '正文' }, origin: originOf({ item: 'coder' }) }),
    isTaken,
  );
  assert.throws(
    () => w.shares.install({ name: '接口审阅', content: { note: '', prompt: '正文' }, origin: originOf({ item: 'other' }) }),
    isTaken,
  );
  assert.throws(
    () => w.shares.install({ name: '坏内容', content: { note: '说明', prompt: '   ' }, origin: originOf({ item: 'bad-1' }) }),
    { httpStatus: 400 },
  );
  assert.throws(
    () => w.shares.install({ name: '非对象', content: 'plain text', origin: originOf({ item: 'bad-2' }) }),
    { httpStatus: 400 },
  );
  assert.equal(readFileSync(w.file, 'utf8'), beforeFile);

  const renamed = w.shares.install(
    { name: '写代码', content: { note: '团队版', prompt: '团队写代码' }, origin: originOf({ item: 'coder' }) },
    '团队写代码',
  );
  assert.notEqual(renamed.id, 'coder');
  assert.equal(w.agent(renamed.id).name, '团队写代码');
  assert.equal(w.agent('coder').name, '写代码');

  const unsafe = w.shares.install({
    name: '中文编号来源',
    content: { note: '说明', prompt: '正文' },
    origin: originOf({ item: '../中文' }),
  });
  assert.match(unsafe.id, /^[0-9a-f-]{36}$/);

  const reserved = w.shares.install({
    name: '保留编号来源',
    content: { note: '说明', prompt: '正文' },
    origin: originOf({ item: 'authoring' }),
  });
  assert.notEqual(reserved.id, 'authoring');

  assert.throws(() => w.shares.compare(id, { note: '', prompt: 'x' }), { httpStatus: 409 });
  assert.throws(() => w.shares.adopt(id, { note: '', prompt: 'x' }, originOf()), { httpStatus: 409 });
  assert.throws(() => w.shares.keep(id, 'h2'), { httpStatus: 409 });
});
