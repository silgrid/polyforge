// carries: apps/client/src/shared/bundle-update-reasons.ts, apps/client/src/shared/maintenance-holds.ts, apps/client/src/renderer/settings/remote-client.ts, apps/workstation/service/host-containers.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codeText as containersText } from '../../workstation/service/host-containers.ts';
import { remoteReason } from '../src/renderer/settings/remote-client.ts';
import { aihubReason, rollbackReason, updateRefusal } from '../src/shared/bundle-update-reasons.ts';

// Every fixed reason code the Bundle runtime answers (workstation/bundle/runtime.mjs), by where a page meets it.
// A declined upgrade ({status: 'unchanged', reason}): 「…未更新：<sentence>」. version-not-newer is the callers' own.
// aihub-restore-required: the built-in AIHub's last restore is unfinished; supervisor-unavailable: no bootstrap to ask.
const declined = ['components-not-ready', 'channel-version-changed', 'operation-in-progress', 'channel-invalid',
  'channel-unavailable', 'manifest-invalid', 'signature-invalid', 'archive-download-failed', 'archive-size-mismatch',
  'archive-digest-mismatch', 'archive-layout-invalid', 'download-space', 'daemon-unconfirmed', 'daemon-idle-unconfirmed', 'daemon-busy',
  'aihub-snapshot-space', 'maintenance-auth-failed', 'maintenance-busy', 'maintenance-unconfirmed', 'daemon-changed',
  'upgrade-operation-failed', 'aihub-restore-required', 'supervisor-unavailable',
  // From M's stage 1 (workstation/launcher): a switch under way, a bad download, no switch record, a newer base needed.
  'transition-pending', 'transition-exists', 'release-tree-mismatch', 'release-layout-invalid', 'state-write-failed', 'base-required'];
// A rolled-back upgrade ({status: 'rolled-back', reason}): 「…已恢复更新前的版本。<sentence>」. The candidate's strict
// boot fails on its components or on any reason the built-in AIHub's start gives.
const rolledBack = ['component-health-failed', 'upgrade-operation-failed', 'aihub-snapshot-failed', 'aihub-integrity-failed',
  'aihub-restore-required', 'aihub-snapshot-space', 'aihub-schema-newer', 'aihub-schema-pending', 'aihub-migrate-failed',
  'aihub-identity-failed', 'aihub-start-failed', 'aihub-not-ready', 'aihub-default-cell-taken'];
// Stage 0's own rolled-back reasons (workstation/boot: a trial that failed without FAIL, a candidate it refused); they
// pass through stage 1's upgrade answer unchanged.
const stage0RolledBack = ['trial-exit', 'trial-watchdog', 'trial-timeout', 'trial-interrupted', 'version-not-newer',
  'release-signature-invalid', 'release-manifest-invalid', 'release-tree-mismatch', 'release-layout-invalid', 'release-unsigned',
  'release-missing', 'base-too-old', 'state-write-failed'];
// A refused `aihub start|stop|restore|delete|purge` (the control socket's {error}, the CLI's last stderr line), a failed
// hub's status reason, or its status notice (dev.31: aihub-check-timeout).
const aihub = ['invalid-command', 'operation-in-progress', 'operation-failed', 'restart-required', 'daemon-idle-unconfirmed',
  'aihub-busy', 'aihub-snapshot-invalid', 'aihub-restore-required', 'aihub-snapshot-space', 'aihub-snapshot-failed',
  'aihub-integrity-failed', 'aihub-schema-newer', 'aihub-schema-pending', 'aihub-migrate-failed', 'aihub-identity-failed',
  'aihub-default-cell-taken', 'aihub-start-failed', 'aihub-not-ready', 'supervisor-stopping', 'supervisor-unavailable',
  'supervisor-response-invalid', 'bundle-operation-unavailable', 'aihub-snapshot-newer', 'aihub-restore-failed',
  'aihub-key-rejected', 'aihub-identity-mismatch', 'aihub-quarantine-invalid', 'aihub-check-timeout', 'aihub-delete-unfinished'];
// 设置 → 常规 → 对外访问: a refused `tailscale start|stop|restart` (the control socket's {error}) or a failed tailscaled's
// status reason (tailscale-start-failed, tailscale-not-ready), through the host's /api/host/remote; the sentence is
// remoteReason's (renderer/settings/remote-client.ts). invalid-command is an old launcher: the page's unsupported.
const tailscale = ['tailscale-not-installed', 'tailscale-hostname-invalid', 'tailscale-start-failed', 'tailscale-not-ready',
  'tailscale-update-failed', 'operation-in-progress', 'invalid-command', 'operation-failed'];
// 设置 → 主机 → 开发环境 → 容器引擎 (dev.31): a refused `containers start|restart` (the control socket's {error}) or a
// failed engine's status reason, through the host's /api/host/containers. The station words them itself
// (workstation/service/host-containers.ts codeText, the view's `message` SettingsContainers shows), so their sentences
// are checked there, engine-not-privileged too.
const containers = ['engine-not-installed', 'engine-start-failed', 'engine-not-ready', 'engine-exited', 'engine-busy',
  'engine-gate-unavailable', 'engine-data-invalid'];
