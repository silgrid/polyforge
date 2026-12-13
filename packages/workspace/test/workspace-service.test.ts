import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspaces } from '../src/workspaces.ts';

test('registration checks the live login after reading mappings and preserves disabled workspace scope', async t => {
  const base = mkdtempSync(join(tmpdir(), 'registry-'));
  t.after(() => rmSync(base, { recursive: true }));
  const root = join(base, 'root'), state = join(base, 'state'), path = join(base, 'repo');
  for (const dir of [root, state, path]) mkdirSync(dir);
  let read = false;
  const unexpected = async (): Promise<never> => { throw new Error('unexpected call'); };
  const service = createWorkspaces({ root, state, source: {
    registry: async () => { read = true; return []; }, resolvePath: dir => dir,
    config: unexpected, write: unexpected, init: unexpected, project: unexpected, projects: unexpected,
  } });
  const user = { kind: 'user' } as const;
  const signal = new AbortController().signal;
  const input = { body: { path }, verify() {} };
  await assert.rejects(async () => service.register(user, { ...input, verify() { if (read) throw new Error('ended'); } }, signal), /ended/);
  assert.equal(service.workspaceOf(path), undefined);
  await service.register(user, input, signal);
  await service.patch(user, { ...input, body: { path, disabled: true } }, signal);
  assert.equal(service.disabledAt(path), true);
  assert.equal(service.workspaceOf(join(path, 'sub')), path);
  assert.deepEqual(await service.scope.pairs(path), []);
  await assert.rejects(service.scope.pairs(join(base, 'other')), { code: 'HTTP-404' });
});
