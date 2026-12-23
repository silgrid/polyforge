// Going to a 设置 page by its name, as a person does on a desktop: the menu on the left lists every page
// (settings/nav.tsx desktopMenu): groups of pages, Harness rows, AIHub connections with their projects, workspaces
// and 其他. A phone lists every page at its first level (mobile-settings.spec.ts).
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

export const settingsDialog = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
/** The menu on the left of 设置 (on a phone, the first level's list). */
export const settingsNav = (page: Page) => settingsDialog(page).getByRole('navigation', { name: '设置分类', exact: true });

/** The desktop menu groups that list pages. */
export const settingsLists: Readonly<Record<'界面' | '主机', readonly string[]>> = {
  界面: ['外观', '使用偏好', '终端'],
  主机: ['此主机', '健康检查', 'Git 与 GitHub', '对外访问'],
};
export const aihubTabNames: Readonly<Record<'连接' | '项目' | '用户', string>> = { 连接: '详情', 项目: '项目', 用户: '用户' };
const pageIds: Readonly<Record<string, string>> = {
  外观: 'appearance', 使用偏好: 'preferences', 终端: 'terminal', 此主机: 'workstation', 健康检查: 'health',
  'Git 与 GitHub': 'github', 对外访问: 'remote', Harness: 'models', 连接: 'cells', 项目: 'projects',
  工作空间: 'workspaces', 用户: 'users', 帮助与反馈: 'feedback',
};

/** A menu group (界面, 主机, Harness, AIHub, 工作空间, 其他). */
export const settingsList = (page: Page, row: '界面' | '主机') =>
  settingsDialog(page).getByRole('group', { name: row, exact: true });
/** The AIHub page's tabs (详情, 用户): 用户 shows only for an admin AIHub. */
export const aihubTabs = (page: Page) => settingsDialog(page).getByRole('tablist', { name: 'AIHub 页签', exact: true });
export const aihubTab = (page: Page, name: '详情' | '项目' | '用户') => aihubTabs(page).getByRole('tab', { name, exact: true });

/** The row a page is reached through. */
export function settingsRowOf(name: string): string {
  if (name === '帮助与反馈') return '其他';
  if (name in aihubTabNames) return 'AIHub';
  return (Object.keys(settingsLists) as ('界面' | '主机')[]).find(row => settingsLists[row].includes(name)) ?? name;
}

/** The menu row that shows a page now, for a click or an assertion. */
export function settingsEntry(page: Page, name: string): Locator {
  if (name === 'Harness') return settingsNav(page).getByRole('button', { name: 'Pi', exact: true });
  const row = settingsRowOf(name);
  if (row === 'AIHub' && name === '用户') return aihubTab(page, '用户');
  if (row === 'AIHub' && name === '连接') return settingsNav(page).locator('.pf-menu-aihub-row').first();
  if (row === 'AIHub' && name === '项目') return settingsNav(page).locator('[data-settings-page="projects"]').first();
  const group = settingsLists[row as '界面' | '主机'] ? settingsList(page, row as '界面' | '主机') : settingsNav(page).getByRole('group', { name: row, exact: true });
  return group.getByRole('button', { name, exact: true });
}

/**
 * Goes to a page by its name (设置 open): its menu row on a desktop; on a phone, its row of the list.
 */
export async function goToSettings(page: Page, name: string) {
  if (await settingsDialog(page).getAttribute('data-phone')) return settingsNav(page).getByRole('button', { name, exact: true }).click();
  const nav = settingsNav(page);
  const toggle = nav.locator('.pf-settings-menu-toggle');
  if (await toggle.isVisible() && await nav.getAttribute('data-open') !== 'true') await toggle.click();
  if (name === 'Harness') return nav.locator('[data-settings-page="models"]').first().click();
  if (name === '连接' || name === '项目') {
    const hub = nav.locator('.pf-menu-aihub-row').first();
    if (await hub.count()) return hub.click();
    return nav.getByRole('group', { name: 'AIHub', exact: true }).getByRole('button', { name: '连接', exact: true }).click();
  }
  if (name === '工作空间') {
    const item = nav.locator('[data-settings-page="workspaces"]').first();
    if (await item.count()) return item.click();
  }
  if (name === '用户') {
    const hubs = nav.locator('.pf-menu-aihub-row');
    for (let i = 0; i < await hubs.count(); i++) {
      await hubs.nth(i).click();
      const tab = settingsDialog(page).getByRole('tab', { name: '用户', exact: true });
      if (await tab.count()) return tab.click();
    }
    return;
  }
  await settingsEntry(page, name).click();
}

/** The page shown is `name`: its menu row current (or its AIHub tab selected). */
export async function expectSettingsPage(page: Page, name: string) {
  if (name === '用户') return expect(aihubTab(page, '用户')).toHaveAttribute('aria-selected', 'true');
  if (name === '连接' && await settingsNav(page).locator('.pf-menu-aihub-row').count() === 0) {
    await expect(settingsNav(page).locator('[aria-current="page"]')).toHaveCount(1);
    return;
  }
  const id = pageIds[name];
  const current = settingsNav(page).locator('[aria-current="page"]');
  await expect(current).toHaveCount(1);
  await expect(current).toHaveAttribute('data-settings-page', id);
}

/**
 * On the Mac app's 此主机 (its tabs: 连接, 资源与安装, 数据), shows that tab; a browser's or a phone's page has no tabs
 * and shows every section already, a page without that tab stays as it is. The tabs come with the page's first render
 * (the app's host bridge is there at once).
 */
export async function showHostTab(page: Page, name: '连接' | '资源与安装') {
  await settingsDialog(page).getByRole('heading', { name: /^此主机/, level: 2 }).waitFor();
  const tab = settingsDialog(page).getByRole('tablist', { name: '主机页签', exact: true }).getByRole('tab', { name, exact: true });
  // A tab with nothing in it is left out (a remote host keeps no data on this Mac: no 数据).
  if (await tab.count()) await tab.click();
}

/** A host page's tab (the Mac app's 此主机 or a saved host's page), clicked: it must be there. */
export const hostTab = (page: Page, name: '连接' | '资源与安装') =>
  settingsDialog(page).getByRole('tablist', { name: '主机页签', exact: true }).getByRole('tab', { name, exact: true });

/** The AIHub menu rows (not their project rows nor the add row). */
export const aihubRows = (page: Page) => settingsNav(page).locator('.pf-menu-aihub-row');
