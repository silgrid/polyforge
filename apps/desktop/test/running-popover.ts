// carries: packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/session-running-detail.css
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

export const runningButton = (page: Page) => page.locator('.session-meta .session-background');
/** None while nothing runs. */
export const runningCount = (page: Page) => page.locator('.session-meta .session-background');

/** Opens the popover when it is not open. */
export async function runningList(page: Page): Promise<Locator> {
  const toggle = runningButton(page);
  await expect(runningCount(page)).toBeVisible();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  const list = page.getByRole('list', { name: '运行中的子 Agent 和任务' });
  await expect(list).toBeVisible();
  return list;
}
