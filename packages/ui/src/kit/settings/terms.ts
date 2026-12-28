export const TERM = { host: '主机', local: '本机', remote: '远程主机' } as const;

export function memoryText(mib: number): string {
  return mib >= 1024 ? `${(mib / 1024).toFixed(1).replace(/\.0$/, '')} GiB` : `${mib} MiB`;
}

export const HOST_OOM = `${TERM.host}内存不足，结束了一个进程。`;

export const SETTINGS_TERMS = {
  effort: '思考档位',
  thisHost: `此${TERM.host}`,
  local: TERM.local,
  hostKey: `${TERM.host}密钥`,
  aihubKey: 'AIHub 密钥',
  sourceRun: '源码运行',
  settings: '设置',
  phoneCutOff: '这台手机会断开。',
} as const;

export const settingsPath = (...levels: readonly string[]) => [SETTINGS_TERMS.settings, ...levels].join(' › ');

export type SettingsScope = 'device' | 'host' | { aihub: string } | 'account';

export function settingsScopeText(scope: SettingsScope) {
  if (scope === 'device') return '本设备';
  if (scope === 'host') return SETTINGS_TERMS.thisHost;
  if (scope === 'account') return '外部账号';
  return `${scope.aihub} · 团队共享`;
}
