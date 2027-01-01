// carries: packages/session/src/versions.ts, packages/session/src/skills.ts, packages/session/src/skill-drafts.ts, packages/session/src/session-skills.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { hasNews, type ShareOrigin, type ShareRow, type SkillChange } from '@polyforge/contract';
import { sessions, type Adapter } from '../index.ts';

const owner = { kind: 'user' } as const;
const idle: Adapter = { available: async () => true, start: async () => { throw new Error('no session starts here'); } };
const all = ['ticket-talk', 'output-format', 'lane-authoring', 'agent-authoring', 'skill-authoring', 'automation-authoring', 'project-onboarding', 'polyforge', 'polyforge-feedback'];
const bases = ['.claude/skills', '.pi/agent/skills', '.agents/skills'];

function makeRelease(root: string) {
  const station = join(root, 'releases', 'r1', 'station');
  for (const id of all) {
    const dir = join(station, 'skills', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${id} 的什么时候用\n---\n\n${id} 官方正文\n`);
  }
  return join(station, 'skills', 'polyforge');
}

function originOf(overrides: Partial<ShareOrigin> = {}): ShareOrigin {
  return {
    hub: 'team',
    user: 'usr_a',
    item: 'api-check',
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
    kind: 'skill',
    user_id: origin.user,
    user_name: origin.by,
    item: origin.item,
    name: '接口自查',
    note: '接口提测前核对',
    version: origin.version,
    hash: origin.hash,
    shared_at: origin.at,
    mine: false,
    removable: false,
    ...overrides,
  };
}

const minuteOf = (iso: string) => new Date(iso).toLocaleString('sv-SE').slice(0, 16);

function world(t: TestContext, now = '2026-12-31T10:00:00') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'shared-skills-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  const state = join(root, 'state');
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const skill = makeRelease(root);
  const open = () => sessions({ state, workspace: root, adapters: { pi: idle, claude: idle }, skill, home });
  let host = open();
  const ready = () => host.skills.ready();

  return {
    root, state, home,
    get host() { return host; },
    get shares() { return host.skills.shares; },
    ready,
    localFile: (id: string) => join(state, 'skills', id, 'SKILL.md'),
    target: (id: string, base: string) => join(home, base, id),
    read: () => host.skills.read(),
    row: (id: string) => host.skills.read().skills.find(item => item.id === id)!,
    draft: (id: string) => host.skills.read().drafts.find(item => item.id === id)!,
    versions: (id: string) => host.skills.versions(id),
    act: (input: SkillChange) => host.skills.change(owner, input),
    async restart() { host = open(); await ready(); },
    async saveBuiltin(id: string, text: string) {
      await this.act({ action: 'draft', id });
      await this.act({ action: 'draft-change', id, text });
      await this.act({ action: 'draft-save', id });
    },
    async createCustom(slug: string, name: string, when: string, text: string) {
      const id = (await this.act({ action: 'draft' })).saved!;
      await this.act({ action: 'draft-change', id, slug, name, when, text });
      await this.act({ action: 'draft-save', id });
    },
  };
}

test('published skill versions cannot be overwritten even after replacement, while unpublished versions still can', async t => {
  const w = world(t);
  await w.ready();
  await w.saveBuiltin('ticket-talk', '我的聊票一\n');
  await w.createCustom('release-check', '发布检查', '发版前用', '初版正文\n');

  for (const id of ['ticket-talk', 'release-check']) {
    await w.act({ action: 'draft', id });
    await w.act({ action: 'draft-change', id, text: '覆盖后的第一版\n' });
    assert.deepEqual(w.draft(id).save, { next: '20261231.2', overwrite: '20261231.1' });
    await w.act({ action: 'draft-save', id, overwrite: true });
    assert.deepEqual(w.versions(id).versions.map(({ version }) => version), ['20261231.1']);

    await w.shares.mark(id, '20261231.1', { hub: 'team', hash: 'h1' });
    await w.shares.mark(id, '20261231.1', { hub: 'team', hash: 'h1' });
    assert.deepEqual(w.versions(id).versions[0]!.shared, [{ hub: 'team', hash: 'h1' }]);
    assert.deepEqual(w.row(id).shared, [{ hub: 'team', hash: 'h1' }]);

    await w.act({ action: 'draft', id });
    await w.act({ action: 'draft-change', id, text: '公开后再改\n' });
    assert.deepEqual(w.draft(id).save, { next: '20261231.2' });
    await assert.rejects(w.act({ action: 'draft-save', id, overwrite: true }), { httpStatus: 409 });
    await w.act({ action: 'draft-save', id });
    assert.deepEqual(w.versions(id).versions.map(({ version }) => version), ['20261231.1', '20261231.2']);

    await w.act({ action: 'draft', id });
    await w.act({ action: 'draft-change', id, text: '第二版覆盖\n' });
    assert.deepEqual(w.draft(id).save, { next: '20261231.3', overwrite: '20261231.2' });
    await w.act({ action: 'draft-save', id, overwrite: true });
    assert.equal(w.row(id).text, '第二版覆盖\n');

    await w.shares.mark(id, '20261231.2', { hub: 'team', hash: 'h2' });
    await w.restart();
    await w.act({ action: 'use', id, version: '20261231.1' });
    await w.act({ action: 'draft', id });
    await w.act({ action: 'draft-change', id, text: '切回第一版再改\n' });
    assert.deepEqual(w.draft(id).save, { next: '20261231.3' });
    await assert.rejects(w.act({ action: 'draft-save', id, overwrite: true }), { httpStatus: 409 });
    await w.act({ action: 'draft-drop', id });
  }

  await assert.rejects(w.shares.mark('missing', '20261231.1', { hub: 'team', hash: 'h' }), { httpStatus: 404 });
  await assert.rejects(w.shares.mark('release-check', '20990101.1', { hub: 'team', hash: 'h' }), { httpStatus: 404 });
});

test('installed skill behaves as official across edits, rollback, adopt, keep, restart and delete', async t => {
  const w = world(t);
  await w.ready();
  const origin1 = originOf();
  const content1 = { name: '接口自查', when: '接口提测前用', text: '官方第一版\n' };

  const installed = await w.shares.install({ content: content1, origin: origin1 });
  assert.equal(installed.id, 'api-check');
  assert.deepEqual(await w.shares.origin('api-check'), origin1);

  const row1 = w.row('api-check');
  assert.equal(row1.builtin, false);
  assert.equal(row1.version, undefined);
  assert.deepEqual(row1.origin, origin1);
  assert.deepEqual([row1.name, row1.when, row1.text], ['接口自查', '接口提测前用', '官方第一版\n']);
  assert.deepEqual(w.versions('api-check').versions, []);
  assert.deepEqual(w.versions('api-check').official, { at: minuteOf('2026-12-30T08:00:00Z'), text: content1 });
  for (const base of bases) {
    const link = w.target('api-check', base);
    assert.equal(readlinkSync(link), join(w.state, 'skills', 'api-check'));
    assert.match(readFileSync(join(link, 'SKILL.md'), 'utf8'), /^---\nname: api-check\ndescription: "接口提测前用"\n---\n\n官方第一版\n$/);
  }

  await w.restart();
  assert.equal(w.row('api-check').version, undefined);
  assert.deepEqual(w.versions('api-check').versions, []);
  assert.deepEqual(w.row('api-check').origin, origin1);

  await w.act({ action: 'draft', id: 'api-check' });
  await w.act({ action: 'draft-change', id: 'api-check', name: '接口自查本地', when: '改接口时用', text: '我的本地修改\n' });
  assert.deepEqual(w.draft('api-check').save, { next: '20261231.1' });
  await assert.rejects(w.act({ action: 'draft-save', id: 'api-check', overwrite: true }), { httpStatus: 409 });
  await w.act({ action: 'draft-save', id: 'api-check' });

  assert.equal(w.row('api-check').version, '20261231.1');
  assert.deepEqual([w.row('api-check').name, w.row('api-check').when, w.row('api-check').text], ['接口自查本地', '改接口时用', '我的本地修改\n']);
  assert.deepEqual(w.row('api-check').origin, origin1);
  assert.deepEqual(w.versions('api-check').official?.text, content1);
  assert.match(readFileSync(w.localFile('api-check'), 'utf8'), /description: "改接口时用"\n---\n\n我的本地修改\n$/);

  await w.act({ action: 'use', id: 'api-check' });
  assert.equal(w.row('api-check').version, undefined);
  assert.deepEqual([w.row('api-check').name, w.row('api-check').when, w.row('api-check').text], ['接口自查', '接口提测前用', '官方第一版\n']);
  assert.match(readFileSync(w.localFile('api-check'), 'utf8'), /description: "接口提测前用"\n---\n\n官方第一版\n$/);

  await w.act({ action: 'use', id: 'api-check', version: '20261231.1' });
  assert.equal(w.row('api-check').text, '我的本地修改\n');

  const content2 = { name: '接口自查', when: '接口提测和回滚前用', text: '官方第二版\n' };
  const origin2 = originOf({ version: '20261231.2', at: '2026-12-31T09:00:00Z', hash: 'hash-v2' });
  const diff = await w.shares.compare('api-check', content2);
  assert.deepEqual(diff.news.map(({ part }) => part), ['when', 'text']);
  assert.deepEqual(diff.mine.map(({ part }) => part), ['name', 'when', 'text']);
  assert.equal(w.row('api-check').text, '我的本地修改\n');

  await w.shares.keep('api-check', 'hash-v2');
  assert.equal(hasNews('skill', w.row('api-check').origin, [rowOf(origin2)]), undefined);
  assert.equal(hasNews('skill', w.row('api-check').origin, [rowOf(originOf({ hash: 'hash-v3' }))])?.hash, 'hash-v3');

  await w.restart();
  assert.equal(w.row('api-check').origin?.seen, 'hash-v2');
  assert.equal(hasNews('skill', w.row('api-check').origin, [rowOf(origin2)]), undefined);

  await w.shares.adopt('api-check', content2, origin2);
  assert.equal(w.row('api-check').version, undefined);
  assert.deepEqual([w.row('api-check').name, w.row('api-check').when, w.row('api-check').text], ['接口自查', '接口提测和回滚前用', '官方第二版\n']);
  assert.deepEqual(w.row('api-check').origin, origin2);
  assert.equal(w.row('api-check').origin?.seen, undefined);
  assert.deepEqual(w.versions('api-check').versions.map(({ version }) => version), ['20261231.1']);
  assert.deepEqual(w.versions('api-check').official, { at: minuteOf('2026-12-31T09:00:00Z'), text: content2 });
  assert.match(readFileSync(w.localFile('api-check'), 'utf8'), /description: "接口提测和回滚前用"\n---\n\n官方第二版\n$/);

  await w.restart();
  assert.equal(w.row('api-check').version, undefined);
  assert.equal(w.row('api-check').text, '官方第二版\n');
  assert.deepEqual(w.versions('api-check').versions.map(({ version }) => version), ['20261231.1']);

  await w.act({ action: 'delete', id: 'api-check' });
  assert.equal(w.read().skills.find(item => item.id === 'api-check'), undefined);
  assert.equal(existsSync(w.localFile('api-check')), false);
  for (const base of bases) assert.equal(existsSync(w.target('api-check', base)), false);
});

test('skill take handles custom and builtin versions, refuses fixed skills, and install validates slugs and collisions', async t => {
  const w = world(t);
  await w.ready();
  await w.saveBuiltin('ticket-talk', '改过的聊票\n');
  const longWhen = '发'.repeat(400);
  await w.createCustom('my-skill', '我的技能', longWhen, '第一版正文\n');
  await w.act({ action: 'draft', id: 'my-skill' });
  await w.act({ action: 'draft-change', id: 'my-skill', text: '第二版正文\n' });
  await w.act({ action: 'draft-save', id: 'my-skill' });

  const takenBuiltin = await w.shares.take('ticket-talk', '20261231.1');
  assert.deepEqual(takenBuiltin, {
    item: 'ticket-talk',
    name: '聊票',
    note: '把想法聊清楚，写成工单',
    version: '20261231.1',
    content: { name: '聊票', when: 'ticket-talk 的什么时候用', text: '改过的聊票\n' },
  });

  const takenCustom = await w.shares.take('my-skill', '20261231.1');
  assert.equal(takenCustom.item, 'my-skill');
  assert.equal(takenCustom.name, '我的技能');
  assert.equal(takenCustom.version, '20261231.1');
  assert.ok(Buffer.byteLength(takenCustom.note, 'utf8') <= 1024);
  assert.deepEqual(takenCustom.content, { name: '我的技能', when: longWhen, text: '第一版正文\n' });

  await assert.rejects(w.shares.take('polyforge', '20261231.1'), { httpStatus: 409 });
  await assert.rejects(w.shares.take('polyforge-feedback', '20261231.1'), { httpStatus: 409 });
  await assert.rejects(w.shares.take('ticket-talk', 'official'), { httpStatus: 404 });
  await assert.rejects(w.shares.take('missing', '20261231.1'), { httpStatus: 404 });

  const takenFolder = w.target('folder-hit', '.claude/skills');
  mkdirSync(takenFolder, { recursive: true });
  writeFileSync(join(takenFolder, 'SKILL.md'), 'operator\n');

  const brokenLink = w.target('broken-hit', '.agents/skills');
  mkdirSync(dirname(brokenLink), { recursive: true });
  symlinkSync(join(w.root, 'no-such-dir'), brokenLink);

  const settingsBefore = readFileSync(join(w.state, 'skills.json'), 'utf8');
  const isTaken = (error: unknown) => {
    const err = error as { httpStatus?: number; extra?: { toJSON(): { reason?: string } } };
    return err.httpStatus === 409 && err.extra?.toJSON().reason === 'taken';
  };
  for (const slug of ['ticket-talk', 'polyforge', 'my-skill', 'folder-hit', 'broken-hit']) {
    await assert.rejects(
      w.shares.install({ content: { name: '聊票', when: '什么时候用', text: '正文\n' }, origin: originOf({ item: slug }) }),
      isTaken,
    );
  }
  await assert.rejects(
    w.shares.install({ content: { name: '坏调用名', when: '什么时候用', text: '正文\n' }, origin: originOf({ item: 'Bad_Slug' }) }),
    { httpStatus: 400 },
  );
  await assert.rejects(
    w.shares.install({ content: { name: '', when: '什么时候用', text: '正文\n' }, origin: originOf({ item: 'valid-slug' }) }),
    { httpStatus: 400 },
  );
  assert.equal(readFileSync(join(w.state, 'skills.json'), 'utf8'), settingsBefore);

  const renamed = await w.shares.install(
    { content: { name: '聊票', when: '聊票时用', text: '团队聊票\n' }, origin: originOf({ item: 'ticket-talk' }) },
    'team-ticket-talk',
  );
  assert.equal(renamed.id, 'team-ticket-talk');
  assert.equal(w.row('team-ticket-talk').name, '聊票');
  assert.equal(w.row('team-ticket-talk').when, '聊票时用');
  assert.equal(w.row('ticket-talk').text, '改过的聊票\n');

  await assert.rejects(w.shares.compare('my-skill', { name: 'a', when: 'b', text: 'c' }), { httpStatus: 409 });
  await assert.rejects(w.shares.adopt('my-skill', { name: 'a', when: 'b', text: 'c' }, originOf()), { httpStatus: 409 });
  await assert.rejects(w.shares.keep('my-skill', 'h2'), { httpStatus: 409 });
});
