// carries: apps/client/src/renderer/migration/*, apps/client/src/shared/migration-copy.ts, apps/client/src/renderer/App.tsx, apps/client/src/renderer/client-state.ts, apps/client/src/renderer/pane-layout.ts, apps/client/src/renderer/SessionPanes.tsx
// The 「数据迁移」 page in a browser (no Mac bridge), against the fixture host's /api/migrations stub (test/fixture.mjs
// createMigrations; design lanes/D29/MIGX-DESIGN/design.md appendix A.1): opened only from a workspace (its 「⋯ → 导入」,
// or 添加工作空间's 「从旧环境导入数据」), never from the sidebar; the steps end to end (no separate export step since
// polyforge#319: the export tool goes in from ① 数据从哪里来, the download only a fallback), every error sentence of §8,
// the transfer's states and its cancel, the export tool into a container or the machine itself with the words per source,
// a workspace whose directory is gone, and a reload picking the transfer up again. The page is a tab of the panes (one per
// workspace): a session and back keeps what it chose, 「⋯ → 导入」 again only brings it forward, the import conversation
// opens beside it, a reload keeps it; the package list tells packages apart. Desktop 1280 and 1440; a phone has no
// way in (no workspace management, polyforge#318; mobile-scope.spec.ts). Screenshots go to PF_MIGX_SHOTS when it is set
// (lanes/D29/MIGX-UI/shots).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { MIGRATION_COPY as copy } from '../src/shared/migration-copy.ts';

const shots = process.env.PF_MIGX_SHOTS;
// The service's own sentences for a refused login (workstation/service/migrations.ts `copy`).
const notInstalled = '那台机器还没有装上临时钥匙。请在那台机器上执行那一行命令，再点继续。';
const keyRejected = '那台机器拒绝了临时钥匙（可能已过期或被删除），请重新登录。';
const packagePath = '/workspace/pf-v02-export-20261204T010203Z-1a2b3c4d.tar.gz';
const packageName = 'pf-v02-export-20261204T010203Z-1a2b3c4d.tar.gz';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const panel = (page: Page) => page.getByRole('main', { name: '数据迁移' });
const step = (page: Page, name: string) => panel(page).getByRole('region', { name });
const targetStep = (page: Page) => step(page, copy.steps.target);
const sourceStep = (page: Page) => step(page, copy.steps.source);
const transferStep = (page: Page) => step(page, copy.steps.transfer);
const importStep = (page: Page) => step(page, copy.steps.import);

type Request = { host: string; method: string; path: string; body: unknown };
async function requests(page: Page): Promise<Request[]> {
  return (await (await page.request.get('/__fixture/migrations')).json()).requests;
}
const control = (page: Page, data: Record<string, unknown>) => page.request.post('/__fixture/migrations', { data });
/** The page as shown never says 工作站, 客户端, 宿主机 or Cell (design §8; the release's bundle check refuses a page that does). */
const plainWords = async (page: Page) => expect(await panel(page).textContent()).not.toMatch(/工作站|客户端|宿主机|Cell/);

async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
}

