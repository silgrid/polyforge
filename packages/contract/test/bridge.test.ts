import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Bridge } from '../src/index.ts';

type Arity = { [G in keyof Bridge]: { [M in keyof Bridge[G]]:
  Bridge[G][M] extends (...args: infer Args) => unknown ? Args['length'] : never } };

const methods: Arity = {
  tailnet: { status: 0, connect: 0, disconnect: 0 }, net: { fetch: 1 }, secure: { get: 1, set: 2, remove: 1 },
  scan: { qr: 0 }, notify: { show: 2 }, files: { save: 3 }, shell: { open: 1, back: 0 }, app: { info: 0 },
};

test('bridge vectors pin every local page method and its argument list', () => {
  const vectors = JSON.parse(readFileSync(new URL('../bridge-vectors.json', import.meta.url), 'utf8'));
  assert.deepEqual(vectors.map((v: { method: string; args: unknown[] }) => [v.method, v.args.length]),
    Object.entries(methods).flatMap(([group, calls]) => Object.entries(calls).map(([name, size]) => [`${group}.${name}`, size])));
  for (const vector of vectors) assert.ok(Array.isArray(vector.args) && Object.hasOwn(vector, 'result'));
});
