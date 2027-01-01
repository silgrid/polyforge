// carries: apps/station/src/engine/routes.ts apps/station/src/services.ts apps/pf/src/verbs/event/index.ts packages/automation/src/events.ts packages/session/src/refusals.ts
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { automationAuthoringId } from '@polyforge/contract';
import { Router, TokenRegistry } from '@polyforge/identity';
import { run } from '@polyforge/pf/kernel';
import { liaisonAgent } from '@polyforge/session/host';
import { executionRoutes } from '../../src/engine/routes.ts';
import { listenStation } from '../../src/faces/socket.ts';
import { owner } from '../../src/services.ts';
import { agentWorld } from './agent-world.ts';
import { later } from '../../../../test/fixtures/teardown.ts';

async function eventWorld(t: test.TestContext) {
  const world = await agentWorld(t);
  const tokens = new TokenRegistry();
  const router = new Router({ hubs: { resolve: () => ({ profile: 'default' }) } } as never);
  for (const row of executionRoutes.filter(r => r.scope === 'host' && (r.path === '/event/send' || r.path.startsWith('/agent/') || r.path.startsWith('/msg/local/')))) {
    router.registerRoute(row.method, row.path, row.scope, req => row.handler({ services: world.services } as never)(req));
  }
  const socket = join(world.root, 'events.sock');
  const server = await listenStation({ socket, router, tokens });
  later(t, () => server.close());

  async function runEvent(args: string[], extraEnv: Record<string, string> = {}) {
    let stdout = '';
    let stderr = '';
    const code = await run(args, {
      stdin: { readAll: () => Buffer.alloc(0) },
      cwd: world.root,
      stdout: { write: (text: string) => { stdout += text; return true; } },
      stderr: { write: (text: string) => { stderr += text; return true; } },
      env: {
        PATH: process.env.PATH ?? '',
        HOME: world.root,
        XDG_CONFIG_HOME: join(world.root, 'config'),
        POLYFORGE_DATA_DIR: join(world.root, 'data'),
        PF_DAEMON_SOCKET: socket,
        ...extraEnv,
      },
    } as never);
    return { code, stdout, stderr };
  }

  return { ...world, tokens, runEvent };
}

test('pf event send works from terminal and ordinary session, deduplicates, persists across restart, and treats editing session as draft', { timeout: 30_000 }, async t => {
  const w = await eventWorld(t);

  const cliFirst = await w.runEvent(['event', 'send', '--topic', 'github.review', '--id', 'pr-1', '--title', 'Fix auth', '--data', '{"url":"https://gh/1"}']);
  assert.equal(cliFirst.code, 0, cliFirst.stderr);
  assert.match(cliFirst.stdout, /^sent evt_.* github\.review pr-1 \(no listener\)\n$/);

  const cliDup = await w.runEvent(['event', 'send', '--topic', 'github.review', '--id', 'pr-1', '--title', 'Fix auth']);
  assert.equal(cliDup.code, 0, cliDup.stderr);
  assert.equal(cliDup.stdout, 'deduped github.review pr-1\n');

  const normal = await w.session();
  const sessSent = await w.runEvent(['event', 'send', '--id', 'sess-1', '--title', 'From session'], { PF_STATION_SESSION: normal });
  assert.equal(sessSent.code, 0, sessSent.stderr);
  assert.match(sessSent.stdout, /^sent evt_.* default sess-1 \(no listener\)\n$/);

  const draft = w.services.sessions.store.create('pi', w.root, {
    agent: { id: automationAuthoringId, name: '编辑自动化', prompt: '' },
  });
  w.services.sessions.hostFor(draft);
  const draftSent = await w.runEvent(
    ['event', 'send', '--topic', 'github.review', '--id', 'draft-pr', '--title', 'Draft test', '--json'],
    { PF_STATION_SESSION: draft.id },
  );
  assert.equal(draftSent.code, 0, draftSent.stderr);
  assert.deepEqual(JSON.parse(draftSent.stdout), {
    ok: true,
    topic: 'github.review',
    id: 'draft-pr',
    deduped: false,
    mode: 'draft',
  });
  assert.equal(w.services.events.isSeen('github.review', 'draft-pr'), false);

  await w.restart({ stop: true });
  assert.equal(w.services.events.isSeen('github.review', 'pr-1'), true);
  assert.equal(w.services.events.isSeen('default', 'sess-1'), true);
  assert.equal(w.services.events.list().length, 2);
});

