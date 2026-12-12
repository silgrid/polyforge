import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startHub } from '../lib/hub.mjs';

test('built-in hub uses a private store, serves HTTP and drains on stop', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'scenario-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, 'aihub');
  execFileSync('go', ['build', '-o', binary, './cmd/aihub']);
  const hub = await startHub(binary);
  t.after(() => hub.stop());
  assert.equal(statSync(hub.keyFile).mode & 0o777, 0o600);
  assert.ok(existsSync(join(hub.dataDir, 'running.json')));
  const url = new URL('/api/v1/work-items', hub.url);
  assert.equal(url.hostname, '127.0.0.1');
  const response = await fetch(url, { redirect: 'error' });
  assert.equal(response.status, 401);
  await response.body.cancel();
  await hub.stop();
  assert.ok(!existsSync(hub.dataDir));
  assert.ok(!existsSync(hub.keyFile));
  await assert.rejects(fetch(url), /fetch failed/);
});
