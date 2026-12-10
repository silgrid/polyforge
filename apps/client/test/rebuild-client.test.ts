// carries: apps/client/src/renderer/rebuild/rebuild-client.ts
// GET/POST /api/host/rebuild's answer as the 重建环境 page reads it: every field of a full list and a finished job (its
// health check read as 健康检查 reads it), malformed rows dropped, and an answer that is no list refused.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rebuildOf, runnable } from '../src/renderer/rebuild/rebuild-client.ts';
import { rebuildList } from './fixtures/rebuild-view.ts';

test('a full list reads field for field; only missing, different and setup entries can be ticked', { timeout: 10_000 }, () => {
  const list = rebuildList('/w');
  const read = rebuildOf({ ...list, items: [...list.items, { id: 'x', group: 'nope', label: 'x', state: 'missing', repos: [] }] });
  assert.deepEqual(read, list);
  assert.deepEqual(read.items.filter(runnable).map(item => item.id),
    ['clone:docs', 'package:zstd', 'setup:app/marker', 'image:redroid/redroid:15', 'skill:team-skill']);
});

test('a finished job keeps its results, log, clones and health run; a broken health run is dropped, a broken job refused', { timeout: 10_000 }, () => {
  const job = { id: 'j', workspace: '/w', state: 'failed', startedAt: '2026-12-06T09:00:00Z', elapsedMs: 1200, log: ['$ git clone', 7],
    cloned: ['docs'], results: [{ id: 'package:zstd', label: 'zstd', group: 'packages', state: 'failed', message: 'Ubuntu 软件源里没有 zstd。' },
      { id: 'bad', label: 'bad', group: 'packages', state: 'exploded' }],
    health: { id: 'h', state: 'done', startedAt: '2026-12-06T09:00:01Z', elapsedMs: 10,
      doctor: { ok: false, checks: [{ name: 'git identity', status: 'warn', detail: 'no user.name' }] } } };
  const read = rebuildOf({ ...rebuildList('/w'), job });
  assert.deepEqual(read.job, { ...job, log: ['$ git clone'], results: [job.results[0]] });
  assert.equal(rebuildOf({ ...rebuildList('/w'), job: { ...job, health: { state: 'nope' } } }).job?.health, undefined);
  assert.throws(() => rebuildOf({ ...rebuildList('/w'), job: { ...job, state: 'exploded' } }), /无效的重建清单/);
  assert.throws(() => rebuildOf({ workspace: '/w' }), /无效的重建清单/);
  assert.throws(() => rebuildOf('x'), /无效的重建清单/);
});
