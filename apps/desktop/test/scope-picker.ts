// carries: packages/ui/src/kit/ScopePicker.tsx, packages/ui/src/kit/CheckboxSelect.tsx
// The data views' one scope dropdown (D26-E2, owner 2026-12-02): a button 「项目：…」 (「AIHub：…」 for the team messages'
// Cells) opening a popover of radio buttons grouped under each workspace's name.
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

type Root = Page | Locator;
const pageOf = (root: Root) => 'keyboard' in root ? root : root.page();
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const scopeGroup = (root: Root) => root.getByRole('group', { name: '数据范围' });
/** The dropdown's button; `label` 项目, or AIHub where it picks a Cell. */
export const scopeButton = (root: Root, label = '项目') => scopeGroup(root).getByRole('button', { name: new RegExp(`^${label}：`) });
export const scopeMenu = (root: Root, label = '项目') => scopeGroup(root).getByRole('group', { name: label, exact: true });

/** Opens the dropdown (if closed) and picks `choice`, in the group of `workspace` when given. */
export async function pickScope(root: Root, choice: string, { workspace, label = '项目' }: { workspace?: string; label?: string } = {}) {
  const button = scopeButton(root, label);
  if (await button.getAttribute('aria-expanded') !== 'true') await button.click();
  const menu = scopeMenu(root, label);
  const within = workspace ? menu.getByRole('group', { name: workspace, exact: true }) : menu;
  await within.getByRole('radio', { name: choice, exact: true }).first().click();
  await expect(menu).toHaveCount(0);
}

/** The dropdown's choices by workspace group (`''`: a list without groups, the global view); opened, read and closed. */
export async function scopeChoices(root: Root, label = '项目') {
  await scopeButton(root, label).click();
  const menu = scopeMenu(root, label);
  await expect(menu).toBeVisible();
  const groups = menu.getByRole('group');
  const result: Record<string, string[]> = {};
  if (await groups.count()) {
    for (const group of await groups.all()) result[(await group.getAttribute('aria-label'))!] = await group.locator('label').allTextContents();
  } else result[''] = await menu.locator('label').allTextContents();
  await pageOf(root).keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  return result;
}

/** Expects the dropdown to read workspace `name`: its tooltip is 「<workspace> · <choice>」. */
export async function expectScopeWorkspace(root: Root, name: string, label = '项目') {
  await expect(scopeButton(root, label)).toHaveAttribute('title', new RegExp(`^${escape(name)} · `));
}

/** No dropdown shows an arrow (owner 2026-12-24): neither the platform's on a select nor one drawn on a button. */
export async function expectNoArrows(page: Page) {
  const found = await page.locator('select:visible, .list-filter-select:visible').evaluateAll(items => items.map(item => {
    const style = getComputedStyle(item);
    return { name: item.getAttribute('aria-label') ?? item.textContent, appearance: style.appearance, image: style.backgroundImage,
      icons: item.querySelectorAll('svg').length };
  }));
  expect(found.length, 'dropdowns on the page').toBeGreaterThan(0);
  expect(found.filter(item => item.appearance !== 'none' || item.image !== 'none' || item.icons)).toEqual([]);
}
