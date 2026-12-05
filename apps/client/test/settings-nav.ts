// Going to a 设置 page by its name, as a person does on a desktop (owner 12-05: dev.29's layout, settings/nav.tsx
// desktopRows): 界面's and 主机's pages through their first-level row, then the page's row in that row's list; AIHub's
// 连接, 项目 and 用户 through 「AIHub」, then its tab (详情, 项目, 用户); Harness, 子代理, 能力档 and 工作空间 by their own
// row. A phone lists every page at its first level (mobile-settings.spec.ts).
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

export const settingsDialog = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
/** The first column: 界面, 主机, Harness, 子代理, 能力档, AIHub, 工作空间. */
export const settingsNav = (page: Page) => settingsDialog(page).getByRole('navigation', { name: '设置分类', exact: true });

/** The desktop's first-level rows that list pages, and their pages (nav.tsx groups with a `list` category). */
export const settingsLists: Readonly<Record<'界面' | '主机', readonly string[]>> = {
  界面: ['外观', '使用偏好', '终端'],
  主机: ['此主机', '健康检查', '这台 Mac 保存的主机', 'GitHub', 'Git 身份', '对外访问', '手机', '开发环境'],
};
/** AIHub's pages as the tabs of its page (nav.tsx's `tabs` category): page name → tab name. */
export const aihubTabNames: Readonly<Record<'连接' | '项目' | '用户', string>> = { 连接: '详情', 项目: '项目', 用户: '用户' };

/** A list row's second column: 界面分类, 主机分类. */
export const settingsList = (page: Page, row: '界面' | '主机') =>
  settingsDialog(page).getByRole('navigation', { name: `${row}分类`, exact: true });
/** The AIHub page's tabs (详情, 项目, 用户). */
export const aihubTabs = (page: Page) => settingsDialog(page).getByRole('tablist', { name: 'AIHub 页签', exact: true });
export const aihubTab = (page: Page, name: '详情' | '项目' | '用户') => aihubTabs(page).getByRole('tab', { name, exact: true });

/** The first-level row a page is reached through. */
export function settingsRowOf(name: string): string {
  if (name in aihubTabNames) return 'AIHub';
  return (Object.keys(settingsLists) as ('界面' | '主机')[]).find(row => settingsLists[row].includes(name)) ?? name;
}

/** The button that shows a page now (its row, its list's row, or its tab), for a click or an assertion. */
export function settingsEntry(page: Page, name: string): Locator {
  const row = settingsRowOf(name);
  if (row === 'AIHub') return aihubTab(page, aihubTabNames[name as keyof typeof aihubTabNames] as '详情' | '项目' | '用户');
  if (row === '界面' || row === '主机') return settingsList(page, row).getByRole('button', { name, exact: true });
  return settingsNav(page).getByRole('button', { name, exact: true });
}

/**
 * Goes to a page by its name (设置 open): its first-level row, then its list's row or its AIHub tab; on a phone, its row
 * of the list. 连接 is AIHub's first page: an AIHub page with no AIHub yet (its empty state, no tabs) or still reading is
 * on it already.
 */
export async function goToSettings(page: Page, name: string) {
  // A phone lists every page at its first level (its groups' rows, dev.30 M-SETTINGS).
  if (await settingsDialog(page).getAttribute('data-phone')) return settingsNav(page).getByRole('button', { name, exact: true }).click();
  const row = settingsRowOf(name);
  await settingsNav(page).getByRole('button', { name: row, exact: true }).click();
  if (row === name) return;
  if (name === '连接' && !await aihubTabs(page).count()) return;
  // Already shown (the row's page shown last): nothing to click.
  const entry = settingsEntry(page, name);
  if (await entry.getAttribute(row === 'AIHub' ? 'aria-selected' : 'aria-pressed') === 'true') return;
  await entry.click();
}

/** The page shown is `name`: its first-level row current, and its list's row pressed or its AIHub tab selected. */
export async function expectSettingsPage(page: Page, name: string) {
  const row = settingsRowOf(name);
  await expect(settingsNav(page).getByRole('button', { name: row, exact: true })).toHaveAttribute('aria-current', 'page');
  // 连接 is the AIHub page on its 详情, or with no AIHub picked (its empty state, a read pending) no tab at all: no other
  // tab is selected.
  if (name === '连接') return expect(aihubTabs(page).getByRole('tab', { selected: true }).filter({ hasNotText: /^详情$/ })).toHaveCount(0);
  if (row !== name) await expect(settingsEntry(page, name)).toHaveAttribute(row === 'AIHub' ? 'aria-selected' : 'aria-pressed', 'true');
}

/**
 * On the Mac app's 此主机 (its tabs: 连接, 资源与安装, 数据), shows that tab; a browser's or a phone's page has no tabs
 * and shows every section already, a page without that tab stays as it is. The tabs come with the page's first render
 * (the app's host bridge is there at once).
 */
export async function showHostTab(page: Page, name: '连接' | '资源与安装' | '数据') {
  await settingsDialog(page).getByRole('heading', { name: /^此主机/, level: 2 }).waitFor();
  const tab = settingsDialog(page).getByRole('tablist', { name: '主机页签', exact: true }).getByRole('tab', { name, exact: true });
  // A tab with nothing in it is left out (a remote host keeps no data on this Mac: no 数据).
  if (await tab.count()) await tab.click();
}

/** A host page's tab (the Mac app's 此主机 or a saved host's page), clicked: it must be there. */
export const hostTab = (page: Page, name: '连接' | '资源与安装' | '数据') =>
  settingsDialog(page).getByRole('tablist', { name: '主机页签', exact: true }).getByRole('tab', { name, exact: true });

/** The AIHub list's AIHubs (a desktop's: each row beside its fold, not the fold nor its projects). */
export const aihubRows = (page: Page) => settingsDialog(page).getByRole('navigation', { name: 'AIHub 列表', exact: true })
  .locator('.pf-aihub-tree-head > button.pf-settings-list-row');
