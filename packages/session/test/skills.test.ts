// carries: packages/session/src/skills.ts, packages/session/src/skill-drafts.ts, packages/session/src/draft-files.ts, packages/session/src/session-skills.ts, packages/session/src/adapters/session-rules.ts, packages/session/src/service/pages.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { SkillChange } from '@polyforge/contract';
import { sessions, SKILL_DRAFT_RULES, type Adapter } from '../index.ts';
import { linkSessionSkills, skillTargets } from '../src/session-skills.ts';
import { skillAuthoring } from '../src/skill-drafts.ts';
import { createSkills } from '../src/skills.ts';

const owner = { kind: 'user' } as const;
const idle: Adapter = { available: async () => true, start: async () => { throw new Error('no session starts here'); } };
const editable = ['ticket-talk', 'lane-authoring', 'agent-authoring', 'skill-authoring', 'automation-authoring'];
const fixed = ['polyforge'];
const all = [...editable, ...fixed];
const bases = ['.claude/skills', '.pi/agent/skills', '.agents/skills'];

function officialText(id: string, description = `${id} 的什么时候用`, body = `${id} 官方正文\n`) {
  return `---\nname: ${id}\ndescription: ${description}\n---\n\n${body}`;
}
function headerOf(id: string, description = `${id} 的什么时候用`) {
  return `---\nname: ${id}\ndescription: ${description}\n---\n`;
}
function makeRelease(root: string, name: string, spec: Record<string, { description?: string; body?: string }> = {}) {
  const station = join(root, 'releases', name, 'station');
  for (const id of all) {
    const dir = join(station, 'skills', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), officialText(id, spec[id]?.description, spec[id]?.body));
  }
  return join(station, 'skills', 'polyforge');
}

function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'skills-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state'), home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  let skill = makeRelease(root, 'r1');
  const open = () => sessions({ state, workspace: root, adapters: { pi: idle, claude: idle }, skill, home });
  let host = open();
  const ready = () => host.skills.ready();
  const skillDir = () => skill;
  const officialDir = (id: string) => join(dirname(skill), id);
  const localFile = (id: string) => join(state, 'skills', id, 'SKILL.md');
  const target = (id: string, base: string) => join(home, base, id);
  const read = () => host.skills.read();
  const row = (id: string) => read().skills.find(item => item.id === id)!;
  return {
    root, state, home, skillDir, officialDir, localFile, target, read, row,
    get host() { return host; },
    ready,
    act: (input: SkillChange) => host.skills.change(owner, input),
    versions: (id: string) => host.skills.versions(id),
    ensure: (id: string) => host.ensure(owner, { type: 'ensure_session', skill: id }),
    async restart() { host = open(); await ready(); },
    async startFromSource() {
      skill = join(root, 'checkout', 'apps', 'station', 'src', 'skills', 'polyforge');
      host = open();
      await ready();
    },
    async newRelease(name: string, spec: Record<string, { description?: string; body?: string }> = {}, without?: string) {
      skill = makeRelease(root, name, spec);
      if (without) rmSync(join(dirname(skill), without), { recursive: true });
      host = open();
      await ready();
    },
    async save(id: string, text: string, anyway?: true) {
      await this.act({ action: 'draft', id });
      await this.act({ action: 'draft-change', id, text });
      return this.act({ action: 'draft-save', id, ...(anyway && { anyway }) });
    },
  };
}

test('a saved skill is what every harness directory reads', async t => {
  const w = world(t);
  await w.ready();
  const body = '我改过的正文\n';
  const reply = await w.save('ticket-talk', body);
  assert.equal(reply.saved, 'ticket-talk');
  assert.equal(w.row('ticket-talk').text, body);
  assert.match(w.row('ticket-talk').version!, /^\d{8}\.1$/);
  for (const base of bases) {
    const link = w.target('ticket-talk', base);
    assert.equal(readlinkSync(link), join(w.state, 'skills', 'ticket-talk'));
    assert.equal(readFileSync(join(link, 'SKILL.md'), 'utf8'), `${headerOf('ticket-talk')}\n${body}`);
  }
});

test('any version can be used again and none goes', async t => {
  const w = world(t);
  await w.ready();
  await w.save('ticket-talk', '一\n');
  await w.save('ticket-talk', '二\n');
  const [first, second] = w.versions('ticket-talk').versions.map(({ version }) => version);
  assert.notEqual(first, second);
  await w.act({ action: 'use', id: 'ticket-talk', version: first });
  assert.equal(w.row('ticket-talk').text, '一\n');
  assert.equal(readFileSync(w.localFile('ticket-talk'), 'utf8'), `${headerOf('ticket-talk')}\n一\n`);
  await w.act({ action: 'use', id: 'ticket-talk' });
  assert.equal(w.row('ticket-talk').text, 'ticket-talk 官方正文\n');
  assert.equal(w.row('ticket-talk').version, undefined);
  assert.equal(existsSync(w.localFile('ticket-talk')), false);
  for (const base of bases) assert.equal(readlinkSync(w.target('ticket-talk', base)), w.officialDir('ticket-talk'));
  await w.act({ action: 'use', id: 'ticket-talk', version: first });
  for (const base of bases) assert.equal(readlinkSync(w.target('ticket-talk', base)), join(w.state, 'skills', 'ticket-talk'));
  assert.deepEqual(w.versions('ticket-talk').versions.map(({ version }) => version), [first, second]);
  await assert.rejects(w.act({ action: 'use', id: 'ticket-talk', version: '20200101.1' }), { httpStatus: 404, detail: '没有这个版本。' });
  await assert.rejects(w.act({ action: 'use', id: 'gone' }), { httpStatus: 404, detail: '没有这个技能。' });
  assert.throws(() => w.versions('gone'), { httpStatus: 404, detail: '没有这个技能。' });
});

test('a save cut off is finished when the host starts', async t => {
  const w = world(t);
  await w.ready();
  await w.save('ticket-talk', '一\n');
  rmSync(join(w.state, 'skills'), { recursive: true, force: true });
  for (const base of bases) {
    const link = w.target('ticket-talk', base);
    rmSync(link, { force: true });
    symlinkSync(w.officialDir('ticket-talk'), link);
  }
  await w.restart();
  assert.equal(readFileSync(w.localFile('ticket-talk'), 'utf8'), `${headerOf('ticket-talk')}\n一\n`);
  for (const base of bases) {
    const link = w.target('ticket-talk', base);
    assert.equal(readlinkSync(link), join(w.state, 'skills', 'ticket-talk'));
    assert.equal(readFileSync(join(link, 'SKILL.md'), 'utf8'), `${headerOf('ticket-talk')}\n一\n`);
  }
});

test('a place that could not be linked is named', async t => {
  const w = world(t);
  await w.ready();
  rmSync(join(w.home, '.pi', 'agent', 'skills'), { recursive: true, force: true });
  await mkdirSync(join(w.home, '.pi', 'agent'), { recursive: true });
  writeFileSync(join(w.home, '.pi', 'agent', 'skills'), 'not a directory\n');
  await w.save('ticket-talk', '一\n');
  const one = w.row('ticket-talk');
  assert.equal(one.text, '一\n');
  assert.equal(one.unlinked?.length, 1);
  assert.match(one.unlinked![0]!.place, /~\/\.pi\/agent\/skills\/ticket-talk$/);
  assert.ok(one.unlinked![0]!.why.length > 0);
  assert.equal(readlinkSync(w.target('ticket-talk', '.claude/skills')), join(w.state, 'skills', 'ticket-talk'));
  rmSync(join(w.home, '.pi', 'agent', 'skills'));
  await w.restart();
  assert.equal(w.row('ticket-talk').unlinked, undefined);
  assert.equal(readlinkSync(w.target('ticket-talk', '.pi/agent/skills')), join(w.state, 'skills', 'ticket-talk'));
});

