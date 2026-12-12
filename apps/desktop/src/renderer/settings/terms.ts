// 设置's words (dev.30 C14, settings-inventory §5): one name for one thing, used by every settings page. A page that
// names one of these things takes it from here; renaming it here renames it everywhere. The host's own names (主机,
// 本机, 远程主机) are shared/workstation-copy.ts TERM, an AIHub's name is aihub-label.ts aihubName; both are repeated
// below only as the rule they follow.
import { TERM } from '../../shared/workstation-copy.ts';

export const SETTINGS_TERMS = {
  /** The model's reasoning level (Pi's and Claude Code's Effort): never 「Effort」 alone; the first mention may add it. */
  effort: '思考档位',
  /** The host this window shows, wherever it runs. */
  thisHost: `此${TERM.host}`,
  /** The host on this Mac (TERM.local); never the shown host when that is another one. */
  local: TERM.local,
  /** What signs a browser or the Mac app in to a host: never 「主机密码」. */
  hostKey: `${TERM.host}密钥`,
  /** The key a host holds for an AIHub: never 「Token」 or 「API 密钥」. */
  aihubKey: 'AIHub 密钥',
  /** Running a host from its source, without a host image (an image row's state): never 「开发环境」, a page's name. */
  sourceRun: '源码运行',
  /** The first entry of a settings path; a path names every level, 设置 › 主机 › GitHub. */
  settings: '设置',
  /**
   * On a phone, the point a confirm dialog adds when its action cuts this phone off the host (owner Q1, dev.30: 关闭对外
   * 访问, 退出 Tailscale, 移除这台手机): the phone may do it, and is told so first.
   */
  phoneCutOff: '这台手机会断开。',
} as const;

/** A full settings path as copy writes it: settingsPath('AIHub', '项目') is 「设置 › AIHub › 项目」. */
export const settingsPath = (...levels: readonly string[]) => [SETTINGS_TERMS.settings, ...levels].join(' › ');

/**
 * Where a section's values are written (owner Q5, inventory C1), the only four ways it is said: on this device only,
 * on the shown host (every device opening it shares it), on an AIHub for its whole team, or in an outside account.
 */
export type SettingsScope = 'device' | 'host' | { aihub: string } | 'account';

export function settingsScopeText(scope: SettingsScope) {
  if (scope === 'device') return '本设备';
  if (scope === 'host') return SETTINGS_TERMS.thisHost;
  if (scope === 'account') return '外部账号';
  return `${scope.aihub} · 团队共享`;
}
