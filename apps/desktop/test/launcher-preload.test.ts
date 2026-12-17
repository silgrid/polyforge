import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { IpcRenderer } from 'electron';
import { launcherBridge } from '../src/launcher/preload-bridge.ts';
import type { LauncherWorkstation, LocalOpView } from '../src/launcher/bridge.ts';

function fakeIpc() {
  const sent: unknown[][] = [];
  const ipc = Object.assign(new EventEmitter(), {
    send(channel: string, ...args: unknown[]) { sent.push(['send', channel, ...args]); },
    sendSync(channel: string) { sent.push(['sendSync', channel]); return false; },
    invoke(channel: string, ...args: unknown[]) { sent.push(['invoke', channel, ...args]); return Promise.resolve(null); },
  });
  return { ipc: ipc as unknown as IpcRenderer, sent };
}

test('the launcher bridge reaches the main process through its own channels', async () => {
  const { ipc, sent } = fakeIpc();
  const bridge = launcherBridge(ipc);
  await bridge.workstations();
  await bridge.refreshWorkstations();
  await bridge.openWorkstation('local');
  await bridge.addWorkstation({ name: '办公室', origin: 'https://host.example.com', key: 'k' });
  await bridge.editWorkstation('r-0123456789abcdef', { name: '新名称', origin: 'https://host.example.com' });
  await bridge.localAction('install');
  await bridge.localAction('start');
  await bridge.localAction('resume');
  await bridge.localAction('clean');
  await bridge.removeWorkstation('r-0123456789abcdef');
  await bridge.manageWorkstation('r-0123456789abcdef');
  await bridge.forceQuit();
  assert.deepEqual(sent, [
    ['sendSync', 'launcher:theme'],
    ['invoke', 'launcher:workstations'],
    ['invoke', 'launcher:workstations-refresh'],
    ['invoke', 'launcher:open-workstation', 'local'],
    ['invoke', 'launcher:add-workstation', { name: '办公室', origin: 'https://host.example.com', key: 'k' }],
    ['invoke', 'launcher:edit-workstation', 'r-0123456789abcdef', { name: '新名称', origin: 'https://host.example.com' }],
    ['invoke', 'launcher:local-action', 'install'],
    ['invoke', 'launcher:local-action', 'start'],
    ['invoke', 'launcher:local-action', 'resume'],
    ['invoke', 'launcher:local-action', 'clean'],
    ['invoke', 'launcher:remove-workstation', 'r-0123456789abcdef'],
    ['invoke', 'launcher:manage-workstation', 'r-0123456789abcdef'],
    ['invoke', 'launcher:force-quit'],
  ]);
  // The native setup's own four channels.
  await bridge.nativeSetup.identity();
  await bridge.nativeSetup.connect({ host: 'h', port: 22, user: 'root', attempt: 'fixture-attempt' });
  await bridge.nativeSetup.action('session', { action: 'check' });
  await bridge.nativeSetup.close('session');
  await bridge.nativeSetup.check('r-box', { action: 'status' });
  assert.deepEqual(sent.slice(-5), [
    ['invoke', 'launcher:native-identity'],
    ['invoke', 'launcher:native-connect', { host: 'h', port: 22, user: 'root', attempt: 'fixture-attempt' }],
    ['invoke', 'launcher:native-action', 'session', { action: 'check' }],
    ['invoke', 'launcher:native-close', 'session'],
    ['invoke', 'launcher:native-check', 'r-box', { action: 'status' }],
  ]);
});

test('the launcher\'s list, status, local operation, quit and theme arrive from the main process\'s channels', () => {
  const { ipc } = fakeIpc();
  const bridge = launcherBridge(ipc);
  const heard: unknown[] = [];
  bridge.onWorkstations(rows => heard.push(['rows', rows]));
  bridge.onStatus((message, busy) => heard.push(['status', message, busy]));
  bridge.onLocalOp(view => heard.push(['op', view]));
  bridge.onQuit(view => heard.push(['quit', view]));
  bridge.onTheme(dark => heard.push(['theme', dark]));
  const stopProgress = bridge.nativeSetup.onCheckProgress(event => heard.push(['progress', event]));
  const rows: LauncherWorkstation[] = [{ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', status: 'offline', localPhase: 'stopped' },
    { id: 'r-0123456789abcdef', local: false, name: '办公室', origin: 'https://office.example.com:8443', status: 'offline', offlineReason: 'unreachable' }];
  const op: LocalOpView = { kind: 'install', startedAt: '2026-12-16T00:00:00.000Z', step: 'host-files' };
  ipc.emit('launcher:workstations-changed', {}, rows);
  ipc.emit('launcher:status', {}, '正在启动主机…', true);
  ipc.emit('launcher:local-op', {}, op);
  ipc.emit('launcher:local-op', {}, null);
  ipc.emit('launcher:quit-status', {}, { phase: 'stopping', seconds: 3, remote: false });
  ipc.emit('launcher:theme', {}, true);
  const progress = { run: 'fixture-run-01', kind: 'item' as const, id: 'linux', status: 'pass' as const, message: 'Linux amd64 已支持。' };
  ipc.emit('launcher:native-check-progress', {}, progress);
  assert.deepEqual(heard, [
    ['rows', rows],
    ['status', '正在启动主机…', true],
    ['op', op],
    ['op', null],
    ['quit', { phase: 'stopping', seconds: 3, remote: false }],
    ['theme', true],
    ['progress', progress],
  ]);
  stopProgress();
  ipc.emit('launcher:native-check-progress', {}, progress);
  assert.equal(heard.length, 7);
});
