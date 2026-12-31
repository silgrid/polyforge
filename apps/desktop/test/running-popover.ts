// carries: packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/session-running-detail.css, packages/ui/src/kit/SessionIcon.tsx
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

export const runningButton = (page: Page) => page.locator('.session-meta .session-background');
export const runningCount = (page: Page) => page.locator('.session-meta .session-background');

export async function runningList(page: Page): Promise<Locator> {
  const toggle = runningButton(page);
  await expect(runningCount(page)).toBeVisible();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  const list = page.getByRole('list', { name: '运行中的子 agent 和任务' });
  await expect(list).toBeVisible();
  return list;
}
export const star = (place: Locator) => place.locator('.session-icon path[d^="M12 2l2.5 7.5"]');
