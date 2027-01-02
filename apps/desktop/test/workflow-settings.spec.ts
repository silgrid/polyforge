// carries: packages/ui/src/kit/library/*, packages/ui/src/workflow/**, packages/ui/src/kit/project-settings.ts, packages/ui/src/kit/settings/rows.css, packages/ui/src/models/model-chain.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/test/project-settings.ts, apps/desktop/test/fixture.mjs
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { boundWork, resetProjects, seedProject, settingsPuts, workflowLane } from './project-settings.ts';
import { diffCells, expectTwoColumnDiff } from './text-diff-assertions.ts';

test.use({ viewport: { width: 1280, height: 900 } });

type Lanes = ReturnType<typeof workflowLane>[] | Record<string, unknown>[];
type Open = { lanes?: Lanes; settings?: Record<string, unknown>; workspaces?: Record<string, unknown>; harnessCatalogs?: Record<string, unknown>; tiers?: unknown[] };
const stepLanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }])];
const effortCatalogs = {
  pi: [
    { id: 'swift', name: 'Fast Model', provider: 'fixture', providerName: 'fixture', efforts: ['off', 'low', 'high'] },
    { id: 'swift', name: 'Gateway Model', provider: 'gateway-fixture', providerName: 'gateway-fixture', efforts: ['off', 'low', 'high'] },
    { id: 'plain', name: 'Plain Model', provider: 'fixture', providerName: 'fixture', efforts: ['off'] },
    { id: 'unreported', name: 'Unreported Model', provider: 'fixture', providerName: 'fixture' },
  ],
  antigravity: [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low', provider: 'antigravity', providerName: 'Antigravity' }],
};
const detail = (page: Page) => page.getByRole('region', { name: '工作流详情', exact: true });
const own = (page: Page) => page.getByRole('region', { name: '按项目单独设置', exact: true });
const projectOf = (page: Page, name = 'polyforge') => own(page).getByRole('group', { name, exact: true });
const foldOf = (page: Page, name = 'polyforge') => projectOf(page, name).getByRole('button', { name: new RegExp(`^${name}`) });
const note = (page: Page) => own(page).getByRole('textbox', { name: '补充说明', exact: true });
const saveNote = (page: Page) => own(page).getByRole('button', { name: '保存', exact: true });
const step = (page: Page, id: string) => own(page).getByRole('region', { name: `步骤 ${id}`, exact: true });
const agentModels = (page: Page) => own(page).getByRole('group', { name: '智能体的模型', exact: true });

const showFlow = async (page: Page, name = 'develop') => {
  await page.getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('navigation', { name: '工作流列表' }).getByRole('button', { name: new RegExp(`^${name}`) }).click();
};

async function openFlow(page: Page, { settings = {}, ...options }: Open = {}, name = 'develop') {
  await resetProjects(page, undefined, { workspaces: boundWork, lanes: stepLanes, ...options });
  expect((await seedProject(page, settings, 2)).ok()).toBe(true);
  await signIn(page);
  await showFlow(page, name);
}

async function addProject(page: Page, name = 'polyforge') {
  await own(page).getByRole('button', { name: '给一个项目单独设置', exact: true }).click();
  await own(page).getByRole('combobox', { name: '项目', exact: true }).selectOption({ label: name });
  await own(page).getByRole('button', { name: '添加', exact: true }).click();
}

async function openOwn(page: Page, options: Open = {}) {
  await openFlow(page, options);
  await expect(own(page).getByRole('button', { name: /单独设置|^polyforge/ }).first()).toBeVisible();
  if (await foldOf(page).count()) await foldOf(page).click(); else await addProject(page);
  await expect(note(page)).toBeVisible();
  return own(page);
}

async function openStep(page: Page, harnessCatalogs: Record<string, unknown> = effortCatalogs, build?: Record<string, unknown>, tiers?: unknown[]) {
  await openOwn(page, { harnessCatalogs, ...(tiers ? { tiers } : {}), ...(build ? { settings: { workflows: { develop: { step: { build } } } } } : {}) });
  return step(page, 'build');
}

async function openAgentModels(page: Page, harnessCatalogs: Record<string, unknown> | undefined, models: string[]) {
  await openOwn(page, { ...(harnessCatalogs ? { harnessCatalogs } : {}), settings: { workflows: { develop: { agent: { models } } } } });
  return agentModels(page);
}

const agentFile = '---\nmodels:\n  - pi:fixture/swift\naccess: look\n---\n先跑测试。';
const teamLanes = () => [{ ...workflowLane('team', 'workspace', [{ id: 'build', run: 'session', brief: 'steps/build.md' }], undefined,
  { 'steps/build.md': '照说明做。', 'AGENT.md': agentFile }), id: 'wf_0123456789abcdef' }, ...stepLanes];
const startAgent = (page: Page) => page.getByRole('region', { name: '启动智能体', exact: true });
const rowOf = (page: Page, text: string) => startAgent(page).locator('.pf-set-row').filter({ hasText: text });

test('the start agent is changed in the edit page: the preview tells it alone, saving makes a version and the old one stays in the history', async ({ page }) => {
  await openFlow(page, { lanes: teamLanes() }, 'team');
  await expect(startAgent(page)).toContainText('先跑测试。');
  await expect(rowOf(page, '模型')).toContainText('Fast Model · fixture');
  await expect(rowOf(page, '权限')).toContainText('只读');
  await expect(startAgent(page).getByRole('textbox')).toHaveCount(0);
  await expect(detail(page).getByRole('region', { name: '步骤说明' })).not.toContainText('AGENT.md');

  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(own(page)).toHaveCount(0);
  const files = page.getByRole('navigation', { name: '副本文件' });
  await expect(files.getByRole('button')).toHaveText(['正文 · LANE.md', 'steps/build.md']);
  const prompt = startAgent(page).getByRole('textbox', { name: '提示词', exact: true });
  await expect(prompt).toHaveValue('先跑测试。');
  expect((await prompt.boundingBox())!.y).toBeGreaterThan((await files.boundingBox())!.y);
  await prompt.fill('先跑测试，');
  await prompt.pressSequentially('再开工 。 ');
  await expect(prompt).toHaveValue('先跑测试，再开工 。 ');
  const access = startAgent(page).getByRole('combobox', { name: '权限', exact: true });
  await expect(access.locator('option')).toHaveText(['全部放行（默认）', '只读']);
  await expect(startAgent(page)).toContainText('「只读」只拦改文件的工具，命令里写的文件拦不住。');
  await access.selectOption({ label: '全部放行（默认）' });
  await startAgent(page).getByRole('button', { name: '添加模型', exact: true }).click();
  await startAgent(page).getByRole('checkbox', { name: /^Gateway Model/ }).check();
  await startAgent(page).getByRole('checkbox', { name: /^Gateway Model/ }).press('Enter');
  await expect(startAgent(page).locator('.pf-settings-candidates > li')).toHaveCount(2);

  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('menu', { name: '保存方式', exact: true }).getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await expect(detail(page).locator('.agents-detail-head')).toContainText('v2');
  await expect(startAgent(page)).toContainText('先跑测试，再开工');
  await expect(rowOf(page, '权限')).toContainText('全部放行（默认）');
  const first = page.getByRole('region', { name: '历史版本' }).locator('[data-version="1"]');
  await first.getByRole('button', { name: '查看内容' }).click();
  const old = page.getByRole('region', { name: '版本内容' });
  await expect(old.getByRole('region', { name: '启动智能体', exact: true })).toContainText('先跑测试。');
  await expect(old).not.toContainText('AGENT.md');
  await first.getByRole('button', { name: '与当前对比' }).click();
  await expect(page.getByRole('region', { name: '与当前对比' })).toHaveCount(0);
  const diffDialog = page.getByRole('dialog');
  await expect(diffDialog).toContainText('启动智能体');
  await expect(diffCells(diffDialog, 'remove')).toHaveText([
    '−模型：pi:fixture/swift',
    '−权限：只读',
    '−先跑测试。',
  ]);
  await expect(diffCells(diffDialog, 'add')).toHaveText([
    '＋模型：pi:fixture/swift，再 pi:gateway-fixture/swift',
    '＋权限：全部放行（默认）',
    '＋先跑测试，再开工 。',
  ]);
  await expectTwoColumnDiff(page, diffDialog);
  await diffDialog.getByRole('button', { name: '关闭' }).last().click();
});

const editTeam = async (page: Page, agent: string) => {
  const files = { 'steps/build.md': '照说明做。', 'AGENT.md': agent };
  await openFlow(page, { lanes: [workflowLane('team', 'workspace', [{ id: 'build', run: 'session', brief: 'steps/build.md' }], undefined, files)] }, 'team');
  const written: string[] = [];
  page.on('request', request => {
    const body = request.method() === 'PUT' && request.url().includes('/api/lanes/copies/') ? request.postDataJSON() as { path: string; content: string } : undefined;
    if (body?.path === 'AGENT.md') written.push(body.content);
  });
  return written;
};
const edit = (page: Page) => detail(page).getByRole('button', { name: '编辑', exact: true }).click();
const promptBox = (page: Page) => startAgent(page).getByRole('textbox', { name: '提示词', exact: true });
const accessBox = (page: Page) => startAgent(page).getByRole('combobox', { name: '权限', exact: true });

test('a prompt with rules of its own under an empty head is shown whole and kept when only the permission changes', async ({ page }) => {
  const prompt = '正文\n\n---\n尾';
  const written = await editTeam(page, `---\n---\n${prompt}`);
  await expect(startAgent(page).locator('.wf-markdown')).toContainText('正文');
  await expect(startAgent(page).locator('.wf-markdown')).toContainText('尾');
  await edit(page);
  await expect(promptBox(page)).toHaveValue(prompt);
  await accessBox(page).selectOption('look');
  await expect.poll(() => written.at(-1)).toBe(`---\naccess: look\n---\n${prompt}`);
});

test('a start agent file that cannot be read is mended as it is written, and nothing in it turns into a default', async ({ page }) => {
  const broken = '---\naccess: look\nmodels: nope\n---\n先跑测试。';
  const written = await editTeam(page, broken);
  await expect(startAgent(page).getByRole('alert')).toContainText('AGENT.md.models');
  await expect(startAgent(page)).toContainText('access: look');
  await expect(startAgent(page)).not.toContainText('全部放行');
  await edit(page);
  const whole = startAgent(page).getByRole('textbox', { name: 'AGENT.md 原文', exact: true });
  await expect(whole).toHaveValue(broken);
  await expect(promptBox(page)).toHaveCount(0);
  await expect(accessBox(page)).toHaveCount(0);
  await expect(startAgent(page).getByRole('button')).toHaveCount(0);
  await whole.fill(broken.replace('先跑测试。', '先跑测试，再开工。'));
  await expect.poll(() => written.at(-1)).toBe(broken.replace('先跑测试。', '先跑测试，再开工。'));
  await whole.fill('---\naccess: look\n---\n先跑测试，再开工。');
  await expect(promptBox(page)).toHaveValue('先跑测试，再开工。');
  await expect(accessBox(page)).toHaveValue('look');
});

test('a start agent told to use no model of its own keeps saying so when its prompt changes, and the preview tells it from following the host', async ({ page }) => {
  const written = await editTeam(page, '---\nmodels: []\n---\n先跑测试。');
  await expect(rowOf(page, '模型')).toContainText('Pi 默认模型');
  await expect(rowOf(page, '模型')).not.toContainText('跟随');
  await edit(page);
  await promptBox(page).fill('先跑测试，再开工。');
  await expect.poll(() => written.at(-1)).toBe('---\nmodels: []\n---\n先跑测试，再开工。');
  await startAgent(page).getByRole('button', { name: '改回跟随主机', exact: true }).click();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('menu', { name: '保存方式', exact: true }).getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(detail(page).locator('.agents-detail-head')).toContainText('v2');
  await page.getByRole('region', { name: '历史版本' }).locator('[data-version="1"]').getByRole('button', { name: '与当前对比' }).click();
  const diffDialog = page.getByRole('dialog');
  await expect(diffCells(diffDialog, 'remove').first()).toHaveText('−模型：Pi 默认模型');
  await expect(diffCells(diffDialog, 'add').first()).toHaveText('＋模型：跟随主机');
  await expectTwoColumnDiff(page, diffDialog);
});

test('a start agent that says nothing follows the host and is allowed all; a built-in workflow only shows it', async ({ page }) => {
  await openFlow(page, { tiers: [{ id: 'default', name: 'default', candidates: ['pi:gateway-fixture/swift'] }] });
  await expect(startAgent(page)).toContainText('没有另外写，只用内置手册。');
  await expect(rowOf(page, '模型')).toContainText('跟随主机 · Gateway Model · gateway-fixture');
  await expect(rowOf(page, '权限')).toContainText('全部放行（默认）');
  await expect(startAgent(page).locator('textarea, select, button')).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '编辑', exact: true })).toBeVisible();
  await expect(detail(page).getByRole('button', { name: '复制一份', exact: true })).toBeVisible();
});