test('a skill never changed follows the new release', async t => {
  const w = world(t);
  await w.ready();
  await w.newRelease('r2', { 'ticket-talk': { description: '新版说明', body: '新官方正文\n' } });
  const one = w.row('ticket-talk');
  assert.equal(one.text, '新官方正文\n');
  assert.equal(one.when, '新版说明');
  assert.equal(one.version, undefined);
  assert.equal(one.news, undefined);
  for (const base of bases) assert.equal(readlinkSync(w.target('ticket-talk', base)), w.officialDir('ticket-talk'));
  assert.equal(readFileSync(join(w.target('ticket-talk', '.claude/skills'), 'SKILL.md'), 'utf8'),
    officialText('ticket-talk', '新版说明', '新官方正文\n'));
});

test('a changed one keeps its text, takes the new header and tells of the update', async t => {
  const w = world(t);
  await w.ready();
  await w.save('ticket-talk', '我的正文\n');
  await w.newRelease('r2', { 'ticket-talk': { description: '新版说明', body: '新官方正文\n' } });
  const one = w.row('ticket-talk');
  assert.equal(one.text, '我的正文\n');
  assert.equal(one.when, '新版说明');
  assert.equal(one.news, true);
  assert.equal(readlinkSync(w.target('ticket-talk', '.claude/skills')), join(w.state, 'skills', 'ticket-talk'));
  assert.equal(readFileSync(w.localFile('ticket-talk'), 'utf8'), `${headerOf('ticket-talk', '新版说明')}\n我的正文\n`);
  const reply = w.versions('ticket-talk');
  assert.ok(reply.news!.some(change => change.lines.some(line => line.change === 'remove' && line.text.includes('官方正文'))));
  assert.deepEqual(reply.official!.text, { text: '新官方正文\n' });
  await w.act({ action: 'keep', id: 'ticket-talk' });
  assert.equal(w.row('ticket-talk').news, undefined);
  assert.equal(w.versions('ticket-talk').news, undefined);
  await w.restart();
  assert.equal(w.row('ticket-talk').news, undefined);
  assert.equal(w.row('ticket-talk').text, '我的正文\n');
});

test('a new header alone is no news', async t => {
  const w = world(t);
  await w.ready();
  await w.save('ticket-talk', '我的正文\n');
  await w.newRelease('r2', { 'ticket-talk': { description: '只改说明', body: 'ticket-talk 官方正文\n' } });
  const one = w.row('ticket-talk');
  assert.equal(one.text, '我的正文\n');
  assert.equal(one.when, '只改说明');
  assert.equal(one.news, undefined);
  assert.equal(readlinkSync(w.target('ticket-talk', '.claude/skills')), join(w.state, 'skills', 'ticket-talk'));
  assert.equal(readFileSync(w.localFile('ticket-talk'), 'utf8'), `${headerOf('ticket-talk', '只改说明')}\n我的正文\n`);
  assert.equal(w.versions('ticket-talk').news, undefined);
});

test('the fixed skill refuses an edit and says why', async t => {
  const w = world(t);
  await w.ready();
  for (const id of fixed) {
    const one = w.row(id);
    assert.ok(one.fixed);
    for (const input of [
      { action: 'draft', id }, { action: 'draft-change', id, text: '改' }, { action: 'draft-save', id },
      { action: 'draft-drop', id }, { action: 'use', id, version: '20260101.1' }, { action: 'keep', id },
    ] as SkillChange[]) {
      await assert.rejects(w.act(input), { httpStatus: 409, detail: one.fixed });
    }
    assert.equal(w.row(id).text, `${id} 官方正文\n`);
    assert.equal(readlinkSync(w.target(id, '.claude/skills')), w.officialDir(id));
  }
  assert.deepEqual(w.read().drafts, []);
  assert.deepEqual(w.read().skills.filter(row => !row.fixed).map(({ id }) => id), editable);
});

test('a skill of the user by the same name is left alone and named', async t => {
  const w = world(t);
  await w.ready();
  const ownDir = w.target('ticket-talk', '.claude/skills');
  rmSync(ownDir, { recursive: true, force: true });
  mkdirSync(ownDir, { recursive: true });
  writeFileSync(join(ownDir, 'SKILL.md'), '用户自己的\n');
  const elsewhere = join(w.root, 'elsewhere', 'ticket-talk');
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, 'SKILL.md'), '别处链过来的\n');
  rmSync(w.target('ticket-talk', '.pi/agent/skills'), { recursive: true, force: true });
  mkdirSync(dirname(w.target('ticket-talk', '.pi/agent/skills')), { recursive: true });
  symlinkSync(elsewhere, w.target('ticket-talk', '.pi/agent/skills'));
  await w.restart();
  assert.deepEqual(w.row('ticket-talk').places, ['~/.claude/skills/ticket-talk', '~/.pi/agent/skills/ticket-talk']);
  await w.save('ticket-talk', '改过的\n');
  assert.equal(readFileSync(join(ownDir, 'SKILL.md'), 'utf8'), '用户自己的\n');
  assert.equal(readlinkSync(w.target('ticket-talk', '.pi/agent/skills')), elsewhere);
  assert.equal(readlinkSync(w.target('ticket-talk', '.agents/skills')), join(w.state, 'skills', 'ticket-talk'));
  assert.deepEqual(w.row('ticket-talk').places, ['~/.claude/skills/ticket-talk', '~/.pi/agent/skills/ticket-talk']);
});

test('the links of a changed skill stay under the rules of an older host', async t => {
  const w = world(t);
  await w.ready();
  await w.save('ticket-talk', '改过的\n');
  const links = await linkSessionSkills({ skill: w.skillDir(), home: w.home });
  assert.deepEqual(links.filter(link => basename(link.target) === 'ticket-talk').map(({ outcome }) => outcome), ['kept', 'kept', 'kept']);
  for (const base of bases) assert.equal(readlinkSync(w.target('ticket-talk', base)), join(w.state, 'skills', 'ticket-talk'));
});

test("a skill's editing session has its own rules, stays off lists, and closes on save", async t => {
  const w = world(t);
  await w.ready();
  await w.act({ action: 'draft', id: 'ticket-talk' });
  const { sessionId } = await w.ensure('ticket-talk') as { sessionId: string };
  const session = w.host.store.sessions.get(sessionId)!;
  assert.equal(session.agent!.id, skillAuthoring.id);
  assert.equal(session.agent!.prompt, SKILL_DRAFT_RULES);
  assert.equal(w.host.rows(owner).sessions.some(row => row.id === sessionId), false);
  assert.deepEqual(skillTargets(w.home, 'ticket-talk').length, 3);
  await w.act({ action: 'draft-change', id: 'ticket-talk', text: '改过的\n' });
  await w.act({ action: 'draft-save', id: 'ticket-talk' });
  assert.equal(w.host.store.sessions.get(sessionId)!.archived, true);
  await assert.rejects(w.ensure('ticket-talk'), { httpStatus: 404, detail: '这份草稿已经不在了。' });
});

