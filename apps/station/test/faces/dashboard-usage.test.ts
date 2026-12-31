import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { UsageReply } from '@polyforge/contract';
import { authorize } from '@polyforge/identity';
import { readConfig } from '@polyforge/settings/host';
import { selectPage } from '../../src/faces/http.ts';
import { jsonApi, serve } from './http-station.ts';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const DAY0 = Date.UTC(2026, 11, 29, 0, 0, 0);
const DAY1 = DAY0 + DAY;
const DAY2 = DAY0 + 2 * DAY;

test('dashboard usage validates boundaries, restricts access to signed-in principals, aggregates turns, and omits session content', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-dash-usage-station-'));
  const home = join(root, 'home');
  const configDir = join(root, 'config');
  const wsOne = join(root, 'ws-one');
  const wsTwo = join(root, 'ws-two');
  const state = join(root, 'state');
  const own = { HOME: home, POLYFORGE_CONFIG_DIR: configDir };
  const previous = Object.keys(own).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, own);
  t.after(async () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  await Promise.all([mkdir(home), mkdir(configDir), mkdir(wsOne), mkdir(wsTwo), mkdir(state)]);
  writeFileSync(
    join(configDir, 'config.toml'),
    [
      '[hub.team]',
      'server = "http://127.0.0.1:1"',
      `[workspace."${wsOne}"]`,
      'name = "ws-one"',
      `[workspace."${wsOne}".project.shop]`,
      'hub = "team"',
      `[workspace."${wsTwo}"]`,
      'name = "ws-two"',
      `[workspace."${wsTwo}".project.order]`,
      'hub = "team"',
      `[workspace."${wsTwo}".project.billing]`,
      'hub = "team"',
      '',
    ].join('\n'),
  );

  const origin = 'https://station.test';
  const config = readConfig({
    PF_STATION_PASSWORD: 'pw',
    PF_STATION_ORIGIN: origin,
    PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: wsOne,
  });
  const { served, port } = await serve(t, config, { proc: join(root, 'proc'), cgroup: join(root, 'cgroup') });
  const call = jsonApi(port, config.origin.host);

  const unauth = await call('GET', `/api/dashboard/usage?at=${DAY0},${DAY1}`, { origin });
  assert.equal(unauth.status, 401);

  const op = selectPage('http', 'GET', '/api/dashboard/usage', false)?.operation;
  assert.ok(op);
  assert.equal(authorize({ kind: 'step' }, op), false);
  assert.equal(authorize({ kind: 'task' }, op), false);
  assert.equal(authorize({ kind: 'butler' }, op), false);
  assert.equal(authorize({ kind: 'user' }, op), true);

  const login = await call('POST', '/api/web-auth', { origin }, { password: 'pw' });
  assert.equal(login.status, 200);
  const cookie = login.cookies[0]!.split(';', 1)[0]!;

  const badQueries = [
    '',
    '?at=',
    `?at=${DAY0}`,
    `?at=${DAY0},${DAY0}`,
    `?at=${DAY1},${DAY0}`,
    `?at=${DAY0},${DAY2},${DAY1}`,
    `?at=${DAY0},,${DAY1}`,
    `?at=${DAY0},abc`,
    `?at=${DAY0},${DAY1}&extra=1`,
    `?at=${Array.from({ length: 33 }, (_, i) => DAY0 + i * HOUR).join(',')}`,
  ];
  for (const query of badQueries) {
    const res = await call('GET', `/api/dashboard/usage${query}`, { origin, cookie });
    assert.equal(res.status, 400, `expected 400 for ${query}`);
  }

  const maxValid = Array.from({ length: 32 }, (_, i) => DAY0 + i * HOUR).join(',');
  const emptyReply = await call('GET', `/api/dashboard/usage?at=${maxValid}`, { origin, cookie });
  assert.equal(emptyReply.status, 200);
  assert.deepEqual(emptyReply.body, { rows: [], silent: 0 });

  const { store } = served.services.sessions;
  const secretText = 'PRIVATE_SESSION_BODY_DO_NOT_LEAK_953';
  const sOne = store.create('claude', wsOne);
  store.update(sOne, { title: '商城开发' });
  store.append(sOne.id, { type: 'user', text: secretText, at: DAY0 + HOUR });
  store.append(sOne.id, { type: 'assistant', text: 'reply-secret-body', at: DAY0 + HOUR + 60_000 });

  const sTwo = store.create('codex', wsTwo);
  store.update(sTwo, { title: '双项目排查' });

  const turnsDir = join(state, 'turns');
  mkdirSync(turnsDir, { recursive: true });
  const writeRow = (row: { at: number } & Record<string, unknown>) => {
    const month = new Date(row.at).toISOString().slice(0, 7);
    appendFileSync(join(turnsDir, `${month}.jsonl`), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  };
  writeRow({ turn: 'u1', at: DAY0 + HOUR, session: sOne.id, harness: 'claude', openedBy: 'user' });
  writeRow({ turn: 'u1', at: DAY0 + HOUR + 60_000, how: 'done', model: 'claude-opus-4-5', usage: { input: 1000, output: 200, cacheRead: 4000, cacheWrite: 300 } });
  writeRow({ turn: 'u2', at: DAY1 + HOUR, session: sTwo.id, harness: 'codex', openedBy: 'user' });
  writeRow({ turn: 'u2', at: DAY1 + HOUR + 60_000, how: 'done', model: 'gpt-5.3-codex', usage: { input: 500, output: 100, cacheRead: 1200, cacheWrite: 50 } });
  writeRow({ turn: 'u3', at: DAY1 + 2 * HOUR, session: sTwo.id, harness: 'codex', openedBy: 'user' });
  writeRow({ turn: 'u3', at: DAY1 + 2 * HOUR + 60_000, how: 'done' });

  const res = await call('GET', `/api/dashboard/usage?at=${DAY0},${DAY1},${DAY2}`, { origin, cookie });
  assert.equal(res.status, 200);
  const body = res.body as UsageReply;
  assert.equal(body.since, DAY0 + HOUR);
  assert.equal(body.silent, 1);
  assert.deepEqual(body.rows, [
    {
      slot: 0,
      session: sOne.id,
      title: '商城开发',
      harness: 'claude',
      model: 'claude-opus-4-5',
      kind: 'main',
      project: 'team/shop',
      turns: 1,
      input: 1000,
      output: 200,
      cacheRead: 4000,
      cacheWrite: 300,
    },
    {
      slot: 1,
      session: sTwo.id,
      title: '双项目排查',
      harness: 'codex',
      model: 'gpt-5.3-codex',
      kind: 'main',
      turns: 1,
      input: 500,
      output: 100,
      cacheRead: 1200,
      cacheWrite: 50,
    },
  ]);
  assert.equal(res.text.includes(secretText), false);
  assert.equal(res.text.includes('reply-secret-body'), false);
});
