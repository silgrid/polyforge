// carries: apps/client/src/renderer/settings/aihub-client.ts, apps/client/src/shared/bundle-update-reasons.ts, apps/client/src/shared/workspace-wire.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostAihubOf } from '../src/renderer/settings/aihub-client.ts';
import { aihubReason, rollbackReason, updateRefusal } from '../src/shared/bundle-update-reasons.ts';
import { projectCandidates, workspaceIndex } from '../src/shared/workspace-wire.ts';

test('the built-in AIHub\'s reasons read as sentences; an unknown code is named, busy counts are given', () => {
  assert.equal(aihubReason('aihub-default-cell-taken'), '默认连接已指向另一个 AIHub，请先把它改成命名 AIHub，再启动内置 AIHub。');
  assert.equal(aihubReason('aihub-busy', { running: 1, pending: 3 }),
    '内置 AIHub 还有 1 个运行中、3 个待办的工单，停止会打断它们。请等它们结束后再停止。');
  assert.equal(aihubReason('aihub-busy'), '内置 AIHub 还有待办或运行中的工单，停止会打断它们。请等它们结束后再停止。');
  for (const code of ['aihub-schema-newer', 'aihub-schema-pending', 'aihub-migrate-failed', 'aihub-identity-failed', 'aihub-start-failed',
    'aihub-not-ready', 'aihub-snapshot-space', 'aihub-snapshot-failed', 'aihub-integrity-failed', 'aihub-restore-required',
    'operation-in-progress']) {
    assert.doesNotMatch(aihubReason(code), /操作未完成/, code);
  }
  assert.equal(aihubReason('aihub-something-new'), '内置 AIHub 操作未完成（aihub-something-new）。');
  // An update kept or restored the host for the built-in AIHub's sake.
  assert.equal(updateRefusal('aihub-snapshot-space', '主机'),
    '主机未更新：磁盘剩余空间不够为内置 AIHub 拍升级前快照。请清理主机磁盘，或在 设置 › AIHub 清空内置 AIHub 的隔离区后重试。');
  assert.match(updateRefusal('aihub-snapshot-failed', '本机') ?? '', /^本机未更新：未能为内置 AIHub 拍升级前快照，数据未改动。/);
  assert.match(rollbackReason('aihub-integrity-failed') ?? '', /完整性检查/);
  // dev.31: the way back is 设置's own restore, no longer a manual one by the host's documentation.
  assert.match(rollbackReason('aihub-restore-required') ?? '', /「危险操作」里从快照恢复/);
  assert.equal(rollbackReason('health-candidate'), undefined);
  assert.equal(rollbackReason(undefined), undefined);
});

test('the route\'s status is read field by field; an answer without a known state is refused', () => {
  const view = {
    supported: true, identity: 'builtin', enabled: true, state: 'failed', reason: 'aihub-start-failed', dataPath: '/srv/station/aihub/data',
    admin: { userId: 'usr_owner', displayName: '张三', login: 'zhang', extra: 1 }, usage: { dataBytes: 10, snapshotBytes: -1 },
    snapshots: [{ name: 's1', createdAt: '2026-12-01T00:00:00Z', kind: 'enable', from: '', to: '0.3.0' }, { nope: true }],
    log: ['a', 2, 'b'], pending: 'start', refused: { action: 'stop', code: 'aihub-busy', running: 1, pending: 2 },
  };
  assert.deepEqual(hostAihubOf(view), {
    supported: true, identity: 'builtin', enabled: true, state: 'failed', reason: 'aihub-start-failed', dataPath: '/srv/station/aihub/data',
    admin: { userId: 'usr_owner', displayName: '张三', login: 'zhang' }, usage: { dataBytes: 10 },
    snapshots: [{ name: 's1', createdAt: '2026-12-01T00:00:00Z', kind: 'enable', to: '0.3.0' }], log: ['a', 'b'], pending: 'start',
    refused: { action: 'stop', code: 'aihub-busy', running: 1, pending: 2 },
  });
  assert.deepEqual(hostAihubOf({ supported: false, enabled: false, state: 'disabled', dataPath: null, snapshots: [] }),
    { supported: false, enabled: false, state: 'disabled', dataPath: null, snapshots: [] });
  for (const broken of [null, {}, { supported: true, state: 'sleeping' }, { supported: 'yes', state: 'running' }]) {
    assert.throws(() => hostAihubOf(broken), /无法识别/);
  }
});

