// carries: apps/station/src/services.ts, apps/station/src/station.ts, apps/station/src/faces/sessions.ts, packages/session/src/service/pages.ts, packages/session/src/internal-session.ts
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentWorld } from './engine/agent-world.ts';
import { owner } from '../src/services.ts';

test('station hides tryout sessions from pf agent list, AIHub reporting, and blocks pf agent start', { timeout: 30_000 }, async t => {
  const { root, services, pf, makeAgent, latest } = await agentWorld(t, { projects: ['default/polyforge'] });
  const id = await makeAgent({ name: '草稿测试员', prompt: '旧版提示词。' });
  await services.sessions.agents.change(owner, { action: 'draft', id });
  await services.sessions.agents.change(owner, { action: 'draft-change', id, change: { prompt: '新版试用提示词。' } });
  await services.sessions.agents.change(owner, { action: 'draft-change', id, change: { public: true } });

  const opened = await services.sessions.ensure(owner, {
    type: 'ensure_session',
    tryout: { kind: 'agent', id },
    cwd: root,
    project: 'default/polyforge',
  });
  const tryId = opened.sessionId;
  services.sessions.hostFor(services.sessions.store.sessions.get(tryId)!);
  const turn = services.sessions.turn(owner, { id: tryId, text: '试用第一句' });
  await new Promise(resolve => setImmediate(resolve));
  latest(tryId).settle();
  await turn;
  assert.match(latest(tryId).agentPrompt!, /^新版试用提示词。/);

  const listed = await pf(undefined, ['--json', 'agent', 'list']);
  assert.equal(listed.code, 0, listed.stderr);
  const { agents: rows } = JSON.parse(listed.stdout) as { agents: { address?: string }[] };
  assert.equal(rows.some(row => row.address?.includes(tryId)), false);

  assert.deepEqual(services.projectsOf(tryId), []);

  const refused = await pf(tryId, ['agent', 'start', '--agent', 'review', '--text', '请帮我审']);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /试用会话不能派别的智能体/);
});

test('workspace deregistration ignores tryout session count and deletes tryout sessions without touching workspace files', { timeout: 30_000 }, async t => {
  const { root: ws, services, makeAgent } = await agentWorld(t);
  const id = await makeAgent({ name: '临时试用', prompt: '原提示词。' });
  await services.sessions.agents.change(owner, { action: 'draft', id });
  await services.sessions.agents.change(owner, { action: 'draft-change', id, change: { prompt: '改后的提示词。' } });
  const { sessionId: tryId } = await services.sessions.ensure(owner, {
    type: 'ensure_session',
    tryout: { kind: 'agent', id },
    cwd: ws,
  });
  const touched = join(ws, 'edited-by-tryout.txt');
  writeFileSync(touched, 'keep-me');

  assert.deepEqual(services.sessions.busyHolds(ws), []);
  await services.sessions.stopInside(ws);
  assert.equal(services.sessions.store.sessions.has(tryId), false);
  assert.equal(existsSync(touched), true);
});
