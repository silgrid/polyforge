import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OPS, client, op, decode, healthChecks, laneOps } from '../src/index.ts';
import { socketOps } from '../src/ops/socket.ts';
import { expected } from './reach-rows.ts';

test('the socket reference lists the production principals', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/uds-routes.ts', import.meta.url)), '--check']);
});

test('lane operations are HTTP-only and absent from the socket route reference', () => {
  for (const entry of Object.values(laneOps)) {
    assert.equal(entry.face, 'http', `${entry.method} ${entry.path}`);
    assert.equal(socketOps.some(row => row.method === entry.method && row.path === entry.path), false, entry.path);
  }
});

test('the operation inventory preserves the independent production matrix', () => {
  // The two task-only rows are table-only until the review route replaces them; remove this filter with the contract rows.
  const tableOnly = OPS.filter(o => o.face === 'socket' && (o.path === '/task/work-items' || o.path === '/task/analysis-write'));
  assert.equal(tableOnly.length, 2);
  for (const row of tableOnly) assert.deepEqual([...row.allow].sort(), ['task']);
  const listed = OPS.filter(o => !tableOnly.includes(o));
  assert.equal(listed.length, expected.production.length);
  for (const row of expected.production) {
    const entry = listed.find(o => o.face === row.face && o.method === row.method && o.path === row.path && o.variant === row.variant);
    assert.ok(entry, JSON.stringify(row));
    for (const kind of ['none', 'host', 'device', 'step', 'task', 'butler'] as const) {
      assert.equal(entry.allow.includes(kind === 'host' ? 'user' : kind), row.allow.includes(kind), JSON.stringify({ row, kind }));
    }
  }
});

test('doctor repairs point to the active config without changing the reported check names', () => {
  const repair = (name: string) => healthChecks.doctor.find(row => row.name === name)?.fix?.warn ?? '';
  assert.match(repair('daemon command path'), /command_path/);
  assert.match(repair('workspace yaml'), /AIHub/);
  for (const row of healthChecks.doctor) {
    for (const text of Object.values(row.fix ?? {})) assert.doesNotMatch(text, /pf (config|init)\b|\.polyforge\.yaml|cli\.toml/);
  }
});

test('a client expands one path segment at a time and preserves repeated query fields', async () => {
  const entry = op('socket', 'GET /jobs/{wi}/watch', ['user', 'step', 'task']);
  const call = client(async request => request);
  const request = await call(entry, { params: { wi: 'a/b' }, query: 'a=1&a=2' });
  assert.equal(request.path, '/jobs/a%2Fb/watch?a=1&a=2');
  assert.deepEqual(decode(entry, '/jobs/a%2Fb/watch'), { wi: 'a/b' });
  assert.equal(decode(entry, '/jobs/a/b/watch'), undefined);
});