// AHREV L4: the stores the host moved aside (host-aihub.ts `quarantine`, only when there is one) come through name by name.
test('the route\'s quarantine list is read row by row and left out when nothing usable is in it', () => {
  const base = { supported: true, enabled: true, state: 'running', dataPath: null, snapshots: [] };
  const aside = { name: '20261203T010203Z-before-20261202T000000Z-0.3.0-dev.2-to-0.3.0-dev.3', createdAt: '2026-12-03T01:02:03Z' };
  assert.deepEqual(hostAihubOf({ ...base, quarantine: [aside, { name: 'by-hand', createdAt: 7 }, { nope: true }, 'x'] }).quarantine,
    [aside, { name: 'by-hand' }]);
  for (const quarantine of [undefined, [], [{ createdAt: aside.createdAt }], 'x']) {
    assert.equal('quarantine' in hostAihubOf({ ...base, quarantine }), false, JSON.stringify(quarantine));
  }
});

test('the workspace index carries the default Cell\'s built-in state or placeholder mark; candidates may be stopped', () => {
  const base = { root: '/workspace', hostRoot: null, workspaces: [], unregistered: [] };
  const index = { ...base, cells: [{ profile: 'default', state: 'degraded', configHash: null, builtin: 'stopped' },
    { profile: 'other', state: 'serving', configHash: null }] };
  assert.deepEqual(workspaceIndex(index), index);
  const placeholder = { ...base, cells: [{ profile: 'default', state: 'degraded', configHash: null, placeholder: true }] };
  assert.deepEqual(workspaceIndex(placeholder), placeholder);
  assert.throws(() => workspaceIndex({ ...base, cells: [{ profile: 'default', state: 'serving', configHash: null, builtin: 'asleep' }] }));
  assert.throws(() => workspaceIndex({ ...base, cells: [{ profile: 'default', state: 'serving', configHash: null, placeholder: 'yes' }] }));
  assert.deepEqual(projectCandidates({ candidates: null, reason: 'stopped' }), { candidates: null, reason: 'stopped' });
});

// polyforge#286 dev.31: the check under way and its notice, the quarantine's size, every action as pending or refused, and
// the aside a restore or delete answers with.
test('the route\'s dev.31 fields: checking, notice, quarantineBytes, the five actions, the aside', () => {
  const read = hostAihubOf({ supported: true, enabled: true, state: 'starting', dataPath: null, snapshots: [], checking: true,
    notice: 'aihub-check-timeout', usage: { quarantineBytes: 4096 }, pending: 'purge', aside: '20261205T010203Z-deleted',
    refused: { action: 'restore', code: 'aihub-snapshot-newer' } });
  assert.deepEqual([read.checking, read.notice, read.usage, read.pending, read.aside, read.refused],
    [true, 'aihub-check-timeout', { quarantineBytes: 4096 }, 'purge', '20261205T010203Z-deleted', { action: 'restore', code: 'aihub-snapshot-newer' }]);
  const odd = hostAihubOf({ supported: true, enabled: true, state: 'running', dataPath: null, snapshots: [], checking: 'yes', pending: 'restart',
    refused: { action: 'restart', code: 'x' } });
  assert.deepEqual([odd.checking, odd.pending, odd.refused], [undefined, undefined, undefined]);
  assert.equal(aihubReason('aihub-check-timeout'), '上次非正常停止后的数据库检查超过 10 分钟未完成，已照常启动。');
});