test('a project\'s own note, model and step settings are kept apart from other projects, other workflows and the workflow\'s version', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }], { audit: 'on' }), workflowLane('demo', 'workspace', [{ id: 'build', run: 'session' }])];
  const other = { demo: { step: { build: { skip: true } }, agent: { note: '另一条' } } };
  const puts = settingsPuts(page), bench = settingsPuts(page, 'workbench');
  await openOwn(page, { lanes, settings: { default_workflow: 'demo', workflows: other } });
  await expect(own(page)).toContainText('仅保存在此主机上');
  for (const text of ['下一次启动时生效', '新的运行', '手动重启后生效']) await expect(projectOf(page)).toContainText(text);
  await note(page).fill('只改 packages/ui。\n先问我。');
  await saveNote(page).click();
  await expect.poll(() => puts.length).toBe(1);
  await agentModels(page).getByRole('button', { name: '单独设置', exact: true }).click();
  await agentModels(page).getByRole('button', { name: '添加模型', exact: true }).click();
  await agentModels(page).getByRole('checkbox', { name: /^Fast Model/ }).check();
  await agentModels(page).getByRole('checkbox', { name: /^Fast Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(2);
  await expect(agentModels(page).getByRole('button', { name: '添加模型', exact: true })).toBeVisible();
  await step(page, 'build').getByLabel('audit', { exact: true }).fill('off');
  await step(page, 'build').getByLabel('audit', { exact: true }).press('Enter');
  await expect.poll(() => puts.length).toBe(3);
  await note(page).fill('只改 packages/ui。');
  await saveNote(page).click();
  await expect.poll(() => puts.length).toBe(4);
  expect(puts[3]).toEqual({ settings: { default_workflow: 'demo', workflows: { ...other, develop: {
    agent: { note: '只改 packages/ui。', models: ['pi:fixture/swift'] }, step: { build: { params: { audit: 'off' } } } } } }, expected_rev: '5' });
  expect(bench).toEqual([]);

  await page.reload();
  await showFlow(page);
  await expect(foldOf(page)).toContainText('有补充说明 · Fast Model · fixture · 已修改 build');
  await expect(own(page)).toContainText('workbench 没单独设置，用默认的。');
  await foldOf(page).click();
  await expect(note(page)).toHaveValue('只改 packages/ui。');
  await expect(step(page, 'build').getByLabel('audit', { exact: true })).toHaveValue('off');
  await showFlow(page, 'demo');
  await expect(foldOf(page)).toContainText('有补充说明 · 已修改 build');
  await foldOf(page).click();
  await expect(note(page)).toHaveValue('另一条');
  await expect(detail(page).locator('.agents-detail-head')).toContainText('v1');
});

test('no longer setting a project apart leaves what other workflows and other parts of it say', async ({ page }) => {
  const kept = { memory_policy: { record: ['bug'] }, workflows: { demo: { agent: { note: '另一条' } } } };
  const puts = settingsPuts(page);
  await openOwn(page, { settings: { ...kept, workflows: { ...kept.workflows, develop: { agent: { note: '不要了' }, step: { build: { skip: true } } } } } });
  await own(page).getByRole('button', { name: '不再单独设置 polyforge', exact: true }).click();
  await expect.poll(() => puts).toEqual([{ settings: kept, expected_rev: '2' }]);
  await expect(projectOf(page)).toHaveCount(0);
  await expect(own(page)).toContainText('暂无项目单独设置，均使用默认设置。');
});

test('a project that no workspace binds can be set apart too', async ({ page }) => {
  const puts = settingsPuts(page, 'workbench');
  await openFlow(page, { workspaces: { list: [], cells: [], candidates: {} } });
  await addProject(page, 'workbench');
  await expect(foldOf(page, 'workbench')).toContainText('还没改什么');
  await step(page, 'build').getByRole('switch', { name: '跳过', exact: true }).click();
  await expect.poll(() => puts.map(put => put.settings)).toEqual([{ workflows: { develop: { step: { build: { skip: true } } } } }]);
});

test('settings of a workflow or step this host no longer has are listed below and deleted after a confirmation', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }]), workflowLane('demo', 'workspace', [{ id: 'build', run: 'session' }])];
  const puts = settingsPuts(page);
  await openFlow(page, { lanes, settings: { workflows: {
    develop: { step: { build: { skip: true }, ghost: { skip: true } } }, gone: { agent: { note: '旧的' } } } } }, 'demo');
  const gone = own(page).getByRole('list', { name: '此主机不可用的设置', exact: true });
  await expect(gone.getByRole('listitem')).toHaveText(['此主机不可用：polyforge：gone']);
  await showFlow(page);
  await expect(gone.getByRole('listitem')).toHaveText(['此主机不可用：polyforge：develop/ghost', '此主机不可用：polyforge：gone']);
  const remove = async (name: string) => {
    await gone.getByRole('button', { name: `删除 ${name}`, exact: true }).click();
    await page.getByRole('dialog', { name: `删除 ${name} 的单独设置？`, exact: true }).getByRole('button', { name: '删除', exact: true }).click();
  };
  await remove('polyforge：gone');
  await expect.poll(() => puts.length).toBe(1);
  await remove('polyforge：develop/ghost');
  await expect(gone).toHaveCount(0);
  expect(puts.map(put => put.settings)).toEqual([
    { workflows: { develop: { step: { build: { skip: true }, ghost: { skip: true } } } } }, { workflows: { develop: { step: { build: { skip: true } } } } }]);
});

