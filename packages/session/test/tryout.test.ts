// carries: packages/session/src/internal-session.ts, packages/session/src/agent-drafts.ts, packages/session/src/skill-drafts.ts, packages/session/src/skills.ts, packages/session/src/service/tryout.ts, packages/session/src/service/pages.ts, packages/session/src/service/sharing.ts, packages/session/src/service/auto-handover.ts, packages/session/src/service/command.ts, packages/session/src/refusals.ts, packages/session/src/pi-background.ts, packages/session/src/store.ts, packages/session/src/store-keys.ts, packages/session/src/dashboard/records.ts, packages/session/src/dashboard/usage.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Agent, Harness } from '@polyforge/contract';
import {
  antigravityPolicy, dashboardRuns, dashboardTurns, dashboardUsage, isInternalSession,
  presets, rulesOf, sessionRules, sessions, tryoutAgentId,
  type Adapter, type Runtime, type RuntimeInput,
} from '../index.ts';
import { groupAlive, procStartTime } from '../src/pi-extensions/common.ts';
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

  await w.service.erase(owner, { id: tryId, removeWorktrees: false });
  assert.equal(dashboardRuns(dashSource, { from: now - 60_000, to: now + 60_000 }).runs.some(row => row.session === tryId), false);
  const usageRows = dashboardUsage(dashSource, [now - 60_000, now + 60_000]).rows;
  assert.equal(usageRows.some(row => row.session === tryId && row.kind === 'agent'), false);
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

test('after kill -9 of a host running a Pi tryout background task, restart kills the process group and removes the session', { timeout: 30_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-tryout-kill9-')));
  const state = join(root, 'state');
  const home = join(root, 'home');
  const ws = join(root, 'ws');
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(ws, { recursive: true });

  const sessionIndex = fileURLToPath(new URL('../index.ts', import.meta.url));
  const commonPath = fileURLToPath(new URL('../src/pi-extensions/common.ts', import.meta.url));
  const script = join(root, 'host-child.mts');
  writeFileSync(script, `
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sessions } from ${JSON.stringify(sessionIndex)};
import { polyforgeDataRoot, procStartTime } from ${JSON.stringify(commonPath)};

const state = process.argv[2];
const home = process.argv[3];
const ws = process.argv[4];
const owner = { kind: 'user' as const };
const adapter = { available: async () => true, start: async () => { throw new Error('unused'); } };
const svc = sessions({ state, workspace: ws, home, adapters: { pi: adapter, claude: adapter } });
const { saved: draftId } = await svc.agents.change(owner, { action: 'draft' });
await svc.agents.change(owner, { action: 'draft-change', id: draftId, change: { name: '崩溃测试' } });
await svc.agents.change(owner, { action: 'draft-change', id: draftId, change: { prompt: '测试。' } });
const { sessionId } = await svc.ensure(owner, { type: 'ensure_session', tryout: { kind: 'agent', id: draftId }, cwd: ws });

const taskId = randomUUID();
const taskDir = join(polyforgeDataRoot(home), 'bg-tasks', sessionId, taskId);
mkdirSync(taskDir, { recursive: true });
const bg = spawn(process.execPath, ['-e', 'const { spawn } = require("node:child_process"); const c = spawn("/bin/sleep", ["300"], { stdio: "ignore" }); setInterval(() => {}, 1000);'], {
  detached: true,
  stdio: 'ignore',
  env: { ...process.env, PF_STATION_SESSION: sessionId },
});
bg.unref();
const start = procStartTime(bg.pid);
writeFileSync(join(taskDir, 'task.json'), JSON.stringify({
  id: taskId, sessionId, status: 'running', wrapperPid: bg.pid, wrapperStart: start,
}));
process.stdout.write(JSON.stringify({ sessionId, pgid: bg.pid, taskDir }) + '\\n');
setInterval(() => {}, 60_000);
`);

  const child = spawn(process.execPath, ['--experimental-transform-types', script, state, home, ws], {
    env: { ...process.env, HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let pgid = 0;
  t.after(() => {
    try { child.kill('SIGKILL'); } catch {}
    if (pgid > 1) try { process.kill(-pgid, 'SIGKILL'); } catch {}
    rmSync(root, { recursive: true, force: true });
  });

  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const ready = await new Promise<{ sessionId: string; pgid: number; taskDir: string }>((resolve, reject) => {
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      const nl = stdout.indexOf('\n');
      if (nl >= 0) resolve(JSON.parse(stdout.slice(0, nl)));
    });
    child.once('exit', (code, signal) => reject(new Error(`host child exited early (${code}/${signal}): ${stderr}`)));
  });
  pgid = ready.pgid;

  assert.equal(groupAlive(pgid), true);
  assert.ok(procStartTime(pgid) !== null);
  assert.equal(existsSync(join(state, 'sessions', ready.sessionId, 'meta.json')), true);

  const exited = once(child, 'exit');
  process.kill(child.pid!, 'SIGKILL');
  const [, sig] = await exited;
  assert.equal(sig, 'SIGKILL');

  assert.equal(groupAlive(pgid), true, 'background task process group survives kill -9 of host until restart cleanup');

  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('unused'); } };
  const restarted = sessions({ state, workspace: ws, home, adapters: { pi: adapter, claude: adapter } });
  t.after(async () => {
    restarted.stopTimers();
    for (const host of restarted.hosts.values()) await host.close();
  });
  await restarted.cleanupTryouts();

  assert.equal(groupAlive(pgid), false, 'restart cleanup must terminate surviving Pi background task process group');
  assert.equal(restarted.store.sessions.has(ready.sessionId), false);
  assert.equal(existsSync(join(state, 'sessions', ready.sessionId)), false);
  assert.equal(existsSync(join(home, '.pi', 'agent', 'polyforge', 'bg-tasks', ready.sessionId)), false);
});
