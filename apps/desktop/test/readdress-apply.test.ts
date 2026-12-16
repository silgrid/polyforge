// carries: apps/desktop/src/main/index.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';

const file = new URL('../src/main/index.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
function named(name: string): ts.FunctionDeclaration {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
  }
  throw new Error(`${name} not found in main/index.ts`);
}
class NativeClientError extends Error {}
const duplicateMessage = '新地址已被另一条已保存主机使用；请先删除那一行，再重新修改对外地址。';

function fixture(updateResult: unknown) {
  const events: unknown[] = [];
  const row = { id: 'r-00000000000000aa', name: '办公室', origin: 'https://old.example' };
  const apply = new Function('remotes', 'appUpdateDialog', 'NativeClientError', 'currentId', 'openRemote', 'forget', 'announce',
    `${stripTypeScriptTypes(named('applyReaddressed').getText(source))}\nreturn applyReaddressed;`)(
    { get: (id: string) => id === row.id ? row : undefined,
      update: async (id: string, change: unknown) => { events.push(['update', id, change]); return updateResult; } },
    async (options: unknown) => { events.push(['dialog', options]); return { response: 0 }; },
    NativeClientError, undefined,
    async (record: unknown) => { events.push(['open', record]); return { ok: true }; },
    (dropped: unknown) => { events.push(['forget', dropped]); },
    () => { events.push(['announce']); },
  );
  return { apply, events, row };
}

test('a duplicate readdress origin warns and returns normally so the intent clears', async () => {
  const f = fixture({ ok: false, code: 'duplicate', field: 'address', message: '已添加这个连接地址。' });
  await f.apply(f.row.id, { origin: 'https://new.example' });
  assert.deepEqual(f.events, [
    ['update', f.row.id, { origin: 'https://new.example' }],
    ['dialog', { type: 'warning', message: duplicateMessage }],
  ]);
});

test('another readdress record failure throws its message so the intent is retried', async () => {
  const f = fixture({ ok: false, code: 'invalid', field: 'name', message: '找不到这条主机。' });
  await assert.rejects(f.apply(f.row.id, { origin: 'https://new.example' }), error =>
    error instanceof NativeClientError && error.message === '找不到这条主机。');
  assert.deepEqual(f.events, [['update', f.row.id, { origin: 'https://new.example' }]]);
});

test('a successful readdress updates, forgets the old row and announces', async () => {
  const moved = { id: 'r-00000000000000aa', name: '办公室', origin: 'https://new.example', cert: 'pem' };
  const f = fixture({ ok: true, record: moved });
  await f.apply(f.row.id, { origin: moved.origin, cert: moved.cert });
  assert.deepEqual(f.events.map(event => (event as string[])[0]), ['update', 'forget', 'announce']);
});