test('editing the skill authoring skill updates what a newly opened skill editing session reads', async t => {
  const w = world(t);
  await w.ready();
  assert.equal(w.row('skill-authoring').name, '写技能');
  assert.equal(w.row('skill-authoring').fixed, undefined);
  const edited = '# 写技能\n\n先问清楚不触发的条件。\n';
  await w.save('skill-authoring', edited);

  const freshId = (await w.act({ action: 'draft' })).saved!;
  const { sessionId } = await w.ensure(freshId) as { sessionId: string };
  const session = w.host.store.sessions.get(sessionId)!;
  assert.match(session.agent!.prompt, /按 skill-authoring 技能做/);
  for (const base of bases) {
    const link = w.target('skill-authoring', base);
    assert.equal(readlinkSync(link), join(w.state, 'skills', 'skill-authoring'));
    assert.equal(readFileSync(join(link, 'SKILL.md'), 'utf8'), `${headerOf('skill-authoring')}\n${edited}`);
  }

  await w.act({ action: 'draft-drop', id: freshId });
  await w.act({ action: 'use', id: 'skill-authoring' });
  for (const base of bases) {
    const link = w.target('skill-authoring', base);
    assert.equal(readlinkSync(link), w.officialDir('skill-authoring'));
    assert.equal(readFileSync(join(link, 'SKILL.md'), 'utf8'), officialText('skill-authoring'));
  }
});

test('editing the automation authoring skill updates its harness links and switches back to official', async t => {
  const w = world(t);
  await w.ready();
  assert.equal(w.row('automation-authoring').name, '写自动化');
  assert.equal(w.row('automation-authoring').fixed, undefined);
  const edited = '# 写自动化\n\n先问清楚编号怎么定。\n';
  await w.save('automation-authoring', edited);

  for (const base of bases) {
    const link = w.target('automation-authoring', base);
    assert.equal(readlinkSync(link), join(w.state, 'skills', 'automation-authoring'));
    assert.equal(readFileSync(join(link, 'SKILL.md'), 'utf8'), `${headerOf('automation-authoring')}\n${edited}`);
  }

  await w.act({ action: 'use', id: 'automation-authoring' });
  for (const base of bases) {
    const link = w.target('automation-authoring', base);
    assert.equal(readlinkSync(link), w.officialDir('automation-authoring'));
    assert.equal(readFileSync(join(link, 'SKILL.md'), 'utf8'), officialText('automation-authoring'));
  }
});

test('an own skill with a new built-in id keeps its body under the official header, opens clean and switches back to official', async t => {
  const w = world(t);
  await w.ready();
  const prior = {
    'skill-authoring': {
      using: '20261230.1',
      versions: [{ at: '2026-12-30 10:00', name: '自建写技能', when: '自定义触发', text: '用户正文\n' }],
    },
  };
  writeFileSync(join(w.state, 'skills.json'), `${JSON.stringify(prior, null, 2)}\n`);
  await w.restart();

  const row = w.row('skill-authoring');
  assert.equal(row.builtin, true);
  assert.equal(row.name, '写技能');
  assert.equal(row.when, 'skill-authoring 的什么时候用');
  assert.equal(row.text, '用户正文\n');
  assert.equal(row.version, '20261230.1');
  for (const base of bases) {
    const link = w.target('skill-authoring', base);
    assert.equal(readlinkSync(link), join(w.state, 'skills', 'skill-authoring'));
    assert.equal(readFileSync(join(link, 'SKILL.md'), 'utf8'), `${headerOf('skill-authoring')}\n用户正文\n`);
  }

  const history = w.versions('skill-authoring');
  assert.deepEqual(history.versions[0]!.text, { text: '用户正文\n' });
  assert.deepEqual(history.versions[0]!.changes.map(({ part }) => part), ['text']);

  await w.act({ action: 'draft', id: 'skill-authoring' });
  const opened = w.read().drafts.find(draft => draft.id === 'skill-authoring')!;
  assert.deepEqual(opened, { id: 'skill-authoring', text: '用户正文\n', untouched: true });

  const draftDir = join(w.state, 'skill-drafts', 'skill-authoring');
  writeFileSync(join(draftDir, 'base.json'), JSON.stringify({ text: '用户正文\n', name: '自建写技能', when: '自定义触发', version: '20261230.1' }));
  assert.equal(w.read().drafts.find(draft => draft.id === 'skill-authoring')!.untouched, true);
  await w.act({ action: 'draft-change', id: 'skill-authoring', text: '再改一版\n' });
  const edited = w.read().drafts.find(draft => draft.id === 'skill-authoring')!;
  assert.equal(edited.moved, undefined);
  assert.equal(edited.save?.overwrite, '20261230.1');

  await w.act({ action: 'draft-drop', id: 'skill-authoring' });
  await w.act({ action: 'use', id: 'skill-authoring' });
  assert.equal(w.row('skill-authoring').version, undefined);
  assert.equal(w.row('skill-authoring').text, 'skill-authoring 官方正文\n');
  for (const base of bases) {
    assert.equal(readlinkSync(w.target('skill-authoring', base)), w.officialDir('skill-authoring'));
  }
});

test('a skill draft saved after the version in use changed asks first and saves anyway', async t => {
  const w = world(t);
  await w.ready();
  await w.save('ticket-talk', '一\n');
  await w.act({ action: 'draft', id: 'ticket-talk' });
  await w.act({ action: 'draft-change', id: 'ticket-talk', text: '二\n' });
  await w.act({ action: 'use', id: 'ticket-talk' });
  assert.equal(w.read().drafts[0]!.moved, true);
  await assert.rejects(w.act({ action: 'draft-save', id: 'ticket-talk' }),
    { httpStatus: 409, detail: '开始编辑以后，在用的内容换过了，没有保存。' });
  assert.equal(w.row('ticket-talk').text, 'ticket-talk 官方正文\n');
  const saved = await w.act({ action: 'draft-save', id: 'ticket-talk', anyway: true });
  assert.equal(saved.saved, 'ticket-talk');
  assert.equal(saved.skills.find(row => row.id === 'ticket-talk')!.text, '二\n');
});

test('a skill body is saved only when it is not empty and fits the limit', async t => {
  const w = world(t);
  await w.ready();
  await w.act({ action: 'draft', id: 'ticket-talk' });
  for (const text of ['', ' \n', '字'.repeat(20_001)]) {
    await assert.rejects(w.act({ action: 'draft-change', id: 'ticket-talk', text }), { httpStatus: 400 });
  }
  await w.act({ action: 'draft-change', id: 'ticket-talk', text: '字'.repeat(20_000) });
  const saved = await w.act({ action: 'draft-save', id: 'ticket-talk' });
  assert.equal(saved.skills.find(row => row.id === 'ticket-talk')!.text.length, 20_000);
});