// The 对外访问 route's own codes (states, refusals, the station's word on the launcher): not the runtime's, so only their
// sentences are checked here.
const remoteRoute = ['not-supervised', 'launcher-outdated', 'key-expired', 'logged-out', 'download-failed', 'verify-failed',
  'install-failed', 'daemon-failed', 'login-timeout', 'serve-failed', 'update-failed', 'no-job', 'logout-failed',
  'supervisor-unavailable', 'supervisor-timeout', 'supervisor-response-invalid'];

test('every code a page can meet reads as a sentence of its own', () => {
  for (const code of declined) {
    assert.match(updateRefusal(code, '主机') ?? '', /^主机未更新：\S/, code);
    assert.match(updateRefusal(code, '本机') ?? '', /^本机未更新：\S/, code);
  }
  for (const code of [...rolledBack, ...stage0RolledBack]) assert.match(rollbackReason(code) ?? '', /。$/, code);
  assert.doesNotMatch(aihubReason('aihub-restore-interrupted'), /操作未完成/);
  for (const code of aihub) assert.doesNotMatch(aihubReason(code), /操作未完成/, code);
  for (const code of [...tailscale, ...remoteRoute]) assert.doesNotMatch(remoteReason(code), /操作未完成/, code);
  // The container engine's codes: the station's own sentence, a whole one, in the page's words.
  for (const code of [...containers, 'engine-not-privileged']) {
    assert.match(containersText[code] ?? '', /^\S.*。$/, code);
    assert.doesNotMatch(containersText[code], /工作站|客户端|宿主机|Cell/, code);
  }
  // A running work item holds the upgrade until it ends or its pause settles (GATE28: launcher components.mjs idleStatus).
  assert.equal(updateRefusal('daemon-busy', '主机'), '主机未更新：pf 还有任务在运行。请等任务结束，或先暂停工单（pf pause）并等暂停完成，再重试。');
  assert.match(aihubReason('daemon-idle-unconfirmed'), /无法确认/);
  assert.match(aihubReason('aihub-snapshot-invalid'), /快照/);
  // dev.31: a busy refusal names what it would interrupt; the restore entries point at the page's 危险操作.
  assert.match(aihubReason('aihub-busy', { running: 1, pending: 0 }, 'restore'), /恢复会打断它们。请等它们结束后再恢复。$/);
  assert.match(aihubReason('aihub-busy', { running: 1, pending: 0 }, 'delete'), /删除数据会打断它们/);
  assert.match(aihubReason('aihub-busy', { running: 1, pending: 0 }), /停止会打断它们/);
  for (const code of ['aihub-integrity-failed', 'aihub-restore-required']) assert.match(aihubReason(code), /危险操作/, code);
  for (const code of ['aihub-integrity-failed', 'aihub-restore-required']) assert.match(rollbackReason(code) ?? '', /危险操作/, code);
  assert.match(rollbackReason('component-health-failed') ?? '', /健康检查/);
  assert.match(rollbackReason('aihub-migrate-failed') ?? '', /数据已恢复到更新前/);
  // A code no table knows keeps the callers' general sentence.
  assert.equal(updateRefusal('rollback-unavailable', '主机'), undefined);
  assert.equal(rollbackReason('rollback-unavailable'), undefined);
});

test('invalid-command reads true for this Mac\'s host and a remote one: the host image is older, whatever the Mac app', () => {
  const text = aihubReason('invalid-command');
  assert.match(text, /主机镜像/);
  assert.doesNotMatch(text, /Mac 应用/);
});

test('a maintenance-busy refusal with its detail names what held the host; a detail of any other shape keeps the general sentence', () => {
  const detail = 'writes,session:0c9e2d4a-1111-4222-8333-444455556666:turn+runtimeBusy,containers';
  assert.equal(updateRefusal('maintenance-busy', '主机', detail),
    '主机未更新：主机正忙：有请求正在写入、会话 0c9e2d4a（本轮运行中、运行时报告忙）、容器引擎的操作在进行。请等它们结束后重试；「调试」面板里可以看到它们现在的状态。');
  assert.equal(updateRefusal('maintenance-busy', '本机', 'session:s-1:retiring'),
    '本机未更新：主机正忙：会话 s-1（运行时退出中）。请等它们结束后重试；「调试」面板里可以看到它们现在的状态。');
  // A hold this page does not know yet reads as its name.
  assert.match(updateRefusal('maintenance-busy', '主机', 'newHold')!, /主机正忙：newHold。/);
  const general = updateRefusal('maintenance-busy', '主机');
  for (const odd of [undefined, '', 'containers,', 'Containers', 'session:x y:turn', 'session:abc:', '<b>', 42, ['containers']]) {
    assert.equal(updateRefusal('maintenance-busy', '主机', odd), general, String(odd));
  }
  // Only maintenance-busy takes a detail.
  assert.equal(updateRefusal('daemon-busy', '主机', 'containers'), updateRefusal('daemon-busy', '主机'));
});
