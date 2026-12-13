// carries: packages/settings/src/client-state.ts, packages/settings/src/state-file.ts
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { createClientState } from '../src/client-state.ts';

test('client state refuses malformed patches with the original page status and detail before touching disk', async t => {
  const state = await mkdtemp(join(tmpdir(), 'client-state-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const file = join(state, 'client-state.json');
  const service = createClientState(state);
  assert.throws(() => service.write({ 'bad key': 1 }), (error: unknown) => {
    assert.ok(error instanceof PfError);
    assert.equal(error.httpStatus, 400);
    assert.equal(error.detail, '界面状态的键名无效。');
    return true;
  });
  await assert.rejects(stat(file), { code: 'ENOENT' });
});
