// guard (plan-arch §3, G6): the token guard in front of every route. A1's spike
// tokens.test.ts, its 7 cases rewritten for identify/guardRefusal over K0's TokenRegistry, plus the Host routes a
// step or task agent never reaches and the Go wording (routes.go:1021-1093, profiles.go:24-38) with the caller
// named by its dispatch instead of its pid.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TokenRegistry, type Claims } from '@polyforge/identity';
import { asPfError } from '@polyforge/kernel';
import { agentRefusal, guardRefusal, identify, stepOriginRefusal, taskOriginRefusal } from '@polyforge/identity';
import { STATION_ROUTES } from '../../src/engine/station.ts';
import { Router, type StationRoute } from '@polyforge/identity';
import { answerJSON, type Identity } from '@polyforge/contract/host';

const disp: Claims = { cell: 'default', wi: 'wi_a', step: 's1', round: 1, spawnN: 1, kind: 'step' };
const task: Claims = { cell: 'default', wi: 'wi_t', step: 'task_7', round: 0, spawnN: 1, kind: 'task' };
const T = { timeout: 5_000 };

/** The station's rows as its Router serves them (userOnly included). */
const ROWS: readonly StationRoute[] = (() => {
  const r = new Router({ hubs: { resolve: (profile) => ({ profile }) } });
  for (const row of STATION_ROUTES) r.registerRoute(row.method, row.path, row.scope, async () => answerJSON(200, '{}'));
  return r.routes();
})();

function hostRow(method: string, path: string): StationRoute {
  const r = ROWS.find((x) => x.scope === 'host' && x.method === method && x.path === path);
  assert.ok(r, `host row ${method} ${path}`);
  return r;
}

/** identify, then the guard; the refusal text or "" (a thrown identify is its detail). */
function decide(tokens: TokenRegistry, method: string, path: string, auth: string | undefined, host: StationRoute | null = null): string {
  let id: Identity;
  try {
    id = identify(method, path, auth, undefined, tokens);
  } catch (e) {
    const pe = asPfError(e);
    assert.ok(pe, String(e));
    assert.equal(pe.code, 'DAEMON-403');
    return pe.detail;
  }
  return guardRefusal(method, path, id, host);
}

test('a token stands for its claims only: the identity carries a copy, never the dispatchSecret', T, () => {
  const reg = new TokenRegistry();
  const dispatchSecret = reg.mint(disp);
  const id = identify('GET', '/status', 'Bearer ' + dispatchSecret, undefined, reg);
  assert.deepEqual(id, { kind: 'step', claims: disp });
  assert.equal(JSON.stringify(id).includes(dispatchSecret.slice(5)), false);
});

test('no Authorization header is the user face, routed by X-PF-Profile', T, () => {
  const reg = new TokenRegistry();
  assert.deepEqual(identify('POST', '/jobs/wi_a/claim', undefined, undefined, reg), { kind: 'user', profile: '' });
  assert.deepEqual(identify('POST', '/jobs/wi_a/claim', undefined, 'alpha', reg), { kind: 'user', profile: 'alpha' });
  assert.equal(guardRefusal('POST', '/jobs/wi_a/claim', { kind: 'user', profile: '' }, null), '');
  assert.equal(guardRefusal('POST', '/ops/pause', { kind: 'user', profile: '' }, hostRow('POST', '/ops/pause')), '');
});

test('a token ignores X-PF-Profile: its Cell is its claims', T, () => {
  const reg = new TokenRegistry();
  const id = identify('GET', '/status', 'Bearer ' + reg.mint(disp), 'other', reg);
  assert.ok(id.kind === 'step');
  assert.equal(id.claims.cell, 'default');
  assert.equal('profile' in id, false);
});

