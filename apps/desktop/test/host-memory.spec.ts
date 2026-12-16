// carries: packages/ui/src/host/HostMemoryNotice.tsx, apps/desktop/src/renderer/App.tsx, packages/ui/src/kit/browser/page-stream.ts, packages/ui/src/kit/workstation-copy.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';

// The host broadcasts `{type:'host-memory', oomKills, limitMiB}` on every open page stream after an OOM kill in its
// cgroup (packages/memory/src/host-memory.ts); the page shows one toast per count.

const text = WORKSTATION_COPY.resources.oom;

async function signIn(page: Page) {
  await page.goto('/');
  const login = page.getByRole('button', { name: '设置主机', exact: true });
  await expect.poll(() => login.evaluate(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })).toBe(true);
  await login.click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

test('a host-memory frame on the page stream shows one toast per OOM kill count', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await signIn(page);
  // Every toast the page opens, in order, however short it stays.
  await page.evaluate(() => {
    const shown: string[] = [];
    (window as unknown as { __toasts: string[] }).__toasts = shown;
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node instanceof HTMLElement && node.matches('.desktop-toast')) shown.push(node.textContent ?? '');
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
  const toasts = () => page.evaluate(() => (window as unknown as { __toasts: string[] }).__toasts);

  // A terminal opens the page's stream; its echo shows when the frames sent before it have been read.
  await page.getByRole('button', { name: '终端', exact: true }).click();
  const shell = page.getByRole('complementary', { name: '终端', exact: true });
  await expect(shell.getByRole('status')).toHaveText('已连接');
  const echo = async (word: string) => {
    await shell.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type(word);
    await expect(shell.locator('.xterm-rows')).toContainText(word);
  };
  const broadcast = async (frame: Record<string, unknown>) => {
    const reply = await request.post('/__fixture/broadcast', { data: frame });
    expect(await reply.json()).toEqual({ ok: true, streams: 1 });
  };

  await broadcast({ type: 'host-memory', oomKills: 3, limitMiB: 8192 });
  const notice = page.locator('.desktop-toast');
  await expect(notice).toHaveText(text);
  await expect(notice).toHaveAttribute('role', 'alert');
  expect(await toasts()).toEqual([text]);

  // The same count again (the same kill) and a frame the page does not know show nothing.
  await broadcast({ type: 'host-memory', oomKills: 3, limitMiB: 8192 });
  await broadcast({ type: 'host-later', value: 1 });
  await echo('first-sync');
  expect(await toasts()).toEqual([text]);

  // A later kill is a new toast; the terminal on the same stream keeps running.
  await broadcast({ type: 'host-memory', oomKills: 4, limitMiB: null });
  await expect.poll(toasts).toEqual([text, text]);
  await echo('second-sync');
  await expect(shell.getByRole('status')).toHaveText('已连接');
  expect(errors).toEqual([]);
});