test('settings changed elsewhere meanwhile are read again and not overwritten', async ({ page }) => {
  const puts = settingsPuts(page);
  await openOwn(page, { settings: { workflows: { develop: { agent: { note: '我的' } } } } });
  const theirs = { workflows: { develop: { agent: { note: '别人的' }, step: { build: { skip: true } } } } };
  expect((await seedProject(page, theirs, 7)).ok()).toBe(true);
  await agentModels(page).getByRole('button', { name: '单独设置', exact: true }).click();
  await agentModels(page).getByRole('button', { name: '添加模型', exact: true }).click();
  await agentModels(page).getByRole('checkbox', { name: /^Fast Model/ }).check();
  await agentModels(page).getByRole('checkbox', { name: /^Fast Model/ }).press('Enter');
  await expect(projectOf(page).getByRole('alert').filter({ hasText: '项目设置已被他人修改，已重新读取，请重试。' }).first()).toBeVisible();
  await expect(note(page)).toHaveValue('别人的');
  await expect(step(page, 'build').getByRole('switch', { name: '跳过', exact: true })).toBeChecked();
  expect(puts.map(put => put.expected_rev)).toEqual(['2']);
});

test('a project whose settings have a problem says why and where, and opens its 概况', async ({ page }) => {
  await openFlow(page, { settings: { old: 1 } });
  await expect(projectOf(page)).toContainText('不认识的设置：old');
  await expect(projectOf(page)).toContainText('/fixture/config/projects/default/polyforge.json');
  await projectOf(page).getByRole('button', { name: '到概况里修 ›', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await expect(settings.getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
  await expect(settings.getByRole('tab', { name: '概况', exact: true })).toHaveAttribute('aria-selected', 'true');
  await settings.getByRole('button', { name: '清掉', exact: true }).click();
  await expect(settings.getByRole('button', { name: '清掉', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await expect(own(page)).toContainText('暂无项目单独设置，均使用默认设置。');
  await addProject(page);
  await expect(note(page)).toBeVisible();
});

test('step effort is saved, shown again and cleared', async ({ page }, info) => {
  const puts = settingsPuts(page);
  const build = await openStep(page, effortCatalogs, { models: ['pi:fixture/swift'] });
  const row = build.locator('.pf-settings-candidates > li').first();
  const effort = row.getByRole('button', { name: '选择 Effort', exact: true });
  await expect(effort).toBeVisible();
  await expect(effort).toHaveText('Effort 默认');
  await effort.click();
  await expect(page.getByRole('listbox').getByRole('option')).toHaveText([/^默认/, '关闭', '低', '高']);
  await page.screenshot({ path: info.outputPath('K2-step-effort-menu.png') });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await effort.click();
  await page.getByRole('option', { name: '高', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift:high'] } } } } }, expected_rev: '2' });
  await expect(effort).toHaveText('Effort 高');
  await page.reload();
  await showFlow(page);
  await foldOf(page).click();
  const reopened = own(page).getByRole('region', { name: '步骤 build', exact: true });
  const reopenedEffort = reopened.locator('.pf-settings-candidates > li').first().getByRole('button', { name: '选择 Effort', exact: true });
  await expect(reopenedEffort).toHaveText('Effort 高');
  await reopened.getByRole('button', { name: '添加模型', exact: true }).click();
  const add = reopened.getByRole('group', { name: '添加模型', exact: true });
  await expect(add.getByRole('checkbox', { name: /^Fast Model/ })).toHaveCount(0);
  await add.getByRole('button', { name: '撤销修改' }).click();
  await reopenedEffort.click();
  await page.getByRole('option', { name: '默认', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift'] } } } } }, expected_rev: '3' });
  await expect(reopenedEffort).toHaveText('Effort 默认');
});

test('effort select follows the catalog and keeps an unread level', async ({ page }) => {
  const puts = settingsPuts(page);
  const chain = ['pi:fixture/swift', 'pi:fixture/plain', 'antigravity:gemini-4-neon-low', 'pi:fixture/unreported:high', 'claude:opus:max'];
  const build = await openStep(page, effortCatalogs, { models: chain });
  const rows = build.locator('.pf-settings-candidates > li');
  await expect(rows).toHaveCount(5);
  const rowOf = (text: RegExp) => rows.filter({ hasText: text });
  const swift = rowOf(/Fast Model/);
  const plain = rowOf(/Plain Model/);
  const antigravity = rowOf(/Gemini 4 Neon Low/);
  const unreported = rowOf(/Unreported Model/);
  const claude = rowOf(/opus/);
  await expect(swift.getByRole('button', { name: '选择 Effort', exact: true })).toHaveText('Effort 默认');
  await expect(unreported.getByRole('button', { name: '选择 Effort', exact: true })).toHaveText('Effort 高');
  await expect(plain.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  await expect(antigravity.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  await expect(claude.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  await expect(rows.locator('[data-picker="effort"]')).toHaveCount(2);
  await expect(claude).toContainText('未在已配置的模型中');
  await expect(claude).toContainText('思考 最高');
  await unreported.getByRole('button', { name: '选择 Effort', exact: true }).click();
  await expect(page.getByRole('listbox').getByRole('option')).toHaveText([/^默认/, /^高/]);
  await page.keyboard.press('Escape');
  await build.getByRole('button', { name: '调整候选顺序：Fast Model · fixture' }).press('End');
  await expect.poll(() => puts.length).toBe(1);
  const saved = (puts[0]!.settings as { workflows: { develop: { step: { build: { models: string[] } } } } }).workflows.develop.step.build.models;
  expect(saved).toEqual(['pi:fixture/plain', 'antigravity:gemini-4-neon-low', 'pi:fixture/unreported:high', 'claude:opus:max', 'pi:fixture/swift']);
  expect(puts[0]!.expected_rev).toBe('2');
});

test('effort by keyboard', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openStep(page, effortCatalogs, { models: ['pi:fixture/swift'] });
  const effort = build.locator('.pf-settings-candidates > li').first().getByRole('button', { name: '选择 Effort', exact: true });
  await effort.focus();
  await effort.press('Enter');
  await expect(page.getByRole('listbox')).toBeVisible();
  for (let press = 0; press < 4; press++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift:high'] } } } } }, expected_rev: '2' });
  await expect(effort).toBeFocused();
  await expect(effort).toHaveText('Effort 高');
  await effort.press('Enter');
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift'] } } } } }, expected_rev: '3' });
  await expect(effort).toBeFocused();
  await expect(effort).toHaveText('Effort 默认');
});

test('a chain row switches harness without saving half a candidate and restores the saved row', async ({ page }) => {
  const switchCatalogs = { pi: [{ id: 'swift', name: 'Fast Model', provider: 'fixture', providerName: 'fixture', efforts: ['off', 'low', 'high'] }],
    claude: [{ id: 'opus', name: 'Opus', efforts: ['low', 'medium'] }], antigravity: [] };
  const puts = settingsPuts(page);
  const models = await openAgentModels(page, switchCatalogs, ['pi:fixture/swift:high']);
  const row = models.locator('.pf-settings-candidates > li').first();
  await row.getByRole('button', { name: '选择 Effort', exact: true }).click();
  await page.getByRole('option', { name: /^高/ }).click();
  await page.waitForTimeout(100);
  expect(puts).toEqual([]);
  await row.getByRole('button', { name: '选择 Harness', exact: true }).click();
  const harnessOptions = page.getByRole('listbox').getByRole('option');
  await expect(harnessOptions).toHaveText([/^Pi/, /^Claude Code/, /^Antigravity/, /^Codex/]);
  const antigravity = harnessOptions.filter({ hasText: 'Antigravity' });
  await expect(antigravity).toBeDisabled();
  await expect(antigravity).toContainText('没有可选模型');
  await page.keyboard.press('Escape');
  await row.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: /^Claude Code/ }).click();
  await expect(row.getByRole('button', { name: '选择模型', exact: true })).toHaveText('模型 —');
  await expect(row).toContainText('选好模型后保存');
  await expect(row.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  expect(puts).toEqual([]);
  await row.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: /^Pi/ }).click();
  await expect(row.getByRole('button', { name: '选择 Effort', exact: true })).toHaveText('Effort 高');
  expect(puts).toEqual([]);
  await row.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: /^Claude Code/ }).click();
  await row.getByRole('button', { name: '选择模型', exact: true }).click();
  await page.getByRole('option', { name: /^Opus/ }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { agent: { models: ['claude:opus'] } } } }, expected_rev: '2' });
  const changed = models.locator('.pf-settings-candidates > li').first();
  await expect(changed.getByRole('button', { name: '选择模型', exact: true })).toHaveText('Opus');
  const changedEffort = changed.getByRole('button', { name: '选择 Effort', exact: true });
  await expect(changedEffort).toHaveText('Effort 默认');
  await changedEffort.click();
  await page.getByRole('option', { name: /^默认/ }).click();
  await page.route('**/api/projects/default/polyforge/settings', route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 403, json: { error: '只有项目维护者或管理员能修改项目设置。' } }) : route.continue(), { times: 1 });
  await changedEffort.click();
  await page.getByRole('option', { name: /^低/ }).click();
  await expect(changed.getByRole('alert')).toHaveText('只有项目维护者或管理员能修改项目设置。');
  await expect(changedEffort).toHaveText('Effort 默认');
  await expect(changedEffort).toBeFocused();
  expect(puts.length).toBe(2);
});

test('a saved harness stays selectable when its catalog is unread and returns to its saved row', async ({ page }) => {
  const catalogs = { pi: [{ id: 'swift', name: 'Fast Model', provider: 'fixture', providerName: 'fixture', efforts: ['off', 'low', 'high'] }], claude: [] };
  const puts = settingsPuts(page);
  const models = await openAgentModels(page, catalogs, ['claude:opus:max']);
  const row = models.locator('.pf-settings-candidates > li').first();
  await expect(row).toContainText('思考 最高');
  await row.getByRole('button', { name: '选择 Harness', exact: true }).click();
  const harnessOptions = page.getByRole('listbox').getByRole('option');
  await expect(harnessOptions.filter({ hasText: 'Claude Code' })).toBeEnabled();
  await page.getByRole('option', { name: /^Pi/ }).click();
  await expect(row.getByRole('button', { name: '选择模型', exact: true })).toHaveText('模型 —');
  await expect(row).toContainText('选好模型后保存');
  await row.getByRole('button', { name: '选择 Harness', exact: true }).click();
  const claudeOption = page.getByRole('listbox').getByRole('option').filter({ hasText: 'Claude Code' });
  await expect(claudeOption).toBeEnabled();
  await claudeOption.click();
  await expect(row.getByRole('button', { name: '选择 Harness', exact: true })).toHaveText('Claude Code');
  await expect(row).toContainText('思考 最高');
  expect(puts).toEqual([]);
});

test('clearing an effort falls back to the model picker and keeps later reorder focus', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openStep(page, effortCatalogs, { models: ['pi:fixture/unreported:high', 'pi:fixture/swift'] });
  const rows = build.locator('.pf-settings-candidates > li');
  const unreported = rows.filter({ hasText: 'Unreported Model' });
  await unreported.getByRole('button', { name: '选择 Effort', exact: true }).click();
  await page.getByRole('listbox').getByRole('option', { name: /^默认/ }).click();
  await expect.poll(() => puts.length).toBe(1);
  await expect(unreported.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  await expect(unreported.getByRole('button', { name: '选择模型', exact: true })).toBeFocused();
  const handle = build.getByRole('button', { name: '调整候选顺序：Fast Model · fixture' });
  await handle.focus();
  await handle.press('Home');
  await expect.poll(() => puts.length).toBe(2);
  await expect(handle).toBeFocused();
});

test('old rows with the same model and different efforts stay separate until removed', async ({ page }) => {
  const puts = settingsPuts(page);
  const models = await openAgentModels(page, effortCatalogs, ['pi:fixture/swift:high', 'pi:fixture/swift:low']);
  const rows = models.locator('.pf-settings-candidates > li');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByRole('button', { name: '选择 Effort', exact: true })).toHaveText('Effort 高');
  await expect(rows.nth(1).getByRole('button', { name: '选择 Effort', exact: true })).toHaveText('Effort 低');
  await rows.nth(1).getByRole('button', { name: '调整候选顺序：Fast Model · fixture · 思考 低' }).press('Home');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { agent: { models: ['pi:fixture/swift:low', 'pi:fixture/swift:high'] } } } }, expected_rev: '2' });
  await rows.nth(1).getByRole('button', { name: '删除 Fast Model · fixture · 思考 高' }).click();
  await page.getByRole('dialog', { name: '从智能体的模型里删除？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { agent: { models: ['pi:fixture/swift:low'] } } } }, expected_rev: '3' });
});

