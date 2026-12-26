// Every function a supported host page may call on window.polyforgeClient, older Bundles' pages included: an app
// shows hosts that upgrade later than it does. A name leaves this list (and the bridge) only once no supported host
// runs a page that calls it; a new member joins it.
const PAGE_CALLS: Record<string, readonly string[]> = {
  windowChrome: ['glassRail', 'onFullScreenChange'],
  linuxSandbox: [],
  setThemeSource: [],
  workstations: ['abort', 'add', 'generateKey', 'list', 'localAction', 'onChange', 'open', 'refresh', 'remove', 'reportConnection', 'signInAgain', 'test', 'update'],
  mobileAccess: ['login', 'setEnabled', 'state'],
  remoteInstall: ['aihubTargets', 'aihubUpgradeJob', 'checkAihubUpgrade', 'close', 'connect', 'dismissAihubUpgrade', 'forgetAihubTarget',
    'identity', 'onAihubUpgrade', 'onCheckProgress', 'saveAihubTarget', 'startAihubUpgrade', 'targets'],
  nativeRemote: ['action', 'available', 'check', 'onCheckProgress', 'onUpdateChange', 'update'],
  onSettingsRequest: [],
  appUpdate: ['check', 'onChange', 'state'],
  updateChannel: ['get', 'set'],
};

/** PAGE_CALLS on one platform: the inset title bar is macOS's, the AppArmor state Linux's, the Tailscale node the Mac
 * app's own host's; everything else is the same. */
export function pageCalls(platform: 'darwin' | 'linux'): Record<string, readonly string[]> {
  const { windowChrome, linuxSandbox, mobileAccess, ...rest } = PAGE_CALLS;
  return platform === 'darwin' ? { windowChrome, mobileAccess, ...rest } : { linuxSandbox, ...rest };
}

/** The bridge's functions as PAGE_CALLS lists them: a top-level function maps to [], an object to its functions.
 * The desktop smoke also runs it inside the page, so it uses nothing outside itself. */
export function bridgeCalls(bridge: object): Record<string, string[]> {
  return Object.fromEntries(Object.entries(bridge).map(([name, value]) => [name, typeof value === 'function' ? []
    : Object.entries(value as object).filter(([, member]) => typeof member === 'function').map(([member]) => member).sort()]));
}
