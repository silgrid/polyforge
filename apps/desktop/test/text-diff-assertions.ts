import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

export const diffOverflowSelectors = '.agents-changes, .agents-diff-table, .agents-diff-row, .agents-diff-cell';

export const diffCells = (dialog: Locator, change: 'add' | 'remove') =>
  dialog.locator(`.agents-diff-cell[data-change="${change}"]`);

function pairedRows(page: Page, dialog: Locator) {
  return dialog.locator('.agents-diff-row').filter({
    has: page.locator('[data-side="before"][data-change="remove"]'),
  }).filter({
    has: page.locator('[data-side="after"][data-change="add"]'),
  });
}

export async function expectTwoColumnDiff(page: Page, dialog = page.getByRole('dialog')) {
  const row = pairedRows(page, dialog).first();
  const beforeBox = await row.locator('[data-side="before"][data-change="remove"]').boundingBox();
  const afterBox = await row.locator('[data-side="after"][data-change="add"]').boundingBox();
  expect(beforeBox).not.toBeNull();
  expect(afterBox).not.toBeNull();
  expect(afterBox!.x).toBeGreaterThan(beforeBox!.x + beforeBox!.width);
  expect(Math.abs(afterBox!.y - beforeBox!.y)).toBeLessThanOrEqual(2);
  const themeChecks = await dialog.evaluate(root => {
    const previous = document.documentElement.getAttribute('data-theme');
    const probe = document.createElement('div');
    document.body.append(probe);
    const resolve = (bg: string, color: string) => {
      probe.style.backgroundColor = `var(${bg})`;
      probe.style.color = `var(${color})`;
      const style = getComputedStyle(probe);
      return { bg: style.backgroundColor, color: style.color };
    };
    const removeEl = root.querySelector('.agents-diff-cell[data-change="remove"]')!;
    const addEl = root.querySelector('.agents-diff-cell[data-change="add"]')!;
    const results = ['light', 'dark', 'mist'].map(theme => {
      document.documentElement.setAttribute('data-theme', theme);
      const red = resolve('--red-bg', '--red');
      const green = resolve('--green-bg', '--green');
      const rem = getComputedStyle(removeEl);
      const add = getComputedStyle(addEl);
      return {
        theme,
        removeOk: rem.backgroundColor === red.bg && rem.color === red.color,
        addOk: add.backgroundColor === green.bg && add.color === green.color,
        distinct: rem.backgroundColor !== add.backgroundColor && rem.color !== rem.backgroundColor && add.color !== add.backgroundColor,
      };
    });
    probe.remove();
    if (previous === null) document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', previous);
    return results;
  });
  for (const check of themeChecks) {
    expect(check, check.theme).toEqual({ theme: check.theme, removeOk: true, addOk: true, distinct: true });
  }
}

export async function expectStackedDiff(
  page: Page,
  options: { dialog?: Locator; contextLine?: string; paired?: boolean } = {},
) {
  const dialog = options.dialog ?? page.getByRole('dialog');
  const empties = dialog.locator('[data-empty]');
  for (let i = 0; i < await empties.count(); i++) await expect(empties.nth(i)).toBeHidden();
  const dups = dialog.locator('[data-context-dup]');
  for (let i = 0; i < await dups.count(); i++) await expect(dups.nth(i)).toBeHidden();
  if (options.contextLine) {
    const visible = await dialog.locator('.agents-diff-cell').evaluateAll(
      (cells, expected) => cells.filter(el => el.checkVisibility() && el.textContent?.includes(expected)).length,
      options.contextLine,
    );
    expect(visible).toBe(1);
  }
  const paired = pairedRows(page, dialog);
  if (options.paired) expect(await paired.count()).toBeGreaterThan(0);
  if (await paired.count() > 0) {
    const first = paired.first();
    const removeBox = await first.locator('[data-side="before"][data-change="remove"]').boundingBox();
    const addBox = await first.locator('[data-side="after"][data-change="add"]').boundingBox();
    expect(removeBox).not.toBeNull();
    expect(addBox).not.toBeNull();
    expect(addBox!.y).toBeGreaterThanOrEqual(removeBox!.y + removeBox!.height - 1);
  }
  const colors = await dialog.evaluate(root => {
    const probe = document.createElement('div');
    document.body.append(probe);
    const resolve = (bg: string, color: string) => {
      probe.style.backgroundColor = `var(${bg})`;
      probe.style.color = `var(${color})`;
      const style = getComputedStyle(probe);
      return { bg: style.backgroundColor, color: style.color };
    };
    const red = resolve('--red-bg', '--red');
    const green = resolve('--green-bg', '--green');
    probe.remove();
    const rem = root.querySelector('.agents-diff-cell[data-change="remove"]');
    const add = root.querySelector('.agents-diff-cell[data-change="add"]');
    return {
      remOk: !rem || (getComputedStyle(rem).backgroundColor === red.bg && getComputedStyle(rem).color === red.color),
      addOk: !add || (getComputedStyle(add).backgroundColor === green.bg && getComputedStyle(add).color === green.color),
    };
  });
  expect(colors).toEqual({ remOk: true, addOk: true });
}