test('a release whose file of a changed skill is gone keeps the text, the versions and the links of its user', async t => {
  const w = world(t);
  await w.ready();
  await w.save('ticket-talk', '我的正文\n');
  const { version } = w.row('ticket-talk');
  await w.newRelease('r2', {}, 'ticket-talk');
  assert.equal(w.row('ticket-talk'), undefined);
  assert.equal(readFileSync(w.localFile('ticket-talk'), 'utf8'), `${headerOf('ticket-talk')}\n我的正文\n`);
  for (const base of bases) assert.equal(readlinkSync(w.target('ticket-talk', base)), join(w.state, 'skills', 'ticket-talk'));
  await w.newRelease('r3');
  assert.deepEqual([w.row('ticket-talk').text, w.row('ticket-talk').version], ['我的正文\n', version]);
});

test('a host started from source, which carries no release, leaves the settings, the texts and the links as they are', async t => {
  const w = world(t);
  await w.ready();
  await w.save('ticket-talk', '我的正文\n');
  const settings = readFileSync(join(w.state, 'skills.json'), 'utf8');
  const official = w.officialDir('lane-authoring');
  await w.startFromSource();
  assert.deepEqual(w.read(), { skills: [], drafts: [] });
  assert.equal(readFileSync(join(w.state, 'skills.json'), 'utf8'), settings);
  assert.equal(readFileSync(w.localFile('ticket-talk'), 'utf8'), `${headerOf('ticket-talk')}\n我的正文\n`);
  for (const base of bases) {
    assert.equal(readlinkSync(w.target('ticket-talk', base)), join(w.state, 'skills', 'ticket-talk'));
    assert.equal(readlinkSync(w.target('lane-authoring', base)), official);
  }

  const withRetired = {
    ...JSON.parse(settings) as Record<string, unknown>,
    'output-format': {
      using: '20261228.1',
      versions: [{ at: '2026-12-28 10:00', text: '源码启动改过的回复格式\n' }],
      official: { at: '2026-12-20 09:00', text: 'output-format 官方正文\n' },
    },
    'polyforge-feedback': {
      official: { at: '2026-12-20 09:00', text: 'polyforge-feedback 官方正文\n' },
    },
  };
  writeFileSync(join(w.state, 'skills.json'), `${JSON.stringify(withRetired, null, 2)}\n`);
  await w.startFromSource();
  const sourceReply = w.read();
  assert.deepEqual(sourceReply.skills.map(item => item.id), ['output-format']);
  assert.equal(sourceReply.skills[0]!.name, '回复格式');
  assert.ok(sourceReply.skills[0]!.when.length > 0);
  assert.equal(sourceReply.skills[0]!.text, '源码启动改过的回复格式\n');
  assert.equal(existsSync(join(w.state, 'skills.json.bak')), true);
  assert.equal(readFileSync(w.localFile('ticket-talk'), 'utf8'), `${headerOf('ticket-talk')}\n我的正文\n`);
  for (const base of bases) {
    assert.equal(readlinkSync(w.target('ticket-talk', base)), join(w.state, 'skills', 'ticket-talk'));
    assert.equal(readlinkSync(w.target('lane-authoring', base)), official);
  }
});

function editing(w: ReturnType<typeof world>, archive: (session: string) => Promise<void>) {
  const { store } = w.host;
  return createSkills<typeof owner>({
    state: w.state, skill: w.skillDir(), home: w.home, store,
    async archive(_principal, session) {
      await archive(session);
      store.update(store.sessions.get(session)!, { archived: true });
    },
    restore: async () => {},
    erase: async () => {},
    async start() {
      await setImmediate();
      return { harness: 'pi', start: { agent: skillAuthoring } };
    },
  });
}

test('a save whose editing session does not stop changes nothing; what the AI wrote until it stopped is saved, and checked', async t => {
  const w = world(t), id = 'ticket-talk';
  await w.ready();
  await w.act({ action: 'draft', id });
  await w.act({ action: 'draft-change', id, text: '第一句' });
  let stop = async (): Promise<void> => { throw new Error('会话没能停止'); };
  const skills = editing(w, () => stop());
  const write = (text: string) => writeFileSync(join(w.state, 'skill-drafts', id, 'skill.md'), text);
  await skills.ensure(owner, id);
  await assert.rejects(skills.change(owner, { action: 'draft-save', id }), { message: '会话没能停止' });
  await assert.rejects(skills.change(owner, { action: 'draft-drop', id }), { message: '会话没能停止' });
  assert.deepEqual([w.row(id).version, w.read().drafts[0]!.text], [undefined, '第一句']);
  stop = async () => write(' ');
  await assert.rejects(skills.change(owner, { action: 'draft-save', id }), { httpStatus: 400, detail: '正文须有 1 到 20000 个字。' });
  assert.deepEqual([w.row(id).version, w.read().drafts.length], [undefined, 1]);
  write('第二句');
  await skills.ensure(owner, id);
  stop = async () => write('最后一句');
  await skills.change(owner, { action: 'draft-save', id });
  assert.deepEqual([w.row(id).text, w.read().drafts], ['最后一句', []]);
});

test('a page that opens the draft while it is saved or dropped leaves no session behind', async t => {
  for (const action of ['draft-save', 'draft-drop'] as const) {
    const w = world(t), id = 'ticket-talk';
    await w.ready();
    await w.act({ action: 'draft', id });
    await w.act({ action: 'draft-change', id, text: '改过的\n' });
    let late: Promise<PromiseSettledResult<unknown>[]> | undefined;
    const skills = editing(w, async () => { late ??= Promise.allSettled([skills.ensure(owner, id)]); });
    await skills.ensure(owner, id);
    await skills.change(owner, { action, id });
    const [opened] = (await late)!;
    assert.equal(opened!.status === 'rejected' && opened!.reason.detail, '这份草稿已经不在了。', action);
    assert.deepEqual([...w.host.store.sessions.values()].filter(row => !row.archived), [], action);
  }
});

test('an untouched draft follows the version in use when it is opened again', async t => {
  const w = world(t), id = 'ticket-talk';
  await w.ready();
  await w.save(id, '一\n');
  await w.act({ action: 'draft', id });
  await w.act({ action: 'use', id });
  const [draft] = (await w.act({ action: 'draft', id })).drafts;
  assert.deepEqual(draft, { id, text: 'ticket-talk 官方正文\n', untouched: true });
  await w.act({ action: 'draft-change', id, text: '二\n' });
  await w.act({ action: 'draft-save', id });
  assert.deepEqual([w.row(id).text, w.versions(id).versions.length], ['二\n', 2]);
});

test('an untouched draft saved after the version in use changed keeps the version in use', async t => {
  const w = world(t), id = 'ticket-talk';
  await w.ready();
  await w.save(id, '一\n');
  await w.act({ action: 'draft', id });
  await w.act({ action: 'use', id });
  await w.act({ action: 'draft-save', id });
  assert.deepEqual([w.row(id).text, w.row(id).version, w.versions(id).versions.length], ['ticket-talk 官方正文\n', undefined, 1]);
});

test('an editing session is not handed over, not with a note its user wrote either', async t => {
  const w = world(t);
  await w.ready();
  await w.act({ action: 'draft', id: 'ticket-talk' });
  const { sessionId } = await w.ensure('ticket-talk') as { sessionId: string };
  const session = w.host.store.sessions.get(sessionId)!;
  for (const text of [undefined, '接着改']) {
    const input = { type: 'handover', ...(text && { text }) };
    await assert.rejects(w.host.command(owner, { session, input, images: [], verify() {}, admitWrite() {} }),
      { httpStatus: 400, detail: '此会话不能交接。' });
  }
});

