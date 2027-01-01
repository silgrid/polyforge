import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError, PageClient, pageFetch } from '@polyforge/ui/kit/requests';

test('page requests carry the declared method, escaped segments, repeated filters and cancellation', async () => {
  const signal = new AbortController().signal;
  const calls: string[] = [];
  const send = async (url: string, init: RequestInit) => {
    assert.equal(init.signal, signal);
    calls.push(`${init.method} ${url}`);
    return Response.json({});
  };
  await pageFetch('/api/team-messages/a%2Fb?x=1&x=2', { signal }, send);
  await pageFetch('/api/settings/users', { signal, method: 'POST', body: '{}' }, send);
  await assert.rejects(pageFetch('/api/missing', { signal }, send), /GET/);
  await assert.rejects(pageFetch('/msg/ack', { signal, method: 'POST' }, send), /POST/);
  assert.deepEqual(calls, ['GET /api/team-messages/a%2Fb?x=1&x=2', 'POST /api/settings/users']);
});

test('a read back to a turn has 65 seconds, any other history read 25', async () => {
  const calls: [string, number | undefined][] = [];
  const client = new PageClient(async ({ path, timeoutMs }) => {
    calls.push([path, timeoutMs]);
    return Response.json({ sessionId: 's', before: path.includes('/context') ? 'row-9' : undefined, context: { messages: [], entryIds: [], hasMore: false } });
  });
  await client.history('s');
  await client.history('s', 'row-9');
  await client.history('s', 'row-9', undefined, 'row-2');
  assert.deepEqual(calls, [['/api/sessions/s?tail=50', 25_000], ['/api/sessions/s/context?tail=50&before=row-9', 25_000],
    ['/api/sessions/s/context?tail=50&before=row-9&from=row-2', 65_000]]);
});

test('an agent session is asked for without a harness and takes the one the host chose', async () => {
  const bodies: unknown[] = [];
  const agent = { id: 'review', name: '代码审查' };
  const client = new PageClient(async ({ body }) => {
    bodies.push(body);
    return Response.json({ success: true, sessionId: 's1', harness: 'pi', agent });
  });
  const session = await client.create({ agent: 'review' }, '/work');
  assert.equal(session.harness, 'pi');
  assert.deepEqual(session.agent, agent);
  assert.deepEqual(JSON.parse(JSON.stringify(bodies)), [{ type: 'ensure_session', agent: 'review', cwd: '/work' }]);
  await assert.rejects(client.create('claude', '/work'), /主机未确认新会话/);
});

test('a refused agent session says what the host said, and a listed session keeps its agent and whether that changed since', async () => {
  const refusing = new PageClient(async () => { throw new HttpError('主机请求失败（HTTP 409）：没有可用的 Harness', 409, { error: '没有可用的 Harness' }); });
  await assert.rejects(refusing.create({ agent: 'review' }, '/work'), { message: '没有可用的 Harness' });
  const agent = { id: 'review', name: '代码审查' };
  const listing = new PageClient(async () => Response.json({ sessions: [{ id: 's1', cwd: '/work', harness: 'pi', agent, createdAt: 5, outdated: true, timed: true }, { id: 's2', cwd: '/work', harness: 'pi' }] }));
  assert.deepEqual((await listing.list()).sessions.map(row => [row.agent, row.createdAt, row.outdated, row.timed]), [[agent, 5, true, true], [undefined, undefined, undefined, undefined]]);
});

test('agents are read and changed at one address', async () => {
  const calls: unknown[] = [];
  const client = new PageClient(async ({ method, path, body }) => {
    calls.push([method, path, body]);
    return Response.json({ agents: [], drafts: [], saved: 'a1' });
  });
  await client.agents();
  assert.equal((await client.changeAgent({ action: 'delete', id: 'a1' })).saved, 'a1');
  assert.deepEqual(calls, [['GET', '/api/settings/agents', undefined], ['POST', '/api/settings/agents', { action: 'delete', id: 'a1' }]]);
});

test('the editing session of an agent draft or a skill is asked for by its id, and a refusal says what the host said', async () => {
  const bodies: unknown[] = [];
  const cwd = '/state/agent-drafts/d1';
  const client = new PageClient(async ({ path, body }) => {
    bodies.push([path, body]);
    return Response.json({ success: true, sessionId: 's1', harness: 'codex', cwd });
  });
  assert.deepEqual(await client.agentDraftSession('d1'),
    { id: 's1', harness: 'codex', cwd, title: '', archived: false, workspace: null, general: false });
  await client.skillDraftSession('ticket-talk');
  await client.automationDraftSession('pr-watch');
  assert.deepEqual(bodies, [
    ['/api/agent/new', { type: 'ensure_session', draft: 'd1' }],
    ['/api/agent/new', { type: 'ensure_session', skill: 'ticket-talk' }],
    ['/api/agent/new', { type: 'ensure_session', automation: 'pr-watch' }],
  ]);
  const refusing = new PageClient(async () => { throw new HttpError('主机请求失败（HTTP 409）：没有可用的 Harness', 409, { error: '没有可用的 Harness' }); });
  await assert.rejects(refusing.agentDraftSession('d1'), { message: '没有可用的 Harness' });
});

test('a tryout session sends draft kind, id, cwd, optional project and harness, and preserves its opening message', async () => {
  const bodies: unknown[] = [];
  const client = new PageClient(async ({ path, body }) => {
    bodies.push([path, body]);
    return Response.json({
      success: true,
      sessionId: 'try-1',
      harness: 'codex',
      cwd: '/ws/work',
      agent: { id: 'tryout', name: '代审', project: 'default/polyforge' },
      opening: '先看改动。',
    });
  });
  assert.deepEqual(
    await client.tryoutSession({ kind: 'agent', id: 'd1' }, '/ws/work', { project: 'default/polyforge' }),
    {
      id: 'try-1',
      harness: 'codex',
      cwd: '/ws/work',
      title: '',
      archived: false,
      workspace: null,
      general: false,
      agent: { id: 'tryout', name: '代审', project: 'default/polyforge' },
      opening: '先看改动。',
    },
  );
  await client.tryoutSession({ kind: 'skill', id: 'ticket-talk' }, '/ws/work', { harness: 'claude' });
  assert.deepEqual(bodies, [
    ['/api/agent/new', { type: 'ensure_session', tryout: { kind: 'agent', id: 'd1' }, cwd: '/ws/work', project: 'default/polyforge' }],
    ['/api/agent/new', { type: 'ensure_session', tryout: { kind: 'skill', id: 'ticket-talk' }, cwd: '/ws/work', harness: 'claude' }],
  ]);
});

test('page client error messages use unified wording for subagents and workspace removal', async () => {
  const notFound = new PageClient(async () => { throw new HttpError('404', 404, {}); });
  await assert.rejects(notFound.detachAgent('s1', 'a1'), /子代理/);

  const badTranscript = new PageClient(async () => Response.json({}));
  await assert.rejects(badTranscript.backgroundTranscript('s1', 'a1'), /子代理/);
  await assert.rejects(badTranscript.subagentWorktree('s1', 'a1'), /子代理/);

  const serverError = new PageClient(async () => { throw new HttpError('500', 500, {}); });
  await assert.rejects(serverError.deregisterWorkspace('/ws'), /已移除/);
});
