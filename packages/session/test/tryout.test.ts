// carries: packages/session/src/internal-session.ts, packages/session/src/agent-drafts.ts, packages/session/src/skill-drafts.ts, packages/session/src/skills.ts, packages/session/src/service/tryout.ts, packages/session/src/service/pages.ts, packages/session/src/service/sharing.ts, packages/session/src/service/auto-handover.ts, packages/session/src/service/command.ts, packages/session/src/refusals.ts, packages/session/src/pi-background.ts, packages/session/src/store.ts, packages/session/src/store-keys.ts, packages/session/src/dashboard/records.ts, packages/session/src/dashboard/usage.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Agent, Harness } from '@polyforge/contract';
import {
  antigravityPolicy, dashboardRuns, dashboardTurns, dashboardUsage, isInternalSession,
  presets, rulesOf, sessionRules, sessions, SessionStore, tryoutAgentId,
  type Adapter, type Runtime, type RuntimeInput,
} from '../index.ts';
import { cleanupOrphanedTryouts } from '../src/service/tryout.ts';
import { procStartTime } from '../src/pi-extensions/common.ts';
import { saveAgent } from '../../../test/fixtures/agents.ts';

const owner = { kind: 'user' } as const;
const dev = {
  name: '代审',
  note: '审 PR',
  prompt: '旧提示词：只看语法。',
  opening: '旧默认开场。',
  onDuty: true,
  public: true,
  models: [{ harness: 'pi' as const }],
  access: 'allow-all',
} satisfies Partial<Agent>;

function fakeAdapter(
  recorded: { harness: Harness; input: RuntimeInput; prompts: string[]; closed: boolean; hold?: PromiseWithResolvers<void> }[],
  harness: Harness,
  options: { hold?: boolean } = {},
): Adapter {
  return {
    available: async () => true,
    async start(input): Promise<Runtime> {
      const hold = options.hold ? Promise.withResolvers<void>() : undefined;
      const entry = { harness, input, prompts: [] as string[], closed: false, hold };
      recorded.push(entry);
      return {
        async prompt(text) {
          entry.prompts.push(text);
          input.onEvent({ type: 'agent_start' });
          if (hold) await hold.promise;
          input.onEvent({
            type: 'context_usage',
            stats: { totals: { input: 500, output: 120, cacheRead: 30, cacheWrite: 10 } },
          });
          input.onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '收到' }] } });
          input.onEvent({ type: 'agent_settled' });
        },
        async abort() {
          hold?.resolve();
          input.onEvent({ type: 'agent_settled', aborted: true });
        },
        close() {
          entry.closed = true;
          hold?.resolve();
          setImmediate(() => input.onExit());
        },
      };
    },
  };
}

