import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { IpcRenderer } from 'electron';
import { hostPageBridge } from '../src/preload/host-page-bridge.ts';

// Every function a supported host page may call on window.polyforgeClient, older Bundles' pages included: an app
// shows hosts that upgrade later than it does. A name leaves this list (and the bridge) only once no supported host
// runs a page that calls it; a new member joins it.
const PAGE_CALLS: Record<string, readonly string[]> = {
  windowChrome: ['onFullScreenChange'],
  linuxSandbox: [],
  setThemeSource: [],
  workstations: ['abort', 'add', 'generateKey', 'list', 'onChange', 'open', 'refresh', 'remove', 'reportConnection', 'signInAgain', 'test', 'update'],
  mobileAccess: ['login', 'setEnabled', 'state'],
  remoteInstall: ['aihubTargets', 'aihubUpgradeJob', 'checkAihubUpgrade', 'close', 'connect', 'dismissAihubUpgrade', 'forgetAihubTarget',
    'identity', 'onAihubUpgrade', 'onCheckProgress', 'saveAihubTarget', 'startAihubUpgrade', 'targets'],
  nativeRemote: ['action', 'available', 'check', 'onCheckProgress', 'update'],
  onSettingsRequest: [],
  appUpdate: ['check', 'onChange', 'state'],
  updateChannel: ['get', 'set'],
};

function fakeIpc() {
  const sent: unknown[][] = [];
  const ipc = Object.assign(new EventEmitter(), {
    send(channel: string, ...args: unknown[]) { sent.push(['send', channel, ...args]); },
    sendSync(channel: string) { sent.push(['sendSync', channel]); return false; },
    invoke(channel: string, ...args: unknown[]) { sent.push(['invoke', channel, ...args]); return Promise.resolve(null); },
  });
  return { ipc: ipc as unknown as IpcRenderer, sent };
}

/** The bridge's functions as PAGE_CALLS lists them: a top-level function maps to [], an object to its functions. */
function calls(bridge: object): Record<string, string[]> {
  return Object.fromEntries(Object.entries(bridge).map(([name, value]) => [name, typeof value === 'function' ? []
    : Object.entries(value as object).filter(([, member]) => typeof member === 'function').map(([member]) => member).sort()]));
}

test('the host page bridge keeps every function a supported host page calls, older Bundles included', () => {
  const { ipc } = fakeIpc();
  const { windowChrome: _chrome, linuxSandbox: _sandbox, mobileAccess: _mobile, ...rest } = PAGE_CALLS;
  // The inset title bar is macOS's, the AppArmor state Linux's, the Tailscale node the Mac app's own host's;
  // everything else is the same.
  assert.deepEqual(calls(hostPageBridge('darwin', ipc)), { windowChrome: PAGE_CALLS.windowChrome, mobileAccess: PAGE_CALLS.mobileAccess, ...rest });
  assert.deepEqual(calls(hostPageBridge('linux', ipc)), { linuxSandbox: PAGE_CALLS.linuxSandbox, ...rest });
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
