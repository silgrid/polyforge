// carries: packages/session/src/agents.ts, packages/session/src/agent-retire.ts, packages/session/src/agent-drafts.ts, packages/session/src/service/pages.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAgents, sessions, type Adapter } from '../index.ts';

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
          ],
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