test('a step token may read shared rows and POST /step/call, nothing else (Go wording)', T, () => {
  const reg = new TokenRegistry();
  const h = 'Bearer ' + reg.mint(disp);
  for (const [m, p] of [['GET', '/jobs/wi_x/watch'], ['HEAD', '/jobs/wi_x/watch'], ['GET', '/task/list'], ['POST', '/step/call']] as const) {
    assert.equal(decide(reg, m, p, h), '', `${m} ${p}`);
  }
  assert.equal(decide(reg, 'GET', '/status', h, hostRow('GET', '/status')), '');
  for (const [m, p] of [['POST', '/jobs/wi_a/claim'], ['POST', '/jobs/wi_a/pause'], ['DELETE', '/jobs/wi_a'], ['POST', '/task/analysis-write'], ['PUT', '/step/call']] as const) {
    assert.equal(
      decide(reg, m, p, h),
      `${m} ${p} refused: the caller (step s1, spawn 1) belongs to the step process tree of work item wi_a — a step agent must never drive the daemon; only a human session may`,
    );
  }
});

test('an answer from a step token names the caller and requires a human session', T, () => {
  const reg = new TokenRegistry();
  assert.equal(
    decide(reg, 'POST', '/jobs/wi_a/answer', 'Bearer ' + reg.mint(disp)),
    'answer refused: the caller (step s1, spawn 1) belongs to the step process tree of work item wi_a — a step agent must never answer a question; only a human session may (polyforge#122)',
  );
});

test('unknown, revoked, malformed, empty and repeated tokens fail closed (DAEMON-403, never the user face)', T, () => {
  const reg = new TokenRegistry();
  const dispatchSecret = reg.mint(disp);
  const other = new TokenRegistry().mint(disp); // well-formed, never minted here
  assert.equal(reg.revokeDispatch('wi_a', 's1', 1), 1);
  const bad = ['Bearer ' + dispatchSecret, 'Bearer ' + other, 'Bearer ', 'Bearer pfst_short', 'Basic dXNlcjpwYXNz', 'bearer ' + other, ''];
  for (const h of bad) {
    for (const [m, p] of [['GET', '/status'], ['POST', '/step/call'], ['POST', '/jobs/wi_a/claim']] as const) {
      assert.throws(
        () => identify(m, p, h, undefined, reg),
        (e: unknown) =>
          asPfError(e)?.code === 'DAEMON-403' &&
          asPfError(e)?.detail ===
            `${m} ${p} refused: the request carries an Authorization header that names no live dispatch (malformed, unknown, or its dispatch has ended) — a request carrying a token is a step or task agent's and never falls back to the user face`,
        `${JSON.stringify(h)} ${m} ${p}`,
      );
    }
  }
  const live = 'Bearer ' + reg.mint(disp);
  assert.throws(() => identify('GET', '/status', [live, live], undefined, reg), (e: unknown) => asPfError(e)?.code === 'DAEMON-403');
  assert.equal(identify('GET', '/status', [live], undefined, reg).kind, 'step');
});

test('a task token: reads, /task/memories/* and POST /task/analysis-write only (Go wording)', T, () => {
  const reg = new TokenRegistry();
  const h = 'Bearer ' + reg.mint(task);
  assert.match(h, /^Bearer pftk_/);
  assert.equal(decide(reg, 'GET', '/task/memories/search', h), '');
  assert.equal(decide(reg, 'GET', '/task/memories/mem_1', h), '');
  assert.equal(decide(reg, 'GET', '/task/work-items', h), '');
  assert.equal(decide(reg, 'GET', '/jobs/wi_t/watch', h), '');
  assert.equal(decide(reg, 'POST', '/task/analysis-write', h), '');
  for (const p of ['/step/call', '/task/cancel/t1', '/jobs/wi_t/answer', '/analysis/enqueue']) {
    assert.equal(
      decide(reg, 'POST', p, h),
      `POST ${p} refused: the caller belongs to the task process tree of task_7 — a task agent reads memories and watch snapshots only and never drives the daemon; its one write is POST /task/analysis-write, which binds its own ticket; only a human session may`,
    );
  }
});

