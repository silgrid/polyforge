// carries: packages/session/src/agy-background.ts packages/session/src/adapters/agy-subagents.ts packages/session/src/adapters/acp.ts packages/session/src/host*.ts packages/session/src/service/pages.ts apps/station/src/faces/sessions.ts
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { historyTool } from '@polyforge/contract';
import { createAntigravityAdapter } from '@polyforge/session/host';
import { later } from '../../../../test/fixtures/teardown.ts';
import { switchWorld } from '../engine/switch-world.ts';

const T = { timeout: 40_000 };
const [a, b] = ['aaaaaaaa', 'bbbbbbbb'].map(first => `${first}-0000-4000-8000-000000000000`) as [string, string];

async function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-agy-')), bin = join(dir, 'acp.mjs');
  later(t, () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  copyFileSync(new URL('../../../../packages/session/src/adapters/fixtures/acp.mjs', import.meta.url), bin);
  chmodSync(bin, 0o755);
  const w = await switchWorld(t, { antigravity: createAntigravityAdapter(() => bin, dir) });
  const host = (id: string) => w.services.sessions.hosts.get(id)!;
  const idle = (id: string) => w.eventually(() => assert.equal(w.services.sessions.busy(id), false));
  return { ...w, host, idle,
    get services() { return w.services; },
    async play(id: string, ...steps: unknown[][]) {
      const { status, value } = await w.send(id, `agents ${JSON.stringify(steps)}`);
      assert.equal(status, 200, JSON.stringify(value));
    },
    async cards(id: string, query = '') {
      const { value } = await w.page('GET', '/api/sessions/{id}', { id, query }), { messages, entryIds } = value.context as { messages: unknown[]; entryIds: string[] };
      const rows = messages.flatMap((row, at) => historyTool(row, entryIds[at]!) ?? []).filter(({ agent }) => agent);
      return [...new Map(rows.map(({ key, args, agent }) => [key, [args?.description, agent!.status, agent!.result, agent!.agentId]])).values()];
    },
    joined(id: string) {
      const told: Record<string, any>[] = [];
      host(id).subscribe(event => told.push(event))();
      return { cards: told.flatMap(({ type, agent }) => type === 'subagent_update' ? [[agent.agentId, agent.status]] : []),
        background: told.flatMap(({ type, taskId, label, detail }) => type === 'background_task' ? [[taskId, label, detail]] : []) };
    },
    ask: (part: string, id: string, task: string, method = 'GET') => w.page(method, `/api/sessions/{id}/background/{task}/${part}`, { id, task, ...(method === 'POST' && { body: { message: 'hi' } }) }),
  };
}

test('its sub-agents are in the history with what they said last, also on an earlier page and after a restart', T, async t => {
  const w = await world(t), id = await w.session('antigravity');
  await w.play(id, ['spawn', 'call_1', 'Runner', a, 'Look around.'], ['spawn', 'call_2', 'Runner', b], ['letter', a, 'halfway'], ['wait', 5], ['letter', a, 'All of it.'], ['letter', b, 'Mine.']);
  await w.idle(id);
  const done = [['Runner', 'completed', 'All of it.', a], ['Runner 2', 'completed', 'Mine.', b]];
  assert.deepEqual(await w.cards(id), done);
  for (let at = 0; at < 6; at++) w.store().append(id, { role: 'user', content: `later ${at}` }, `later-${at}`);
  assert.deepEqual(await w.cards(id, '?tail=6'), []);
  assert.deepEqual(await w.cards(id, '?tail=50&before=later-0'), done);
  await w.restart();
  assert.deepEqual(await w.cards(id), done);
  const { status, value } = await w.ask('transcript', id, a);
  assert.deepEqual([status, value.agentId], [200, a]);
  assert.match(JSON.stringify(value.context), /Look around\./);
});

test('a page that connects midway has the running ones, and nothing is left running after the end or a stop', T, async t => {
  const w = await world(t), id = await w.session('antigravity');
  await w.play(id, ['spawn', 'call_1', 'Runner', a], ['run', a, 'x', 'sleep 1'], ['wait', 1500]);
  await w.eventually(() => assert.deepEqual(w.joined(id), { cards: [[a, 'running']], background: [[a, 'Runner', 'transcript']] }));
  await w.idle(id);
  assert.deepEqual(w.joined(id), { cards: [], background: [] });
  await w.play(id, ['tell', a, 'Go on.'], ['run', a, 'y', 'sleep 60'], ['hold']);
  await w.eventually(() => assert.deepEqual(w.joined(id).background, [[a, 'Runner', 'transcript']]));
  assert.deepEqual(await w.cards(id), [['Runner', 'running', undefined, a]]);
  await w.command(id, { type: 'abort' });
  await w.idle(id);
  assert.deepEqual([w.joined(id), await w.cards(id)], [{ cards: [], background: [] }, [['Runner', 'stopped', undefined, a]]]);
});

test('one cut off by a restart goes on in the card it had', T, async t => {
  const w = await world(t), id = await w.session('antigravity');
  await w.play(id, ['spawn', 'call_1', 'Runner', a], ['spawn', 'call_2', 'Other', b], ['letter', b, 'Done.'], ['run', a, 'x', 'sleep 60'], ['wait', 1200], ['hold']);
  await w.eventually(async () => assert.deepEqual((await w.cards(id)).map(card => card[1]), ['running', 'completed']));
  const before = w.store().agentTool(id, a)!;
  await w.restart();
  await w.play(id, ['tell', a, 'Go on.'], ['wait', 300], ['run', a, 'y', 'ls'], ['ran', a, 'y'], ['letter', a, 'Back again.']);
  await w.idle(id);
  assert.deepEqual(await w.cards(id), [['Runner', 'completed', 'Back again.', a], ['Other', 'completed', 'Done.', b]]);
  assert.equal(w.store().agentTool(id, a)!.toolKey, before.toolKey);
});

test('a session reads only its own sub-agents, and none is stopped or written to by itself', T, async t => {
  const w = await world(t), id = await w.session('antigravity'), other = await w.session('antigravity', '另一个');
  await w.play(id, ['spawn', 'call_1', 'Runner', a], ['letter', a, 'Done.']);
  await w.idle(id);
  assert.equal((await w.ask('transcript', id, a)).status, 200);
  for (const [session, task] of [[other, a], [id, b], [id, '..']] as const) assert.equal((await w.ask('transcript', session, task)).status, 404);
  for (const part of ['stop', 'steer', 'detach']) assert.equal((await w.ask(part, id, a, 'POST')).status, 404, part);
});