test('overwriting an official skill is refused and its draft only offers a new version', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T10:00:00') });
  const w = world(t), id = 'ticket-talk';
  await w.ready();
  await w.act({ action: 'draft', id });
  await w.act({ action: 'draft-change', id, text: '一\n' });
  assert.deepEqual(w.read().drafts[0]!.save, { next: '20261231.1' });
  await assert.rejects(w.act({ action: 'draft-save', id, overwrite: true }), { httpStatus: 409 });
  assert.equal(w.row(id).version, undefined);
  await w.act({ action: 'draft-save', id });
  assert.deepEqual([w.row(id).version, w.row(id).text], ['20261231.1', '一\n']);
});

test('overwriting a skill keeps version count, name and date and updates the linked file', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T10:00:00') });
  const w = world(t), id = 'ticket-talk';
  await w.ready();
  await w.save(id, '一\n');
  const beforeAt = w.versions(id).versions[0]!.at;
  t.mock.timers.setTime(new Date('2027-01-01T12:00:00').getTime());
  await w.act({ action: 'draft', id });
  await w.act({ action: 'draft-change', id, text: '一改\n' });
  assert.deepEqual(w.read().drafts[0]!.save, { next: '20270101.1', overwrite: '20261231.1' });
  await w.act({ action: 'draft-save', id, overwrite: true });
  assert.deepEqual(w.versions(id).versions.map(({ version }) => version), ['20261231.1']);
  assert.deepEqual([w.row(id).version, w.row(id).text, w.versions(id).versions[0]!.at], ['20261231.1', '一改\n', beforeAt]);
  assert.equal(readFileSync(w.localFile(id), 'utf8'), `${headerOf(id)}\n一改\n`);
});

test('overwriting a middle skill version from the same day leaves the other version names intact', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T10:00:00') });
  const w = world(t), id = 'ticket-talk';
  await w.ready();
  await w.save(id, '一\n');
  await w.save(id, '二\n');
  await w.save(id, '三\n');
  await w.act({ action: 'use', id, version: '20261231.2' });
  const beforeAt = w.versions(id).versions[1]!.at;
  await w.act({ action: 'draft', id });
  await w.act({ action: 'draft-change', id, text: '二改\n' });
  await w.act({ action: 'draft-save', id, overwrite: true });
  assert.deepEqual(w.versions(id).versions.map(({ version }) => version), ['20261231.1', '20261231.2', '20261231.3']);
  assert.deepEqual(w.versions(id).versions.map(({ text }) => text.text), ['一\n', '二改\n', '三\n']);
  assert.equal(w.versions(id).versions[1]!.at, beforeAt);
});

test('overwriting a skill is refused when the version in use changed mid-edit, while saving a new version succeeds', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T10:00:00') });
  const w = world(t), id = 'ticket-talk';
  await w.ready();
  await w.save(id, '一\n');
  await w.save(id, '二\n');
  await w.act({ action: 'draft', id });
  await w.act({ action: 'draft-change', id, text: '中途换版\n' });
  await w.act({ action: 'use', id, version: '20261231.1' });
  assert.deepEqual(w.read().drafts[0]!.save, { next: '20261231.3' });
  await assert.rejects(w.act({ action: 'draft-save', id, overwrite: true }), { httpStatus: 409 });
  await assert.rejects(w.act({ action: 'draft-save', id, overwrite: true, anyway: true }), { httpStatus: 409 });
  await w.act({ action: 'draft-save', id, anyway: true });
  assert.deepEqual([w.row(id).version, w.row(id).text], ['20261231.3', '中途换版\n']);
});

test('a custom skill is created, linked in all three directories, versioned with name and when, and kept over restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T10:00:00') });
  const w = world(t);
  await w.ready();
  const opened = await w.act({ action: 'draft' } as SkillChange);
  const draftId = opened.saved!;
  assert.deepEqual(opened.drafts.map(row => row.id), [draftId]);
  assert.equal((await w.act({ action: 'draft' } as SkillChange)).saved, draftId);
  assert.partialDeepStrictEqual(w.read().drafts.find(row => row.id === draftId), { id: draftId, fresh: true, untouched: true, name: '', slug: '', when: '', text: '' });

  await w.act({ action: 'draft-change', id: draftId, name: '接口核对', slug: 'api-check', when: '改动对外接口时用', text: '第一版正文\n' } as SkillChange);
  assert.equal(w.read().drafts.find(row => row.id === draftId)!.save, undefined);
  await assert.rejects(w.act({ action: 'draft-save', id: draftId, overwrite: true } as SkillChange), { httpStatus: 409 });
  const saved = await w.act({ action: 'draft-save', id: draftId });
  assert.equal(saved.saved, 'api-check');
  assert.partialDeepStrictEqual(w.row('api-check'), { id: 'api-check', builtin: false, name: '接口核对', when: '改动对外接口时用', text: '第一版正文\n', version: '20261231.1' });
  for (const base of bases) {
    const link = w.target('api-check', base);
    assert.equal(readlinkSync(link), join(w.state, 'skills', 'api-check'));
    assert.match(readFileSync(join(link, 'SKILL.md'), 'utf8'), /^---\nname: api-check\ndescription: "改动对外接口时用"\n---\n\n第一版正文\n$/);
  }

  await w.act({ action: 'draft', id: 'api-check' });
  await assert.rejects(w.act({ action: 'draft-change', id: 'api-check', slug: 'other' } as SkillChange), { httpStatus: 409 });
  await w.act({ action: 'draft-change', id: 'api-check', name: '接口核对二', when: '改接口和错误码时用', text: '第二版正文\n' } as SkillChange);
  assert.deepEqual(w.read().drafts.find(row => row.id === 'api-check')!.save, { next: '20261231.2', overwrite: '20261231.1' });
  await w.act({ action: 'draft-save', id: 'api-check' });
  assert.partialDeepStrictEqual(w.row('api-check'), { name: '接口核对二', when: '改接口和错误码时用', text: '第二版正文\n', version: '20261231.2' });

  await w.act({ action: 'use', id: 'api-check', version: '20261231.1' });
  assert.partialDeepStrictEqual(w.row('api-check'), { name: '接口核对', when: '改动对外接口时用', text: '第一版正文\n', version: '20261231.1' });
  assert.match(readFileSync(w.localFile('api-check'), 'utf8'), /description: "改动对外接口时用"\n---\n\n第一版正文\n$/);
  await assert.rejects(w.act({ action: 'use', id: 'api-check' }), { httpStatus: 404, detail: '没有这个版本。' });

  await w.restart();
  assert.partialDeepStrictEqual(w.row('api-check'), { builtin: false, name: '接口核对', when: '改动对外接口时用', text: '第一版正文\n', version: '20261231.1' });
  for (const base of bases) assert.equal(readlinkSync(w.target('api-check', base)), join(w.state, 'skills', 'api-check'));
});

