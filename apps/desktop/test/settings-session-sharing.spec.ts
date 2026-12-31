// carries: apps/desktop/src/renderer/settings/SettingsWorkstations.tsx, packages/ui/src/settings/read/workstation-settings-client.ts, packages/ui/src/kit/settings/types.ts, apps/desktop/src/shared/workstation-copy.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { goToSettings, settingsDialog } from './settings-nav.ts';
import { shot } from './run-world.ts';

async function host(page: Page, publicSessions: boolean) {
  const answer = { refuse: false };
  const saved: unknown[] = [];
  await page.route('**/api/settings/config', route => {
    saved.push(route.request().postDataJSON());
    return route.fulfill(answer.refuse ? { status: 503, json: { error: '无法保存「会话公开给队友」。' } } : { json: { kind: 'session-sharing' } });
  });
  expect((await page.request.post('/__fixture/reset', { data: { settings: { cells: [], publicSessions } } })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
  const sharing = settingsDialog(page).getByRole('switch', { name: '会话公开给队友', exact: true });
  await expect(sharing).toBeVisible();
  return { answer, saved, sharing };
}

test.use({ viewport: { width: 1280, height: 900 } });

test('此主机 › 概况 sets whether sessions are public to teammates, under the address', async ({ page }) => {
  const { answer, saved, sharing } = await host(page, true);
  await expect(sharing).toBeChecked();
  await expect(settingsDialog(page).getByRole('button', { name: /^说明：新会话和启动智能体都按这个来，单个可以在菜单里改。公开后，没起名的会话，队友会看到第一条消息的开头。工作空间没绑共享 AIHub 的项目时，公开了队友也看不到。$/ })).toBeVisible();
  const top = async (label: string) => (await settingsDialog(page).locator('.pf-set-row-label').filter({ hasText: label }).first().boundingBox())!.y;
  expect(await top('会话公开给队友')).toBeGreaterThan(await top('地址'));
  await shot(page, 'host-overview');

  await sharing.click();
  await expect(sharing).not.toBeChecked();
  await sharing.click();
  await expect(sharing).toBeChecked();
  expect(saved).toEqual([{ kind: 'session-sharing', public: false }, { kind: 'session-sharing', public: true }]);

  answer.refuse = true;
  await sharing.click();
  await expect(settingsDialog(page).getByRole('alert')).toHaveText('无法保存「会话公开给队友」。');
  await expect(sharing).toBeChecked();
});

test('a host that keeps its sessions private shows the switch off', async ({ page }) => {
  const { sharing } = await host(page, false);
  await expect(sharing).not.toBeChecked();
  await expect(sharing).toBeEnabled();
});
