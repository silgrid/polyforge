// carries: packages/session/src/agents.ts, packages/session/src/agent-retire.ts, packages/session/src/agent-drafts.ts, packages/session/src/service/pages.ts
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAgents, SessionStore, sessions, type Adapter } from '../index.ts';
import { authoring } from '../src/agent-drafts.ts';
import { copyRetiredDraft } from '../src/agent-retire.ts';

const idle: Adapter = { available: async () => true, start: async () => { throw new Error('no session starts here'); } };
const user = { kind: 'user' } as const;

function setup(t: TestContext, now = '2027-01-01T10:00:00') {
  const state = mkdtempSync(join(tmpdir(), 'agent-migration-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  const file = join(state, 'agents.json');
  const backup = join(state, 'agents.json.bak');
  const open = () => sessions({ state, workspace: state, adapters: { pi: idle, claude: idle } });
  return {
    state,
    file,
    backup,
    open,
    readJson: () => JSON.parse(readFileSync(file, 'utf8')),
  };
}

function oldHostAgentsFile() {
  return {
    builtin: {
      coder: {
        picks: { models: [{ harness: 'codex' }] },
        public: false,
      },
      review: {
        note: '我改过的审查说明',
        prompt: '我改过的审查提示词',
        picks: { harness: 'pi', effort: 'high', access: 'look' },
        callable: false,
        handover: { auto: false, messages: 2500 },
        handoverSince: 1_700_000_000_000,
      },
      docs: {
        callable: true,
        duty: { '/old/ws': 'sess-docs-old' },
      },
      versions: {
        coder: {
          official: { at: '2026-12-20 09:00', note: '官方写代码说明', prompt: '官方写代码提示词' },
        },
        review: {
          using: '20261228.1',
          versions: [
            {
              at: '2026-12-28 11:00',
              note: '我改过的审查说明',
              prompt: '我改过的审查提示词',
              shared: [{ hub: 'team', hash: 'h-rev-1' }],
            },
          ] as { at: string; note: string; prompt: string; shared?: { hub: string; hash: string }[] }[],
          official: { at: '2026-12-20 09:00', note: '官方审查说明', prompt: '官方审查提示词' },
          seen: { note: '更早官方审查说明', prompt: '更早官方审查提示词' },
        },
        'plan-review': {
          versions: [
            { at: '2026-12-25 14:00', note: '审方案改版', prompt: '曾经改过的审方案' },
          ],
          official: { at: '2026-12-20 09:00', note: '官方审方案说明', prompt: '官方审方案提示词' },
        },
        debug: {
          official: { at: '2026-12-20 09:00', note: '官方排查说明', prompt: '官方排查提示词' },
        },
        docs: {
          official: { at: '2026-12-20 09:00', note: '官方写文档说明', prompt: '官方写文档提示词' },
        },
        liaison: {
          official: { at: '2026-12-20 09:00', note: '官方联络员', prompt: '官方联络员提示词' },
        },
      },
    },
    own: [
      {
        id: 'existing-own',
        name: '已有自定义',
        note: '原有说明',
        prompt: '原有提示词',
        picks: { access: 'look' } as Record<string, unknown>,
      },
    ],
  };
}

test('a fresh host has only the liaison as built-in, writes no backup, and stays clean across restarts', t => {
  const { state, backup, open } = setup(t);
  assert.deepEqual(createAgents(state).read().map(({ id, builtin }) => [id, builtin]), [['liaison', true]]);
  assert.deepEqual(readdirSync(state), []);

  const first = open();
  assert.deepEqual(first.agents.read().agents.map(({ id, builtin }) => [id, builtin]), [['liaison', true]]);
  assert.equal(existsSync(backup), false);

  const second = open();
  assert.deepEqual(second.agents.read().agents.map(({ id, builtin }) => [id, builtin]), [['liaison', true]]);
  assert.equal(existsSync(backup), false);
});

test('upgrading an older host backs up agents.json once and converts the five built-ins into custom agents with history, settings and drafts', async t => {
  const { state, file, backup, open, readJson } = setup(t);
  const rawOld = `${JSON.stringify(oldHostAgentsFile(), null, 2)}\n`;
  writeFileSync(file, rawOld);

  const coderDraftDir = join(state, 'builtin-drafts', 'coder');
  mkdirSync(coderDraftDir, { recursive: true });
  writeFileSync(join(coderDraftDir, 'prompt.md'), '草稿里改过的写代码提示词');
  writeFileSync(join(coderDraftDir, 'agent.json'), JSON.stringify({ name: '写代码', note: '官方写代码说明', callable: true, models: [{ harness: 'codex' }], public: false }));
  writeFileSync(join(coderDraftDir, 'base.json'), JSON.stringify({ id: 'coder', name: '写代码', note: '官方写代码说明', prompt: '官方写代码提示词', callable: true, models: [{ harness: 'codex' }], public: false }));

  const host = open();

  assert.equal(existsSync(backup), true);
  assert.equal(readFileSync(backup, 'utf8'), rawOld);

  const reply = host.agents.read();
  assert.deepEqual(
    reply.agents.map(({ id, builtin, name }) => [id, builtin, name]),
    [
      ['liaison', true, '联络员'],
      ['coder', false, '写代码'],
      ['review', false, '代码审查'],
      ['plan-review', false, '审方案'],
      ['debug', false, '排查问题'],
      ['docs', false, '写文档'],
      ['existing-own', false, '已有自定义'],
    ],
  );

  const byId = (id: string) => reply.agents.find(agent => agent.id === id)!;
  assert.deepEqual(byId('coder').models, [{ harness: 'codex' }]);
  assert.equal(byId('coder').callable, true);
  assert.equal(byId('coder').public, false);
  assert.equal(byId('coder').prompt, '官方写代码提示词');
  assert.equal(byId('coder').news, undefined);

  assert.equal(byId('review').prompt, '我改过的审查提示词');
  assert.equal(byId('review').note, '我改过的审查说明');
  assert.equal(byId('review').version, '20261228.1');
  assert.equal(byId('review').callable, undefined);
  assert.equal(byId('review').access, 'look');
  assert.deepEqual(byId('review').models, [{ harness: 'pi', effort: 'high' }]);
  assert.deepEqual(byId('review').handover, { auto: false, messages: 2500 });
  assert.deepEqual(byId('review').shared, [{ hub: 'team', hash: 'h-rev-1' }]);
  assert.equal(byId('review').news, undefined);

  const reviewVersions = host.agents.versions('review');
  assert.equal(reviewVersions.official, undefined);
  assert.equal(reviewVersions.news, undefined);
  assert.deepEqual(reviewVersions.versions.map(({ version }) => version), ['20261228.1']);

  const planVersions = host.agents.versions('plan-review');
  assert.equal(planVersions.official, undefined);
  assert.deepEqual(planVersions.versions.map(({ version, text }) => [version, text.prompt]), [
    ['20261225.1', '曾经改过的审方案'],
    ['20270101.1', '官方审方案提示词'],
  ]);
  assert.equal(byId('plan-review').prompt, '官方审方案提示词');
  assert.equal(byId('plan-review').callable, true);
  assert.equal(byId('plan-review').access, 'look');

  assert.equal(byId('debug').callable, true);
  assert.equal(byId('debug').access, 'look');
  assert.equal(byId('docs').callable, true);
  assert.equal(byId('docs').onDuty, true);

  const saved = readJson();
  assert.equal(saved.builtin.review.prompt, '我改过的审查提示词');
  assert.equal(saved.builtin.coder.public, false);
  assert.deepEqual(saved.builtin.docs.duty, { '/old/ws': 'sess-docs-old' });

  assert.equal(existsSync(join(state, 'builtin-drafts', 'coder', 'prompt.md')), true);
  assert.equal(existsSync(join(state, 'agent-drafts', 'coder', 'prompt.md')), true);
  assert.deepEqual(reply.drafts.map(({ id, prompt, moved }) => [id, prompt, moved]), [['coder', '草稿里改过的写代码提示词', undefined]]);

  await host.agents.change(user, { action: 'draft-save', id: 'coder' });
  assert.equal(host.agents.read().agents.find(a => a.id === 'coder')!.prompt, '草稿里改过的写代码提示词');
  assert.deepEqual(host.agents.read().drafts, []);
  assert.equal(existsSync(join(state, 'builtin-drafts', 'coder', 'prompt.md')), true);
});

test('a converted agent works with on-duty mode without corrupting the old builtin entry, and deleting it survives restarts', async t => {
  const { state, file, open, readJson } = setup(t);
  writeFileSync(file, JSON.stringify(oldHostAgentsFile()));

  let host = open();
  await host.agents.change(user, { action: 'change', id: 'review', change: { onDuty: true } });
  const first = await host.ensure(user, { agent: 'review', cwd: state });
  assert.equal('onDuty' in first && first.onDuty, true);
  const second = await host.ensure(user, { agent: 'review', cwd: state });
  assert.equal(second.sessionId, first.sessionId);

  const afterDuty = readJson();
  assert.equal(afterDuty.own.find((row: { id: string }) => row.id === 'review').duty[state], first.sessionId);
  assert.equal(afterDuty.builtin.review.duty, undefined);

  await host.agents.change(user, { action: 'delete', id: 'docs' });
  assert.equal(createAgents(state).handovers().has('docs'), false);

  host = open();
  assert.equal(host.agents.read().agents.some(agent => agent.id === 'docs'), false);
  host = open();
  assert.equal(host.agents.read().agents.some(agent => agent.id === 'docs'), false);
});

test('downgrading to an older host keeps settings and upgrading again does not duplicate or re-convert', async t => {
  const { file, backup, open, readJson } = setup(t);
  const rawOld = `${JSON.stringify(oldHostAgentsFile(), null, 2)}\n`;
  writeFileSync(file, rawOld);

  let host = open();
  await host.agents.change(user, { action: 'delete', id: 'coder' });

  const afterUpgrade = readJson();
  assert.equal(afterUpgrade.builtin.review.callable, false);
  assert.equal(afterUpgrade.builtin.coder.public, false);

  const simulatedOldHostRewrite = {
    builtin: {
      ...afterUpgrade.builtin,
      review: { ...afterUpgrade.builtin.review, public: true },
      versions: {
        ...afterUpgrade.builtin.versions,
        coder: { official: { at: '2026-12-20 09:00', note: '官方写代码说明', prompt: '官方写代码提示词' } },
      },
    },
    own: afterUpgrade.own,
  };
  writeFileSync(file, `${JSON.stringify(simulatedOldHostRewrite, null, 2)}\n`);

  host = open();
  assert.equal(readFileSync(backup, 'utf8'), rawOld);
  assert.deepEqual(
    host.agents.read().agents.map(({ id }) => id),
    ['liaison', 'review', 'plan-review', 'debug', 'docs', 'existing-own'],
  );
  assert.equal(host.agents.read().agents.filter(a => a.id === 'review').length, 1);
});

test('a broken agents.json is neither backed up nor modified on startup', t => {
  const { file, backup, open } = setup(t);
  writeFileSync(file, '{"builtin": {');
  open();
  assert.equal(existsSync(backup), false);
  assert.equal(readFileSync(file, 'utf8'), '{"builtin": {');
});

test('a migrated agent keeps working with timers, can discard its draft, and reports name collision with an existing custom agent while id still works', async t => {
  const { state, file, open } = setup(t);
  const old = oldHostAgentsFile();
  old.own.push({
    id: 'my-review',
    name: '代码审查',
    note: '另一个审查',
    prompt: '自定义审查提示词',
    picks: {},
  });
  writeFileSync(file, JSON.stringify(old));
  writeFileSync(join(state, 'agent-timers.json'), JSON.stringify({
    review: {
      on: true,
      timers: [{ id: 't1', at: '09:00', zone: 'Asia/Shanghai', workspace: state, text: '每天审查' }],
    },
  }));
  const reviewDraft = join(state, 'builtin-drafts', 'review');
  mkdirSync(reviewDraft, { recursive: true });
  writeFileSync(join(reviewDraft, 'prompt.md'), '草稿改过的审查');
  writeFileSync(join(reviewDraft, 'agent.json'), JSON.stringify({ name: '代码审查', note: '我改过的审查说明' }));
  writeFileSync(join(reviewDraft, 'base.json'), JSON.stringify({ id: 'review', name: '代码审查', note: '我改过的审查说明', prompt: '我改过的审查提示词', version: '20261228.1' }));

  const host = open();
  const reply = host.agents.read();
  assert.equal(reply.timers?.review?.on, true);
  assert.equal(reply.timers?.review?.timers[0]?.text, '每天审查');
  assert.deepEqual(reply.drafts.map(({ id }) => id), ['review']);

  await host.agents.change(user, { action: 'draft-drop', id: 'review' });
  assert.deepEqual(host.agents.read().drafts, []);
  assert.equal(existsSync(join(state, 'builtin-drafts', 'review', 'prompt.md')), true);

  const parent = host.store.create('claude', state).id;
  await assert.rejects(
    host.startFrom(user, parent, { agent: '代码审查', text: '看一下' }),
    { httpStatus: 409, message: /有几个「代码审查」，写编号/ },
  );
  const byId = await host.startFrom(user, parent, { agent: 'review', text: '看一下' });
  assert.equal(byId.agent?.id, 'review');
  assert.equal(byId.agent?.prompt, '我改过的审查提示词');
});

test('upgrading directly from v0.3.0-dev.20261231.1 (no versions or prompts in agents.json) converts all five built-ins with release default texts', t => {
  const { file, backup, open } = setup(t);
  const dev20261231 = {
    builtin: {
      coder: { picks: { models: [{ harness: 'codex' }] }, public: false },
      review: { picks: { harness: 'pi', access: 'ask' }, callable: false },
      docs: { duty: { '/repo': 'sess-1' }, handover: { auto: true, messages: 2000 } },
    },
    own: [
      { id: 'custom-1', name: '自定义', note: '说明', prompt: '正文', picks: { access: 'look' } },
    ],
  };
  const raw = `${JSON.stringify(dev20261231, null, 2)}\n`;
  writeFileSync(file, raw);

  const host = open();
  assert.equal(readFileSync(backup, 'utf8'), raw);
  const agents = host.agents.read().agents;
  assert.deepEqual(
    agents.map(({ id, builtin, name }) => [id, builtin, name]),
    [
      ['liaison', true, '联络员'],
      ['coder', false, '写代码'],
      ['review', false, '代码审查'],
      ['plan-review', false, '审方案'],
      ['debug', false, '排查问题'],
      ['docs', false, '写文档'],
      ['custom-1', false, '自定义'],
    ],
  );
  const byId = (id: string) => agents.find(agent => agent.id === id)!;
  assert.equal(byId('coder').note, '按要求改代码，在单独的工作副本里做');
  assert.match(byId('coder').prompt, /在单独的工作副本里改完、提交/);
  assert.deepEqual(byId('coder').models, [{ harness: 'codex' }]);
  assert.equal(byId('coder').public, false);
  assert.equal(byId('coder').callable, true);

  assert.equal(byId('review').note, '只看不改，把问题列出来');
  assert.match(byId('review').prompt, /你负责审查代码，只看不改/);
  assert.deepEqual(byId('review').models, [{ harness: 'pi' }]);
  assert.equal(byId('review').access, 'ask');
  assert.equal(byId('review').callable, undefined);

  assert.equal(byId('plan-review').note, '动工前对照最新代码挑漏洞');
  assert.match(byId('plan-review').prompt, /在动工前审方案/);
  assert.equal(byId('debug').note, '查清原因，不改代码');
  assert.match(byId('debug').prompt, /查清问题的原因，不改代码/);
  assert.equal(byId('docs').note, '按现有代码写说明');
  assert.match(byId('docs').prompt, /按现有代码写说明/);
  assert.equal(byId('docs').onDuty, true);
  assert.deepEqual(byId('docs').handover, { auto: true, messages: 2000 });
});

test('a write while migration is incomplete retries migration first and refuses to overwrite if it still fails', async t => {
  const { state, file, open, readJson } = setup(t);
  const old = oldHostAgentsFile();
  writeFileSync(file, `${JSON.stringify(old, null, 2)}\n`);

  const coderDraftDir = join(state, 'builtin-drafts', 'coder');
  mkdirSync(coderDraftDir, { recursive: true });
  writeFileSync(join(coderDraftDir, 'prompt.md'), '改写代码');
  writeFileSync(join(coderDraftDir, 'agent.json'), JSON.stringify({ name: '写代码', note: '官方写代码说明' }));

  const blocker = join(state, 'agent-drafts');
  writeFileSync(blocker, 'block directory creation');

  const host = open();
  assert.equal(readJson().builtin.migrated?.retiredBuiltins, undefined);

  assert.throws(
    () => createAgents(state).change({ action: 'change', id: 'existing-own', change: { public: false } }),
    { httpStatus: 503, message: /无法迁移旧智能体/ },
  );
  const stillOld = readJson();
  assert.equal(stillOld.builtin.migrated?.retiredBuiltins, undefined);
  assert.equal(stillOld.builtin.versions.review.using, '20261228.1');
  assert.equal(stillOld.builtin.versions['plan-review'].versions.length, 1);

  rmSync(blocker);
  await host.agents.change(user, { action: 'change', id: 'existing-own', change: { public: false } });
  const migrated = readJson();
  assert.equal(migrated.builtin.migrated?.retiredBuiltins, true);
  assert.equal(migrated.own.find((row: { id: string }) => row.id === 'existing-own')?.public, false);
  assert.equal(migrated.own.find((row: { id: string }) => row.id === 'review')?.prompt, '我改过的审查提示词');
  assert.equal(migrated.builtin.versions.review.using, '20261228.1');
  assert.equal(existsSync(join(state, 'agent-drafts', 'coder', 'prompt.md')), true);
});

test('draft copy uses a temp dir then renames, recovers from a half-copied temp dir, and fails migration if base.json write fails', async t => {
  const { state, file, open } = setup(t);
  writeFileSync(file, `${JSON.stringify(oldHostAgentsFile(), null, 2)}\n`);

  const coderDraftDir = join(state, 'builtin-drafts', 'coder');
  mkdirSync(coderDraftDir, { recursive: true });
  writeFileSync(join(coderDraftDir, 'prompt.md'), '完整草稿');
  writeFileSync(join(coderDraftDir, 'agent.json'), JSON.stringify({ name: '写代码', note: '官方写代码说明', callable: true, models: [{ harness: 'codex' }], public: false }));
  writeFileSync(join(coderDraftDir, 'base.json'), JSON.stringify({ id: 'coder', name: '写代码', note: '官方写代码说明', prompt: '官方写代码提示词' }));

  const half = join(state, 'agent-drafts', '.retire-coder.tmp');
  mkdirSync(half, { recursive: true });
  writeFileSync(join(half, 'prompt.md'), '断电留下的半份');

  assert.throws(
    () => copyRetiredDraft(
      state,
      'coder',
      { note: '官方写代码说明', prompt: '官方写代码提示词' },
      { version: '20270101.1', writeAtomic: () => { throw new Error('disk full'); } },
    ),
    /disk full/,
  );
  assert.equal(existsSync(join(state, 'agent-drafts', 'coder')), false);

  const host = open();
  assert.equal(existsSync(half), false);
  assert.equal(existsSync(join(state, 'agent-drafts', 'coder', 'prompt.md')), true);
  assert.deepEqual(host.agents.read().drafts.map(({ id, prompt, moved }) => [id, prompt, moved]), [['coder', '完整草稿', undefined]]);
  await host.agents.change(user, { action: 'draft-save', id: 'coder' });
  assert.equal(host.agents.read().agents.find(a => a.id === 'coder')?.prompt, '完整草稿');
});

test('draft editing conversations move from builtin-drafts to agent-drafts for both unsaved drafts and re-edited saved agents', async t => {
  const { state, file } = setup(t);
  writeFileSync(file, `${JSON.stringify(oldHostAgentsFile(), null, 2)}\n`);

  const reviewOldDir = join(state, 'builtin-drafts', 'review');
  const coderOldDir = join(state, 'builtin-drafts', 'coder');
  mkdirSync(reviewOldDir, { recursive: true });
  writeFileSync(join(reviewOldDir, 'prompt.md'), '未保存的审查草稿');
  writeFileSync(join(reviewOldDir, 'agent.json'), JSON.stringify({ name: '代码审查', note: '我改过的审查说明' }));
  writeFileSync(join(reviewOldDir, 'base.json'), JSON.stringify({ id: 'review', name: '代码审查', note: '我改过的审查说明', prompt: '我改过的审查提示词', version: '20261228.1' }));

  const seedStore = new SessionStore(state);
  const unsavedChat = seedStore.create('pi', reviewOldDir, {
    agent: { id: authoring.id, name: authoring.name, prompt: authoring.prompt },
    public: false,
  });
  const savedChat = seedStore.create('pi', coderOldDir, {
    agent: { id: authoring.id, name: authoring.name, prompt: authoring.prompt },
    public: false,
  });
  seedStore.append(savedChat.id, { role: 'user', content: [{ type: 'text', text: '把写代码提示词改简短一点' }] });
  seedStore.update(savedChat, { archived: true, firstMessage: '把写代码提示词改简短一点' });

  const started: { id: string; cwd: string }[] = [];
  const adapter: Adapter = {
    available: async () => true,
    start: async ({ id, cwd, onExit }) => {
      started.push({ id, cwd });
      return { async prompt() {}, async deliver() {}, async abort() {}, close() { setImmediate(() => onExit()); } } as Awaited<ReturnType<Adapter['start']>>;
    },
  };
  const host = sessions({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });

  const reviewNewDir = join(state, 'agent-drafts', 'review');
  const coderNewDir = join(state, 'agent-drafts', 'coder');
  assert.equal(host.store.sessions.get(unsavedChat.id)?.cwd, reviewNewDir);
  assert.equal(host.store.sessions.get(savedChat.id)?.cwd, coderNewDir);

  const resumedUnsaved = await host.ensure(user, { type: 'ensure_session', draft: 'review' });
  assert.equal(resumedUnsaved.sessionId, unsavedChat.id);
  assert.equal(resumedUnsaved.cwd, reviewNewDir);

  await host.agents.change(user, { action: 'draft', id: 'coder' });
  const resumedSaved = await host.ensure(user, { type: 'ensure_session', draft: 'coder' });
  assert.equal(resumedSaved.sessionId, savedChat.id);
  assert.equal(resumedSaved.cwd, coderNewDir);
  assert.equal(host.store.sessions.get(savedChat.id)?.archived, undefined);
  assert.deepEqual(started, [{ id: savedChat.id, cwd: coderNewDir }]);
});

test('callable from an older agents.json accepts only boolean true and treats all other values as false', t => {
  const { file, open } = setup(t);
  writeFileSync(file, JSON.stringify({
    builtin: {
      coder: { callable: 'false' },
      review: { callable: 1 },
      'plan-review': { callable: 'true' },
      debug: { callable: false },
      docs: { callable: true },
    },
    own: [
      { id: 'bad-own', name: '旧自定义', note: '说明', prompt: '正文', picks: {}, callable: 'yes' },
    ],
  }));

  const host = open();
  const byId = (id: string) => host.agents.read().agents.find(agent => agent.id === id)!;
  assert.equal(byId('coder').callable, undefined);
  assert.equal(byId('review').callable, undefined);
  assert.equal(byId('plan-review').callable, undefined);
  assert.equal(byId('debug').callable, undefined);
  assert.equal(byId('docs').callable, true);
  assert.equal(byId('bad-own').callable, undefined);
});

test('when final migration write fails after drafts and chats moved, reading or operating drafts retries migration and refuses without deleting anything', async t => {
  const { state, file, open } = setup(t);
  writeFileSync(file, `${JSON.stringify(oldHostAgentsFile(), null, 2)}\n`);

  const reviewOldDir = join(state, 'builtin-drafts', 'review');
  mkdirSync(reviewOldDir, { recursive: true });
  writeFileSync(join(reviewOldDir, 'prompt.md'), '未保存的审查草稿');
  writeFileSync(join(reviewOldDir, 'agent.json'), JSON.stringify({ name: '代码审查', note: '我改过的审查说明' }));
  writeFileSync(join(reviewOldDir, 'base.json'), JSON.stringify({ id: 'review', name: '代码审查', note: '我改过的审查说明', prompt: '我改过的审查提示词', version: '20261228.1' }));

  const seedStore = new SessionStore(state);
  const chat = seedStore.create('pi', reviewOldDir, {
    agent: { id: authoring.id, name: authoring.name, prompt: authoring.prompt },
    public: false,
  });

  const realRename = fs.renameSync;
  let blockAgentsWrite = true;
  const mocked = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (blockAgentsWrite && String(to) === file) throw new Error('EIO: agents.json write failed');
    return realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });

  const host = open();
  assert.equal(existsSync(join(state, 'agent-drafts', 'review', 'prompt.md')), true);
  assert.equal(host.store.sessions.get(chat.id)?.cwd, join(state, 'agent-drafts', 'review'));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).builtin.migrated?.retiredBuiltins, undefined);

  assert.throws(() => host.agents.read(), { httpStatus: 503, message: /无法保存智能体/ });
  await assert.rejects(
    host.agents.change(user, { action: 'draft-drop', id: 'review' }),
    { httpStatus: 503, message: /无法保存智能体/ },
  );
  await assert.rejects(
    host.ensure(user, { type: 'ensure_session', draft: 'review' }),
    { httpStatus: 503, message: /无法保存智能体/ },
  );
  assert.equal(existsSync(join(state, 'agent-drafts', 'review', 'prompt.md')), true);
  assert.equal(host.store.sessions.has(chat.id), true);

  blockAgentsWrite = false;
  const reply = host.agents.read();
  const draft = reply.drafts.find(item => item.id === 'review')!;
  assert.equal(draft.fresh, undefined);
  assert.equal(draft.prompt, '未保存的审查草稿');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).builtin.migrated?.retiredBuiltins, true);
});

