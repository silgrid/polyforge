// carries: packages/ui/src/kit/library/*, packages/ui/src/kit/shares/*, packages/ui/src/workflow/page/*, packages/ui/src/workflow/copy-state.ts, packages/ui/src/workflow/copy-content.tsx, packages/ui/src/workflow/model.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { diffCells, expectTwoColumnDiff } from './text-diff-assertions.ts';

test.use({ viewport: { width: 1360, height: 900 } });

const main = (page: Page) => page.getByRole('main', { name: '工作流', exact: true });
const nav = (page: Page) => main(page).getByRole('navigation', { name: '工作流列表' });
const detail = (page: Page) => main(page).getByRole('region', { name: '工作流详情' });
const history = (page: Page) => detail(page).getByRole('region', { name: '历史版本' });
const dialog = (page: Page) => page.getByRole('dialog');
const tab = (page: Page, name: '此主机' | 'AIHub 公开') => main(page).getByRole('tab', { name, exact: true });
const saveMenu = (page: Page) => page.getByRole('menu', { name: '保存方式', exact: true });

const stepDefs = [
  { id: 'build', run: 'session', brief: 'steps/build.md', budget: '30m' },
  { id: 'check', run: 'scripts/check.ts', budget: '5m' },
];
const makeFiles = (lane: string, summary: string, body: string) => ({
  'LANE.md': `---\nformat: 1\nlane: ${JSON.stringify(lane)}\nsummary: ${JSON.stringify(summary)}\nsteps: ${JSON.stringify(stepDefs)}\n---\n${body}\n`,
  'steps/build.md': `构建说明：${body}`,
  'scripts/check.ts': 'console.log("ok");\n',
});

const localLane = {
  name: 'release-check',
  source: 'workspace',
  version: 0,
  builtin: false,
  hash: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
  versionLabel: '20261230.1',
  header: { format: 1, lane: 'release-check', summary: '本地发版检查', steps: stepDefs },
  files: makeFiles('release-check', '本地发版检查', '核对发版清单。'),
  versions: [{ label: '20261230.1', hash: 'sha256:1111111111111111111111111111111111111111111111111111111111111111', savedAt: '2026-12-30T08:00:00Z' }],
};
const sharedWorkflow = {
  hub: 'team',
  kind: 'workflow',
  user_id: 'usr_xiaoman',
  user_name: '小满',
  item: 'docs-review',
  name: 'docs-review',
  note: '文档校对流程',
  version: '20261230.1',
  shared_at: '2026-12-30T10:00:00Z',
  content: { files: makeFiles('docs-review', '文档校对流程', '检查链接和措辞。') },
};
const sessionOnlyDefs = [
  { id: 'build', run: 'session', brief: 'steps/build.md', budget: '30m' },
];
const makePlainFiles = (lane: string, summary: string, body: string) => ({
  'LANE.md': `---\nformat: 1\nlane: ${JSON.stringify(lane)}\nsummary: ${JSON.stringify(summary)}\nsteps: ${JSON.stringify(sessionOnlyDefs)}\n---\n${body}\n`,
  'steps/build.md': `构建说明：${body}`,
});
const plainWorkflow = {
  hub: 'team',
  kind: 'workflow',
  user_id: 'usr_xiaoman',
  user_name: '小满',
  item: 'plain-review',
  name: 'plain-review',
  note: '纯会话校对流程',
  version: '20261230.1',
  shared_at: '2026-12-30T10:00:00Z',
  content: { files: makePlainFiles('plain-review', '纯会话校对流程', '只靠会话校对文档。') },
};
const conflictWorkflow = {
  hub: 'partner',
  kind: 'workflow',
  user_id: 'usr_xiaoman',
  user_name: '小满',
  item: 'release-check',
  name: 'release-check',
  note: '队友的发版检查流程',
  version: '20261230.2',
  shared_at: '2026-12-30T09:00:00Z',
  content: { files: makeFiles('release-check', '队友的发版检查流程', '先跑集成验证。') },
};

async function openWorkflows(page: Page, reset: Record<string, unknown>) {
  expect((await page.request.post('/__fixture/reset', { data: reset })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '工作流', exact: true }).click();
  await expect(main(page).getByRole('heading', { level: 1, name: '工作流', exact: true })).toBeVisible({ timeout: 30_000 });
}

