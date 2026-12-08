// carries: apps/workstation/service/feedback.ts
// /api/feedback/{preview,send,list}, the page's 反馈 over the station's in-process pf feedback: a work item's draft
// through its Cell (the page's error card and step come along), a session's chat only when ticked, a send to a fake
// intake on 127.0.0.1 (run inside a network namespace) that lands in 「我的反馈」, a secret refused before anything is
// stored, an unreachable intake keeping the report queued; a work item outside the scope and malformed bodies refused.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createFeedbackRoute } from '../feedback.ts';
import { serveRoute, stubScope } from './data-routes.ts';
import { fakeStation, ok } from './station-fake.ts';

const T = { timeout: 30_000 };
const ws = '/fixture/ws';
const snapshot = {
  work_item: 'wi_1', slug: 'team#7', known: true, hub_status: 'running', job: { status: 'running' },
  execution: { workflow_status: 'failed_gate', current_step: 'build', steps: { build: { status: 'failed_gate' } } },
  events: [{ at: '2026-12-08T10:00:00Z', kind: 'step_failed', body: { error: 'DAEMON-410 station gone' }, seq: 1 }], last_seq: 1,
};

/** A feedback intake that accepts every signed report (`down`: it answers 503) and reports their states. */
async function intake(t: TestContext) {
  const got: { headers: Record<string, unknown>; body: any }[] = [];
  const state = { down: false };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const answer = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (state.down) return answer(503, { code: 'CORE-503', detail: 'down' });
      if (!req.headers['x-pf-install-key'] || !req.headers['x-pf-signature']) return answer(401, { code: 'AUTH-401', detail: 'unsigned' });
      if (req.method === 'GET') {
        return answer(200, { reports: got.map(r => ({ feedback_id: `fb_${r.body.id}`, client_id: r.body.id, created_at: '2026-12-08T10:00:00Z', state: 'fixing' })) });
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      got.push({ headers: req.headers, body });
      answer(201, { feedback_id: `fb_${body.id}`, work_item_slug: 'polyforge#90', merged: false });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { got, state, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function fixture(t: TestContext, endpoint?: string) {
  const s = fakeStation();
  t.after(() => s.close());
  if (endpoint) (s.env as Record<string, string>).PF_FEEDBACK_ENDPOINT = endpoint;
  s.route('GET', '/status', ok({ version: 'v0.3.0-rc.3' }));
  s.route('GET', '/jobs/{wi}/watch', ok(snapshot));
  const { scope } = stubScope([{ workspace: ws, profile: 'default', project: 'team' }]);
  const served = await serveRoute(t, createFeedbackRoute({ pf: s.pf, cwd: s.root, scope }));
  return { s, served };
}

const post = (served: Awaited<ReturnType<typeof fixture>>['served'], path: string, body: unknown) => served.raw(path, { method: 'POST', body });

test('a work item\'s draft comes through its Cell with the card\'s error first; no chat and no code unless ticked', T, async t => {
  const { served } = await fixture(t);
  const { status, body } = await post(served, '/api/feedback/preview', {
    wi: 'team#7', profile: 'default', step: 'build', errorCode: 'DAEMON-410', errorText: '无法读取。\nDAEMON-410 station gone', clientVersion: '0.3.0-rc.3 (page)',
  });
  assert.equal(status, 200, JSON.stringify(body));
  const { draft } = body;
  assert.equal(draft.error_code, 'DAEMON-410');
  assert.deepEqual(draft.versions.client, '0.3.0-rc.3 (page)');
  assert.deepEqual(draft.items.map((item: { id: string }) => item.id), ['error', 'system', 'work-item', 'events']);
  assert.match(draft.items[2].content, /step build: failed_gate/);
  assert.equal(draft.items.some((item: { id: string }) => item.id === 'chat' || item.id === 'code'), false);
});

test('a session\'s conversation is carried only when ticked; without a reachable Cell the draft still has the system', T, async t => {
  const { s, served } = await fixture(t);
  const plain = await post(served, '/api/feedback/preview', { workspace: ws, chatText: 'user: hi' });
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.deepEqual(plain.body.draft.items.map((item: { id: string }) => item.id), ['system']);
  const ticked = await post(served, '/api/feedback/preview', { workspace: ws, chatText: 'user: hi', include: ['chat'] });
  assert.deepEqual(ticked.body.draft.items.map((item: { id: string; content: string }) => [item.id, item.content]), [['system', ticked.body.draft.items[0].content], ['chat', 'user: hi']]);
  s.down('stopped');
  const offline = await post(served, '/api/feedback/preview', {});
  assert.equal(offline.status, 200, JSON.stringify(offline.body));
  assert.deepEqual(offline.body.draft.items.map((item: { id: string }) => item.id), ['system']);
});

test('a reviewed draft is sent signed, kept items only, and shows in 「我的反馈」 with the intake\'s state', T, async t => {
  const hub = await intake(t);
  const { s, served } = await fixture(t, hub.endpoint);
  const draft = { kind: 'bug', summary: '构建失败', expected: '能通过', versions: { pf: 'v0.3.0-rc.3' },
    items: [{ id: 'system', label: 'System', content: 'os: linux' }, { id: 'events', label: 'Recent events', content: 'x', keep: false }] };
  const sent = await post(served, '/api/feedback/send', { draft });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual([sent.body.result.state, sent.body.result.work_item_slug], ['sent', 'polyforge#90']);
  assert.equal(hub.got.length, 1);
  assert.deepEqual(hub.got[0].body.context.map((item: { id: string }) => item.id), ['system']);
  const listed = await served.raw('/api/feedback/list');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.reports.map((row: { summary: string; state: string }) => [row.summary, row.state]), [['构建失败', 'fixing']]);
  assert.ok(existsSync(join(s.root, 'data', 'feedback', 'sent', `${sent.body.result.id}.json`)));
});

test('a secret is refused before anything is stored; an intake that cannot answer keeps the report queued', T, async t => {
  const hub = await intake(t);
  const { s, served } = await fixture(t, hub.endpoint);
  const secret = await post(served, '/api/feedback/send', { draft: { summary: 'x', items: [{ id: 'log', label: 'Log', content: 'token ghp_0123456789abcdefghijABCDEFGHIJ012345' }] } });
  assert.equal(secret.status, 422, JSON.stringify(secret.body));
  assert.equal(secret.body.code, 'CORE-422');
  assert.match(secret.body.detail, /context\.log/);
  assert.equal(existsSync(join(s.root, 'data', 'feedback', 'outbox')) && readdirSync(join(s.root, 'data', 'feedback', 'outbox')).length > 0, false);
  hub.state.down = true;
  const queued = await post(served, '/api/feedback/send', { draft: { summary: '断网时' } });
  assert.equal(queued.status, 200, JSON.stringify(queued.body));
  assert.equal(queued.body.result.state, 'queued');
  assert.deepEqual(readdirSync(join(s.root, 'data', 'feedback', 'outbox')), [`${queued.body.result.id}.json`]);
});

test('a work item outside the scope, unknown fields and a bad screenshot are refused; only the three routes answer', T, async t => {
  const { served } = await fixture(t);
  assert.equal((await post(served, '/api/feedback/preview', { wi: 'team#7', profile: 'other' })).status, 403);
  assert.equal((await post(served, '/api/feedback/preview', { wi: 'team#7' })).status, 400);
  assert.equal((await post(served, '/api/feedback/preview', { include: ['mail'] })).status, 400);
  assert.equal((await post(served, '/api/feedback/preview', { secretPath: '/etc' })).status, 400);
  assert.equal((await post(served, '/api/feedback/send', { draft: { summary: 'x' }, screenshot: 'not base64!' })).status, 400);
  assert.equal((await served.raw('/api/feedback/send')).status, 405);
  assert.equal((await post(served, '/api/feedback/list', {})).status, 405);
  assert.equal((await served.raw('/api/feedback/other')).status, 404);
});
