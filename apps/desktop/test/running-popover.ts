// carries: packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/session-running-detail.css
// Beside the session's state above the composer, a 「后台 N」 button shows while sub-agents or tasks run; its popover
// lists them.
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

export const runningButton = (page: Page) => page.locator('.session-meta .session-background');
/** The 后台 button, which counts the running work: none while nothing runs. */
export const runningCount = (page: Page) => page.locator('.session-meta .session-background');

/** The list, its popover opened first when it is not open. */
export async function runningList(page: Page): Promise<Locator> {
  const toggle = runningButton(page);
  await expect(runningCount(page)).toBeVisible();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  const list = page.getByRole('list', { name: '运行中的子 Agent 和任务' });
  await expect(list).toBeVisible();
  return list;
}
