// carries: apps/desktop/src/main/remote-install.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindOpenedHost } from '../src/main/remote-install.ts';

type Row = { id: string; name: string; origin: string };
const old: Row = { id: 'r-00000000000000aa', name: '旧', origin: 'https://old.example' };
const target = { host: '203.0.113.7', port: 22, user: 'root' };

function binding(saved: Row[]) {
  const events: unknown[] = [];
  const run = (input: Partial<Parameters<typeof bindOpenedHost>[0]> = {}) => bindOpenedHost({
    saved: () => saved, live: () => true, target,
    addHost: async input => { events.push(['add', input]); return { ok: true, id: 'r-new' }; },
    replaceHost: async input => { events.push(['replace', input]); return { ok: true, id: input.id }; },
    saveTarget: async (id, got) => { events.push(['saveTarget', id, got]); },
    origin: 'https://new.example', name: '新', key: 'new-key', cert: 'new-cert',
    ...input,
  });
  return { run, events };
}

test('a saved id with another origin keeps its row and adds one at the new origin', async () => {
  const f = binding([old]);
  await f.run({ savedId: old.id });
  assert.deepEqual(f.events, [
    ['add', { name: '新', origin: 'https://new.example', key: 'new-key', cert: 'new-cert' }],
    ['saveTarget', 'r-new', target],
  ]);
});

test('a saved id with another origin updates another saved row already at the new origin', async () => {
  const other: Row = { id: 'r-00000000000000bb', name: '新', origin: 'https://new.example' };
  const f = binding([old, other]);
  await f.run({ savedId: old.id });
  assert.deepEqual(f.events, [
    ['replace', { id: other.id, origin: other.origin, key: 'new-key', cert: 'new-cert' }],
    ['saveTarget', other.id, target],
  ]);
});

test('a saved id whose origin still matches updates its own row', async () => {
  const f = binding([old]);
  await f.run({ savedId: old.id, origin: old.origin, name: old.name });
  assert.deepEqual(f.events, [
    ['replace', { id: old.id, origin: old.origin, key: 'new-key', cert: 'new-cert' }],
    ['saveTarget', old.id, target],
  ]);
});

test('a refused repin leaves the saved row and its SSH target unchanged', async () => {
  const f = binding([old]);
  await assert.rejects(f.run({ savedId: old.id, origin: old.origin, replaceHost: async () =>
    ({ ok: false, code: 'key-rejected', message: '主机密钥不对。' }) }), /主机密钥不对。/);
  assert.deepEqual(f.events, []);
});
