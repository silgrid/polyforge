import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PfRefusal, type api } from '@polyforge/contract/host';
import { createTeamLinks, projectTeamLinks } from '@polyforge/messaging/host';

const from = Date.UTC(2026, 11, 25, 0, 0, 0);
const to = Date.UTC(2026, 11, 31, 12, 0, 0);

function sampleWire(): api.DashboardLinks {
  return {
    people: [
      { id: 'u1', name: '林川', since: '2026-12-20T00:00:00Z', busy: 0 },
      { id: 'u2', name: '小禾', busy: null },
      { id: 'u3', name: '阿远', since: '2026-12-22T08:30:00Z', busy: 2 },
    ],
    nodes: [
      { id: 'p:u1', kind: 'person', name: '林川' },
      { id: 's:pub', kind: 'session', name: '商城改版', harness: 'claude' },
      { id: 's:priv', kind: 'session', name: '没公开的会话' },
      { id: 'a:code', kind: 'agent', name: '写代码', harness: 'codex' },
    ],
    starts: [
      { at: '2026-12-31T08:00:00Z', person: 'u1', from: 's:pub', to: 'a:code', project: '商城前端', count: 4 },
      { at: '2026-12-31T08:15:00Z', person: 'u2', from: 'p:u2', to: 'a:code', project: '', count: 1 },
    ],
    letters: [
      { at: '2026-12-31T08:30:00Z', a: 'u1', b: 'u2', count: 3 },
    ],
  };
}

const refusal = (code: string, detail: string) => new PfRefusal('dashboard links', { code, detail, declined: false });

test('projectTeamLinks converts timestamps, keeps busy=0, and omits empty optional fields', () => {
  const reply = projectTeamLinks(sampleWire());
  assert.deepEqual(reply, {
    people: [
      { id: 'u1', name: '林川', since: Date.UTC(2026, 11, 20, 0, 0, 0), busy: 0 },
      { id: 'u2', name: '小禾' },
      { id: 'u3', name: '阿远', since: Date.UTC(2026, 11, 22, 8, 30, 0), busy: 2 },
    ],
    nodes: [
      { id: 'p:u1', kind: 'person', name: '林川' },
      { id: 's:pub', kind: 'session', name: '商城改版', harness: 'claude' },
      { id: 's:priv', kind: 'session', name: '没公开的会话' },
      { id: 'a:code', kind: 'agent', name: '写代码', harness: 'codex' },
    ],
    starts: [
      { at: Date.UTC(2026, 11, 31, 8, 0, 0), person: 'u1', from: 's:pub', to: 'a:code', project: '商城前端', count: 4 },
      { at: Date.UTC(2026, 11, 31, 8, 15, 0), person: 'u2', from: 'p:u2', to: 'a:code', count: 1 },
    ],
    letters: [
      { at: Date.UTC(2026, 11, 31, 8, 30, 0), a: 'u1', b: 'u2', count: 3 },
    ],
  });
});

test('createTeamLinks shares reads for 10 seconds via keptReads and passes ISO bounds and timeout', async () => {
  let now = 100_000;
  const calls: { profile: string; from: string; to: string; timeoutMs: number }[] = [];
  const read = createTeamLinks(async (profile, params, timeoutMs) => {
    calls.push({ profile, ...params, timeoutMs });
    return sampleWire();
  }, () => now);

  const [first, second] = await Promise.all([
    read('team', from, to),
    read('team', from, to),
  ]);
  assert.deepEqual(first, second);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    profile: 'team',
    from: '2026-12-25T00:00:00.000Z',
    to: '2026-12-31T12:00:00.000Z',
    timeoutMs: 30_000,
  });

  now += 9_999;
  await read('team', from, to);
  assert.equal(calls.length, 1);

  now += 1;
  await read('team', from, to);
  assert.equal(calls.length, 2);
});

test('old AIHub (404/405), keyRejected (401), and transport failures return fixed error text and detail without caching', async () => {
  let now = 100_000;
  let calls = 0;
  let next: () => Promise<api.DashboardLinks> = async () => {
    throw refusal('HTTP-404', '404 page not found');
  };

  const read = createTeamLinks(async () => {
    calls++;
    return next();
  }, () => now);

  assert.deepEqual(await read('team', from, to), {
    people: [], nodes: [], starts: [], letters: [], issue: { reason: 'old' },
  });

  next = async () => { throw refusal('HTTP-405', 'Method Not Allowed'); };
  assert.deepEqual(await read('team', from, to), {
    people: [], nodes: [], starts: [], letters: [], issue: { reason: 'old' },
  });

  next = async () => { throw refusal('AUTH-401', 'invalid key'); };
  assert.deepEqual(await read('team', from, to), {
    people: [],
    nodes: [],
    starts: [],
    letters: [],
    issue: {
      reason: 'keyRejected',
      error: 'AIHub 拒绝了此主机保存的密钥。',
      code: 'AUTH-401',
      detail: 'AUTH-401: invalid key',
    },
  });

  next = async () => { throw refusal('', 'connection refused'); };
  assert.deepEqual(await read('team', from, to), {
    people: [],
    nodes: [],
    starts: [],
    letters: [],
    issue: {
      reason: 'unavailable',
      error: '无法读取此 AIHub 的全队协作数据。',
      detail: 'connection refused',
    },
  });

  next = async () => sampleWire();
  const ok = await read('team', from, to);
  assert.equal(ok.issue, undefined);
  assert.equal(ok.people.length, 3);
  assert.equal(calls, 5);
});