test('an unreadable catalog keeps a stored effort as text without a dropdown', async ({ page }) => {
  await page.route('**/api/settings', async route => {
    const response = await route.fetch();
    const { harnessCatalogs: _unread, ...rest } = await response.json();
    await route.fulfill({ response, json: rest });
  });
  const row = (await openAgentModels(page, undefined, ['pi:fixture/swift:high'])).locator('.pf-settings-candidates > li').first();
  await expect(row).toContainText('思考 高');
  await expect(row).toContainText('未在已配置的模型中');
  await expect(row.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
});

test('a step chain follows the host default, copies it on 单独设置, and deletes the key on 改回跟随主机', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openStep(page, effortCatalogs, undefined, [{ id: 'default', name: 'default', candidates: ['pi:gateway-fixture/swift'] }]);
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机 · Gateway Model · gateway-fixture');
  await build.getByRole('button', { name: '单独设置', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: {
    models: ['pi:gateway-fixture/swift'] } } } } }, expected_rev: '2' });
  await expect(build.locator('.pf-settings-candidates > li').first()).toContainText('Gateway Model');
  await build.getByRole('button', { name: '改回跟随主机', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: {}, expected_rev: '3' });
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机 · Gateway Model · gateway-fixture');
});

test('a stored empty chain says what no model means instead of looking like follow', async ({ page }) => {
  const build = await openStep(page, effortCatalogs, { models: [] }, [{ id: 'default', name: 'default', candidates: ['pi:gateway-fixture/swift'] }]);
  await expect(build.getByText('没有模型：直接用 Pi 默认模型，不跟随主机。')).toBeVisible();
  await expect(build.locator('[data-follow]')).toHaveCount(0);
  await expect(build.getByRole('button', { name: '改回跟随主机', exact: true })).toBeVisible();
});

test('expanding an empty host default chain on a step adds a model and removing the last one returns to follow with the key deleted', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openStep(page, effortCatalogs, undefined, [{ id: 'default', name: 'default', candidates: [] }]);
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机 · Pi 默认模型');
  await build.getByRole('button', { name: '单独设置', exact: true }).click();
  await expect(build.getByText('尚未选择模型，当前仍跟随主机。')).toBeVisible();
  await expect(build.getByText(/^没有模型/)).toHaveCount(0);
  await build.getByRole('button', { name: '添加模型', exact: true }).click();
  const add = build.getByRole('group', { name: '添加模型', exact: true });
  await add.getByRole('checkbox', { name: /^Fast Model/ }).check();
  await add.getByRole('checkbox', { name: /^Fast Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: {
    models: ['pi:fixture/swift'] } } } } }, expected_rev: '2' });
  await build.getByRole('button', { name: /^删除 / }).click();
  await page.getByRole('dialog', { name: '从步骤 build 删除模型？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: {}, expected_rev: '3' });
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机 · Pi 默认模型');
});

test('expanding an unread host default chain on a step adds a model and removing the last one returns to follow with the key deleted', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openStep(page);
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机');
  await build.getByRole('button', { name: '单独设置', exact: true }).click();
  await expect(build.getByText('尚未选择模型，当前仍跟随主机。')).toBeVisible();
  await expect(build.getByText(/^没有模型/)).toHaveCount(0);
  await build.getByRole('button', { name: '添加模型', exact: true }).click();
  const add = build.getByRole('group', { name: '添加模型', exact: true });
  await add.getByRole('checkbox', { name: /^Fast Model/ }).check();
  await add.getByRole('checkbox', { name: /^Fast Model/ }).press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: {
    models: ['pi:fixture/swift'] } } } } }, expected_rev: '2' });
  await build.getByRole('button', { name: /^删除 / }).click();
  await page.getByRole('dialog', { name: '从步骤 build 删除模型？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: {}, expected_rev: '3' });
  await expect(build.locator('[data-follow]')).toHaveText('跟随主机');
});

test('an undeclared stored empty-string param shows 空值 and is deleted in one click', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openStep(page, effortCatalogs, { params: { legacy: '' } });
  const legacy = build.getByLabel('legacy', { exact: true });
  await expect(legacy).toHaveValue('');
  await expect(legacy).toHaveAttribute('placeholder', '空值');
  const remove = build.getByRole('button', { name: '删除 legacy', exact: true });
  await expect(remove).toHaveText('');
  expect((await remove.boundingBox())!.width).toBe(28);
  await build.locator('.pf-set-row').filter({ hasText: 'legacy' }).getByRole('button', { name: '删除 legacy', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: {}, expected_rev: '2' });
});

test('人工合并 shows only on a merge step or when stored, and turning it off removes the key', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [
    { id: 'build', run: 'session' }, { id: 'merge', run: 'tool:merge' }, { id: 'review', run: 'session' },
  ])];
  const puts = settingsPuts(page);
  await openOwn(page, { lanes, settings: { workflows: { develop: { step: { review: { by: 'human' } } } } } });
  const step = (id: string) => own(page).getByRole('region', { name: `步骤 ${id}`, exact: true });
  await expect(step('build').getByRole('switch', { name: '人工合并', exact: true })).toHaveCount(0);
  await own(page).getByRole('button', { name: '步骤 merge', exact: true }).click();
  await expect(step('merge').getByRole('switch', { name: '人工合并', exact: true })).toBeVisible();
  await own(page).getByRole('button', { name: '步骤 review', exact: true }).click();
  const reviewMerge = step('review').getByRole('switch', { name: '人工合并', exact: true });
  await expect(reviewMerge).toBeChecked();
  await reviewMerge.click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]!.settings).toEqual({});
  await expect(step('review').getByRole('switch', { name: '人工合并', exact: true })).toHaveCount(0);
});

test('on a merge step 跳过 and 人工合并 clear each other when turned on', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'merge', run: 'tool:merge' }])];
  const puts = settingsPuts(page);
  await openOwn(page, { lanes, settings: { workflows: { develop: { step: { merge: { by: 'human' } } } } } });
  const merge = own(page).getByRole('region', { name: '步骤 merge', exact: true });
  await merge.getByRole('switch', { name: '跳过', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { merge: { skip: true } } } } }, expected_rev: '2' });
  await expect(merge.getByRole('switch', { name: '人工合并', exact: true })).not.toBeChecked();
  await merge.getByRole('switch', { name: '人工合并', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { step: { merge: { by: 'human' } } } } }, expected_rev: '3' });
  await expect(merge.getByRole('switch', { name: '跳过', exact: true })).not.toBeChecked();
});

