import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { expected, principals, type Row } from './reach-rows.ts';

const key = (r: Row) => `${r.face} ${r.method} ${r.path}${r.variant ? ` (${r.variant})` : ''}`;

function assembled(): typeof expected {
  const home = mkdtempSync(join(tmpdir(), 'reach-home-'));
  try {
    return JSON.parse(execFileSync(process.execPath, ['--conditions=source', fileURLToPath(new URL('../../../test/ts/reach.mts', import.meta.url))], {
      encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home },
    }));
  } finally { rmSync(home, { recursive: true, force: true }); }
}

const assemblies = assembled();
function check(rows: readonly Row[], actual: readonly Row[]) {
  assert.equal(new Set(rows.map(key)).size, rows.length);
  assert.deepEqual(actual.map(key).sort(), rows.map(key).sort());
}

test('Step read-only watch and lease have history\'s reach in production: host and paired device only', () => {
  for (const path of ['/api/sessions/{id}', '/api/stream/{id}/watch', '/api/agent/{id}/lease']) {
    const row = expected.production.find(item => item.face === 'http' && item.path === path);
    assert.ok(row, path);
    assert.deepEqual([...row.allow].sort(), ['device', 'host'], path);
    const mounted = assemblies.production.find(item => item.face === 'http' && item.path === path);
    assert.ok(mounted, path);
    assert.deepEqual([...mounted.allow].sort(), ['device', 'host'], path);
    for (const who of ['step', 'task'] as const) assert.equal(row.allow.includes(who), false, `${path} as ${who}`);
  }
  // The scenario assembly mounts no session routes, so it has no such rows or bindings to widen that reach.
  const sessionPaths = new Set(['/api/sessions/{id}', '/api/stream/{id}/watch', '/api/agent/{id}/lease']);
  assert.deepEqual(assemblies.scenario.filter(row => sessionPaths.has(row.path)), []);
  assert.deepEqual(expected.scenario.filter(row => sessionPaths.has(row.path)), []);
});

for (const assembly of ['production', 'scenario'] as const) {
  const rows = expected[assembly];
  const actual = assemblies[assembly];
  test(`${assembly}: every mounted operation has one reach row`, () => check(rows, actual));
  test(`${assembly}: a missing expectation or missing binding fails the inventory`, () => {
    assert.throws(() => check(rows.slice(1), actual), assert.AssertionError);
    assert.throws(() => check(rows, actual.slice(1)), assert.AssertionError);
  });
  for (const row of rows) {
    test(`${assembly}: ${key(row)}`, () => {
      const mounted = actual.find(r => key(r) === key(row));
      assert.ok(mounted);
      for (const who of principals) {
        assert.equal(mounted.allow.includes(who), row.allow.includes(who), `${key(row)} as ${who}`);
      }
    });
  }
}
