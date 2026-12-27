import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { IpcRenderer } from 'electron';
import { hostPageBridge } from '../src/preload/host-page-bridge.ts';
import { bridgeCalls, pageCalls } from './host-page-calls.ts';

function fakeIpc() {
  const sent: unknown[][] = [];
  const ipc = Object.assign(new EventEmitter(), {
    send(channel: string, ...args: unknown[]) { sent.push(['send', channel, ...args]); },
    sendSync(channel: string) { sent.push(['sendSync', channel]); return false; },
    invoke(channel: string, ...args: unknown[]) { sent.push(['invoke', channel, ...args]); return Promise.resolve(null); },
  });
  return { ipc: ipc as unknown as IpcRenderer, sent };
}

test('the host page bridge keeps every function a supported host page calls, older Bundles included', () => {
  const { ipc } = fakeIpc();
  assert.deepEqual(bridgeCalls(hostPageBridge('darwin', ipc)), pageCalls('darwin'));
  assert.deepEqual(bridgeCalls(hostPageBridge('linux', ipc)), pageCalls('linux'));
});

test('both host-page native bridges forward check progress and unsubscribe cleanly', () => {
  const { ipc } = fakeIpc();
  const bridge = hostPageBridge('darwin', ipc);
  const event = { run: 'fixture-run-01', kind: 'start' as const, mode: 'install' as const, ids: ['linux', 'root'] };
  const remote: unknown[] = [], native: unknown[] = [];
  const stopRemote = bridge.remoteInstall.onCheckProgress?.(value => remote.push(value));
  const stopNative = bridge.nativeRemote?.onCheckProgress(value => native.push(value));
  ipc.emit('client-native-remote:check-progress', {}, event);
  assert.deepEqual([remote, native], [[event], [event]]);
  stopRemote?.(); stopNative?.();
  ipc.emit('client-native-remote:check-progress', {}, event);
  assert.deepEqual([remote, native], [[event], [event]]);
});

test('an older host\'s page that asks the app for its host\'s update hears of none, and the main process is not asked', async () => {
  const { ipc, sent } = fakeIpc();
  const bridge = hostPageBridge('darwin', ipc);
  sent.length = 0;
  for (const action of ['check', 'poll', 'start'] as const) {
    assert.deepEqual(await bridge.nativeRemote!.update(action), { ok: true, prepared: null, progress: null });
  }
  assert.deepEqual(sent, []);
});
