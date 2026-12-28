import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostname } from 'node:os';
import { createUsers } from '../src/users.ts';
import { createProjects } from '../src/projects.ts';
import type { AihubClient } from '../src/aihub/index.ts';
import type { OpContext } from '../src/verbs/admin/ops.ts';

const principal = { kind: 'user' } as const;
const signal = new AbortController().signal;
const verify = () => {};
const profile = 'team';
const raw = (value: unknown) => Buffer.from(JSON.stringify(value));
const ownMachines = [
  { id: 'm', operator_id: 'u', stale: false, last_heartbeat_at: '2026-12-28T12:00:00Z' },
  { id: 'n', operator_id: 'u', stale: false, last_heartbeat_at: '2026-12-28T11:59:00Z' },
  { id: 'off-new', operator_id: 'u', stale: true, last_heartbeat_at: '2026-12-15T12:00:00Z' },
  { id: 'off-old', operator_id: 'u', stale: true, last_heartbeat_at: '2026-10-01T12:00:00Z' },
];
function fixture(registry: Record<string, unknown> | Error = { profiles: [] }) {
  const calls: unknown[] = [];
  const hub = {
    listApiKeys: async () => raw({ items: [{ id: 'k', user_id: 'u', project_id: null, revoked_at: null, other: 'private' }] }),
    revokeApiKey: async (id: string) => { calls.push(['revoke', id]); return null; },
    listMachinesRaw: async () => raw({ machines: [
      { id: 'off-old', operator_id: 'u', stale: true, last_heartbeat_at: '2026-10-01T12:00:00Z' },
      { id: 'other', operator_id: 'v', stale: false, last_heartbeat_at: '2026-12-28T12:00:00Z' },
      { id: 'off-new', operator_id: 'u', stale: true, last_heartbeat_at: '2026-12-15T12:00:00Z' },
      { id: 'n', operator_id: 'u', stale: false, last_heartbeat_at: '2026-12-28T11:59:00Z' },
      { id: 'm', operator_id: 'u', stale: false, last_heartbeat_at: '2026-12-28T12:00:00Z', launcher: 'hidden' },
    ] }),
    setPrimaryMachine: async (id: string) => { calls.push(['primary', id]); return raw({ primary_machine_id: id }); },
    me: async () => raw({ id: 'u', primary_machine_id: 'm' }),
    patchProject: async (id: string, patch: unknown) => { calls.push([id, patch]); return null; },
  } as unknown as AihubClient;
  const pf = {
    async hub<T>(_op: string, at: { profile: string }, body: (ctx: OpContext) => Promise<T>) {
      assert.equal(at.profile, profile);
      return body({ hub });
    },
  };
  const deps = { pf, cwd: '/fixture', registry: async () => { if (registry instanceof Error) throw registry; return registry; } };
  return { calls, users: createUsers(deps), projects: createProjects(deps) };
}

test('key list returns metadata only and revocation targets the selected key', async () => {
  const { calls, users } = fixture();
  assert.deepEqual(await users.list(principal, { verify, profile, view: 'keys' }, signal), {
    keys: [{ id: 'k', user_id: 'u', project_id: null, revoked_at: null }],
  });
  assert.deepEqual(await users.write(principal, { verify, body: { profile, action: 'revoke', id: 'k' } }, signal), { ok: true });
  assert.deepEqual(calls, [['revoke', 'k']]);
});

test('machine list shows the account primary and only its own machines, online and latest first, and selection writes only that machine', async () => {
  const { calls, users } = fixture();
  assert.deepEqual(await users.list(principal, { verify, profile, view: 'machines' }, signal), {
    primary_machine_id: 'm', machines: ownMachines,
  });
  assert.deepEqual(await users.write(principal, { verify, body: { profile, action: 'primary', machine: 'm' } }, signal), { ok: true });
  await assert.rejects(async () => users.write(principal, { verify, body: { profile, action: 'primary', machine: '' } }, signal), { code: 'HTTP-400' });
  assert.deepEqual(calls, [['primary', 'm']]);
});

test('machine list marks this host from the registry and omits current without a local id', async () => {
  const marked = fixture({ profiles: [{ profile, state: 'serving', machine_id: 'm' }] }).users;
  assert.deepEqual(await marked.list(principal, { verify, profile, view: 'machines' }, signal), {
    primary_machine_id: 'm', current: { id: 'm', hostname: hostname() }, machines: ownMachines,
  });
  const unmarked = [fixture({ profiles: [{ profile, state: 'serving' }] }).users, fixture(new Error('registry unavailable')).users];
  for (const users of unmarked) assert.deepEqual(await users.list(principal, { verify, profile, view: 'machines' }, signal), {
    primary_machine_id: 'm', machines: ownMachines,
  });
});

test('membership changes keep the AIHub project patch schema', async () => {
  const { calls, projects } = fixture();
  const target = { profile, project: 'demo', user: 'u' };
  await projects.write(principal, { verify, body: { ...target, action: 'member-add', role: 'writer' } }, signal);
  await projects.write(principal, { verify, body: { ...target, action: 'member-remove' } }, signal);
  assert.deepEqual(calls, [['demo', { members: [{ user_id: 'u', role: 'writer' }] }], ['demo', { remove_members: ['u'] }]]);
});

test('max_running writes through the project patch and rejects values outside 1..1000', async () => {
  const { calls, projects } = fixture();
  assert.deepEqual(await projects.write(principal, { verify, body: { action: 'max-running', profile, project: 'demo', maxRunning: 6 } }, signal), { ok: true });
  assert.deepEqual(calls, [['demo', { max_running: 6 }]]);
  await assert.rejects(async () => projects.write(principal, { verify, body: { action: 'max-running', profile, project: 'demo', maxRunning: 0 } }, signal), { code: 'HTTP-400' });
  assert.deepEqual(calls, [['demo', { max_running: 6 }]]);
});
