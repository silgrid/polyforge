import assert from 'node:assert/strict';
import test from 'node:test';
import { expected, principals, type Row } from './reach-rows.ts';
import { socketPaths, socketAllows } from './reach-socket.ts';
import { httpAllows } from './reach-http.ts';
import { httpPaths, shape, scenarioOperations } from './reach-paths.ts';

const key = (r: Row) => `${r.face} ${r.method} ${r.path}${r.variant ? ` (${r.variant})` : ''}`;

const assemblies = {
  production: { socket: socketPaths, http: httpPaths },
  scenario: { socket: scenarioOperations(), http: [] as string[] },
};

for (const assembly of ['production', 'scenario'] as const) {
  const rows = expected[assembly];
  const actual = assemblies[assembly];
  test(`${assembly}: every mounted operation has one reach row`, () => {
    assert.equal(new Set(rows.map(key)).size, rows.length);
    const socket = rows.filter(row => row.face === 'socket');
    assert.deepEqual(socket.map(row => `${row.method} ${row.path}`).sort(), [...actual.socket].sort());
    const http = rows.filter(row => row.face !== 'socket');
    const operations = http.filter(row => row.variant !== 'reveal').map(row => `${row.face} ${row.method} ${shape(row.path)}`);
    assert.deepEqual(operations.sort(), [...actual.http].sort());
  });

  for (const row of rows) {
    test(`${assembly}: ${key(row)}`, async () => {
      const allows = row.face === 'socket' ? socketAllows : httpAllows;
      for (const who of principals) {
        assert.equal(await allows(row, who), row.allow.includes(who), `${key(row)} as ${who}`);
      }
    });
  }
}