test('retrying migration on the next day after draft copy succeeded resyncs base.json version so saving does not report conflict', async t => {
  const { state, file, open } = setup(t, '2027-01-01T23:55:00');
  writeFileSync(file, `${JSON.stringify(oldHostAgentsFile(), null, 2)}\n`);

  const coderOldDir = join(state, 'builtin-drafts', 'coder');
  mkdirSync(coderOldDir, { recursive: true });
  writeFileSync(join(coderOldDir, 'prompt.md'), '跨日草稿改过的写代码提示词');
  writeFileSync(join(coderOldDir, 'agent.json'), JSON.stringify({ name: '写代码', note: '官方写代码说明', callable: true, models: [{ harness: 'codex' }], public: false }));
  writeFileSync(join(coderOldDir, 'base.json'), JSON.stringify({ id: 'coder', name: '写代码', note: '官方写代码说明', prompt: '官方写代码提示词', callable: true, models: [{ harness: 'codex' }], public: false }));

  const realRename = fs.renameSync;
  let blockAgentsWrite = true;
  const mocked = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (blockAgentsWrite && String(to) === file) throw new Error('EIO: power lost before agents.json rename');
    return realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });

  open();
  const copiedBase = JSON.parse(readFileSync(join(state, 'agent-drafts', 'coder', 'base.json'), 'utf8'));
  assert.equal(copiedBase.version, '20270101.1');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).builtin.migrated?.retiredBuiltins, undefined);

  blockAgentsWrite = false;
  t.mock.timers.setTime(new Date('2027-01-02T09:00:00').getTime());
  const host = open();

  const coder = host.agents.read().agents.find(agent => agent.id === 'coder')!;
  const draft = host.agents.read().drafts.find(item => item.id === 'coder')!;
  assert.equal(coder.version, '20270102.1');
  assert.equal(draft.moved, undefined);
  assert.equal(JSON.parse(readFileSync(join(state, 'agent-drafts', 'coder', 'base.json'), 'utf8')).version, '20270102.1');

  await host.agents.change(user, { action: 'draft-save', id: 'coder' });
  assert.equal(host.agents.read().agents.find(agent => agent.id === 'coder')?.prompt, '跨日草稿改过的写代码提示词');
});