async function start(page: Page, migrations: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: {
    migrations, workspaces: { hostRoot: '/srv/polyforge/workspace', list: [{ path: '/fixture/work', name: 'work', bindings: [] },
      { path: '/fixture/alpha', name: 'alpha', bindings: [] }] }, ...extra,
  } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

/** 「⋯ → 导入」 of `workspace`: the page's one entry from the sidebar. */
async function openPanel(page: Page, workspace = 'work') {
  const menu = `${workspace} 工作空间菜单`;
  await rail(page).locator('.shell-directory-head').filter({ has: page.locator(`summary[aria-label="${menu}"]`) }).hover();
  await rail(page).locator(`summary[aria-label="${menu}"]`).click();
  await rail(page).getByRole('menu', { name: menu }).getByRole('menuitem', { name: '导入', exact: true }).click();
  await expect(panel(page).getByRole('heading', { name: copy.title, level: 1 })).toBeVisible();
}

/** ③ with 「本主机所在的机器」 (127.0.0.1, root), its host key confirmed and the password typed. */
async function signInSource(page: Page, password = 'old-secret') {
  await sourceStep(page).getByLabel(copy.source.label).selectOption({ label: copy.source.thisMachine });
  await expect(sourceStep(page).getByLabel(copy.source.address)).toHaveValue('127.0.0.1');
  await sourceStep(page).getByRole('button', { name: copy.source.connect, exact: true }).click();
  await sourceStep(page).getByRole('checkbox').check();
  await sourceStep(page).getByLabel(copy.source.passwordField, { exact: true }).fill(password);
  await sourceStep(page).getByRole('button', { name: copy.source.signIn, exact: true }).click();
}

async function startTransfer(page: Page) {
  await signInSource(page);
  // Nothing is chosen for the owner.
  const choice = sourceStep(page).getByRole('radio', { name: new RegExp(packageName) });
  await expect(choice).not.toBeChecked();
  await choice.check();
  await sourceStep(page).getByRole('button', { name: copy.source.start, exact: true }).click();
}

const tabs = (page: Page) => page.locator('.conversation-pane').getByRole('tab');
const migrationTab = (page: Page, workspace = 'work') => page.getByRole('tab', { name: `${copy.title} · ${workspace}`, exact: true });

test.describe('desktop 1440', () => {
  // The package list's export times are read in UTC.
  test.use({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' });

  test('a browser walks the steps: into the entry\'s workspace, the kit, a password login with the host key, the package, a same-machine copy, the import and its conversation', async ({ page }) => {
    await start(page);
    // No sidebar entry: the page opens from the workspace's 「⋯ → 导入」.
    await expect(rail(page).getByRole('button', { name: copy.title, exact: true })).toHaveCount(0);
    await openPanel(page);
    await expect(page.getByRole('heading', { level: 1, name: copy.title, exact: true })).toBeVisible();
    // 迁到: shown, not chosen — this host and the entry's workspace, with its free space from the host.
    await expect(targetStep(page)).toContainText(copy.target.chosen(copy.target.current, 'work'));
    await expect(targetStep(page)).toContainText(copy.target.free('812 GB'));
    await expect(targetStep(page).getByRole('combobox')).toHaveCount(0);
    await shoot(page, 'web-1440-01-open');
    // No step of its own for the export (polyforge#319): 迁到, then ① 数据从哪里来, ② 传输, ③ 导入.
    await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText([copy.steps.target, copy.steps.source, copy.steps.transfer, copy.steps.import]);
    await expect(panel(page)).not.toContainText('在旧环境导出');
    await expect(panel(page).getByRole('button', { name: '下载导出工具', exact: true })).toHaveCount(0);

    // ① 「本主机所在的机器」: a first connection shows the host key; a wrong password says so; the right one lists the containers.
    await expect(sourceStep(page).getByLabel(copy.source.label).locator('option:not([disabled])'))
      .toHaveText([copy.source.thisMachine, copy.source.other]);
    await signInSource(page, 'wrong');
    await expect(sourceStep(page)).toContainText(copy.source.firstConnect('127.0.0.1', 'SHA256:ZmFrZS1ob3N0LWtleS1mb3ItdGhlLWZpeHR1cmU'));
    await expect(sourceStep(page).getByRole('alert')).toHaveText(copy.source.passwordWrong);
    await expect(sourceStep(page).getByLabel(copy.source.passwordField, { exact: true })).toHaveValue('');
    await shoot(page, 'web-1440-02-login');
    await sourceStep(page).getByLabel(copy.source.passwordField, { exact: true }).fill('old-secret');
    await sourceStep(page).getByRole('button', { name: copy.source.signIn, exact: true }).click();
    await expect(sourceStep(page)).toContainText(copy.source.signedIn('root@127.0.0.1'));
    const containers = sourceStep(page).getByRole('group', { name: copy.source.container });
    await expect(containers.getByRole('radio')).toHaveCount(4);
    await expect(containers.getByRole('radio', { name: copy.source.containerOption('workstation-1', true, true) })).toBeChecked();
    await expect(containers.getByRole('radio', { name: copy.source.containerOption('postgres', true, false) })).not.toBeChecked();
    await expect(containers.getByRole('radio', { name: copy.source.containerOption('workstation-old', false, true) })).toBeVisible();
    await expect(containers.getByRole('radio', { name: copy.source.machineDir })).toBeVisible();
    const choice = sourceStep(page).getByRole('radio', { name: new RegExp(packageName) });
    await expect(choice).not.toBeChecked();
    await expect(sourceStep(page).getByRole('button', { name: copy.source.start, exact: true })).toBeDisabled();
    await choice.check();
    await expect(sourceStep(page).getByRole('group', { name: copy.source.packages })).toContainText('1.2 GB');
    await shoot(page, 'web-1440-03-package');
    await sourceStep(page).getByRole('button', { name: copy.source.start, exact: true }).click();

    // ② A same-machine copy: the line says so, the bar moves at each read, then the sha256 check.
    await expect(transferStep(page)).toContainText(copy.transfer.sameHost);
    await expect(transferStep(page).getByRole('progressbar', { name: copy.transfer.progress })).toBeVisible();
    await expect(transferStep(page)).toContainText('/ 1.2 GB');
    await expect(transferStep(page)).toContainText(/33%|67%/);
    await shoot(page, 'web-1440-04-transfer');
    await expect(transferStep(page)).toContainText(copy.transfer.done, { timeout: 15_000 });
    await expect(transferStep(page)).toContainText('100%');
    await expect(transferStep(page).getByRole('button', { name: copy.transfer.cancel })).toHaveCount(0);

    // ③ 导入: the host opens the import conversation; 「打开对话」 shows it on the conversation page.
    await importStep(page).getByRole('button', { name: copy.import.run, exact: true }).click();
    const title = '导入 v0.2 数据 · 1a2b3c4d';
    await expect(importStep(page)).toContainText(copy.import.opened('fixture-host', title));
    await shoot(page, 'web-1440-05-imported');
    await plainWords(page);
    await importStep(page).getByRole('button', { name: copy.import.open, exact: true }).click();
    // The conversation opens in a new tab right after the page's, which stays behind it.
    await expect(panel(page)).toHaveCount(0);
    await expect(tabs(page)).toHaveText([`${copy.title} · work`, title]);
    await expect(rail(page).getByRole('button', { name: new RegExp(title) })).toBeVisible();
    await expect(page.locator('.session-view').getByText('用 import-v02 skill 导入 /fixture/work/v02-import')).toBeVisible();

    // The host got exactly what the page chose, and the password only in its login.
    const sent = (await requests(page)).filter(row => row.method === 'POST');
    expect(sent.map(row => [row.path.replace(/[0-9a-f]{16}/, '<id>'), row.body])).toEqual([
      ['/api/migrations', { workspace: '/fixture/work', source: { kind: 'ssh', host: '127.0.0.1', port: 22, user: 'root', label: 'root@127.0.0.1' } }],
      ['/api/migrations/<id>/login', { method: 'password', password: 'wrong', confirmHostKey: true }],
      ['/api/migrations/<id>/login', { method: 'password', password: 'old-secret', confirmHostKey: true }],
      ['/api/migrations/<id>/start', { container: 'c0ffee0000000001', path: packagePath }],
      ['/api/migrations/<id>/import', null],
    ]);
    expect((await requests(page)).every(row => row.host === 'self')).toBe(true);
  });

  test('「⋯ → 导入」 opens the page on this host and that workspace instead of a dialog', async ({ page }) => {
    await start(page, { hosts: { self: { name: 'fixture-host', workspaces: [{ path: '/fixture/work', name: 'work', free: 1e12 },
      { path: '/fixture/alpha', name: 'alpha', free: 2e11 }] } } });
    await openPanel(page, 'alpha');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(targetStep(page)).toContainText(copy.target.chosen(copy.target.current, 'alpha'));
    await expect(targetStep(page)).toContainText(copy.target.free('186 GB'));
    // 「⋯ → 导入」 of another workspace changes it.
    await openPanel(page, 'work');
    await expect(targetStep(page)).toContainText(copy.target.chosen(copy.target.current, 'work'));
    await expect(targetStep(page)).not.toContainText('alpha');
    // One tab per workspace.
    await expect(tabs(page)).toHaveText([`${copy.title} · alpha`, `${copy.title} · work`]);
  });

  test('the page is a tab: a session and back keeps the source, container and package; 「⋯ → 导入」 again only brings it forward; 「重新开始」 starts over', async ({ page }) => {
    await start(page);
    await openPanel(page);
    await signInSource(page);
    const containers = sourceStep(page).getByRole('group', { name: copy.source.container });
    await containers.getByRole('radio', { name: copy.source.machineDir }).check();
    await containers.getByRole('radio', { name: copy.source.containerOption('workstation-1', true, true) }).check();
    const choice = sourceStep(page).getByRole('radio', { name: new RegExp(packageName) });
    await choice.check();
    // A session in the same pane, then the page's tab again: nothing was lost, nothing asked again.
    await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(page.locator('.session-view')).toBeVisible();
    await migrationTab(page).click();
    await expect(sourceStep(page)).toContainText(copy.source.signedIn('root@127.0.0.1'));
    await expect(containers.getByRole('radio', { name: copy.source.containerOption('workstation-1', true, true) })).toBeChecked();
    await expect(choice).toBeChecked();
    // 「⋯ → 导入」 of the same workspace from a session: the tab comes forward as it was.
    await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
    await openPanel(page);
    await expect(choice).toBeChecked();
    await expect(page.getByRole('tab', { name: new RegExp(`^${copy.title}`) })).toHaveCount(1);
    expect((await requests(page)).filter(row => row.method === 'POST' && row.path === '/api/migrations')).toHaveLength(1);
    // A transfer under way survives the switch too, its progress read again when the tab shows.
    await control(page, { advance: 0 });
    await sourceStep(page).getByRole('button', { name: copy.source.start, exact: true }).click();
    await expect(transferStep(page)).toContainText('0%');
    await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
    await control(page, { advance: 600_000_000 });
    await migrationTab(page).click();
    await expect(transferStep(page)).toContainText(/4[56]%/);
    // 「重新开始」, the page's own: the job leaves the page (it stays in the history), the source is to choose again.
    await panel(page).getByRole('button', { name: copy.restart, exact: true }).click();
    await expect(transferStep(page)).toContainText(copy.transfer.idle);
    await expect(sourceStep(page).getByLabel(copy.source.label)).toHaveValue('');
    await expect(panel(page).getByRole('button', { name: copy.restart, exact: true })).toHaveCount(0);
    // Choosing a source is enough to offer it.
    await sourceStep(page).getByLabel(copy.source.label).selectOption({ label: copy.source.thisMachine });
    await expect(panel(page).getByRole('button', { name: copy.restart, exact: true })).toBeVisible();
  });

  test('split, the page and its import conversation show side by side; closing the page\'s tab closes the page', async ({ page }) => {
    test.setTimeout(60_000);
    await start(page, { advance: 2_000_000_000 });
    await openPanel(page);
    await startTransfer(page);
    await expect(importStep(page).getByRole('button', { name: copy.import.run, exact: true })).toBeVisible({ timeout: 10_000 });
    const left = page.locator('.conversation-pane').first();
    await left.locator('summary[aria-label="窗格布局"]').click();
    await left.getByRole('button', { name: '左右分屏', exact: true }).click();
    await expect(page.locator('.conversation-pane')).toHaveCount(2);
    await importStep(page).getByRole('button', { name: copy.import.run, exact: true }).click();
    await importStep(page).getByRole('button', { name: copy.import.open, exact: true }).click();
    const right = page.locator('.conversation-pane').nth(1);
    await expect(right.getByRole('tab', { name: '导入 v0.2 数据 · 1a2b3c4d' })).toBeVisible();
    await expect(right.locator('.session-view').getByText('用 import-v02 skill 导入 /fixture/work/v02-import')).toBeVisible();
    // Both in view: the page in the left pane, the conversation in the right one.
    await expect(left.getByRole('main', { name: copy.title })).toBeVisible();
    await expect(left.getByRole('tab')).toHaveText([`${copy.title} · work`]);
    await shoot(page, 'web-1440-08-split');
    await left.getByRole('button', { name: `关闭 ${copy.title} · work`, exact: true }).click();
    await expect(panel(page)).toHaveCount(0);
  });

  test('the package list: one row per sha256 with every place, where each was exported, the imported one marked, test packages folded, none chosen', async ({ page }) => {
    const real = { createdAt: '2026-12-06T07:22:00Z', environment: 'v0.2-workstation', workspace: '/workspace/demo-ws' };
    const sha = (c: string) => c.repeat(64);
    await start(page, { hosts: { self: { name: 'fixture-host', imported: [sha('a')] } }, source: { packages: {
      c0ffee0000000001: [
        { path: '/root/a/pf-v02-export-1.tar.gz', size: 10_485_760, mtime: Date.parse('2026-12-06T07:30:00Z'), sha256: sha('a'), manifest: real },
        { path: '/root/w/migrate-e2e/local/pf-v02-export-2.tar.gz', size: 2_048, mtime: Date.parse('2026-12-07T01:00:00Z'), sha256: sha('b'),
          manifest: { ...real, workspace: '/workspace', test: 'migrate-e2e' } },
        { path: '/home/u/copy/pf-v02-export-1.tar.gz', size: 10_485_760, mtime: Date.parse('2026-12-06T08:00:00Z'), sha256: sha('a'), manifest: real },
        { path: '/root/migx/pf-v02-export-3.tar.gz', size: 4_096, mtime: Date.parse('2026-12-05T00:00:00Z'), sha256: sha('c'),
          manifest: { createdAt: '2026-12-05T00:00:00Z', environment: 'v0.2-workstation', workspace: '/workspace/demo', test: 'migx' } },
        { path: '/srv/new/pf-v02-export-4.tar.gz', size: 20_971_520, mtime: Date.parse('2026-12-07T02:00:00Z'), sha256: sha('d'),
          manifest: { createdAt: '2026-12-07T02:00:00Z', environment: 'v0.3-host', workspace: '/workspace/team' } },
      ], c0ffee0000000002: [], machine: [] } } });
    await openPanel(page);
    await signInSource(page);
    const list = sourceStep(page).getByRole('group', { name: copy.source.packages });
    const radios = list.getByRole('radio');
    await expect(radios).toHaveCount(2);
    for (const radio of await radios.all()) await expect(radio).not.toBeChecked();
    const rows = list.locator('label');
    await expect(rows.nth(0)).toContainText(`team · ${copy.source.environments['v0.3-host']} · ${copy.source.exportedAt('12-07 02:00')}`);
    await expect(rows.nth(1)).toContainText(`demo-ws · ${copy.source.environments['v0.2-workstation']} · ${copy.source.exportedAt('12-06 07:22')}`);
    await expect(rows.nth(1)).toContainText(copy.source.importedMark);
    await expect(rows.nth(1)).toContainText(copy.source.places(2));
    await expect(rows.nth(1)).toHaveAttribute('title', '/root/a/pf-v02-export-1.tar.gz\n/home/u/copy/pf-v02-export-1.tar.gz');
    await expect(rows.nth(0)).not.toContainText(copy.source.importedMark);
    await expect(list).toContainText(copy.source.testsHidden(2));
    await expect(sourceStep(page).getByRole('button', { name: copy.source.start, exact: true })).toBeDisabled();
    await shoot(page, 'web-1440-09-packages');
    // The test packages on demand, marked so.
    await list.getByRole('button', { name: copy.source.showTests, exact: true }).click();
    await expect(radios).toHaveCount(4);
    await expect(rows.nth(2)).toContainText(copy.source.testMark);
    await list.getByRole('button', { name: copy.source.hideTests, exact: true }).click();
    await expect(radios).toHaveCount(2);
    // The owner's pick goes, by its first place.
    await rows.nth(1).getByRole('radio').check();
    await sourceStep(page).getByRole('button', { name: copy.source.start, exact: true }).click();
    const started = (await requests(page)).find(row => row.path.endsWith('/start'));
    expect(started?.body).toEqual({ container: 'c0ffee0000000001', path: '/root/a/pf-v02-export-1.tar.gz' });
    await plainWords(page);
  });

  test('添加工作空间 with 「从旧环境导入数据」: the new workspace\'s page opens with it chosen; without the box the dialog shows its result', async ({ page }) => {
    test.setTimeout(60_000);
    await start(page);
    await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
    const add = page.getByRole('dialog', { name: '添加工作空间' });
    await add.getByRole('textbox', { name: '名称', exact: true }).fill('oldbox');
    await add.getByRole('checkbox', { name: /从旧环境导入数据/ }).check();
    await add.getByRole('button', { name: '添加', exact: true }).click();
    await expect(add).toHaveCount(0);
    await expect(panel(page)).toBeVisible();
    await expect(targetStep(page)).toContainText(copy.target.chosen(copy.target.current, 'oldbox'));
    await expect(page.getByText('已添加工作空间 oldbox')).toBeVisible();
    await plainWords(page);
    // Without the box: the dialog's own result, no page.
    await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
    await add.getByRole('textbox', { name: '名称', exact: true }).fill('plain');
    await add.getByRole('button', { name: '添加', exact: true }).click();
    await expect(add.getByRole('status')).toContainText('已添加工作空间 plain');
    await expect(targetStep(page)).toContainText(copy.target.chosen(copy.target.current, 'oldbox'));
  });

  test('the export tool goes in from ①, worded per source: a container (a session in the workspace to export), the machine itself (its workspace\'s directory, the daemon), a v0.3 host (「⋯ → 导出」, nothing to install); the 3 days', async ({ page }) => {
    test.setTimeout(60_000);
    await start(page, { source: { packages: { c0ffee0000000001: [], c0ffee0000000002: [], c0ffee0000000004: [], machine: [] },
      containers: [
        { id: 'c0ffee0000000001', name: 'workstation-1', image: 'ghcr.io/silgrid/polyforge-workstation:v0.2.4', state: 'running', candidate: true },
        { id: 'c0ffee0000000004', name: 'pf-station-1', image: 'polyforge-base:0.3.0-dev.31', state: 'running', candidate: false, host: true },
      ] } });
    await openPanel(page);
    await signInSource(page);
    const containers = sourceStep(page).getByRole('group', { name: copy.source.container });
    const kitRow = sourceStep(page).locator('.migration-kit-install');
    // A container of v0.2.4: into it, then a session in the workspace to export.
    await expect(containers.getByRole('radio', { name: copy.source.containerOption('workstation-1', true, true) })).toBeChecked();
    await expect(kitRow).toContainText(copy.kit.hint);
    await kitRow.getByRole('button', { name: copy.kit.install, exact: true }).click();
    await expect(kitRow.getByRole('status')).toHaveText(`${copy.kit.installed('workstation-1', '/root/.pi/agent/skills/export-v02、/root/.claude/skills/export-v02')}${copy.kit.nextContainer}${copy.kit.keep}`);
    // The machine itself (a bare-metal pf): into the login user's HOME, then a session in the workspace's directory with the daemon up.
    await containers.getByRole('radio', { name: copy.source.machineDir }).check();
    await expect(kitRow).toContainText(copy.kit.hintMachine('root'));
    await kitRow.getByRole('button', { name: copy.kit.installMachine, exact: true }).click();
    await expect(kitRow.getByRole('status')).toHaveText(`${copy.kit.installed('root@127.0.0.1', '/root/.pi/agent/skills/export-v02、/root/.claude/skills/export-v02')}${copy.kit.nextMachine}${copy.kit.keep}`);
    await shoot(page, 'web-1440-07-kit-machine');
    // Another v0.3 host's container: nothing to install, its 「⋯ → 导出」.
    await containers.getByRole('radio', { name: copy.source.containerOption('pf-station-1', true, false) }).check();
    await expect(kitRow).toHaveText(`${copy.kit.v03('pf-station-1')}${copy.kit.keep}`);
    await expect(kitRow.getByRole('button')).toHaveCount(0);
    const kitPosts = (await requests(page)).filter(row => row.method === 'POST' && row.path.endsWith('/kit'));
    expect(kitPosts.map(row => row.body)).toEqual([{ container: 'c0ffee0000000001' }, {}]);
    await plainWords(page);
  });

  test('「⋯ → 导出」 opens the export conversation in that workspace (kept from dev.28)', async ({ page }) => {
    await start(page);
    await rail(page).locator('.shell-directory-head').filter({ has: page.locator('summary[aria-label="work 工作空间菜单"]') }).hover();
    await rail(page).locator('summary[aria-label="work 工作空间菜单"]').click();
    await rail(page).getByRole('menu', { name: 'work 工作空间菜单' }).getByRole('menuitem', { name: '导出', exact: true }).click();
    await expect(rail(page).getByRole('button', { name: /导出 v0\.2 数据 · work/ })).toBeVisible();
    await expect(page.locator('.session-view').getByText('用 export-v02 skill 导出这个工作空间')).toBeVisible();
  });

  test('a reload finds the transfer still moving on the host and follows it; the history lists it and deletes ended ones only', async ({ page }) => {
    await start(page, { advance: 0 });
    await openPanel(page);
    await startTransfer(page);
    await expect(transferStep(page)).toContainText(copy.transfer.sameHost);
    await page.reload();
    // The tab came back with the panes, and its page picked the moving job up again by itself.
    await expect(panel(page)).toBeVisible();
    await expect(migrationTab(page)).toHaveAttribute('aria-selected', 'true');
    await expect(transferStep(page)).toContainText(copy.transfer.sameHost);
    await expect(transferStep(page)).toContainText('0%');
    await control(page, { advance: 600_000_000 });
    await expect(transferStep(page)).toContainText(/4[56]%/);
    await panel(page).getByRole('button', { name: copy.history.toggle, exact: true }).click();
    const history = panel(page).getByRole('region', { name: copy.history.heading });
    await expect(history.getByRole('listitem')).toHaveCount(1);
    await expect(history.getByRole('listitem')).toContainText(packageName);
    await expect(history.getByRole('listitem')).toContainText(copy.history.row('fixture-host', 'work'));
    await expect(history.getByRole('button', { name: copy.history.remove })).toHaveCount(0);
    await shoot(page, 'web-1440-06-history');
    await control(page, { advance: 0, patch: { status: 'canceled', keyRemoved: true } });
    await panel(page).getByRole('button', { name: copy.history.toggle, exact: true }).click();
    await panel(page).getByRole('button', { name: copy.history.toggle, exact: true }).click();
    await expect(history.getByRole('listitem')).toContainText(copy.status.canceled);
    await history.getByRole('button', { name: copy.history.remove, exact: true }).click();
    await expect(history.getByRole('listitem')).toHaveCount(0);
    await expect(history).toContainText(copy.history.empty);
  });
});

test.describe('desktop 1280', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('the error sentences of the kit, the space, the login, docker, the containers and the packages', async ({ page }) => {
    await start(page, {
      hosts: { self: { name: 'fixture-host', kit: null } },
      refuse: { create: { status: 507, code: 'no-space', error: 'No space.', needed: 2_576_980_378, free: 1_181_116_006 },
        login: { status: 502, code: 'unreachable', error: 'ssh: connect to host 10.0.0.9 port 2222: No route to host' } },
    });
    await openPanel(page);
    // A host without the kit says so before anything is clicked.
    await expect(sourceStep(page).getByRole('alert')).toHaveText(copy.kit.missing);

    await sourceStep(page).getByLabel(copy.source.label).selectOption({ label: copy.source.other });
    await sourceStep(page).getByLabel(copy.source.address).fill('10.0.0.9');
    await sourceStep(page).getByLabel(copy.source.port).fill('2222');
    await sourceStep(page).getByLabel(copy.source.user).fill('ops');
    await sourceStep(page).getByRole('button', { name: copy.source.connect, exact: true }).click();
    await expect(targetStep(page).getByRole('alert')).toHaveText(copy.target.noSpace('2.4 GB', '1.1 GB'));
    await expect(sourceStep(page).getByRole('alert')).toHaveText(copy.kit.missing);
    await sourceStep(page).getByRole('button', { name: copy.source.connect, exact: true }).click();
    await expect(sourceStep(page)).toContainText(copy.source.firstConnect('10.0.0.9', 'SHA256:ZmFrZS1ob3N0LWtleS1mb3ItdGhlLWZpeHR1cmU'));

    // Until the host key is confirmed neither login goes.
    await sourceStep(page).getByLabel(copy.source.passwordField, { exact: true }).fill('anything');
    await expect(sourceStep(page).getByRole('button', { name: copy.source.signIn, exact: true })).toBeDisabled();
    await sourceStep(page).getByRole('checkbox').check();
    await sourceStep(page).getByRole('button', { name: copy.source.signIn, exact: true }).click();
    await expect(sourceStep(page).getByRole('alert')).toHaveText(copy.source.unreachable('10.0.0.9', 2222));

    // The one-line command: the job's key line, then 「已执行，继续」.
    await sourceStep(page).getByRole('radio', { name: copy.source.oneLiner }).check();
    await expect(sourceStep(page).locator('.migration-oneliner code')).toContainText('restrict,expiry-time=');
    await expect(sourceStep(page).locator('.migration-oneliner code')).toContainText('pf-migx:');
    await shoot(page, 'web-1280-01-oneliner');
    await control(page, { refuse: { containers: { status: 403, code: 'docker-denied', error: 'permission denied' } } });
    await sourceStep(page).getByRole('button', { name: copy.source.executed, exact: true }).click();
    await expect(sourceStep(page)).toContainText(copy.source.signedIn('ops@10.0.0.9'));

    // No docker for this account: only the machine's own directory, which holds no package; a typed path that is none.
    const containers = sourceStep(page).getByRole('group', { name: copy.source.container });
    await expect(containers.getByRole('alert')).toHaveText(copy.source.dockerDenied);
    await expect(containers.getByRole('radio', { name: copy.source.machineDir })).toBeChecked();
    const packages = sourceStep(page).getByRole('group', { name: copy.source.packages });
    await expect(packages.getByRole('alert')).toHaveText(copy.source.notFound);
    await sourceStep(page).getByLabel(copy.source.path).fill('/root/notes.tar.gz');
    await sourceStep(page).getByRole('button', { name: copy.source.check, exact: true }).click();
    await expect(sourceStep(page).locator('.desktop-field-error')).toHaveText(copy.source.notPackage);
    await sourceStep(page).getByLabel(copy.source.path).fill('/root/pf-v02-export-20261201T000000Z-9f8e7d6c.tar.gz');
    await sourceStep(page).getByRole('button', { name: copy.source.check, exact: true }).click();
    await expect(packages.getByRole('radio', { name: /pf-v02-export-20261201T000000Z-9f8e7d6c\.tar\.gz/ })).toBeChecked();
    await expect(packages).toContainText('50 MB');
    await expect(sourceStep(page).getByRole('button', { name: copy.source.start, exact: true })).toBeEnabled();
    await shoot(page, 'web-1280-02-errors');
    await plainWords(page);
  });

  test('a stopped container lists nothing and takes a typed path; a container without a package says none was found', async ({ page }) => {
    await start(page);
    await openPanel(page);
    await signInSource(page);
    const containers = sourceStep(page).getByRole('group', { name: copy.source.container });
    await containers.getByRole('radio', { name: copy.source.containerOption('workstation-old', false, true) }).check();
    const packages = sourceStep(page).getByRole('group', { name: copy.source.packages });
    await expect(packages.getByRole('alert')).toHaveText(copy.source.containerStopped);
    await expect(sourceStep(page).getByLabel(copy.source.path)).toBeVisible();
    await containers.getByRole('radio', { name: copy.source.containerOption('postgres', true, false) }).check();
    await expect(packages.getByRole('alert')).toHaveText(copy.source.notFound);
    await expect(sourceStep(page).getByRole('button', { name: copy.source.start, exact: true })).toBeDisabled();
  });

  test('the export tool into a running container over the host\'s ssh, a failure gives its reason and the manual fallback, 「重新查找」 finds the export; a stopped container takes none', async ({ page }) => {
    test.setTimeout(60_000);
    await start(page, { source: { packages: { c0ffee0000000001: [], c0ffee0000000002: [], machine: [] } } });
    await openPanel(page);
    await signInSource(page);
    const containers = sourceStep(page).getByRole('group', { name: copy.source.container });
    await expect(containers.getByRole('radio', { name: copy.source.containerOption('workstation-1', true, true) })).toBeChecked();
    await expect(sourceStep(page).getByRole('group', { name: copy.source.packages }).getByRole('alert')).toHaveText(copy.source.notFound);
    const kitRow = sourceStep(page).locator('.migration-kit-install');
    const install = kitRow.getByRole('button', { name: copy.kit.install, exact: true });
    await expect(install).toBeEnabled();
    await expect(kitRow.getByRole('button', { name: copy.kit.manual })).toHaveCount(0);
    // A stopped container cannot take it: why, and the manual fallback.
    await containers.getByRole('radio', { name: copy.source.containerOption('workstation-old', false, true) }).check();
    await expect(install).toBeDisabled();
    await expect(kitRow).toContainText(copy.kit.stopped);
    await expect(kitRow.getByRole('button', { name: copy.kit.manual, exact: true })).toBeVisible();

    // The script fails in the container: the reason, the fallback, and the button again (the retry), which then installs.
    await containers.getByRole('radio', { name: copy.source.containerOption('workstation-1', true, true) }).check();
    await control(page, { refuse: { kit: { status: 502, code: 'install-failed', error: '装不进这个容器：容器的默认用户写不了自己的家目录（mkdir: Permission denied）' } } });
    await install.click();
    await expect(kitRow.getByRole('alert')).toHaveText('装不进这个容器：容器的默认用户写不了自己的家目录（mkdir: Permission denied）');
    // 「下载导出工具，手动装」: this host's kit, its sha256, the guide inside it.
    const [download] = await Promise.all([page.waitForEvent('download'), kitRow.getByRole('button', { name: copy.kit.manual, exact: true }).click()]);
    expect(download.suggestedFilename()).toBe('export-v02-kit.tar.gz');
    await expect(kitRow).toContainText(copy.kit.downloaded('export-v02-kit.tar.gz', '3e43dcb3'.repeat(8)));
    await shoot(page, 'web-1280-03-kit-fallback');
    await install.click();
    const installed = `${copy.kit.installed('workstation-1', '/root/.pi/agent/skills/export-v02、/root/.claude/skills/export-v02')}${copy.kit.nextContainer}${copy.kit.keep}`;
    await expect(kitRow.getByRole('status').first()).toHaveText(installed);
    await expect(kitRow.getByRole('alert')).toHaveCount(0);
    await shoot(page, 'web-1280-03-kit-installed');
    await plainWords(page);

    // The export ran in the old environment: 「重新查找」 finds its package, ready to go.
    await control(page, { source: { packages: { c0ffee0000000001: [{ path: packagePath, size: 1_288_490_188, mtime: Date.parse('2026-12-04T01:02:03Z'),
      sha256: '1a2b3c4d'.repeat(8) }], c0ffee0000000002: [], machine: [] } } });
    await sourceStep(page).getByRole('button', { name: copy.kit.research, exact: true }).click();
    await sourceStep(page).getByRole('radio', { name: new RegExp(packageName) }).check();
    await expect(sourceStep(page).getByRole('button', { name: copy.source.start, exact: true })).toBeEnabled();
    const kitPosts = (await requests(page)).filter(row => row.method === 'POST' && row.path.endsWith('/kit'));
    expect(kitPosts.map(row => [row.path.replace(/[0-9a-f]{16}/, '<id>'), row.body]))
      .toEqual([['/api/migrations/<id>/kit', { container: 'c0ffee0000000001' }], ['/api/migrations/<id>/kit', { container: 'c0ffee0000000001' }]]);
  });

  test('a host of dev.29 (no such route) says its version cannot, with the manual fallback', async ({ page }) => {
    test.setTimeout(60_000);
    await start(page, { hosts: { self: { name: 'fixture-host', kitRoute: false } } });
    await openPanel(page);
    await signInSource(page);
    const kitRow = sourceStep(page).locator('.migration-kit-install');
    await kitRow.getByRole('button', { name: copy.kit.install, exact: true }).click();
    await expect(kitRow.getByRole('alert')).toHaveText(copy.kit.unsupported(new URL(page.url()).host));
    await expect(kitRow.getByRole('button', { name: copy.kit.manual, exact: true })).toBeEnabled();
    await plainWords(page);
  });

  test('a host of dev.31 (a container only) says its version cannot put it into the machine itself, with the manual fallback', async ({ page }) => {
    test.setTimeout(60_000);
    await start(page, { hosts: { self: { name: 'fixture-host', kitRoute: 'container' } } });
    await openPanel(page);
    await signInSource(page);
    const kitRow = sourceStep(page).locator('.migration-kit-install');
    await sourceStep(page).getByRole('group', { name: copy.source.container }).getByRole('radio', { name: copy.source.machineDir }).check();
    await kitRow.getByRole('button', { name: copy.kit.installMachine, exact: true }).click();
    await expect(kitRow.getByRole('alert')).toHaveText(copy.kit.unsupported(new URL(page.url()).host));
    await expect(kitRow.getByRole('button', { name: copy.kit.manual, exact: true })).toBeEnabled();
  });

  test('a host without the export kit offers no install, only says so', async ({ page }) => {
    test.setTimeout(60_000);
    await start(page, { hosts: { self: { name: 'fixture-host', kit: null } } });
    await openPanel(page);
    await signInSource(page);
    await expect(sourceStep(page).getByRole('radio', { name: new RegExp(packageName) })).not.toBeChecked();
    await expect(sourceStep(page).getByRole('button', { name: copy.kit.install })).toHaveCount(0);
    await expect(sourceStep(page).getByRole('button', { name: copy.kit.manual })).toHaveCount(0);
    await expect(sourceStep(page).getByRole('alert')).toHaveText(copy.kit.missing);
  });

  test('a workspace whose directory is gone says so at 迁到 with the fix, before anything goes', async ({ page }) => {
    await start(page, { hosts: { self: { name: 'fixture-host', workspaces: [{ path: '/fixture/work', name: 'work', free: 1e12, missing: true }] } } });
    await openPanel(page);
    await expect(targetStep(page).getByRole('alert')).toHaveText(copy.target.missingDir('work', '/fixture/work'));
    await expect(targetStep(page)).not.toContainText(copy.target.free('931 GB'));
    await sourceStep(page).getByLabel(copy.source.label).selectOption({ label: copy.source.thisMachine });
    await expect(sourceStep(page).getByRole('button', { name: copy.source.connect, exact: true })).toBeDisabled();
    await shoot(page, 'web-1280-05-dir-missing');
    await plainWords(page);
  });

  test('a directory gone after the page read it: the start\'s refusal lands at 迁到, in the host\'s words', async ({ page }) => {
    await start(page);
    await openPanel(page);
    await control(page, { refuse: { start: { status: 409, code: 'workspace-dir-missing', error: copy.target.missingDir('work', '/fixture/work') } } });
    await signInSource(page);
    await sourceStep(page).getByRole('radio', { name: new RegExp(packageName) }).check();
    await sourceStep(page).getByRole('button', { name: copy.source.start, exact: true }).click();
    await expect(targetStep(page).getByRole('alert')).toHaveText(copy.target.missingDir('work', '/fixture/work'));
  });

  test('the transfer\'s states: a network fallback, a reconnect, a changed source, a failed check and its retry, a lost key and its login, then cancel', async ({ page }) => {
    await start(page, { advance: 0, source: { transport: 'stream', fallbackReason: '目标工作空间是命名卷' } });
    await openPanel(page);
    await startTransfer(page);
    const line = transferStep(page);
    await expect(line).toContainText(copy.transfer.fallback('目标工作空间是命名卷'));
    await control(page, { patch: { status: 'reconnecting', progress: { received: 844_103_680, size: 1_288_490_188, rate: 0, eta: 0, stalledFor: 6,
      attempt: 2, retryIn: 4 } } });
    await expect(line).toContainText(copy.transfer.reconnecting(4, '805 MB', 2));
    await expect(line).toContainText('65%');
    await shoot(page, 'web-1280-03-reconnecting');
    await control(page, { patch: { status: 'transferring', error: { code: 'source-changed', message: 'size changed' },
      progress: { received: 0, size: 1_288_490_188, rate: 0, eta: 0, stalledFor: 0, attempt: 0 } } });
    await expect(line).toContainText(copy.transfer.sourceChanged);
    await control(page, { patch: { status: 'failed', error: { code: 'sha-mismatch', message: 'sha256 differs' } } });
    await expect(line.getByRole('alert').first()).toHaveText(copy.transfer.shaMismatch);
    await line.getByRole('button', { name: copy.transfer.retry, exact: true }).click();
    await expect(line).toContainText(copy.transfer.fallback('目标工作空间是命名卷'));
    await control(page, { patch: { status: 'needs-auth' } });
    await expect(line.getByRole('alert').first()).toHaveText(copy.transfer.needsAuth);
    await line.getByRole('button', { name: copy.transfer.relogin, exact: true }).click();
    await expect(sourceStep(page).getByRole('radio', { name: copy.source.password })).toBeVisible();
    // A new key to install, and the host key to confirm again (the job was given none).
    await sourceStep(page).getByRole('radio', { name: copy.source.oneLiner }).check();
    await expect(sourceStep(page).locator('.migration-oneliner code')).toContainText('FixtureKeyAgain');
    await expect(sourceStep(page).getByRole('button', { name: copy.source.executed, exact: true })).toBeDisabled();
    await sourceStep(page).getByRole('checkbox').check();
    await sourceStep(page).getByRole('button', { name: copy.source.executed, exact: true }).click();
    await expect(sourceStep(page)).toContainText(copy.source.signedIn('root@127.0.0.1'));
    // The host moves the job on by itself (here: to the Mac app's pump); a page that opens again picks it up.
    await control(page, { patch: { status: 'waiting-pump' } });
    await page.reload();
    await expect(panel(page)).toBeVisible();
    await expect(transferStep(page)).toContainText(copy.transfer.waitingPump);
    await control(page, { patch: { status: 'transferring' } });
    await expect(transferStep(page)).toContainText(copy.transfer.fallback('目标工作空间是命名卷'));
    await transferStep(page).getByRole('button', { name: copy.transfer.cancel, exact: true }).click();
    await expect(transferStep(page)).toContainText(copy.transfer.canceled);
    await expect(transferStep(page).getByRole('button', { name: copy.transfer.cancel })).toHaveCount(0);
    await expect(importStep(page)).toContainText(copy.import.waiting);
    await shoot(page, 'web-1280-04-canceled');
    await plainWords(page);
    const cancels = (await requests(page)).filter(row => row.path.endsWith('/cancel'));
    expect(cancels).toHaveLength(1);
  });

  test('after the login the source answers for itself: its refused key asks for a new login (never the host\'s own key), its address when it cannot be reached', async ({ page }) => {
    await start(page, { source: { installed: false } });
    await openPanel(page);
    // An IPv6 address goes without its brackets.
    await sourceStep(page).getByLabel(copy.source.label).selectOption({ label: copy.source.other });
    await sourceStep(page).getByLabel(copy.source.address).fill('[fd00::5]');
    await sourceStep(page).getByRole('button', { name: copy.source.connect, exact: true }).click();
    await sourceStep(page).getByRole('checkbox').check();
    // 「已执行，继续」 before the command ran: the host's own sentence, not the password's.
    await sourceStep(page).getByRole('radio', { name: copy.source.oneLiner }).check();
    await sourceStep(page).getByRole('button', { name: copy.source.executed, exact: true }).click();
    await expect(sourceStep(page).getByRole('alert')).toHaveText(notInstalled);
    // The source refuses the key when the containers are listed: the job needs a new login, the host's key is not asked for.
    await control(page, { refuse: { containers: { status: 409, code: 'auth-failed', error: keyRejected } } });
    await sourceStep(page).getByRole('radio', { name: copy.source.password }).check();
    await sourceStep(page).getByLabel(copy.source.passwordField, { exact: true }).fill('old-secret');
    await sourceStep(page).getByRole('button', { name: copy.source.signIn, exact: true }).click();
    await expect(transferStep(page)).toContainText(copy.transfer.needsAuth);
    await expect(sourceStep(page)).not.toContainText(copy.source.signedIn('root@fd00::5'));
    await expect(page.getByLabel('主机密码')).toHaveCount(0);
    // A new login; the source cannot be reached when the packages are searched: its address says which machine.
    await control(page, { refuse: { packages: { status: 502, code: 'unreachable', error: '目标主机连不上 fd00::5:22。请确认它能访问那台机器。（No route to host）' } } });
    await transferStep(page).getByRole('button', { name: copy.transfer.relogin, exact: true }).click();
    await sourceStep(page).getByRole('checkbox').check();
    await sourceStep(page).getByLabel(copy.source.passwordField, { exact: true }).fill('old-secret');
    await sourceStep(page).getByRole('button', { name: copy.source.signIn, exact: true }).click();
    await expect(sourceStep(page).getByRole('group', { name: copy.source.packages }).getByRole('alert')).toHaveText(copy.source.unreachable('fd00::5', 22));
    // The typed path is found; the source refuses the key at the start: again a new login.
    await sourceStep(page).getByLabel(copy.source.path).fill(packagePath);
    await sourceStep(page).getByRole('button', { name: copy.source.check, exact: true }).click();
    await expect(sourceStep(page).getByRole('radio', { name: new RegExp(packageName) })).toBeChecked();
    await control(page, { refuse: { start: { status: 409, code: 'auth-failed', error: keyRejected } } });
    await sourceStep(page).getByRole('button', { name: copy.source.start, exact: true }).click();
    await expect(sourceStep(page).getByRole('alert')).toHaveText(keyRejected);
    await expect(transferStep(page)).toContainText(copy.transfer.needsAuth);
    await expect(transferStep(page).getByRole('button', { name: copy.transfer.relogin, exact: true })).toBeVisible();
    // The host moved the job on meanwhile (here: canceled) and refuses the retry as out of state: the page reads the job again.
    await control(page, { patch: { status: 'canceled', keyRemoved: true },
      refuse: { retry: { status: 409, code: 'state', error: '只有失败或需重新登录的任务可以重试。' } } });
    await transferStep(page).getByRole('button', { name: copy.transfer.relogin, exact: true }).click();
    await expect(transferStep(page)).toContainText(copy.transfer.canceled);
    await expect(transferStep(page).getByRole('button', { name: copy.transfer.relogin, exact: true })).toHaveCount(0);
    const created = (await requests(page)).find(row => row.method === 'POST' && row.path === '/api/migrations');
    expect(created?.body).toEqual({ workspace: '/fixture/work', source: { kind: 'ssh', host: 'fd00::5', port: 22, user: 'root', label: 'root@fd00::5' } });
    await plainWords(page);
  });

  test('a cancel that could not reach the source says the temporary key stays until it expires; an import without a Harness says so', async ({ page }) => {
    await start(page, { advance: 0, noHarness: true, source: { keyRemoved: false } });
    await openPanel(page);
    await startTransfer(page);
    await transferStep(page).getByRole('button', { name: copy.transfer.cancel, exact: true }).click();
    await expect(transferStep(page)).toContainText(`${copy.transfer.canceled}${copy.transfer.keyLeft}`);
    await panel(page).getByRole('button', { name: copy.restart, exact: true }).click();
    await control(page, { advance: 2_000_000_000 });
    await startTransfer(page);
    await expect(importStep(page).getByRole('button', { name: copy.import.run, exact: true })).toBeVisible({ timeout: 10_000 });
    await importStep(page).getByRole('button', { name: copy.import.run, exact: true }).click();
    await expect(importStep(page).getByRole('alert')).toHaveText(copy.import.noHarness);
  });
});