test('a custom skill refuses every slug collision without writing anything, and delete removes only its own links', async t => {
  const w = world(t);
  await w.ready();
  const makeDraft = async (slug: string) => {
    const id = (await w.act({ action: 'draft' } as SkillChange)).saved!;
    await w.act({ action: 'draft-change', id, name: '测试技能', slug, when: '测试时用', text: '正文\n' } as SkillChange);
    return id;
  };

  const takenFolder = w.target('folder-hit', '.claude/skills');
  mkdirSync(takenFolder, { recursive: true });
  writeFileSync(join(takenFolder, 'SKILL.md'), 'user folder\n');

  const brokenLink = w.target('broken-hit', '.agents/skills');
  mkdirSync(dirname(brokenLink), { recursive: true });
  symlinkSync(join(w.root, 'no-such-dir'), brokenLink);

  const firstId = await makeDraft('own-one');
  await w.act({ action: 'draft-save', id: firstId });

  const settingsBefore = readFileSync(join(w.state, 'skills.json'), 'utf8');
  for (const [slug, match] of [
    ['ticket-talk', /自带/],
    ['polyforge', /自带/],
    ['own-one', /已有/],
    ['folder-hit', /~\/\.claude\/skills\/folder-hit/],
    ['broken-hit', /~\/\.agents\/skills\/broken-hit/],
  ] as const) {
    const draftId = await makeDraft(slug);
    await assert.rejects(w.act({ action: 'draft-save', id: draftId }), { httpStatus: 409, detail: match });
    assert.ok(w.read().drafts.some(row => row.id === draftId));
    assert.equal(readFileSync(join(w.state, 'skills.json'), 'utf8'), settingsBefore);
    await w.act({ action: 'draft-drop', id: draftId });
  }
  assert.equal(readFileSync(join(takenFolder, 'SKILL.md'), 'utf8'), 'user folder\n');
  assert.equal(readlinkSync(brokenLink), join(w.root, 'no-such-dir'));
  for (const base of bases) {
    if (base !== '.claude/skills') assert.equal(existsSync(w.target('folder-hit', base)), false);
    if (base !== '.agents/skills') assert.equal(existsSync(w.target('broken-hit', base)), false);
  }

  const elsewhere = join(w.root, 'my-own-copy');
  mkdirSync(elsewhere, { recursive: true });
  const piTarget = w.target('own-one', '.pi/agent/skills');
  rmSync(piTarget, { force: true });
  symlinkSync(elsewhere, piTarget);

  await assert.rejects(w.act({ action: 'delete', id: 'ticket-talk' } as SkillChange), { httpStatus: 400 });
  await w.act({ action: 'delete', id: 'own-one' } as SkillChange);
  assert.equal(w.row('own-one'), undefined);
  assert.equal(existsSync(join(w.state, 'skills', 'own-one')), false);
  assert.equal(existsSync(w.target('own-one', '.claude/skills')), false);
  assert.equal(existsSync(w.target('own-one', '.agents/skills')), false);
  assert.equal(readlinkSync(piTarget), elsewhere);

  await w.restart();
  assert.equal(w.row('own-one'), undefined);
  assert.equal(existsSync(w.target('own-one', '.claude/skills')), false);
  assert.equal(existsSync(w.target('own-one', '.agents/skills')), false);
  assert.equal(readlinkSync(piTarget), elsewhere);
});

test('custom skill drafts validate fields, read AI edits to skill.json, support overwrite and erase fresh chats on drop', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T10:00:00') });
  const w = world(t);
  await w.ready();
  const id = (await w.act({ action: 'draft' })).saved!;
  const draftDir = join(w.state, 'skill-drafts', id);
  const { sessionId } = await w.ensure(id) as { sessionId: string };
  assert.equal(w.host.store.sessions.get(sessionId)!.cwd, draftDir);

  await assert.rejects(w.act({ action: 'draft-save', id }), { httpStatus: 400 });
  await w.act({ action: 'draft-change', id, slug: 'release-check', text: '初版\n' });
  await assert.rejects(w.act({ action: 'draft-save', id }), { httpStatus: 400, detail: '名称须为一行文字，1 到 60 个字。' });
  await w.act({ action: 'draft-change', id, name: '发布核对' });
  await assert.rejects(w.act({ action: 'draft-save', id }), { httpStatus: 400, detail: '「使用场景」须为一行文字，1 到 1024 个字。' });
  await w.act({ action: 'draft-change', id, when: '发版前用' });
  for (const badSlug of ['ApiCheck', 'api_check', '-api', 'api-', 'a--b', '../x', '中文']) {
    await w.act({ action: 'draft-change', id, slug: badSlug });
    await assert.rejects(w.act({ action: 'draft-save', id }), { httpStatus: 400 });
  }
  await assert.rejects(w.act({ action: 'draft-change', id: 'ticket-talk', name: '改名' }), { httpStatus: 404 });
  await w.act({ action: 'draft', id: 'ticket-talk' });
  await assert.rejects(w.act({ action: 'draft-change', id: 'ticket-talk', name: '改名' }), {
    httpStatus: 409,
    detail: '内置技能的名称、调用名和「使用场景」跟随官方，不可修改。',
  });
  await w.act({ action: 'draft-drop', id: 'ticket-talk' });

  writeFileSync(join(draftDir, 'skill.json'), '{bad json');
  assert.ok(w.read().drafts.find(row => row.id === id)!.problem);
  await assert.rejects(w.act({ action: 'draft-save', id }), { httpStatus: 400, message: /设置读不出来/ });
  await assert.rejects(w.act({ action: 'draft-change', id, name: '好名字' }), { httpStatus: 400, message: /设置读不出来/ });

  writeFileSync(join(draftDir, 'skill.json'), JSON.stringify({ name: '发布核对', slug: 'release-check', when: '发版前用' }));
  writeFileSync(join(draftDir, 'skill.md'), '初版\n');
  await w.act({ action: 'draft-save', id });
  assert.equal(w.host.store.sessions.has(sessionId), false);
  assert.partialDeepStrictEqual(w.row('release-check'), { name: '发布核对', when: '发版前用', text: '初版\n', version: '20261231.1' });

  await w.act({ action: 'draft', id: 'release-check' });
  await w.act({ action: 'draft-change', id: 'release-check', name: '发版核对', when: '发版和回滚前用', text: '覆盖版\n' });
  await w.act({ action: 'draft-save', id: 'release-check', overwrite: true });
  assert.deepEqual(w.versions('release-check').versions.map(({ version }) => version), ['20261231.1']);
  assert.partialDeepStrictEqual(w.row('release-check'), { name: '发版核对', when: '发版和回滚前用', text: '覆盖版\n', version: '20261231.1' });

  await w.act({ action: 'draft', id: 'release-check' });
  await w.act({ action: 'draft-change', id: 'release-check', text: '第二版\n' });
  await w.act({ action: 'draft-save', id: 'release-check' });
  const parts = w.versions('release-check').versions[0]!.changes.map(({ part }) => part);
  assert.deepEqual(parts, ['text']);

  const dropped = (await w.act({ action: 'draft' })).saved!;
  const freshChat = (await w.ensure(dropped) as { sessionId: string }).sessionId;
  await w.act({ action: 'draft-drop', id: dropped });
  assert.equal(w.host.store.sessions.has(freshChat), false);

  await w.act({ action: 'draft', id: 'release-check' });
  const ownChat = (await w.ensure('release-check') as { sessionId: string }).sessionId;
  await w.act({ action: 'delete', id: 'release-check' });
  assert.equal(w.host.store.sessions.has(ownChat), false);
  assert.equal(w.read().drafts.some(row => row.id === 'release-check'), false);
});

