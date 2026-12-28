const PAGE_CALLS: Record<string, readonly string[]> = {
  windowChrome: ['glassRail', 'onFullScreenChange'],
  linuxSandbox: [],
  setThemeSource: [],
  workstations: ['abort', 'add', 'generateKey', 'list', 'localAction', 'onChange', 'open', 'refresh', 'remove', 'reportConnection', 'signInAgain', 'test', 'update'],
  mobileAccess: ['login', 'setEnabled', 'state'],
  remoteInstall: ['aihubTargets', 'aihubUpgradeJob', 'checkAihubUpgrade', 'close', 'connect', 'dismissAihubUpgrade', 'forgetAihubTarget',
    'identity', 'onAihubUpgrade', 'onCheckProgress', 'saveAihubTarget', 'startAihubUpgrade', 'targets'],
  nativeRemote: ['action', 'available', 'check', 'onCheckProgress', 'update'],
  onSettingsRequest: [],
  appUpdate: ['check', 'onChange', 'state'],
  updateChannel: ['get', 'set'],
};

export function pageCalls(platform: 'darwin' | 'linux'): Record<string, readonly string[]> {
  const { windowChrome, linuxSandbox, mobileAccess, ...rest } = PAGE_CALLS;
  return platform === 'darwin' ? { windowChrome, mobileAccess, ...rest } : { linuxSandbox, ...rest };
}

export function bridgeCalls(bridge: object): Record<string, string[]> {
  return Object.fromEntries(Object.entries(bridge).map(([name, value]) => [name, typeof value === 'function' ? []
    : Object.entries(value as object).filter(([, member]) => typeof member === 'function').map(([member]) => member).sort()]));
}