test('the model row shows only for session steps or steps with stored models, while params show for every step', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [
    { id: 'build', run: 'session' }, { id: 'publish', run: 'tool:publish' },
    { id: 'sync', run: 'tool:sync' }, { id: 'synced', run: 'tool:sync', brief: 'BRIEF.md' },
  ], { audit: 'on' })];
  await openOwn(page, { lanes, settings: { workflows: { develop: { step: { publish: { models: ['pi:fixture/swift'] } } } } } });
  const step = (id: string) => own(page).getByRole('region', { name: `步骤 ${id}`, exact: true });
  await expect(step('build').locator('[data-follow]')).toHaveText('跟随主机');
  await expect(step('build').getByLabel('audit', { exact: true })).toHaveAttribute('placeholder', 'on');
  await expect(step('build').locator('.pf-set-row').filter({ hasText: 'audit' }).locator('.pf-set-row-label')).toHaveText('audit');
  await own(page).getByRole('button', { name: '步骤 publish', exact: true }).click();
  await expect(step('publish').getByRole('button', { name: '改回跟随主机', exact: true })).toBeVisible();
  await expect(step('publish').getByLabel('audit', { exact: true })).toHaveCount(1);
  await own(page).getByRole('button', { name: '步骤 sync', exact: true }).click();
  await expect(step('sync').locator('[data-follow]')).toHaveCount(0);
  await expect(step('sync').getByRole('button', { name: '单独设置', exact: true })).toHaveCount(0);
  await expect(step('sync').getByLabel('audit', { exact: true })).toHaveCount(1);
  await own(page).getByRole('button', { name: '步骤 synced', exact: true }).click();
  await expect(step('synced').locator('[data-follow]')).toHaveText('跟随主机');
});

test('step params follow lane declarations: stored undeclared values stay, clearing deletes the key, stored empty strings stay', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }], { audit: 'on', mode: 'fast' })];
  const puts = settingsPuts(page);
  await openOwn(page, { lanes, settings: { workflows: { develop: { step: { build: { params: { audit: '', legacy: 'x' } } } } } } });
  const build = own(page).getByRole('region', { name: '步骤 build', exact: true });
  const audit = build.getByLabel('audit', { exact: true });
  const mode = build.getByLabel('mode', { exact: true });
  const legacy = build.getByLabel('legacy', { exact: true });
  await expect(audit).toHaveValue('');
  await expect(audit).toHaveAttribute('placeholder', '空值');
  await expect(mode).toHaveValue('');
  await expect(mode).toHaveAttribute('placeholder', 'fast');
  await expect(legacy).toHaveValue('x');
  await mode.fill('slow');
  await mode.press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  await expect(build.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: {
    params: { audit: '', legacy: 'x', mode: 'slow' } } } } } }, expected_rev: '2' });
  await legacy.fill('');
  await legacy.press('Enter');
  await expect.poll(() => puts.length).toBe(2);
  await expect(build.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(puts[1]).toEqual({ settings: { workflows: { develop: { step: { build: {
    params: { audit: '', mode: 'slow' } } } } } }, expected_rev: '3' });
  await audit.fill('off');
  await audit.press('Enter');
  await expect.poll(() => puts.length).toBe(3);
  await expect(build.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(puts[2]).toEqual({ settings: { workflows: { develop: { step: { build: {
    params: { audit: 'off', mode: 'slow' } } } } } }, expected_rev: '4' });
  await audit.fill('');
  await audit.press('Enter');
  await expect.poll(() => puts.length).toBe(4);
  await expect(build.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(puts[3]).toEqual({ settings: { workflows: { develop: { step: { build: {
    params: { mode: 'slow' } } } } } }, expected_rev: '5' });
});

test('two workflows keep same-named steps apart, the steps switch one card, and saving keeps the other keys and each one\'s agent', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }, { id: 'review', run: 'session' }]),
    workflowLane('demo', 'workspace', [{ id: 'build', run: 'session' }])];
  const develop = { agent: { note: '先跑测试' }, step: { build: { models: ['pi:gateway-fixture/swift'], skip: true }, review: { by: 'human' } } };
  const demo = { agent: { note: '另一条', models: ['pi:fixture/swift'] } };
  const puts = settingsPuts(page);
  await openOwn(page, { lanes, settings: { workflows: { develop, demo: { ...demo, step: { build: { params: { mode: 'local' } } } } } } });
  await expect(foldOf(page)).toContainText('有补充说明 · 已修改 build、review');
  await expect(step(page, 'build').getByRole('switch', { name: '跳过', exact: true })).toBeChecked();
  await expect(step(page, 'build').getByLabel('mode', { exact: true })).toHaveCount(0);
  await expect(own(page).getByRole('button', { name: '步骤 review', exact: true })).toHaveAttribute('data-marked', 'true');
  await own(page).getByRole('button', { name: '步骤 review', exact: true }).click();
  await expect(step(page, 'build')).toHaveCount(0);
  await expect(step(page, 'review').getByRole('switch', { name: '人工合并', exact: true })).toBeChecked();
  await showFlow(page, 'demo');
  await foldOf(page).click();
  await expect(step(page, 'build').getByLabel('mode', { exact: true })).toHaveValue('local');
  await step(page, 'build').getByRole('switch', { name: '跳过', exact: true }).click();
  await expect.poll(() => puts).toEqual([{ settings: { workflows: { develop, demo: { ...demo, step: { build: { params: { mode: 'local' }, skip: true } } } } }, expected_rev: '2' }]);
  await step(page, 'build').getByRole('switch', { name: '跳过', exact: true }).click();
  await step(page, 'build').getByRole('button', { name: '删除 mode', exact: true }).click();
  await expect.poll(() => puts[2]).toEqual({ settings: { workflows: { develop, demo } }, expected_rev: '4' });
});

test('deleting a declared param after saving a value clears the field to the lane default', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }], { audit: 'on' })];
  const puts = settingsPuts(page);
  await openOwn(page, { lanes, settings: {} });
  const build = own(page).getByRole('region', { name: '步骤 build', exact: true });
  const audit = build.getByLabel('audit', { exact: true });
  await expect(audit).toHaveValue('');
  await expect(audit).toHaveAttribute('placeholder', 'on');
  await audit.fill('off');
  await audit.press('Enter');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({ settings: { workflows: { develop: { step: { build: { params: { audit: 'off' } } } } } }, expected_rev: '2' });
  await build.locator('.pf-set-row').filter({ hasText: 'audit' }).getByRole('button', { name: '删除 audit', exact: true }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ settings: {}, expected_rev: '3' });
  await expect(audit).toHaveValue('');
  await expect(audit).toHaveAttribute('placeholder', 'on');
});

test('a failed param delete shows the error on that row', async ({ page }) => {
  const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }], { audit: 'on' })];
  await openOwn(page, { lanes, settings: { workflows: { develop: { step: { build: { params: { audit: 'off' } } } } } } });
  const build = own(page).getByRole('region', { name: '步骤 build', exact: true });
  const row = build.locator('.pf-set-row').filter({ hasText: 'audit' });
  await page.request.post('/__fixture/projects', { data: { profile: 'default', project: 'polyforge', settings: {}, settings_rev: 5 } });
  await row.getByRole('button', { name: '删除 audit', exact: true }).click();
  await expect(row.getByRole('alert')).toHaveText('项目设置已被他人修改，已重新读取，请重试。');
});

test('quick changes of one project\'s settings are written one after another, each over the one before', async ({ page }) => {
  const puts = settingsPuts(page);
  await openOwn(page, { lanes: [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }, { id: 'review', run: 'session' }], { audit: 'on' })] });
  let answer = () => {};
  const held = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/projects/default/polyforge/settings', async route => {
    if (route.request().method() === 'PUT') await held;
    await route.fallback();
  });
  await turnAuditOff(page, 'build');
  await own(page).getByRole('button', { name: '步骤 review', exact: true }).click();
  await turnAuditOff(page, 'review');
  await expect.poll(() => puts.length).toBe(1);
  await expect(step(page, 'review').getByRole('switch', { name: '跳过', exact: true })).toBeDisabled();
  answer();
  await expect.poll(() => puts.map(put => put.expected_rev)).toEqual(['2', '3']);
  expect(puts[1].settings).toEqual({ workflows: { develop: { step: { build: { params: { audit: 'off' } }, review: { params: { audit: 'off' } } } } } });
  await expect(step(page, 'review').getByLabel('audit', { exact: true })).toHaveValue('off');
  await expect(own(page).getByRole('alert')).toHaveCount(0);
});