function makeSkillBundle(root: string): string {
  const skillsDir = join(root, 'bundle-skills');
  for (const [id, body] of [
    ['ticket-talk', '官方聊票正文。\n'],
    ['lane-authoring', '官方工作流正文。\n'],
    ['agent-authoring', '官方智能体正文。\n'],
    ['skill-authoring', '官方技能正文。\n'],
    ['automation-authoring', '官方自动化正文。\n'],
    ['polyforge', '官方 pf 正文。\n'],
  ]) {
    const dir = join(skillsDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${id} 何时用\n---\n\n${body}`);
  }
  return join(skillsDir, 'polyforge');
}

function makeWorld(t: TestContext, options: { publicByDefault?: boolean; hold?: boolean; available?: (h: Harness) => Promise<boolean> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-tryout-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const home = join(root, 'home');
  const ws = join(root, 'ws-alpha');
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(ws, { recursive: true });
  const skill = makeSkillBundle(root);
  const launches: { harness: Harness; input: RuntimeInput; prompts: string[]; closed: boolean; hold?: PromiseWithResolvers<void> }[] = [];
  const adapters: Record<Harness, Adapter> = {
    pi: fakeAdapter(launches, 'pi', { hold: options.hold }),
    claude: fakeAdapter(launches, 'claude', { hold: options.hold }),
    codex: fakeAdapter(launches, 'codex', { hold: options.hold }),
    antigravity: fakeAdapter(launches, 'antigravity', { hold: options.hold }),
  };
  const open = () => sessions({
    state,
    workspace: root,
    home,
    skill,
    available: options.available,
    publicByDefault: () => options.publicByDefault === true,
    workspaces: {
      of: cwd => (cwd === ws || cwd.startsWith(`${ws}/`) ? ws : undefined),
      protectedPath: () => false,
      disabledAt: () => undefined,
      deletedAt: () => undefined,
      projects: async path => (path === ws ? ['default/polyforge'] : []),
      pairs: () => [{ workspace: ws, profile: 'default', project: 'polyforge' }],
      roots: () => [ws],
    },
    adapters,
  });
  let service = open();
  const closeAll = async () => {
    service.stopTimers();
    for (const host of service.hosts.values()) await host.close();
  };
  t.after(closeAll);
  return {
    root,
    state,
    home,
    ws,
    launches,
    get service() { return service; },
    async reopen() {
      await closeAll();
      service = open();
      await service.cleanupTryouts();
      return service;
    },
  };
}

test('agent tryout uses unsaved draft prompt, opening, model and access without touching official or on-duty sessions', async t => {
  const w = makeWorld(t, { publicByDefault: true });
  const id = await saveAgent(input => w.service.agents.change(owner, input), dev);
  await w.service.agents.change(owner, { action: 'change', id, change: { onDuty: true } });
  const official = await w.service.ensure(owner, { agent: id, cwd: w.ws, project: 'default/polyforge' }) as { sessionId: string; onDuty?: boolean };
  assert.equal(official.onDuty, true);

  await w.service.agents.change(owner, { action: 'draft', id });
  await w.service.agents.change(owner, { action: 'draft-change', id, change: { prompt: '新提示词：只报阻塞缺陷。' } });
  await w.service.agents.change(owner, { action: 'draft-change', id, change: { opening: '新默认开场。' } });
  await w.service.agents.change(owner, { action: 'draft-change', id, change: { openings: { 'default/polyforge': '新项目开场。' } } });
  await w.service.agents.change(owner, { action: 'draft-change', id, change: { picks: { models: [{ harness: 'codex', effort: 'high' }], access: 'look' } } });
  await w.service.agents.change(owner, { action: 'draft-change', id, change: { onDuty: true } });
  await w.service.agents.change(owner, { action: 'draft-change', id, change: { public: true } });

  const opened = await w.service.ensure(owner, {
    type: 'ensure_session',
    tryout: { kind: 'agent', id },
    cwd: w.ws,
    project: 'default/polyforge',
  }) as { sessionId: string; harness: Harness; cwd: string; opening?: string };

  assert.notEqual(opened.sessionId, official.sessionId);
  assert.equal(opened.harness, 'codex');
  assert.equal(opened.cwd, w.ws);
  assert.equal(opened.opening, '新项目开场。');

  const session = w.service.store.sessions.get(opened.sessionId)!;
  assert.deepEqual(session.tryout, { kind: 'agent', id });
  assert.equal(session.agent?.id, tryoutAgentId);
  assert.notEqual(session.agent?.id, id);
  assert.match(session.agent!.prompt, /^新提示词：只报阻塞缺陷。/);
  assert.match(session.agent!.prompt, /这次做的项目：polyforge（AIHub：default）/);
  assert.deepEqual(session.access, presets.look);
  assert.equal(session.requested?.effort, 'high');
  assert.equal(session.public, false);
  assert.equal(w.service.publicSessions()(session), false);

  w.service.hostFor(session);
  await w.service.turn(owner, { id: opened.sessionId, text: '开始' });
  assert.match(w.launches.at(-1)!.input.agentPrompt!, /^新提示词：只报阻塞缺陷。/);

  const stillOfficial = await w.service.ensure(owner, { agent: id, cwd: w.ws, project: 'default/polyforge' }) as { sessionId: string; existing?: boolean };
  assert.equal(stillOfficial.sessionId, official.sessionId);
  assert.equal(stillOfficial.existing, true);
  assert.match(w.service.store.sessions.get(official.sessionId)!.agent!.prompt, /^旧提示词：只看语法。/);

  await w.service.agents.change(owner, { action: 'draft-change', id, change: { prompt: '第三版提示词。' } });
  const reopened = await w.service.ensure(owner, {
    type: 'ensure_session',
    tryout: { kind: 'agent', id },
    cwd: w.root,
  }) as { sessionId: string; opening?: string };
  assert.notEqual(reopened.sessionId, opened.sessionId);
  assert.equal(w.service.store.sessions.has(opened.sessionId), false);
  assert.equal(reopened.opening, '新默认开场。');
  assert.match(w.service.store.sessions.get(reopened.sessionId)!.agent!.prompt, /^第三版提示词。/);

  await w.service.agents.change(owner, { action: 'draft', id: 'liaison' });
  await assert.rejects(
    w.service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'agent', id: 'liaison' }, cwd: w.root }),
    { httpStatus: 409 },
  );

  writeFileSync(join(w.state, 'agent-drafts', id, 'agent.json'), '{broken');
  await assert.rejects(
    w.service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'agent', id }, cwd: w.ws }),
    { httpStatus: 400 },
  );
});

test('skill tryout injects unsaved skill body into prompt across all four harnesses', async t => {
  const w = makeWorld(t);
  await w.service.skills.ready();
  await w.service.skills.change(owner, { action: 'draft', id: 'ticket-talk' });
  await w.service.skills.change(owner, { action: 'draft-change', id: 'ticket-talk', text: '草稿技能正文：每轮先列三个假设。' });

  const first = await w.service.ensure(owner, {
    type: 'ensure_session',
    tryout: { kind: 'skill', id: 'ticket-talk' },
    cwd: w.ws,
    project: 'default/polyforge',
  }) as { sessionId: string; harness: Harness };
  assert.equal(first.harness, 'pi');

  let prevId = first.sessionId;
  for (const harness of ['pi', 'claude', 'codex', 'antigravity'] as const) {
    const opened = await w.service.ensure(owner, {
      type: 'ensure_session',
      tryout: { kind: 'skill', id: 'ticket-talk' },
      cwd: w.ws,
      project: 'default/polyforge',
      harness,
    }) as { sessionId: string; harness: Harness };
    assert.equal(opened.harness, harness);
    assert.equal(w.service.store.sessions.has(prevId), false);
    prevId = opened.sessionId;

    const session = w.service.store.sessions.get(opened.sessionId)!;
    assert.deepEqual(session.tryout, { kind: 'skill', id: 'ticket-talk' });
    assert.equal(session.agent?.id, tryoutAgentId);
    assert.equal(session.public, false);
    w.service.hostFor(session);
    await w.service.turn(owner, { id: opened.sessionId, text: '按技能试一下' });
    const launch = w.launches.at(-1)!;
    assert.equal(launch.harness, harness);
    assert.match(launch.input.agentPrompt!, /草稿技能正文：每轮先列三个假设。/);
    assert.match(launch.input.agentPrompt!, /以这里给出的草稿正文为准/);
    assert.match(launch.input.agentPrompt!, /这次做的项目：polyforge（AIHub：default）/);

    const assembled = harness === 'antigravity'
      ? (antigravityPolicy.sessionParams!(launch.input) as { _meta: { antigravity: { systemPrompt: { append: string } } } })._meta.antigravity.systemPrompt.append
      : sessionRules(launch.input.kind, launch.input.agentPrompt, rulesOf(harness), launch.input.agents, launch.input.carried);
    assert.match(assembled, /草稿技能正文：每轮先列三个假设。/);
  }
});

test('tryout sessions are internal: hidden from lists, dashboard, sharing, handover and cannot start agents', async t => {
  const w = makeWorld(t, { publicByDefault: true });
  const id = await saveAgent(input => w.service.agents.change(owner, input), dev);
  await w.service.agents.change(owner, { action: 'draft', id });
  await w.service.agents.change(owner, { action: 'draft-change', id, change: { prompt: '试用内容。' } });

  const { sessionId: editId } = await w.service.ensure(owner, { type: 'ensure_session', draft: id });
  const { sessionId: tryId } = await w.service.ensure(owner, {
    type: 'ensure_session',
    tryout: { kind: 'agent', id },
    cwd: w.ws,
    project: 'default/polyforge',
  });
  const { sessionId: normalId } = await w.service.ensure(owner, { harness: 'pi', cwd: w.ws });

  const editSession = w.service.store.sessions.get(editId)!;
  const trySession = w.service.store.sessions.get(tryId)!;
  const normalSession = w.service.store.sessions.get(normalId)!;

  assert.equal(isInternalSession(editSession), true);
  assert.equal(isInternalSession(trySession), true);
  assert.equal(isInternalSession(normalSession), false);

  w.service.hostFor(trySession);
  await w.service.turn(owner, { id: tryId, text: '试一轮' });

  assert.deepEqual(w.service.rows(owner).sessions.map(row => row.id), [normalId]);
  assert.equal(w.service.publicSessions()(trySession), false);
  await assert.rejects(w.service.patch(owner, { id: tryId, public: true }), { httpStatus: 409 });

  assert.deepEqual(w.launches.at(-1)!.input.agents ?? [], []);
  assert.equal(w.service.reader(tryId), undefined);
  assert.deepEqual(w.service.agentsToName(trySession), { agents: [], refused: '试用会话不能派别的智能体。' });
  await assert.rejects(
    w.service.startFrom(owner, tryId, { agent: 'review', text: '去审一下' }),
    { httpStatus: 403, detail: '试用会话不能派别的智能体。' },
  );

  await assert.rejects(
    w.service.command(owner, {
      session: trySession,
      input: { type: 'handover', text: '交接说明' },
      images: [],
      verify() {},
      admitWrite() {},
    }),
    { httpStatus: 400, detail: '此会话不能交接。' },
  );

  const now = Date.now();
  const dashSource = {
    state: w.state,
    store: w.service.store,
    liveState: () => undefined,
    workspaceOf: (cwd: string) => (cwd === w.ws ? w.ws : undefined),
    workspaceProjects: () => ['default/polyforge'],
    agentName: () => undefined,
    now: () => now,
  };
  assert.equal(dashboardRuns(dashSource, { from: now - 60_000, to: now + 60_000 }).runs.some(row => row.session === tryId), false);
  assert.equal(dashboardRuns(dashSource, { agent: id }).runs.length, 0);
  assert.equal(dashboardTurns(dashSource, { from: now - 60_000, to: now + 60_000 }).runs.some(row => row.session === tryId), false);

  const liveUsage = dashboardUsage(dashSource, [now - 60_000, now + 60_000]).rows.find(row => row.session === tryId);
  assert.ok(liveUsage, 'live tryout usage must still count toward totals and models');
  assert.equal(liveUsage.input, 500);
  assert.equal(liveUsage.output, 120);
  assert.equal(liveUsage.kind, 'main');
  assert.equal(liveUsage.agent, undefined);
  assert.equal(liveUsage.internal, true);

  await w.service.erase(owner, { id: tryId, removeWorktrees: false });
  assert.equal(dashboardRuns(dashSource, { from: now - 60_000, to: now + 60_000 }).runs.some(row => row.session === tryId), false);
  const goneUsage = dashboardUsage(dashSource, [now - 60_000, now + 60_000]).rows.find(row => row.session === tryId);
  assert.ok(goneUsage, 'deleted tryout usage must still count toward totals and models');
  assert.equal(goneUsage.input, 500);
  assert.equal(goneUsage.kind, 'main');
  assert.equal(goneUsage.agent, undefined);
  assert.equal(goneUsage.internal, true);
  assert.equal(goneUsage.gone, true);
});

test('tryout sessions are deleted on save, drop, delete, workspace deregister and restart, keeping workspace files', async t => {
  const w = makeWorld(t, { hold: true });
  await w.service.skills.ready();
  const agentId = await saveAgent(input => w.service.agents.change(owner, input), dev);

  const openAgentTryout = async () => {
    await w.service.agents.change(owner, { action: 'draft', id: agentId });
    await w.service.agents.change(owner, { action: 'draft-change', id: agentId, change: { prompt: '变动后。' } });
    return (await w.service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'agent', id: agentId }, cwd: w.ws })).sessionId;
  };

  const savedTry = await openAgentTryout();
  await w.service.agents.change(owner, { action: 'draft-save', id: agentId });
  assert.equal(w.service.store.sessions.has(savedTry), false);

  const droppedTry = await openAgentTryout();
  await w.service.agents.change(owner, { action: 'draft-drop', id: agentId });
  assert.equal(w.service.store.sessions.has(droppedTry), false);

  const deletedTry = await openAgentTryout();
  await w.service.agents.change(owner, { action: 'delete', id: agentId });
  assert.equal(w.service.store.sessions.has(deletedTry), false);

  await w.service.skills.change(owner, { action: 'draft', id: 'ticket-talk' });
  await w.service.skills.change(owner, { action: 'draft-change', id: 'ticket-talk', text: '技能草稿。' });
  const skillTry = (await w.service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'skill', id: 'ticket-talk' }, cwd: w.ws })).sessionId;
  await w.service.skills.change(owner, { action: 'draft-drop', id: 'ticket-talk' });
  assert.equal(w.service.store.sessions.has(skillTry), false);

  await w.service.skills.change(owner, { action: 'draft', id: 'ticket-talk' });
  await w.service.skills.change(owner, { action: 'draft-change', id: 'ticket-talk', text: '技能草稿二。' });
  const wsTry = (await w.service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'skill', id: 'ticket-talk' }, cwd: w.ws })).sessionId;
  const noteFile = join(w.ws, 'tryout-touched.txt');
  writeFileSync(noteFile, 'kept');
  w.service.hostFor(w.service.store.sessions.get(wsTry)!);
  const runningTurn = w.service.turn(owner, { id: wsTry, text: '长时间运行' }).catch(() => undefined);
  await sleep(30);
  assert.deepEqual(w.service.busyHolds(w.ws), []);
  await w.service.stopInside(w.ws);
  await runningTurn;
  assert.equal(w.service.store.sessions.has(wsTry), false);
  assert.equal(readFileSync(noteFile, 'utf8'), 'kept');

  const restartTry = (await w.service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'skill', id: 'ticket-talk' }, cwd: w.ws })).sessionId;
  assert.equal(w.service.store.sessions.has(restartTry), true);
  await w.reopen();
  assert.equal(w.service.store.sessions.has(restartTry), false);
});

test('opening edit page reclaims leftover tryout; per-draft queue serializes concurrent opens and drops', async t => {
  let gate: PromiseWithResolvers<void> | undefined;
  let disabled = false;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-tryout-queue-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const home = join(root, 'home');
  const ws = join(root, 'ws-alpha');
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(ws, { recursive: true });
  const skill = makeSkillBundle(root);
  const launches: { harness: Harness; input: RuntimeInput; prompts: string[]; closed: boolean }[] = [];
  const adapter = fakeAdapter(launches, 'pi');
  const service = sessions({
    state, workspace: root, home, skill,
    adapters: { pi: adapter, claude: fakeAdapter(launches, 'claude') },
    available: async () => {
      if (gate) await gate.promise;
      return true;
    },
    workspaces: {
      of: cwd => (cwd === ws || cwd.startsWith(`${ws}/`) ? ws : undefined),
      protectedPath: () => false,
      disabledAt: cwd => (disabled && cwd === ws ? true : undefined),
      deletedAt: () => undefined,
      projects: async () => [],
      pairs: () => [],
      roots: () => [ws],
    },
  });
  t.after(async () => {
    service.stopTimers();
    for (const host of service.hosts.values()) await host.close();
  });
  await service.skills.ready();

  const agentId = await saveAgent(input => service.agents.change(owner, input), dev);
  await service.agents.change(owner, { action: 'draft', id: agentId });
  await service.agents.change(owner, { action: 'draft-change', id: agentId, change: { prompt: '重开回收。' } });
  const leftover = (await service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'agent', id: agentId }, cwd: ws })).sessionId;
  assert.equal(service.store.sessions.has(leftover), true);
  await service.ensure(owner, { type: 'ensure_session', draft: agentId });
  assert.equal(service.store.sessions.has(leftover), false, 'reopening agent editor must delete leftover tryout');

  await service.skills.change(owner, { action: 'draft', id: 'ticket-talk' });
  await service.skills.change(owner, { action: 'draft-change', id: 'ticket-talk', text: '技能重开回收。' });
  const skillLeftover = (await service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'skill', id: 'ticket-talk' }, cwd: ws })).sessionId;
  assert.equal(service.store.sessions.has(skillLeftover), true);
  await service.ensure(owner, { type: 'ensure_session', skill: 'ticket-talk' });
  assert.equal(service.store.sessions.has(skillLeftover), false, 'reopening skill editor must delete leftover tryout');

  gate = Promise.withResolvers<void>();
  const first = service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'agent', id: agentId }, cwd: ws });
  const second = service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'agent', id: agentId }, cwd: ws });
  await sleep(20);
  gate.resolve();
  gate = undefined;
  const [r1, r2] = await Promise.all([first, second]);
  assert.notEqual(r1.sessionId, r2.sessionId);
  const liveAgentTryouts = [...service.store.sessions.values()].filter(s => s.tryout?.kind === 'agent' && s.tryout.id === agentId);
  assert.deepEqual(liveAgentTryouts.map(s => s.id), [r2.sessionId], 'concurrent opens must leave only one tryout session');

  gate = Promise.withResolvers<void>();
  const pendingOpen = service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'agent', id: agentId }, cwd: ws });
  await sleep(20);
  const dropping = service.agents.change(owner, { action: 'draft-drop', id: agentId });
  await sleep(20);
  gate.resolve();
  gate = undefined;
  await pendingOpen;
  await dropping;
  assert.equal([...service.store.sessions.values()].some(s => s.tryout?.id === agentId), false, 'queued drop must remove tryout created ahead of it');

  await service.agents.change(owner, { action: 'draft', id: agentId });
  await service.agents.change(owner, { action: 'draft-change', id: agentId, change: { prompt: '快照提示词。' } });
  await service.agents.change(owner, { action: 'draft-change', id: agentId, change: { opening: '快照开场。' } });
  gate = Promise.withResolvers<void>();
  const snapOpen = service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'agent', id: agentId }, cwd: ws });
  await sleep(20);
  await service.agents.change(owner, { action: 'draft-change', id: agentId, change: { opening: '新开场。' } });
  gate.resolve();
  gate = undefined;
  const snapRes = await snapOpen as { sessionId: string; opening?: string };
  assert.deepEqual([service.store.sessions.get(snapRes.sessionId)?.agent?.prompt, snapRes.opening], ['快照提示词。', '快照开场。']);
  await service.erase(owner, { id: snapRes.sessionId, removeWorktrees: false });

  gate = Promise.withResolvers<void>();
  const blockedOpen = service.ensure(owner, { type: 'ensure_session', tryout: { kind: 'agent', id: agentId }, cwd: ws });
  await sleep(20);
  disabled = true;
  gate.resolve();
  gate = undefined;
  await assert.rejects(blockedOpen, { httpStatus: 409 });
  assert.equal([...service.store.sessions.values()].some(s => s.tryout?.id === agentId), false, 'disabled workspace during harness wait must not leave a tryout');
});

test('startup cleanup keeps session and logs when an orphaned Pi background process cannot be killed', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-tryout-unkillable-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const home = join(root, 'home');
  const ws = join(root, 'ws');
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(ws, { recursive: true });

  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('unused'); } };
  const initial = sessions({ state, workspace: ws, home, adapters: { pi: adapter, claude: adapter } });
  const { saved: draftId } = await initial.agents.change(owner, { action: 'draft' });
  await initial.agents.change(owner, { action: 'draft-change', id: draftId, change: { name: '停不掉测试' } });
  await initial.agents.change(owner, { action: 'draft-change', id: draftId, change: { prompt: '测试。' } });
  const { sessionId } = await initial.ensure(owner, { type: 'ensure_session', tryout: { kind: 'agent', id: draftId }, cwd: ws });
  initial.stopTimers();

  const taskDir = join(home, '.pi', 'agent', 'polyforge', 'bg-tasks', sessionId, randomUUID());
  mkdirSync(taskDir, { recursive: true });
  const selfStart = procStartTime(process.pid);
  assert.ok(selfStart !== null);
  writeFileSync(join(taskDir, 'task.json'), JSON.stringify({
    id: 'stuck-task', sessionId, status: 'running', wrapperPid: process.pid, wrapperStart: selfStart,
  }));

  const logs: string[] = [];
  const store = new SessionStore(state);
  let erased = false;
  await cleanupOrphanedTryouts({
    store,
    home,
    log: line => logs.push(line),
    stopGroup: async () => { throw new Error('EPERM: mock stuck process group'); },
    sweepMarkers: async () => ({ report: { layers: [], survivors: [] }, err: null }),
    eraseDirect: async () => { erased = true; },
  });

  assert.equal(erased, false, 'session must not be erased when process group failed to stop');
  assert.equal(store.sessions.has(sessionId), true, 'session must be kept when process group failed to stop');
  assert.equal(existsSync(join(taskDir, 'task.json')), true, 'Pi background record must be kept when process group failed to stop');
  assert.ok(logs.some(line => line.includes(sessionId) && line.includes('EPERM')), `expected failure log, got: ${logs.join('\n')}`);
});
