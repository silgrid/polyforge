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
  workstations: ['abort', 'add', 'generateKey', 'installerSource', 'list', 'onChange', 'open', 'refresh', 'remove', 'removeCurrent',
    'signInAgain', 'test', 'update'],
  remoteInstall: ['aihubTargets', 'aihubUpgradeJob', 'cancel', 'checkAihubUpgrade', 'close', 'connect', 'connectExisting',
    'dismissAihubUpgrade', 'dismissImageUpgrade', 'fetchHostCa', 'forgetAihubTarget', 'hosts', 'identity', 'imageUpgradeJob', 'install',
    'installDocker', 'listDirectories', 'onAihubUpgrade', 'onEvent', 'onImageUpgrade', 'precheck', 'saveAihubTarget', 'startAihubUpgrade', 'startExisting',
    'startImageUpgrade', 'targets', 'updateResources'],
  nativeRemote: ['action', 'available', 'update'],
  onHostUpdateRequest: [],
  onSettingsRequest: [],
  appUpdate: ['check', 'onChange', 'state'],
  // eligible: older Bundles' pages call it on every dev channel check, unguarded.
  updateChannel: ['eligible', 'get', 'set'],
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
  const { windowChrome: _chrome, linuxSandbox: _sandbox, ...rest } = PAGE_CALLS;
  // The inset title bar is macOS's, the AppArmor state Linux's; everything else is the same.
  assert.deepEqual(calls(hostPageBridge('darwin', ipc)), { windowChrome: PAGE_CALLS.windowChrome, ...rest });
  assert.deepEqual(calls(hostPageBridge('linux', ipc)), { linuxSandbox: PAGE_CALLS.linuxSandbox, ...rest });
});

test("an older page's dev eligibility report is accepted and goes nowhere", () => {
  // An older Bundle's page (app-channel-eligibility.ts publish): clientApp()?.updateChannel?.eligible(value).
  const { ipc, sent } = fakeIpc();
  const bridge = hostPageBridge('linux', ipc) as { updateChannel?: { eligible(value: boolean): void } };
  sent.length = 0;
  assert.doesNotThrow(() => { bridge.updateChannel?.eligible(true); bridge.updateChannel?.eligible(false); });
  assert.deepEqual(sent, []);
});
