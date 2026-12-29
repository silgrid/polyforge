import type { Locator } from '@playwright/test';

export async function plainSession(entry: Locator) {
  await entry.click();
  await entry.page().getByRole('menuitem', { name: /^普通会话/ }).click();
}