test('a followed model stays on one line with 「单独设置」 where both fit, and wraps at its 「·」 only', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 853 });
  await openOwn(page, { tiers: [{ id: 'default', name: 'default', candidates: ['claude:default:high'] }],
    harnessCatalogs: { claude: [{ id: 'default', name: 'Default (recommended)', provider: 'claude', providerName: 'Claude Code', efforts: ['low', 'high'] }] } });
  const row = agentModels(page), value = row.locator('[data-follow]');
  const text = '跟随默认 · Default (recommended) · Claude Code · 思考 高';
  await expect(value).toHaveText(text);
  const lines = () => value.evaluate(element => {
    const found: { top: number; text: string }[] = [], range = document.createRange();
    for (const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT); walk.nextNode();) {
      const node = walk.currentNode as Text;
      for (let at = 0; at < node.length; at++) {
        range.setStart(node, at);
        range.setEnd(node, at + 1);
        const { top, width } = range.getBoundingClientRect();
        if (!width) continue;
        if (!found.length || top > found.at(-1)!.top + 6) found.push({ top, text: '' });
        found.at(-1)!.text += node.data[at];
      }
    }
    return found.map(line => line.text.trim());
  });
  expect(await lines()).toEqual([text]);
  const [shown, button] = await Promise.all([value, row.getByRole('button', { name: '单独设置', exact: true })].map(part => part.boundingBox()));
  expect(button!.x).toBeGreaterThan(shown!.x + shown!.width);
  expect(button!.y).toBeLessThan(shown!.y + shown!.height);
  await page.setViewportSize({ width: 390, height: 853 });
  const wrapped = await lines();
  expect(wrapped.length).toBeGreaterThan(1);
  for (const line of wrapped.slice(0, -1)) expect(line).toMatch(/·$/);
  expect(wrapped.join(' ')).toBe(text);
});

const mergeLanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }, { id: 'merge', run: 'tool:merge' }], { audit: 'on' })];
const skip = (page: Page, id: string) => step(page, id).getByRole('switch', { name: '跳过', exact: true });
const pick = (page: Page, id: string) => own(page).getByRole('button', { name: `步骤 ${id}`, exact: true }).click();

async function turnAuditOff(page: Page, id: string) {
  const audit = step(page, id).getByLabel('audit', { exact: true });
  await audit.fill('off');
  await audit.press('Enter');
}

async function holdPuts(page: Page) {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/projects/default/polyforge/settings', async route => {
    if (route.request().method() === 'PUT') await held;
    await route.fallback();
  });
  return () => release();
}

test('two quick changes and a change from another window: neither is written over it, both are said to be unsaved, and trying again works', async ({ page }) => {
  const puts = settingsPuts(page);
  await openOwn(page, { lanes: mergeLanes });
  const release = await holdPuts(page);
  await turnAuditOff(page, 'build');
  await pick(page, 'merge');
  await turnAuditOff(page, 'merge');
  await expect.poll(() => puts.length).toBe(1);
  const theirs = { workflows: { develop: { step: { merge: { by: 'human' } } } } };
  expect((await seedProject(page, theirs, 7)).ok()).toBe(true);
  release();
  const row = foldOf(page);
  await expect(row).toContainText('步骤 build 保存失败：项目设置已被他人修改，已重新读取，请重试。');
  await expect(row).toContainText('步骤 merge 保存失败：项目设置已被他人修改，已重新读取，请重试。');
  await expect(step(page, 'merge').getByRole('switch', { name: '人工合并', exact: true })).toBeChecked();
  expect(puts.map(put => put.expected_rev)).toEqual(['2']);

  await pick(page, 'build');
  await turnAuditOff(page, 'build');
  await expect.poll(() => puts[1]).toEqual({ settings: { workflows: { develop: { step: { merge: { by: 'human' }, build: { params: { audit: 'off' } } } } } }, expected_rev: '7' });
  await expect(row).not.toContainText('步骤 build 保存失败');
  await expect(row).toContainText('步骤 merge 保存失败');
});

test('one switch pressed twice while another window changes it: the other window\'s setting stays', async ({ page }) => {
  const puts = settingsPuts(page);
  await openOwn(page, { lanes: mergeLanes });
  const release = await holdPuts(page);
  await pick(page, 'merge');
  const human = step(page, 'merge').getByRole('switch', { name: '人工合并', exact: true });
  await human.click();
  await expect.poll(() => puts.length).toBe(1);
  await human.evaluate((input: HTMLInputElement) => input.click());
  const theirs = { workflows: { develop: { step: { merge: { by: 'human' } } } } };
  expect((await seedProject(page, theirs, 7)).ok()).toBe(true);
  release();
  await expect(foldOf(page)).toContainText('步骤 merge 保存失败：项目设置已被他人修改，已重新读取，请重试。');
  await expect(human).toBeEnabled();
  await expect(human).toBeChecked();
  expect(puts.map(put => put.expected_rev)).toEqual(['2']);
});

test('a change that could not be saved stays named on its project after another step is chosen and the project is folded', async ({ page }) => {
  await openOwn(page, { lanes: mergeLanes });
  await page.route('**/api/projects/default/polyforge/settings', route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 500, json: { error: '磁盘满了。' } }) : route.fallback());
  await skip(page, 'build').click();
  await pick(page, 'merge');
  await expect(foldOf(page)).toContainText('步骤 build 保存失败：磁盘满了。');
  await foldOf(page).click();
  await expect(note(page)).toHaveCount(0);
  await expect(foldOf(page)).toContainText('步骤 build 保存失败：磁盘满了。');
});

test('settings this host no longer has that cannot be deleted say why in the question, which can be answered again', async ({ page }) => {
  await openFlow(page, { settings: { workflows: { gone: { agent: { note: '旧的' } } } } });
  let fail = true;
  await page.route('**/api/projects/default/polyforge/settings', route => fail && route.request().method() === 'PUT'
    ? route.fulfill({ status: 500, json: { error: '磁盘满了。' } }) : route.fallback());
  await own(page).getByRole('button', { name: '删除 polyforge：gone', exact: true }).click();
  const ask = page.getByRole('dialog', { name: '删除 polyforge：gone 的单独设置？', exact: true });
  await ask.getByRole('button', { name: '删除', exact: true }).click();
  await expect(ask.getByRole('alert')).toHaveText('磁盘满了。');
  fail = false;
  await ask.getByRole('button', { name: '删除', exact: true }).click();
  await expect(ask).toHaveCount(0);
  await expect(own(page).getByRole('list', { name: '此主机不可用的设置', exact: true })).toHaveCount(0);
});

test('a project told to use no model of its own keeps saying so when its note changes', async ({ page }) => {
  const puts = settingsPuts(page);
  await openOwn(page, { settings: { workflows: { develop: { agent: { models: [] } } } } });
  await expect(foldOf(page)).toContainText('Pi 默认模型');
  await note(page).fill('先问我。');
  await saveNote(page).click();
  await expect.poll(() => puts.map(put => put.settings)).toEqual([{ workflows: { develop: { agent: { models: [], note: '先问我。' } } } }]);
  await expect(agentModels(page)).toContainText('没有模型：直接用 Pi 默认模型');
});

test('a note is saved by its button only, and one not saved yet is still there after folding and choosing another project', async ({ page }) => {
  const puts = settingsPuts(page);
  await openOwn(page);
  await expect(saveNote(page)).toBeDisabled();
  await note(page).fill('第一行');
  await note(page).press('Enter');
  await note(page).pressSequentially('第二行');
  await foldOf(page).click();
  await expect(foldOf(page)).toContainText('补充说明未保存');
  await addProject(page, 'workbench');
  await expect(note(page)).toHaveValue('');
  await foldOf(page).click();
  await expect(note(page)).toHaveValue('第一行\n第二行');
  expect(puts).toEqual([]);
  await saveNote(page).click();
  await expect.poll(() => puts.map(put => put.settings)).toEqual([{ workflows: { develop: { agent: { note: '第一行\n第二行' } } } }]);
  await expect(foldOf(page)).not.toContainText('还没保存');
  await expect(saveNote(page)).toBeDisabled();
});

test('a project note waits for the save to finish before accepting another edit', async ({ page }) => {
  await openOwn(page);
  const release = await holdPuts(page);
  await note(page).fill('草稿');
  await saveNote(page).click();
  try {
    await expect(note(page)).not.toBeEditable();
  } finally {
    release();
  }
  await expect(note(page)).toBeEditable();
  await note(page).clear();
  await expect(saveNote(page)).toBeEnabled();
});

test('switching workflows keeps project notes separate until saved', async ({ page }) => {
  const lanes = [...stepLanes, workflowLane('demo', 'workspace', [{ id: 'build', run: 'session' }])];
  await openOwn(page, { lanes });
  await note(page).fill('写给开发组');
  await showFlow(page, 'demo');
  await addProject(page);
  await expect(note(page)).toHaveValue('');
  await note(page).fill('写给演示组');
  await showFlow(page, 'develop');
  await foldOf(page).click();
  await expect(note(page)).toHaveValue('写给开发组');
});

test('a pending project save is still authoritative after switching workflows twice', async ({ page }) => {
  const lanes = [...stepLanes, workflowLane('demo', 'workspace', [{ id: 'build', run: 'session' }])];
  await openOwn(page, { lanes });
  const release = await holdPuts(page);
  await note(page).fill('保存途中切换');
  await saveNote(page).click();
  try {
    await showFlow(page, 'demo');
    await showFlow(page, 'develop');
    await foldOf(page).click();
    await expect(note(page)).not.toBeEditable();
  } finally {
    release();
  }
  await expect(note(page)).toBeEditable();
  await expect(note(page)).toHaveValue('保存途中切换');
  await expect(saveNote(page)).toBeDisabled();
});