test('workflow: publish, block overwrite, install, rename on conflict, clone/new editable, and withdraw', async ({ page }) => {
  await openWorkflows(page, {
    lanes: [localLane],
    shares: { hubs: [{ hub: 'team' }, { hub: 'partner' }], rows: [sharedWorkflow, plainWorkflow, conflictWorkflow] },
  });

  await expect(main(page).locator('.wf-head .wf-count')).toHaveCount(0);
  await nav(page).getByRole('button', { name: /^release-check/ }).click();
  await expect(detail(page).locator('pre.wf-markdown').filter({ hasText: 'console.log("ok");' })).toHaveCount(1);
  await expect(history(page)).toContainText('自定义版本可公开到 AIHub；曾公开的版本不能覆盖保存。');
  const verRow = history(page).locator('[data-version="20261230.1"]');
  await verRow.getByRole('button', { name: '公开', exact: true }).click();
  await expect(dialog(page)).toContainText('trial.yaml');
  let releaseVersions!: () => void;
  let versionsHeld!: () => void;
  const versionsGate = new Promise<void>(resolve => { releaseVersions = resolve; });
  const versionsArrived = new Promise<void>(resolve => { versionsHeld = resolve; });
  await page.route('**/api/lanes/versions?*', async route => {
    versionsHeld();
    await versionsGate;
    await route.continue();
  });
  await dialog(page).getByRole('button', { name: '公开', exact: true }).click();
  await versionsArrived;
  await expect(verRow).toBeVisible();
  releaseVersions();
  await expect(verRow).toContainText('已公开');
  await page.unroute('**/api/lanes/versions?*');
  await expect(nav(page).getByRole('button', { name: /^release-check/ })).toContainText('已公开');
  await expect(detail(page).locator('.agents-detail-head .pf-tag[data-tone="green"]')).toHaveText('已公开');

  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await main(page).getByRole('textbox', { name: '工作流正文 Markdown' }).fill('改过的正文。');
  await page.route('**/api/lanes/versions?*', route => route.fulfill({ status: 502, json: { error: '版本服务暂不可用' } }));
  await main(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(saveMenu(page).getByRole('menuitem')).toHaveText([/^新版本/]);
  await expect(saveMenu(page).getByRole('menuitem', { name: /^覆盖/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.unroute('**/api/lanes/versions?*');

  await main(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(saveMenu(page).getByRole('menuitem')).toHaveText([/^新版本/]);
  await expect(saveMenu(page).getByRole('menuitem', { name: /^覆盖/ })).toHaveCount(0);
  await expect(saveMenu(page)).toContainText('公开过的版本不能覆盖，改动会保存为新版本。');
  await page.keyboard.press('Escape');
  await main(page).getByRole('button', { name: '放弃修改', exact: true }).click();
  await dialog(page).getByRole('button', { name: '放弃修改', exact: true }).click();

  await detail(page).getByRole('button', { name: '删除', exact: true }).click();
  await expect(dialog(page)).toContainText('AIHub 上公开的版本仍在，如需取消公开请到「AIHub 公开」');
  await dialog(page).getByRole('button', { name: '取消', exact: true }).click();

  await tab(page, 'AIHub 公开').click();
  const hubNav = main(page).getByRole('navigation', { name: 'AIHub 公开的工作流' });
  await expect(hubNav.getByRole('button', { name: /^docs-review/ })).toBeVisible();
  await hubNav.getByRole('button', { name: /^docs-review/ }).click();
  await expect(main(page)).toContainText('文档校对流程');
  await expect(main(page)).toContainText('steps/build.md');
  await main(page).getByRole('button', { name: '安装', exact: true }).click();
  await expect(dialog(page)).toContainText('里面的脚本会以你的身份在此主机上运行');
  await dialog(page).getByRole('button', { name: '安装', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);

  await hubNav.getByRole('button', { name: /^plain-review/ }).click();
  await expect(main(page)).toContainText('纯会话校对流程');
  await main(page).getByRole('button', { name: '安装', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(main(page).getByRole('button', { name: '去此主机查看', exact: true })).toBeVisible();

  await hubNav.getByRole('button', { name: /^release-check/ }).last().click();
  await main(page).getByRole('button', { name: '安装', exact: true }).click();
  await expect(dialog(page)).toContainText('里面的脚本会以你的身份在此主机上运行');
  const input = dialog(page).getByRole('textbox', { name: '安装后的名称' });
  await input.fill('');
  await expect(dialog(page).getByRole('button', { name: '安装', exact: true })).toBeDisabled();
  await input.fill('release-check');
  await expect(dialog(page).getByRole('button', { name: '安装', exact: true })).toBeDisabled();
  await input.fill('release-check-team');
  await dialog(page).getByRole('button', { name: '安装', exact: true }).click();

  await tab(page, '此主机').click();
  const installedGroup = nav(page).getByRole('region', { name: '已安装', exact: true });
  await expect(installedGroup.getByRole('button', { name: /^docs-review/ }).locator('.pf-tag')).toHaveText(['AIHub · 小满']);
  await expect(installedGroup).toContainText('小满公开');
  await expect(installedGroup.getByRole('button', { name: /^release-check-team/ }).locator('.pf-tag')).toHaveText(['AIHub · 小满']);

  await nav(page).getByRole('region', { name: '自定义', exact: true }).getByRole('button', { name: /^release-check/ }).click();
  await expect(detail(page)).toContainText('本地发版检查');
  await expect(detail(page)).not.toContainText('队友的发版检查流程');

  await installedGroup.getByRole('button', { name: /^已安装/ }).click();
  await expect(installedGroup.getByRole('button', { name: /^已安装/ })).toHaveAttribute('aria-expanded', 'false');
  await tab(page, 'AIHub 公开').click();
  await hubNav.getByRole('button', { name: /^docs-review/ }).click();
  await main(page).getByRole('button', { name: '去此主机查看', exact: true }).click();
  await expect(installedGroup.getByRole('button', { name: /^已安装/ })).toHaveAttribute('aria-expanded', 'true');
  await expect(detail(page).locator('.agents-detail-head .pf-tag')).toHaveText(['AIHub · 小满', 'AIHub 20261230.1']);
  await expect(history(page).locator('[data-version="official"]')).toContainText('AIHub 20261230.1');
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(main(page).getByRole('textbox', { name: '工作流名称' })).toBeDisabled();
  await main(page).getByRole('textbox', { name: '工作流正文 Markdown' }).fill('本地修改。');
  await main(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(saveMenu(page).getByRole('menuitem')).toHaveText([/^新版本/]);
  await expect(saveMenu(page).getByRole('menuitem', { name: /^覆盖/ })).toHaveCount(0);
  await expect(saveMenu(page)).toContainText('已安装的版本不能覆盖，改动会保存为新版本。');
  await page.keyboard.press('Escape');
  await main(page).getByRole('button', { name: '放弃修改', exact: true }).click();
  await dialog(page).getByRole('button', { name: '放弃修改', exact: true }).click();

  await detail(page).getByRole('button', { name: '复制一份', exact: true }).click();
  await dialog(page).getByRole('button', { name: '创建副本', exact: true }).click();
  await expect(main(page).getByRole('textbox', { name: '工作流名称' })).toBeEnabled();
  await expect(main(page)).not.toContainText('从 AIHub 安装的工作流不能改名');
  await main(page).getByRole('button', { name: '删除草稿', exact: true }).click();
  await dialog(page).getByRole('button', { name: '删除草稿', exact: true }).click();

  await main(page).getByRole('button', { name: '新建工作流', exact: true }).click();
  await dialog(page).getByRole('textbox', { name: '名称', exact: true }).fill('fresh-lane');
  await dialog(page).getByRole('button', { name: '创建副本', exact: true }).click();
  await expect(main(page).getByRole('textbox', { name: '工作流名称' })).toBeEnabled();
  await expect(main(page)).not.toContainText('从 AIHub 安装的工作流不能改名');
  await main(page).getByRole('button', { name: '删除草稿', exact: true }).click();
  await dialog(page).getByRole('button', { name: '删除草稿', exact: true }).click();

  await nav(page).getByRole('region', { name: '自定义', exact: true }).getByRole('button', { name: /^release-check/ }).click();
  await history(page).locator('[data-version="20261230.1"]').getByRole('button', { name: '取消公开', exact: true }).click();
  await dialog(page).getByRole('button', { name: '取消公开', exact: true }).click();
  await expect(history(page).locator('[data-version="20261230.1"]')).not.toContainText('已公开');
  await expect(detail(page).locator('.agents-detail-head .pf-tag[data-tone="green"]')).toHaveCount(0);
});

test('workflow upstream news: keep mine, adopt newer version, and hub degradation states', async ({ page }) => {
  const installedFiles = makeFiles('docs-review', '文档校对流程', '检查链接和措辞。');
  const localEditedFiles = makeFiles('docs-review', '文档校对流程', '检查链接、措辞和目录。');
  await openWorkflows(page, {
    lanes: [{
      name: 'docs-review',
      source: 'workspace',
      version: 0,
      builtin: false,
      hash: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
      versionLabel: '20261230.2',
      header: { format: 1, lane: 'docs-review', summary: '文档校对流程', steps: stepDefs },
      files: localEditedFiles,
      officialFiles: installedFiles,
      officialHeader: { format: 1, lane: 'docs-review', summary: '文档校对流程', steps: stepDefs },
      origin: { hub: 'team', user: 'usr_xiaoman', item: 'docs-review', by: '小满', version: '20261230.1', at: '2026-12-30T10:00:00Z', hash: 'old-wf-hash' },
      versions: [{ label: '20261230.2', hash: 'sha256:2222222222222222222222222222222222222222222222222222222222222222', savedAt: '2026-12-30T12:00:00Z', files: localEditedFiles }],
    }],
    shares: {
      hubs: [{ hub: 'legacy-hub', old: true }, { hub: 'offline-hub', error: '网络不通' }, { hub: 'team' }],
      rows: [{ ...sharedWorkflow, version: '20261231.2', hash: 'new-wf-hash', content: { files: makeFiles('docs-review', '文档校对流程（新版）', '检查链接、措辞和示例。') } }],
    },
  });

  const docsRow = nav(page).getByRole('button', { name: /^docs-review/ });
  await expect(docsRow.locator('.pf-tag')).toHaveText(['AIHub · 小满', '已修改', '有更新']);
  await docsRow.click();
  await expect(detail(page).locator('.agents-detail-head .pf-tag')).toHaveText(['AIHub · 小满', '已修改', '有更新', '自定义 20261230.2']);
  const banner = detail(page).getByRole('region', { name: 'AIHub 有新版本' });
  await expect(banner).toContainText('小满公开了新版本（20261231.2），当前使用的版本不受影响');
  await history(page).locator('[data-version="20261230.2"]').getByRole('button', { name: '对照原版', exact: true }).click();
  await expect(history(page).getByRole('region', { name: '对照原版' })).toHaveCount(0);
  await expect(diffCells(dialog(page), 'remove')).toContainText(['−检查链接和措辞。']);
  await expect(diffCells(dialog(page), 'add')).toContainText(['＋检查链接、措辞和目录。']);
  await expectTwoColumnDiff(page, dialog(page));
  await dialog(page).getByRole('button', { name: '关闭' }).last().click();
  await expect(dialog(page)).toHaveCount(0);

  await banner.getByRole('button', { name: '查看改动', exact: true }).click();
  await expect(diffCells(dialog(page), 'add')).toContainText(['＋文档校对流程（新版）']);
  await expectTwoColumnDiff(page, dialog(page));
  await dialog(page).getByRole('button', { name: '和我的对照', exact: true }).click();
  await expect(diffCells(dialog(page), 'add')).toContainText(['＋检查链接、措辞和目录。']);
  await expectTwoColumnDiff(page, dialog(page));
  await dialog(page).getByRole('button', { name: '继续用我的', exact: true }).click();
  await expect(banner).toHaveCount(0);
  await expect(detail(page)).toContainText('文档校对流程');
  await expect(detail(page)).not.toContainText('文档校对流程（新版）');

  await page.request.post('/__fixture/shares', {
    data: {
      upsert: { ...sharedWorkflow, version: '20261231.3', hash: 'new-wf-hash-3', content: { files: makeFiles('docs-review', '文档校对流程（三版）', '检查链接、措辞和样例。') } },
    },
  });
  await tab(page, 'AIHub 公开').click();
  await tab(page, '此主机').click();
  await expect(banner).toContainText('小满公开了新版本（20261231.3），当前使用的版本不受影响');
  let releaseAdopt!: () => void;
  const adoptGate = new Promise<void>(resolve => { releaseAdopt = resolve; });
  await page.route('**/api/shares', async route => {
    if (route.request().method() === 'POST' && route.request().postDataJSON()?.action === 'adopt') {
      await adoptGate;
    }
    await route.continue();
  });
  await banner.getByRole('button', { name: '改用新的', exact: true }).click();
  await expect(history(page).locator('[data-version="official"]').getByRole('button', { name: '用这个版本', exact: true })).toBeDisabled();
  releaseAdopt();
  await expect(banner).toHaveCount(0);
  await page.unroute('**/api/shares');
  await expect(detail(page)).toContainText('文档校对流程（三版）');

  await tab(page, 'AIHub 公开').click();
  await expect(main(page)).toContainText('AIHub legacy-hub 版本过低，暂不支持公开');
  await expect(main(page)).toContainText('无法读取 AIHub offline-hub：网络不通');

  await page.request.post('/__fixture/shares', { data: { hubs: [], rows: [] } });
  await tab(page, '此主机').click();
  await tab(page, 'AIHub 公开').click();
  await expect(main(page)).toContainText('请先连接一个与队友共用的 AIHub');
  await main(page).getByRole('button', { name: '去设置', exact: true }).click();
  await expect(page.locator('[data-settings-page]')).toHaveAttribute('data-settings-page', 'cells');
  await page.keyboard.press('Escape');
});
