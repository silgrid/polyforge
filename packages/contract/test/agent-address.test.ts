// carries: packages/contract/src/agent-address.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  OwnerLocalAddress,
  agentIdMatches,
  canonicalAgentAddress,
  isLocalAgentAddress,
  looksLikeCredential,
  parseAddress,
  parseAgentAddress,
  parseSendTarget,
} from '../src/agent-address.ts';

const id = '0faf1898-ea66-41bb-8a09-6fa48381bdee';

test('addresses parse to canonical forms and short prefixes carry the full id only after resolution', () => {
  assert.deepEqual(parseAddress(`agent:${id}@localhost`), {
    kind: 'agent', id, domain: 'localhost', canonical: `agent:${id}@localhost`, short: false,
  });
  assert.deepEqual(parseAgentAddress(`agent:${id.slice(0, 8)}@localhost`), {
    kind: 'agent', id: id.slice(0, 8), domain: 'localhost', canonical: `agent:${id.slice(0, 8)}@localhost`, short: true,
  });
  assert.deepEqual(parseAgentAddress(`agent:${id}@aihub`), {
    kind: 'agent', id, domain: 'aihub', canonical: `agent:${id}@aihub`, short: false,
  });
  assert.deepEqual(parseAddress('butler:wi_7Yk2@aihub'), {
    kind: 'butler', id: 'wi_7Yk2', domain: 'aihub', canonical: 'butler:wi_7Yk2@aihub',
  });
  assert.deepEqual(parseAddress('user:usr_1@aihub'), {
    kind: 'user', id: 'usr_1', domain: 'aihub', canonical: 'user:usr_1@aihub',
  });
  assert.deepEqual(parseAddress(OwnerLocalAddress), {
    kind: 'user', id: 'owner', domain: 'localhost', canonical: OwnerLocalAddress,
  });
  assert.equal(canonicalAgentAddress(id), `agent:${id}@localhost`);
  assert.equal(isLocalAgentAddress(`agent:${id}@localhost`), true);
  assert.equal(isLocalAgentAddress(`agent:${id.slice(0, 8)}@localhost`), false);
  assert.equal(isLocalAgentAddress(`agent:${id}@aihub`), false);
  assert.equal(agentIdMatches(id.slice(0, 8), id), true);
  assert.equal(agentIdMatches('0faf1899', id), false);
});

test('malformed forms, credentials and dispatch secrets are refused as addresses', () => {
  for (const bad of [
    '', ` agent:${id}@localhost`, `agent:${id}@localhost `, `agent:${id.toUpperCase()}@localhost`,
    `agent:${id.slice(0, 3)}@localhost`, 'agent:not-a-uuid@localhost', `agent:${id}@`,
    `agent:${id.slice(0, 8)}@aihub`, `agent:${id}@m-abc123def456`, 'butler:wi_1@localhost', 'butler:demo#1@aihub', 'butler:red/demo',
    'agent:@localhost', 'user:alice@localhost', 'user:owner@aihub',
    'user:owner@other', 'user:@aihub', 'owner', `agent:${id}@m-bad/name`, 'session:abc',
    `agent:pfst_${'a'.repeat(43)}@localhost`, `user:pftk_${'b'.repeat(43)}@aihub`,
    'pfst_' + 'a'.repeat(43), 'Bearer abc', 'token:abc', 'claim:deadbeef', 'a'.repeat(64), `${id}`,
  ]) assert.equal(parseAddress(bad), undefined, bad);
  assert.equal(looksLikeCredential('pfbt_' + 'c'.repeat(43)), true);
  assert.equal(looksLikeCredential('usr_1'), false);
  assert.throws(() => canonicalAgentAddress('not-a-uuid'));
});

test('--to and --member entry helper enforces one target and keeps what narrows a member beside it', () => {
  assert.deepEqual(parseSendTarget({ to: `agent:${id}@localhost` }), { ok: true, target: { kind: 'to', address: `agent:${id}@localhost` } });
  assert.deepEqual(parseSendTarget({ member: 'review', wi: ' wi_1 ', project: 'demo', workspace: '' }), {
    ok: true, target: { kind: 'member', member: 'review', wi: 'wi_1', project: 'demo' },
  });
  const both = parseSendTarget({ to: `agent:${id}@localhost`, member: 'review' });
  assert.deepEqual(both.ok ? [] : [both.reason], ['exclusive-targets']);
  const missing = parseSendTarget({});
  assert.deepEqual(missing.ok ? [] : [missing.reason], ['missing-target']);
});
