// carries: client/src/renderer/migration/*, client/src/shared/migration-copy.ts, workstation/service/migrations.ts
// The 「数据迁移」 page in a browser against a real host (host.mjs: the station from source, Pi on the model stand-in,
// this machine's sshd as the machine the host runs on, without docker), opened from the workspace's 「⋯ → 导入」: 迁到
// (this host and that workspace, shown, not chosen) and the three steps on the main path (no export step since
// polyforge#319) — ① 「本主机所在的机器」 with its host key confirmed and the one-line command typed on the machine, a host
// without the kit saying so, its own directory and the package found there, ② the transfer over SSH checked against the
// .sha256, ③ 导入 and 「打开对话」 on the import conversation the stand-in answered.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { MIGRATION_COPY as copy } from '../../../../../client/src/shared/migration-copy.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const panel = (page: Page) => page.getByRole('main', { name: '数据迁移' });
const step = (page: Page, name: string) => panel(page).getByRole('region', { name });
const keys = () => {
  const file = join(userInfo().homedir, '.ssh', 'authorized_keys');
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};

test('a browser on a real host walks the four steps: this machine over SSH with the one-line command, the transfer, 导入 and its conversation', async ({ page }) => {
  const pkg = JSON.parse(process.env.PF_MIGX_PACKAGE ?? '{}') as { name: string; digest: string; path: string };
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill(process.env.PF_MIGX_PASSWORD ?? '');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  // The page's one entry (dev.30 MIGXBTN): the workspace's 「⋯ → 导入」.
  const menu = 'w1 工作空间菜单';
  await rail(page).locator('.shell-directory-head').filter({ has: page.locator(`summary[aria-label="${menu}"]`) }).hover();
  await rail(page).locator(`summary[aria-label="${menu}"]`).click();
  await rail(page).getByRole('menu', { name: menu }).getByRole('menuitem', { name: '导入', exact: true }).click();
  await expect(panel(page).getByRole('heading', { name: copy.title, level: 1 })).toBeVisible();

  // 迁到: shown, not chosen — this host and the entry's workspace, with the free space the host measured.
  const target = step(page, copy.steps.target);
  await expect(target).toContainText(copy.target.chosen(copy.target.current, 'w1'));
  await expect(target).toContainText(/可用空间 \d/);
  await expect(target.getByRole('combobox')).toHaveCount(0);

  // No export step of its own; a host run from source carries no export kit, and ① says so.
  await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText([copy.steps.target, copy.steps.source, copy.steps.transfer, copy.steps.import]);
  await expect(step(page, copy.steps.source).getByRole('alert')).toHaveText(copy.kit.missing);

  // ① The machine this host runs on: its host key confirmed, the one-line command typed there, then 「已执行，继续」.
  const source = step(page, copy.steps.source);
  await source.getByLabel(copy.source.label).selectOption({ label: copy.source.thisMachine });
  await expect(source.getByLabel(copy.source.address)).toHaveValue('127.0.0.1');
  await source.getByRole('button', { name: copy.source.connect, exact: true }).click();
  await expect(source).toContainText(/第一次连接 127\.0\.0\.1，它的指纹是 SHA256:/);
  await source.getByRole('checkbox').check();
  await source.getByRole('radio', { name: copy.source.oneLiner }).check();
  const oneLiner = (await source.locator('.migration-oneliner code').textContent()) ?? '';
  expect(oneLiner).toContain('restrict,expiry-time=');
  const typed = spawnSync('sh', ['-c', oneLiner], { env: { HOME: userInfo().homedir, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  expect(typed.status, typed.stderr).toBe(0);
  expect(keys()).toMatch(/pf-migx:[0-9a-f]{16}:/);
  await source.getByRole('button', { name: copy.source.executed, exact: true }).click();
  await expect(source).toContainText(copy.source.signedIn('root@127.0.0.1'));
  // No docker on this machine: its own directory, where the package search finds the export.
  const containers = source.getByRole('group', { name: copy.source.container });
  await expect(containers.getByRole('alert')).toHaveText(copy.source.dockerAbsent);
  await expect(containers.getByRole('radio', { name: copy.source.machineDir })).toBeChecked();
  // The package is a test run's (package.mjs marks it): listed apart, none chosen; shown, then picked.
  const packages = source.getByRole('group', { name: copy.source.packages });
  await expect(packages).toContainText(copy.source.testsHidden(1), { timeout: 30_000 });
  await expect(packages.getByRole('radio')).toHaveCount(0);
  await packages.getByRole('button', { name: copy.source.showTests, exact: true }).click();
  const choice = source.getByRole('radio', { name: new RegExp(pkg.name.replaceAll('.', '\\.')) });
  await expect(choice).not.toBeChecked();
  await expect(packages).toContainText(`demo · ${copy.source.environments['v0.2-workstation']}`);
  await choice.check();
  await source.getByRole('button', { name: copy.source.start, exact: true }).click();

  // ② Same machine, but this host is no container: the network transfer, then the sha256 check.
  const transfer = step(page, copy.steps.transfer);
  await expect(transfer).toContainText(copy.transfer.fallback('目标主机不在 Docker 容器里'));
  await expect(transfer).toContainText(copy.transfer.done, { timeout: 60_000 });
  await expect(transfer).toContainText('100%');
  await expect.poll(keys, { message: 'the temporary key is gone from the machine' }).not.toMatch(/pf-migx:/);

  // ③ 导入: the host opens the import conversation; 「打开对话」 shows it, answered by the harness.
  const imported = step(page, copy.steps.import);
  await imported.getByRole('button', { name: copy.import.run, exact: true }).click();
  const title = `导入 v0.2 数据 · ${pkg.digest.slice(0, 8)}`;
  await expect(imported).toContainText(title);
  expect(await panel(page).textContent()).not.toMatch(/工作站|客户端|宿主机|Cell/);
  await imported.getByRole('button', { name: copy.import.open, exact: true }).click();
  // The conversation opens in a tab beside the page's, which stays.
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByRole('tab', { name: `${copy.title} · w1`, exact: true })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: new RegExp(title) })).toBeVisible();
  await expect(page.locator('.session-view').getByText(/用 import-v02 skill 导入/).first()).toBeVisible();
  await expect(page.locator('.session-view').getByText(/^答/).first()).toBeVisible({ timeout: 60_000 });
});