test('PF_AUTOMATION_RUN distinguishes live and trial automation runs, supports unsaved draft trials, and refuses unknown runs', { timeout: 30_000 }, async t => {
  const w = await eventWorld(t);

  const staleNoResolver = await w.runEvent(
    ['event', 'send', '--topic', 'github.review', '--id', 'pr-stale', '--title', 'Stale run'],
    { PF_AUTOMATION_RUN: 'run-gone' },
  );
  assert.notEqual(staleNoResolver.code, 0);
  assert.match(staleNoResolver.stderr, /这次运行已经结束/);
  assert.equal(w.services.events.list().length, 0);

  w.services.setAutomationRunResolver(runId => {
    if (runId === 'run-live') return { automationId: 'pr-watch', trial: false };
    if (runId === 'run-trial') return { automationId: 'pr-watch', trial: true };
    if (runId === 'run-draft-trial') return { trial: true };
    return undefined;
  });

  const staleWithResolver = await w.runEvent(
    ['event', 'send', '--topic', 'github.review', '--id', 'pr-stale-2', '--title', 'Stale run 2'],
    { PF_AUTOMATION_RUN: 'run-ended' },
  );
  assert.notEqual(staleWithResolver.code, 0);
  assert.match(staleWithResolver.stderr, /这次运行已经结束/);
  assert.equal(w.services.events.list().length, 0);

  const draftTrialRes = await w.runEvent(
    ['event', 'send', '--topic', 'github.review', '--id', 'pr-draft', '--title', 'Unsaved draft trial', '--json'],
    { PF_AUTOMATION_RUN: 'run-draft-trial' },
  );
  assert.equal(draftTrialRes.code, 0, draftTrialRes.stderr);
  assert.equal(JSON.parse(draftTrialRes.stdout).mode, 'trial');
  assert.equal(w.services.events.list().length, 0);

  const trialRes = await w.runEvent(
    ['event', 'send', '--topic', 'github.review', '--id', 'pr-5', '--title', 'Trial PR', '--json'],
    { PF_AUTOMATION_RUN: 'run-trial' },
  );
  assert.equal(trialRes.code, 0, trialRes.stderr);
  assert.equal(JSON.parse(trialRes.stdout).mode, 'trial');
  assert.equal(w.services.events.list().length, 0);

  const liveRes = await w.runEvent(
    ['event', 'send', '--topic', 'github.review', '--id', 'pr-5', '--title', 'Live PR', '--json'],
    { PF_AUTOMATION_RUN: 'run-live' },
  );
  assert.equal(liveRes.code, 0, liveRes.stderr);
  const body = JSON.parse(liveRes.stdout);
  assert.equal(body.mode, 'live');
  assert.equal(body.deduped, false);
  const stored = w.services.events.get(body.eventId);
  assert.equal(stored?.source, 'automation');
  assert.equal(stored?.automationId, 'pr-watch');
  assert.equal(stored?.runId, 'run-live');

  const liaison = await w.services.sessions.ensure(owner, { agent: liaisonAgent, cwd: w.root });
  w.services.sessions.hostFor(w.services.sessions.store.sessions.get(liaison.sessionId)!);
  const sessionBeforeRun = await w.runEvent(
    ['event', 'send', '--id', 'e-both', '--title', 'Both headers'],
    { PF_STATION_SESSION: liaison.sessionId, PF_AUTOMATION_RUN: 'run-live' },
  );
  assert.notEqual(sessionBeforeRun.code, 0);
  assert.match(sessionBeforeRun.stderr, /联络员不能发事件/);
});

test('pf event send refuses step, task, butler tokens, liaison sessions, and child sessions with clear reasons', { timeout: 30_000 }, async t => {
  const w = await eventWorld(t);

  const stepToken = w.tokens.mint({ kind: 'step', cell: 'default', wi: 'wi_1', step: 'build', round: 1, spawnN: 1 });
  const taskToken = w.tokens.mint({ kind: 'task', cell: 'default', wi: 'wi_1', step: 'tsk_1', round: 1, spawnN: 1 });
  const butlerToken = w.tokens.mint({ kind: 'butler', cell: 'default', project: 'p', wi: 'wi_1', step: '', round: 0, spawnN: 1 });

  const stepRes = await w.runEvent(['event', 'send', '--id', 'e1', '--title', 't'], {
    PF_STEP_TOKEN: stepToken,
    PF_WI_ID: 'wi_1',
    PF_DAEMON_ID: 'm-1',
  });
  assert.notEqual(stepRes.code, 0);
  assert.match(stepRes.stderr, /DAEMON-403/);

  const taskRes = await w.runEvent(['event', 'send', '--id', 'e2', '--title', 't'], {
    PF_TASK_TOKEN: taskToken,
    PF_TASK_ID: 'tsk_1',
    PF_DAEMON_ID: 'm-1',
  });
  assert.notEqual(taskRes.code, 0);
  assert.match(taskRes.stderr, /DAEMON-403/);

  const butlerRes = await w.runEvent(['event', 'send', '--id', 'e3', '--title', 't'], {
    PF_BUTLER_TOKEN: butlerToken,
    PF_ACTOR: 'butler',
  });
  assert.notEqual(butlerRes.code, 0);
  assert.match(butlerRes.stderr, /DAEMON-403/);

  const liaison = await w.services.sessions.ensure(owner, { agent: liaisonAgent, cwd: w.root });
  w.services.sessions.hostFor(w.services.sessions.store.sessions.get(liaison.sessionId)!);
  const liaisonRes = await w.runEvent(['event', 'send', '--id', 'e4', '--title', 't'], {
    PF_STATION_SESSION: liaison.sessionId,
  });
  assert.notEqual(liaisonRes.code, 0);
  assert.match(liaisonRes.stderr, /联络员不能发事件/);

  const parent = await w.session();
  const child = await w.start(parent, '--harness', 'pi', '--text', '查日志');
  const childRes = await w.runEvent(['event', 'send', '--id', 'e5', '--title', 't'], {
    PF_STATION_SESSION: child,
  });
  assert.notEqual(childRes.code, 0);
  assert.match(childRes.stderr, /别的会话派出来的/);

  assert.equal(w.services.events.list().length, 0);
});
