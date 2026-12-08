// carries: apps/client/src/renderer/SessionRunningList.tsx, apps/client/src/renderer/session-running-detail.css
// The session's state above the composer is a button: its popover lists the running sub-agents and tasks, and its text
// counts them, 「运行中 · 3」.
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

export const runningButton = (page: Page) => page.locator('.session-meta').getByRole('button').and(page.locator('.session-state'));
/** The count after the state word: none while nothing runs. */
export const runningCount = (page: Page) => page.locator('.session-meta .session-state-count');

/** The list, its popover opened first when it is not open. */
export async function runningList(page: Page): Promise<Locator> {
  const toggle = runningButton(page);
  await expect(runningCount(page)).toBeVisible();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  const list = page.getByRole('list', { name: '运行中的子 Agent 和任务' });
  await expect(list).toBeVisible();
  return list;
}
