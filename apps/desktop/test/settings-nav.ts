// By a page's name, as a person goes there on a desktop: one group of the menu is open at a time, and an object's page has
// tabs. A phone lists every page at its first level.
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

export type SettingsGroup = '界面' | '主机' | 'Harness' | 'AIHub' | '工作空间';

export const settingsDialog = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
/** On a phone, the first level's list. */
export const settingsNav = (page: Page) => settingsDialog(page).getByRole('navigation', { name: '设置分类', exact: true });
/** Its head, and its objects while it is open. */
export const settingsGroup = (page: Page, group: SettingsGroup) => settingsNav(page).getByRole('group', { name: group, exact: true });
export const settingsHead = (page: Page, group: SettingsGroup) => settingsGroup(page, group).getByRole('button', { name: group, exact: true });

/** The pages 界面 and 主机 list. */
export const settingsLists: Readonly<Record<'界面' | '主机', readonly string[]>> = {
  界面: ['外观', '使用偏好', '终端'],
  主机: ['此主机', '健康检查', 'Git 与 GitHub', '对外访问'],
};
const pageIds: Readonly<Record<string, string>> = {
  外观: 'appearance', 使用偏好: 'preferences', 终端: 'terminal', 此主机: 'workstation', 健康检查: 'health',
  'Git 与 GitHub': 'github', 对外访问: 'remote', Harness: 'models', 连接: 'cells', 项目: 'projects',
  工作空间: 'workspaces',
};
const groupOf = (name: string) => (name in { 连接: 1, 项目: 1, 用户: 1 } ? 'AIHub'
  : (['界面', '主机'] as const).find(group => settingsLists[group].includes(name)) ?? name) as SettingsGroup;

export const settingsTabs = (page: Page) => settingsDialog(page).getByRole('tablist').getByRole('tab');
export const settingsTab = (page: Page, name: string) => settingsDialog(page).getByRole('tab', { name, exact: true });

/** In a narrow window it unfolds the menu first. */
export async function openSettingsGroup(page: Page, group: SettingsGroup) {
  const toggle = settingsNav(page).locator('.pf-menu-toggle');
  if (await toggle.isVisible() && await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  const head = settingsHead(page, group);
  if (await head.getAttribute('aria-expanded') === 'false') await head.click();
  return settingsGroup(page, group);
}

/** An object of a group: Pi of Harness, an AIHub, a workspace. */
export async function pickSettings(page: Page, group: SettingsGroup, name: string | RegExp) {
  await (await openSettingsGroup(page, group)).getByRole('button', { name, ...typeof name === 'string' && { exact: true } }).click();
}

/** With 设置 open: 连接 and 用户 are tabs of the first AIHub (that has it), 项目 that AIHub's own list, Harness and 工作空间 the first
 * object of theirs. */
export async function goToSettings(page: Page, name: string) {
  if (await settingsDialog(page).getAttribute('data-phone')) return settingsNav(page).getByRole('button', { name, exact: true }).click();
  const group = await openSettingsGroup(page, groupOf(name));
  const id = groupOf(name) === 'AIHub' ? 'cells' : pageIds[name];
  // An empty group is its page.
  const rows = group.locator(`[data-settings-page="${id}"]`);
  await rows.first().click();
  if (name === '连接' || name === '项目') {
    if (await settingsTab(page, name).count()) await settingsTab(page, name).click();
  }
  if (name !== '用户') return;
  for (let index = 0; index < await rows.count(); index++) {
    await rows.nth(index).click();
    if (await settingsTab(page, '用户').count()) return settingsTab(page, '用户').click();
  }
}

/** The menu row of the page shown is the current one. */
export async function expectSettingsPage(page: Page, name: string) {
  const current = settingsNav(page).locator('[aria-current="page"]');
  await expect(current).toHaveCount(1);
  await expect(current).toHaveAttribute('data-settings-page', pageIds[name]);
}

/** While its group is open; not their project rows. */
export const aihubRows = (page: Page): Locator => settingsNav(page).locator('[data-settings-page="cells"][data-cell]');

/** Its title line included. */
export const settingsPage = (page: Page) => settingsDialog(page).locator('.pf-settings-page:not([hidden])');
/** The first AIHub's unless one is named; its projects no workspace uses are listed too. */
export async function projectEntry(page: Page, name: string, hub?: string) {
  const group = await openSettingsGroup(page, 'AIHub');
  const row = hub ? aihubRows(page).filter({ hasText: new RegExp(`^${hub}`) }) : aihubRows(page).first();
  const cell = await row.getAttribute('data-cell');
  const projects = group.locator(`[data-settings-page="projects"][data-cell="${cell}"]`);
  const rest = group.getByRole('button', { name: /^(其余 \d+ 个|收起)$/ });
  if (!await projects.count() && !await rest.count()) await row.click();
  await projects.or(rest).first().waitFor();
  if (await rest.count() && await rest.getAttribute('aria-expanded') === 'false') await rest.click();
  return projects.filter({ hasText: new RegExp(`^${name}(（已停用）)?$`) });
}