test('revokeDispatch drops every token of a dispatch (the fence moved); another spawn keeps its own', T, () => {
  const reg = new TokenRegistry();
  const t1 = reg.mint(disp);
  const t2 = reg.mint({ ...disp, spawnN: 2 });
  reg.revokeDispatch('wi_a', 's1', 1);
  assert.notEqual(decide(reg, 'GET', '/jobs/wi_a/watch', 'Bearer ' + t1), '');
  assert.equal(decide(reg, 'GET', '/jobs/wi_a/watch', 'Bearer ' + t2), '');
  reg.revokeWI('wi_a');
  assert.notEqual(decide(reg, 'GET', '/jobs/wi_a/watch', 'Bearer ' + t2), '');
});

test('the Host routes a step or task agent never reaches, read or write (agentRefusal wording)', T, () => {
  const reg = new TokenRegistry();
  const step = 'Bearer ' + reg.mint(disp);
  const tk = 'Bearer ' + reg.mint(task);
  const userOnly = ROWS.filter((r) => r.scope === 'host' && r.userOnly);
  assert.deepEqual(
    userOnly.map((r) => `${r.method} ${r.path}`).sort(),
    ['GET /events', 'GET /profiles', 'POST /config/reload', 'POST /ops/pause', 'POST /ops/resume', 'POST /profiles', 'POST /profiles/{profile}/prepare-server', 'POST /profiles/{profile}/verify-key'],
  );
  assert.deepEqual(ROWS.filter((r) => r.scope === 'host' && !r.userOnly).map((r) => `${r.method} ${r.path}`).sort(), [' /aihub/{path...}', 'GET /agent/list', 'GET /agent/self', 'GET /agent/show', 'GET /msg/local/inbox', 'GET /msg/local/status', 'GET /status', 'POST /msg/local/reply', 'POST /msg/local/send']);
  assert.equal(ROWS.some((r) => r.scope === 'cell' && r.userOnly), false);
  assert.equal(
    decide(reg, 'GET', '/profiles', step, hostRow('GET', '/profiles')),
    'GET /profiles refused: the caller (step s1, spawn 1) belongs to the step process tree of work item wi_a — this route serves a human session only',
  );
  assert.equal(
    decide(reg, 'POST', '/ops/pause', tk, hostRow('POST', '/ops/pause')),
    'POST /ops/pause refused: the caller belongs to the task process tree of task_7 — this route serves a human session only',
  );
  assert.equal(
    decide(reg, 'GET', '/aihub/api/v1/memories', step, hostRow('', '/aihub/{path...}')),
    'GET /aihub/api/v1/memories refused: the caller (step s1, spawn 1) belongs to the step process tree of work item wi_a — this route serves a human session only (agents hold no AIHub access)',
  );
});

test('the wording functions answer "" for a caller they do not concern', T, () => {
  const user: Identity = { kind: 'user', profile: '' };
  const step: Identity = { kind: 'step', claims: disp };
  const tk: Identity = { kind: 'task', claims: task };
  assert.equal(stepOriginRefusal('POST', '/jobs/wi_a/claim', user), '');
  assert.equal(stepOriginRefusal('POST', '/jobs/wi_a/claim', tk), '');
  assert.equal(taskOriginRefusal('POST', '/jobs/wi_a/claim', step), '');
  assert.equal(taskOriginRefusal('POST', '/task/analysis-write', tk), '');
  assert.equal(agentRefusal('GET', '/profiles', user), '');
  // transcript/artifact keep Go's step wording on a GET (the route calls stepOriginRefusal itself)
  assert.equal(
    stepOriginRefusal('GET', '/jobs/wi_a/transcript', step),
    'GET /jobs/wi_a/transcript refused: the caller (step s1, spawn 1) belongs to the step process tree of work item wi_a — a step agent must never drive the daemon; only a human session may',
  );
});