test('upgrading from an old host backs up skills.json once, converts edited retired skills, removes unedited ones, and migrates drafts', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'skills-upgrade-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const home = join(root, 'home');
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });

  const oldRelease = join(root, 'releases', 'old', 'station', 'skills');
  for (const id of [...all, 'output-format', 'project-onboarding', 'polyforge-feedback']) {
    mkdirSync(join(oldRelease, id), { recursive: true });
    writeFileSync(join(oldRelease, id, 'SKILL.md'), officialText(id));
  }
  const newSkill = makeRelease(root, 'r2');

  const oldSettings = {
    'ticket-talk': { official: { at: '2026-12-20 09:00', text: 'ticket-talk 官方正文\n' } },
    'output-format': {
      using: '20261228.1',
      versions: [{ at: '2026-12-28 10:00', text: '我改过的回复格式\n' }],
      official: { at: '2026-12-20 09:00', text: 'output-format 官方正文\n' },
      seen: { text: '旧回复格式\n' },
    },
    'project-onboarding': {
      versions: [{ at: '2026-12-25 08:00', text: '曾经改过但换回官方的接入\n' }],
      official: { at: '2026-12-20 09:00', text: 'project-onboarding 官方正文\n' },
    },
    'polyforge-feedback': {
      official: { at: '2026-12-20 09:00', text: 'polyforge-feedback 官方正文\n' },
    },
  };
  const oldRaw = `${JSON.stringify(oldSettings, null, 2)}\n`;
  writeFileSync(join(state, 'skills.json'), oldRaw);

  mkdirSync(join(state, 'skills', 'output-format'), { recursive: true });
  writeFileSync(join(state, 'skills', 'output-format', 'SKILL.md'), `${headerOf('output-format')}\n我改过的回复格式\n`);
  mkdirSync(join(state, 'skills', 'project-onboarding'), { recursive: true });
  writeFileSync(join(state, 'skills', 'project-onboarding', 'SKILL.md'), 'stale\n');

  for (const base of bases) {
    mkdirSync(join(home, base), { recursive: true });
    symlinkSync(join(oldRelease, 'output-format'), join(home, base, 'output-format'));
    symlinkSync(join(oldRelease, 'project-onboarding'), join(home, base, 'project-onboarding'));
    symlinkSync(join(oldRelease, 'polyforge-feedback'), join(home, base, 'polyforge-feedback'));
  }
  const ownFeedback = join(home, '.claude', 'skills', 'polyforge-feedback');
  rmSync(ownFeedback);
  mkdirSync(ownFeedback, { recursive: true });
  writeFileSync(join(ownFeedback, 'SKILL.md'), 'operator feedback\n');

  const editedDraft = join(state, 'skill-drafts', 'output-format');
  mkdirSync(editedDraft, { recursive: true });
  writeFileSync(join(editedDraft, 'skill.md'), '正在改的回复格式草稿\n');
  writeFileSync(join(editedDraft, 'base.json'), JSON.stringify({ text: '我改过的回复格式\n', version: '20261228.1' }));

  const freshDraft = join(state, 'skill-drafts', 'project-onboarding');
  mkdirSync(freshDraft, { recursive: true });
  writeFileSync(join(freshDraft, 'skill.md'), '改到一半的接入草稿\n');
  writeFileSync(join(freshDraft, 'base.json'), JSON.stringify({ text: 'project-onboarding 官方正文\n' }));

  const oldDraftSessionDir = join(state, 'sessions', '22222222-2222-4222-8222-222222222222');
  mkdirSync(join(oldDraftSessionDir, 'runtime'), { recursive: true });
  writeFileSync(join(oldDraftSessionDir, 'meta.json'), JSON.stringify({
    id: '22222222-2222-4222-8222-222222222222',
    harness: 'pi',
    cwd: freshDraft,
    createdAt: 1700000000000,
    inFlight: false,
    agent: { id: skillAuthoring.id, name: skillAuthoring.name, prompt: skillAuthoring.prompt },
  }));

  const untouchedDraft = join(state, 'skill-drafts', 'polyforge-feedback');
  mkdirSync(untouchedDraft, { recursive: true });
  writeFileSync(join(untouchedDraft, 'skill.md'), 'polyforge-feedback 官方正文\n');
  writeFileSync(join(untouchedDraft, 'base.json'), JSON.stringify({ text: 'polyforge-feedback 官方正文\n' }));

  const open = () => sessions({ state, workspace: root, adapters: { pi: idle, claude: idle }, skill: newSkill, home });
  let host = open();
  await host.skills.ready();

  assert.equal(readFileSync(join(state, 'skills.json.bak'), 'utf8'), oldRaw);

  const reply = host.skills.read();
  assert.deepEqual(reply.skills.filter(item => item.builtin).map(item => item.id), all);
  const converted = reply.skills.find(item => item.id === 'output-format')!;
  assert.equal(converted.builtin, false);
  assert.equal(converted.name, '回复格式');
  assert.ok(converted.when.length > 0 && converted.when.length <= 1024);
  assert.equal(converted.text, '我改过的回复格式\n');
  assert.equal(converted.version, '20261228.1');
  assert.equal(converted.news, undefined);
  assert.equal(converted.places, undefined);
  assert.equal(host.skills.versions('output-format').official, undefined);
  assert.equal(reply.skills.find(item => item.id === 'project-onboarding'), undefined);
  assert.equal(reply.skills.find(item => item.id === 'polyforge-feedback'), undefined);
  assert.equal(existsSync(join(state, 'skills', 'project-onboarding')), false);

  for (const base of bases) {
    assert.equal(readlinkSync(join(home, base, 'output-format')), join(state, 'skills', 'output-format'));
    assert.equal(existsSync(join(home, base, 'project-onboarding')), false);
  }
  assert.equal(readFileSync(join(ownFeedback, 'SKILL.md'), 'utf8'), 'operator feedback\n');
  assert.equal(existsSync(join(home, '.pi', 'agent', 'skills', 'polyforge-feedback')), false);
  assert.equal(existsSync(join(home, '.agents', 'skills', 'polyforge-feedback')), false);

  const keptDraft = reply.drafts.find(item => item.id === 'output-format')!;
  assert.equal(keptDraft.fresh, undefined);
  assert.equal(keptDraft.moved, undefined);
  assert.equal(keptDraft.name, '回复格式');
  assert.equal(keptDraft.text, '正在改的回复格式草稿\n');
  assert.equal(keptDraft.save?.overwrite, '20261228.1');

  const becameFresh = reply.drafts.find(item => item.slug === 'project-onboarding')!;
  assert.ok(becameFresh);
  assert.notEqual(becameFresh.id, 'project-onboarding');
  assert.equal(becameFresh.fresh, true);
  assert.equal(becameFresh.name, '接入项目');
  assert.equal(becameFresh.slug, 'project-onboarding');
  assert.equal(becameFresh.text, '改到一半的接入草稿\n');
  assert.equal(existsSync(freshDraft), false);
  const movedDraftDir = join(state, 'skill-drafts', becameFresh.id);
  assert.equal(existsSync(join(movedDraftDir, 'base.json')), false);
  assert.equal(host.store.sessions.get('22222222-2222-4222-8222-222222222222')?.cwd, movedDraftDir);
  assert.equal((await host.ensure(owner, { type: 'ensure_session', skill: becameFresh.id }) as { sessionId: string }).sessionId,
    '22222222-2222-4222-8222-222222222222');

  assert.equal(reply.drafts.find(item => item.id === 'polyforge-feedback'), undefined);
  assert.equal(existsSync(untouchedDraft), false);

  const hubOrigin = { hub: 'team', user: 'u1', item: 'project-onboarding', by: '小满', version: '20261230.1', at: '2026-12-30T08:00:00Z', hash: 'h1' };
  await host.skills.shares.install({ content: { name: '团队接入', when: '团队用', text: '团队正文\n' }, origin: hubOrigin });
  assert.equal(host.skills.read().drafts.find(item => item.id === becameFresh.id)?.fresh, true);
  await host.skills.change(owner, { action: 'delete', id: 'project-onboarding' });
  assert.equal(host.skills.read().drafts.find(item => item.id === becameFresh.id)?.text, '改到一半的接入草稿\n');

  await host.skills.change(owner, { action: 'draft-save', id: becameFresh.id });
  assert.equal(host.skills.read().skills.find(item => item.id === 'project-onboarding')?.builtin, false);
  await host.skills.change(owner, { action: 'delete', id: 'project-onboarding' });

  await host.skills.change(owner, { action: 'draft-change', id: 'output-format', name: '我的格式', when: '自己定' });
  await host.skills.change(owner, { action: 'draft-save', id: 'output-format', overwrite: true });
  host = open();
  await host.skills.ready();
  assert.equal(host.skills.read().skills.find(item => item.id === 'output-format')?.name, '我的格式');
  assert.equal(host.skills.read().skills.find(item => item.id === 'output-format')?.when, '自己定');
  assert.equal(readFileSync(join(state, 'skills.json.bak'), 'utf8'), oldRaw);

  const downgraded = JSON.parse(readFileSync(join(state, 'skills.json'), 'utf8')) as Record<string, unknown>;
  downgraded['output-format'] = {
    using: '20261228.1',
    versions: [{ at: '2026-12-28 10:00', text: '正在改的回复格式草稿\n' }],
    official: { at: '2026-12-30 09:00', text: 'output-format 官方正文\n' },
  };
  downgraded['project-onboarding'] = { official: { at: '2026-12-30 09:00', text: 'project-onboarding 官方正文\n' } };
  downgraded['polyforge-feedback'] = { official: { at: '2026-12-30 09:00', text: 'polyforge-feedback 官方正文\n' } };
  writeFileSync(join(state, 'skills.json'), `${JSON.stringify(downgraded, null, 2)}\n`);
  for (const base of bases) {
    symlinkSync(join(oldRelease, 'project-onboarding'), join(home, base, 'project-onboarding'));
  }

  host = open();
  await host.skills.ready();
  const reupgraded = host.skills.read();
  assert.equal(reupgraded.skills.find(item => item.id === 'project-onboarding'), undefined);
  assert.equal(reupgraded.skills.find(item => item.id === 'polyforge-feedback'), undefined);
  const reConverted = reupgraded.skills.find(item => item.id === 'output-format')!;
  assert.equal(reConverted.name, '回复格式');
  assert.ok(reConverted.when.length > 0);
  assert.equal(reConverted.text, '正在改的回复格式草稿\n');
  for (const base of bases) assert.equal(existsSync(join(home, base, 'project-onboarding')), false);
  assert.equal(readFileSync(join(state, 'skills.json.bak'), 'utf8'), oldRaw);

  await host.skills.change(owner, { action: 'delete', id: 'output-format' });
  host = open();
  await host.skills.ready();
  assert.equal(host.skills.read().skills.find(item => item.id === 'output-format'), undefined);
});