test('workflow editor session can steer and queue messages while replying when no copy write is pending', async ({ page, request }) => {
  await openFlow(page, { lanes: teamLanes() }, 'team');
  const sent: { id: string; text: string; as: string }[] = [];
  page.on('request', req => {
    const match = /\/api\/agent\/(workflow-[^/?]+)$/.exec(new URL(req.url()).pathname);
    if (req.method() !== 'POST' || !match) return;
    const body = req.postDataJSON() as { type?: string; message?: string; streamingBehavior?: string } | null;
    if (body?.type === 'prompt' && body.message) {
      sent.push({ id: match[1]!, text: body.message, as: body.streamingBehavior ?? 'prompt' });
    }
  });
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  const state = page.locator('.session-state');
  await expect(composer).toBeVisible();

  await composer.fill('先加一个检查步骤');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(state).toHaveText('运行中');

  await composer.fill('顺便把说明写短');
  await page.getByRole('button', { name: '引导', exact: true }).click();
  await expect(composer).toHaveValue('');
  await expect.poll(() => sent.filter(item => item.as === 'steer').map(item => item.text)).toEqual(['顺便把说明写短']);

  await composer.fill('完了再补充试跑数据');
  await page.getByRole('button', { name: '排队', exact: true }).click();
  await expect(composer).toHaveValue('');
  const queue = page.getByRole('region', { name: '待发送', exact: true });
  await expect(queue.getByRole('listitem').filter({ hasText: '完了再补充试跑数据' })).toHaveAttribute('data-state', 'held');

  const sessionId = sent[0]!.id;
  expect((await request.post('/__fixture/release', { data: { id: sessionId } })).ok()).toBe(true);
  await expect.poll(() => sent.map(item => [item.text, item.as])).toEqual([
    ['先加一个检查步骤', 'prompt'],
    ['顺便把说明写短', 'steer'],
    ['完了再补充试跑数据', 'prompt'],
  ]);
  expect((await request.post('/__fixture/release', { data: { id: sessionId } })).ok()).toBe(true);
  await expect(state).toHaveText('空闲');
});

test('an unsaved project note warns on reload from the work items page, stays on return, and clears after saving or reverting', async ({ page }) => {
  const rail = page.getByRole('complementary', { name: '会话导航' });
  const workItems = () => rail.getByRole('button', { name: '工单入口', exact: true });
  const workHeading = () => page.locator('.shell-center-page').getByRole('heading', { level: 1, name: '工单', exact: true });
  const reloadBlocked = () => page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  const asked: string[] = [];
  page.on('dialog', dialog => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });

  await openOwn(page);
  await workItems().click();
  await expect(workHeading()).toBeVisible();
  expect(await reloadBlocked()).toBe(false);
  await page.reload();
  await expect(workHeading()).toBeVisible();
  expect(asked).toEqual([]);

  await showFlow(page);
  await addProject(page);
  await note(page).click();
  await note(page).fill('写一半的补充说明');
  await workItems().click();
  await expect(workHeading()).toBeVisible();
  expect(await reloadBlocked()).toBe(true);
  await page.reload({ timeout: 3000 }).catch(() => undefined);
  expect(asked).toEqual(['beforeunload']);

  await showFlow(page);
  await expect(foldOf(page)).toContainText('补充说明未保存');
  await foldOf(page).click();
  await expect(note(page)).toHaveValue('写一半的补充说明');

  await saveNote(page).click();
  await expect(saveNote(page)).toBeDisabled();
  await workItems().click();
  await expect(workHeading()).toBeVisible();
  expect(await reloadBlocked()).toBe(false);
  await page.reload();
  await expect(workHeading()).toBeVisible();
  expect(asked).toEqual(['beforeunload']);

  await showFlow(page);
  await foldOf(page).click();
  await note(page).fill('写一半的补充说明，再加一句');
  await workItems().click();
  await expect(workHeading()).toBeVisible();
  expect(await reloadBlocked()).toBe(true);

  await showFlow(page);
  await foldOf(page).click();
  await note(page).fill('写一半的补充说明');
  await expect(saveNote(page)).toBeDisabled();
  await workItems().click();
  await expect(workHeading()).toBeVisible();
  expect(await reloadBlocked()).toBe(false);
  await page.reload();
  await expect(workHeading()).toBeVisible();
  expect(asked).toEqual(['beforeunload']);
});

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const openWorkItems = async (page: Page) => {
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await expect(page.locator('.shell-center-page').getByRole('heading', { level: 1, name: '工单', exact: true })).toBeVisible();
};
const beforeUnloadPrevented = (page: Page) => page.evaluate(() => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
});