test('a draft whose base.json version is still in the migrated version list keeps that version even when another version has the same text', async t => {
  const { state, file, open } = setup(t);
  const old = oldHostAgentsFile();
  old.builtin.versions.review.using = '20261230.1';
  old.builtin.versions.review.versions = [
    { at: '2026-12-28 11:00', note: '我改过的审查说明', prompt: '我改过的审查提示词' },
    { at: '2026-12-30 09:00', note: '我改过的审查说明', prompt: '我改过的审查提示词' },
  ];
  writeFileSync(file, `${JSON.stringify(old, null, 2)}\n`);

  const reviewOldDir = join(state, 'builtin-drafts', 'review');
  mkdirSync(reviewOldDir, { recursive: true });
  writeFileSync(join(reviewOldDir, 'prompt.md'), '基于旧版本改的审查草稿');
  writeFileSync(join(reviewOldDir, 'agent.json'), JSON.stringify({ name: '代码审查', note: '我改过的审查说明' }));
  writeFileSync(join(reviewOldDir, 'base.json'), JSON.stringify({
    id: 'review',
    name: '代码审查',
    note: '我改过的审查说明',
    prompt: '我改过的审查提示词',
    version: '20261228.1',
  }));

  const host = open();
  const review = host.agents.read().agents.find(agent => agent.id === 'review')!;
  const draft = host.agents.read().drafts.find(item => item.id === 'review')!;
  assert.equal(review.version, '20261230.1');
  assert.equal(JSON.parse(readFileSync(join(state, 'agent-drafts', 'review', 'base.json'), 'utf8')).version, '20261228.1');
  assert.equal(draft.moved, true);
  await assert.rejects(host.agents.change(user, { action: 'draft-save', id: 'review' }), { httpStatus: 409 });
});
