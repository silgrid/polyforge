// The AIHub calls of agents' letters: what goes on the wire, which of them are signed, and how long a refusal asks to wait.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { AihubClient, AihubError, type HubExchange } from '../src/aihub/index.ts';

function client(answer: { status: number; headers?: Record<string, string[]>; body?: unknown } = { status: 200 }) {
  const seen: HubExchange[] = [];
  const hub = new AihubClient('http://hub.test', 'key', { transport: { async send(x) {
    seen.push(x);
    return { status: answer.status, headers: answer.headers ?? {}, body: Buffer.from(JSON.stringify(answer.body ?? {})) };
  } } });
  hub.setMachineIdentity('m-one', generateKeyPairSync('ed25519').privateKey);
  const calls = () => seen.map(x => `${x.method} ${x.requestURI} ${x.body?.toString() ?? ''}${x.headers.some(h => /^x-pf-signature$/i.test(h)) ? ' signed' : ''}`);
  return { hub, calls };
}

test('the letters, registrations and receipts of a machine are signed; what a person reads or marks is not', async () => {
  const { hub, calls } = client();
  await hub.reportAgents({ agents: [{ id: 'a', projects: ['demo'], last_active_at: '2026-12-25T00:00:00Z' }] });
  await hub.sendAgentLetter({ id: 'msg_1', from_agent: 'agent:a', to_user: 'usr_2', text: '在吗' });
  await hub.reportMail([{ id: 'msg_2', outcome: 'stored', agent: 'agent:a' }]);
  await hub.setRoundDone('conv_1', true, 'agent:a');
  await hub.setRoundDone('conv_1', false);
  await hub.agentConversations({ state: 'pending' });
  await hub.listAgents();
  assert.deepEqual(calls(), [
    'PUT /api/v1/machines/agents {"agents":[{"id":"a","projects":["demo"],"last_active_at":"2026-12-25T00:00:00Z"}]} signed',
    'POST /api/v1/agent-messages {"id":"msg_1","from_agent":"agent:a","to_user":"usr_2","text":"在吗"} signed',
    'POST /api/v1/machines/messages/received {"receipts":[{"id":"msg_2","outcome":"stored","agent":"agent:a"}]} signed',
    'POST /api/v1/agent-conversations/conv_1/done {"agent":"agent:a"} signed',
    'DELETE /api/v1/agent-conversations/conv_1/done {}',
    'GET /api/v1/agent-conversations?state=pending ',
    'GET /api/v1/agents ',
  ]);
});

test('a member is taken out of a group by id, and a message a session drafted says so', async () => {
  const { hub, calls } = client();
  await hub.removeGroupMember('conv_1', 'usr_2');
  await hub.sendMessage({ to: 'usr_2', text: '好的', ai_drafted: true });
  assert.deepEqual(calls(), ['DELETE /api/v1/conversations/conv_1/members/usr_2 ', 'POST /api/v1/messages {"to":"usr_2","text":"好的","ai_drafted":true}']);
});

test('a refusal carries how long its Retry-After asks to wait, and nothing without one', async () => {
  const letter = { id: 'msg_1', from_agent: 'agent:a', to_agent: 'agent:b', text: 'x' };
  const body = { code: 'CORE-429', detail: 'slow down' };
  const waits = async (headers?: Record<string, string[]>) => {
    const error = await client({ status: 429, headers, body }).hub.sendAgentLetter(letter).then(() => undefined, e => e as AihubError);
    assert.equal(error!.httpStatus, 429);
    return error!.retryAfterMs;
  };
  assert.equal(await waits({ 'retry-after': ['7'] }), 7_000);
  assert.equal(await waits(), undefined);
});