test('a project note save finishing after navigating away and back keeps the saved text and clears the reload warning', async ({ page }) => {
  const puts = settingsPuts(page);
  await openOwn(page, { settings: { workflows: { develop: { agent: { note: 'old' } } } } });
  const release = await holdPuts(page);
  await note(page).fill('original edit');
  await saveNote(page).click();
  await expect.poll(() => puts.length).toBe(1);
  try {
    await openWorkItems(page);
    await showFlow(page);
    await foldOf(page).click();
    await expect(note(page)).toHaveValue('original edit');
    const reloaded = page.waitForResponse(response =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/projects/default/polyforge/settings');
    release();
    await reloaded;
  } finally {
    release();
  }
  await expect(note(page)).toHaveValue('original edit');
  await expect(saveNote(page)).toBeDisabled();
  expect(await beforeUnloadPrevented(page)).toBe(false);
  await openWorkItems(page);
  expect(await beforeUnloadPrevented(page)).toBe(false);
});

test('a pending project drop resolving after navigating away and back preserves a newer note edit and its reload warning', async ({ page }) => {
  const puts = settingsPuts(page);
  await openOwn(page, { settings: { workflows: { develop: { agent: { note: 'old' } } } } });
  const release = await holdPuts(page);
  await own(page).getByRole('button', { name: '不再单独设置 polyforge', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  try {
    await openWorkItems(page);
    await showFlow(page);
    await foldOf(page).click();
    await note(page).fill('newer after navigation');
    const reloaded = page.waitForResponse(response =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/projects/default/polyforge/settings');
    release();
    await reloaded;
  } finally {
    release();
  }
  await expect(note(page)).toHaveValue('newer after navigation');
  await expect(saveNote(page)).toBeEnabled();
  await openWorkItems(page);
  expect(await beforeUnloadPrevented(page)).toBe(true);
  await showFlow(page);
  await expect(foldOf(page)).toContainText('补充说明未保存');
  await foldOf(page).click();
  await expect(note(page)).toHaveValue('newer after navigation');
});

test('a project note edited before leaving warns on conflict when another writer updates it, without overwriting until retried', async ({ page }) => {
  const puts = settingsPuts(page);
  await openOwn(page, { settings: { workflows: { develop: { agent: { note: 'old' } } } } });
  await note(page).fill('original edit');
  await openWorkItems(page);
  expect((await seedProject(page, { workflows: { develop: { agent: { note: 'saved elsewhere' } } } }, 7)).ok()).toBe(true);
  await showFlow(page);
  await foldOf(page).click();
  await expect(note(page)).toHaveValue('original edit');
  await saveNote(page).click();
  await expect(projectOf(page).getByRole('alert')).toHaveText('补充说明 保存失败：项目设置已被他人修改，已重新读取，请重试。');
  expect(puts).toEqual([]);
  await expect(note(page)).toHaveValue('original edit');
  expect(await beforeUnloadPrevented(page)).toBe(true);
  await saveNote(page).click();
  await expect.poll(() => puts).toEqual([{ settings: { workflows: { develop: { agent: { note: 'original edit' } } } }, expected_rev: '7' }]);
  await expect(projectOf(page).getByRole('alert')).toHaveCount(0);
  await expect(saveNote(page)).toBeDisabled();
  expect(await beforeUnloadPrevented(page)).toBe(false);
});

const stepAccessLanes = [workflowLane('develop', 'factory', [
  { id: 'build', run: 'session' },
  { id: 'research', run: 'session', access: { network: 'open' } },
])];
const agyStepCatalogs = {
  claude: [{ id: 'm1', name: 'Model 1', efforts: ['low', 'high'] }],
  pi: [
    { id: 'swift', name: 'Fast Model', provider: 'fixture', providerName: 'fixture', efforts: ['off', 'low', 'high'] },
    { id: 'spare', name: 'Spare Model', provider: 'fixture', providerName: 'fixture', efforts: ['off', 'low', 'high'] },
  ],
  antigravity: [
    { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low', provider: 'antigravity', providerName: 'Antigravity' },
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon High', provider: 'antigravity', providerName: 'Antigravity' },
  ],
};
const agyShortReason = '这一步没开联网，Antigravity 用不了';
const agyStepRefusal = '这一步没开联网，Antigravity 关不掉联网搜索，不能用 antigravity:gemini-4-neon-low。在工作流里给这一步写 access: {network: open}，或换模型。';
const threeModelChain = ['claude:m1', 'antigravity:gemini-4-neon-low', 'pi:fixture/swift'];

async function openStepWithAccess(page: Page, stepId: 'build' | 'research', models: string[] = threeModelChain) {
  await openOwn(page, {
    lanes: stepAccessLanes,
    harnessCatalogs: agyStepCatalogs,
    settings: { workflows: { develop: { step: { [stepId]: { models } } } } },
  });
  if (stepId !== 'build') await own(page).getByRole('button', { name: `步骤 ${stepId}`, exact: true }).click();
  return step(page, stepId);
}

test('workflow project step marks unusable Antigravity, blocks new picks, and allows reordering or switching usable models', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openStepWithAccess(page, 'build');
  const rows = build.locator('.pf-settings-candidates > li');
  await expect(rows).toHaveCount(3);
  const claudeRow = rows.nth(0);
  const agyRow = rows.nth(1);
  const piRow = rows.nth(2);

  await expect(agyRow).toHaveAttribute('data-unavailable', 'true');
  await expect(agyRow).toContainText('不可用');
  await expect(agyRow).toContainText(agyShortReason);

  await build.getByRole('button', { name: '添加模型', exact: true }).click();
  const add = build.getByRole('group', { name: '添加模型', exact: true });
  await expect(add.getByRole('checkbox', { name: /^Gemini 4 Neon High/ })).toBeDisabled();
  await expect(add.locator('li[data-unavailable="true"]')).toContainText(agyShortReason);
  await add.getByRole('button', { name: '撤销修改' }).click();

  await claudeRow.getByRole('button', { name: '选择 Harness', exact: true }).click();
  const agyHarness = page.getByRole('listbox').getByRole('option', { name: /Antigravity/ });
  await expect(agyHarness).toBeDisabled();
  await expect(agyHarness).toContainText(agyShortReason);
  await page.keyboard.press('Escape');

  await agyRow.getByRole('button', { name: '选择模型', exact: true }).click();
  const modelOptions = page.getByRole('listbox').getByRole('option');
  await expect(modelOptions).toHaveCount(1);
  await expect(modelOptions.first()).toContainText('Gemini 4 Neon Low');
  await page.keyboard.press('Escape');

  await piRow.getByRole('button', { name: /^调整候选顺序/ }).press('Home');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({
    settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift', 'claude:m1', 'antigravity:gemini-4-neon-low'] } } } } },
    expected_rev: '2',
  });

  const movedAgyRow = build.locator('.pf-settings-candidates > li').nth(2);
  await expect(movedAgyRow).toContainText('Gemini 4 Neon Low');
  await movedAgyRow.getByRole('button', { name: '选择 Harness', exact: true }).click();
  const ownAgyHarness = page.getByRole('listbox').getByRole('option', { name: /Antigravity/ });
  await expect(ownAgyHarness).toBeDisabled();
  await expect(ownAgyHarness).toContainText(agyShortReason);
  await page.getByRole('option', { name: /^Pi/ }).click();
  await expect(movedAgyRow.getByRole('button', { name: '选择模型', exact: true })).toHaveText('模型 —');
  await movedAgyRow.getByRole('button', { name: '选择模型', exact: true }).click();
  await page.getByRole('option', { name: /^Spare Model/ }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({
    settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift', 'claude:m1', 'pi:fixture/spare'] } } } } },
    expected_rev: '3',
  });
});

test('workflow project step refuses promoting Antigravity to primary on the frontend without sending PUT', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openStepWithAccess(page, 'build');
  const agyRow = build.locator('.pf-settings-candidates > li').nth(1);
  await agyRow.getByRole('button', { name: /^调整候选顺序/ }).press('ArrowUp');
  await expect(agyRow.getByRole('alert')).toHaveText(agyStepRefusal);
  expect(puts).toEqual([]);
  await expect(projectOf(page).locator('.wf-own-failed')).toHaveCount(0);
});

test('workflow project step refuses deleting primary when it would promote Antigravity, while deleting Antigravity succeeds', async ({ page }) => {
  const puts = settingsPuts(page);
  const build = await openStepWithAccess(page, 'build');
  await build.locator('.pf-settings-candidates > li').nth(0).getByRole('button', { name: /^删除 / }).click();
  const dialog = page.getByRole('dialog', { name: '从步骤 build 删除模型？' });
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveText(agyStepRefusal);
  expect(puts).toEqual([]);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();

  await build.locator('.pf-settings-candidates > li').nth(1).getByRole('button', { name: /^删除 / }).click();
  const removeAgy = page.getByRole('dialog', { name: '从步骤 build 删除模型？' });
  await removeAgy.getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({
    settings: { workflows: { develop: { step: { build: { models: ['claude:m1', 'pi:fixture/swift'] } } } } },
    expected_rev: '2',
  });
});

test('workflow project step allows Antigravity when step access opens network', async ({ page }) => {
  const puts = settingsPuts(page);
  const research = await openStepWithAccess(page, 'research');
  const rows = research.locator('.pf-settings-candidates > li');
  const agyRow = rows.nth(1);
  await expect(agyRow).not.toHaveAttribute('data-unavailable', 'true');
  await expect(agyRow).not.toContainText('不可用');

  await research.getByRole('button', { name: '添加模型', exact: true }).click();
  const add = research.getByRole('group', { name: '添加模型', exact: true });
  await expect(add.getByRole('checkbox', { name: /^Gemini 4 Neon High/ })).toBeEnabled();
  await add.getByRole('button', { name: '撤销修改' }).click();

  await agyRow.getByRole('button', { name: '选择 Harness', exact: true }).click();
  const openAgyHarness = page.getByRole('listbox').getByRole('option', { name: /^Antigravity/ });
  await expect(openAgyHarness).toBeEnabled();
  await expect(openAgyHarness).not.toContainText(agyShortReason);
  await page.keyboard.press('Escape');

  await agyRow.getByRole('button', { name: /^调整候选顺序/ }).press('ArrowUp');
  await expect.poll(() => puts.length).toBe(1);
  expect(puts[0]).toEqual({
    settings: { workflows: { develop: { step: { research: { models: ['antigravity:gemini-4-neon-low', 'claude:m1', 'pi:fixture/swift'] } } } } },
    expected_rev: '2',
  });
});

test('workflow project step refuses copying an unusable host default chain on 单独设置 without sending PUT', async ({ page }) => {
  for (const hostChain of [
    ['antigravity:gemini-4-neon-low', 'pi:fixture/swift'],
    ['claude:m1', 'antigravity:gemini-4-neon-low'],
  ]) {
    const puts = settingsPuts(page);
    await openOwn(page, {
      lanes: stepAccessLanes,
      harnessCatalogs: agyStepCatalogs,
      tiers: [{ id: 'default', name: 'default', candidates: hostChain }],
    });
    const build = step(page, 'build');
    if (hostChain[0]!.startsWith('antigravity:')) await expect(build.locator('[data-follow]')).toContainText(agyShortReason);
    await build.getByRole('button', { name: '单独设置', exact: true }).click();
    await expect(build.getByRole('alert')).toHaveText(agyStepRefusal);
    expect(puts).toEqual([]);
    await build.getByRole('button', { name: '添加模型', exact: true }).click();
    const add = build.getByRole('group', { name: '添加模型', exact: true });
    await add.getByRole('checkbox', { name: /^Fast Model/ }).check();
    await page.keyboard.press('Enter');
    await expect.poll(() => puts.length).toBe(1);
    expect(puts[0]).toEqual({
      settings: { workflows: { develop: { step: { build: { models: ['pi:fixture/swift'] } } } } },
      expected_rev: '2',
    });
    await expect(build.getByRole('alert')).toHaveCount(0);
  }

  const validPuts = settingsPuts(page);
  await openOwn(page, {
    lanes: stepAccessLanes,
    harnessCatalogs: agyStepCatalogs,
    tiers: [{ id: 'default', name: 'default', candidates: ['claude:m1', 'pi:fixture/swift'] }],
  });
  const validBuild = step(page, 'build');
  await validBuild.getByRole('button', { name: '单独设置', exact: true }).click();
  await expect.poll(() => validPuts.length).toBe(1);
  expect(validPuts[0]).toEqual({
    settings: { workflows: { develop: { step: { build: { models: ['claude:m1', 'pi:fixture/swift'] } } } } },
    expected_rev: '2',
  });
  await expect(validBuild.getByRole('alert')).toHaveCount(0);
});

test('workflow project step keeps unusable reason readable without clipping or overflow at 690px and 390px desktop widths', async ({ page }) => {
  const build = await openStepWithAccess(page, 'build');
  const agyRow = build.locator('.pf-settings-candidates > li[data-unavailable="true"]');
  await expect(agyRow).toContainText(agyShortReason);
  for (const width of [690, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const metrics = await agyRow.evaluate(node => {
      const candidate = node.querySelector<HTMLElement>('.pf-settings-candidate')!;
      const note = candidate.querySelector<HTMLElement>('.pf-settings-muted')!;
      const rowRect = candidate.getBoundingClientRect();
      const noteRect = note.getBoundingClientRect();
      const style = getComputedStyle(note);
      return {
        rowClientWidth: candidate.clientWidth,
        rowScrollWidth: candidate.scrollWidth,
        noteClientWidth: note.clientWidth,
        noteScrollWidth: note.scrollWidth,
        noteHeight: noteRect.height,
        noteRight: noteRect.right,
        rowRight: rowRect.right,
        overflowX: style.overflowX,
        textOverflow: style.textOverflow,
      };
    });
    expect(metrics.noteClientWidth, `width ${width}`).toBeGreaterThanOrEqual(150);
    expect(metrics.noteScrollWidth, `width ${width}`).toBeLessThanOrEqual(metrics.noteClientWidth + 1);
    expect(metrics.noteHeight, `width ${width}`).toBeLessThan(120);
    expect(metrics.rowScrollWidth, `width ${width}`).toBeLessThanOrEqual(metrics.rowClientWidth + 1);
    expect(metrics.noteRight, `width ${width}`).toBeLessThanOrEqual(metrics.rowRight + 1);
    expect(metrics.overflowX, `width ${width}`).not.toBe('hidden');
    expect(metrics.textOverflow, `width ${width}`).not.toBe('ellipsis');
  }
});