test('a shared AIHub skill with a retired id stays untouched and a fresh host writes no skills.json.bak', async t => {
  const w = world(t);
  await w.ready();
  assert.equal(existsSync(join(w.state, 'skills.json.bak')), false);
  const origin = { hub: 'team', user: 'u1', item: 'project-onboarding', by: '小满', version: '20261230.1', at: '2026-12-30T08:00:00Z', hash: 'h1' };
  await w.host.skills.shares.install({ content: { name: '团队接入', when: '接入团队仓时用', text: '团队正文\n' }, origin });
  await w.restart();
  const row = w.row('project-onboarding');
  assert.equal(row.builtin, false);
  assert.equal(row.name, '团队接入');
  assert.equal(row.when, '接入团队仓时用');
  assert.equal(row.text, '团队正文\n');
  assert.deepEqual(row.origin, origin);
  assert.equal(existsSync(join(w.state, 'skills.json.bak')), false);
});

test('a retired skill draft interrupted mid-migration finishes cleanly on restart', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'skills-crash-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const home = join(root, 'home');
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  const newSkill = makeRelease(root, 'r1');

  const partialSaved = {
    'output-format': {
      using: '20261228.1',
      versions: [{ at: '2026-12-28 10:00', name: '回复格式', when: '自定义触发', text: '我改过的回复格式\n' }],
    },
  };
  writeFileSync(join(state, 'skills.json'), `${JSON.stringify(partialSaved, null, 2)}\n`);

  const keptDraft = join(state, 'skill-drafts', 'output-format');
  mkdirSync(keptDraft, { recursive: true });
  writeFileSync(join(keptDraft, 'skill.md'), '继续改的正文\n');
  writeFileSync(join(keptDraft, 'base.json'), JSON.stringify({
    text: '我改过的回复格式\n', version: '20261228.1', name: '回复格式', when: '自定义触发',
  }));

  const halfFresh = join(state, 'skill-drafts', 'project-onboarding');
  mkdirSync(halfFresh, { recursive: true });
  writeFileSync(join(halfFresh, 'skill.md'), '断在改名前的接入草稿\n');
  writeFileSync(join(halfFresh, 'skill.json'), JSON.stringify({
    name: '接入项目', slug: 'project-onboarding', when: '接入时用',
  }));

  const host = sessions({ state, workspace: root, adapters: { pi: idle, claude: idle }, skill: newSkill, home });
  await host.skills.ready();
  const reply = host.skills.read();

  const resumed = reply.drafts.find(item => item.id === 'output-format')!;
  assert.equal(resumed.fresh, undefined);
  assert.equal(resumed.moved, undefined);
  assert.equal(resumed.name, '回复格式');
  assert.equal(resumed.when, '自定义触发');
  assert.equal(resumed.save?.overwrite, '20261228.1');
  assert.equal(existsSync(join(keptDraft, 'skill.json')), true);

  const movedFresh = reply.drafts.find(item => item.slug === 'project-onboarding')!;
  assert.ok(movedFresh);
  assert.notEqual(movedFresh.id, 'project-onboarding');
  assert.equal(movedFresh.fresh, true);
  assert.equal(movedFresh.text, '断在改名前的接入草稿\n');
  assert.equal(existsSync(halfFresh), false);
});
