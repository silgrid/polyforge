// carries: packages/ui/src/kit/library/*, packages/ui/src/kit/shares/*, packages/ui/src/session/agents/page/*, packages/ui/src/session/agents/AgentMenu.tsx, packages/ui/src/session/skills/page/*
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { box as agentBox, button as agentBtn, detail as agentDetail, editor as agentEditor, history as agentHistory, list as agentList, main as agentMain, notes, open as openAgents, row as agentRow, save as agentSave, saveMenu as agentSaveMenu, told as agentTold, version as agentVersion } from './agents-fixture.ts';
import { body as skillBody, button as skillBtn, detail as skillDetail, editor as skillEditor, head as skillHead, history as skillHistory, list as skillList, main as skillMain, open as openSkills, row as skillRow, saveMenu as skillSaveMenu, text as skillText, told as skillTold, version as skillVersion } from './skills-fixture.ts';

test.use({ viewport: { width: 1360, height: 900 } });

const dialog = (page: Page) => page.getByRole('dialog');
const tab = (page: Page, name: '此主机' | 'AIHub 公开') => page.getByRole('tab', { name, exact: true });

const twoHubs = [{ hub: 'team' }, { hub: 'partner' }];
const sharedAgentRow = {
  hub: 'team',
  kind: 'agent',
  user_id: 'usr_xiaoman',
  user_name: '小满',
  item: 'api-check',
  name: '接口巡检',
  note: '发版前核对接口契约',
  version: '20261230.1',
  shared_at: '2026-12-30T10:20:00Z',
  content: { note: '发版前核对接口契约', opening: '先看最近的接口改动。', prompt: '逐条核对 OpenAPI 和真实返回值。' },
};
const conflictAgentRow = {
  hub: 'partner',
  kind: 'agent',
  user_id: 'usr_xiaoman',
  user_name: '小满',
  item: 'notes-other',
  name: '整理发布说明',
  note: '队友版的发布说明整理',
  version: '20261230.2',
  shared_at: '2026-12-30T09:00:00Z',
  content: { note: '队友版的发布说明整理', prompt: '按模块写发布说明。' },
};
const sharedSkillRow = {
  hub: 'team',
  kind: 'skill',
  user_id: 'usr_xiaoman',
  user_name: '小满',
  item: 'release-log',
  name: '发版日志检查',
  note: '发布前检查日志和告警',
  version: '20261230.1',
  shared_at: '2026-12-30T11:00:00Z',
  content: { name: '发版日志检查', when: '准备发版或排查日志遗漏时用。', text: '# 发版日志检查\n\n- 确认错误码带上下文。' },
};
const conflictSkillRow = {
  hub: 'partner',
  kind: 'skill',
  user_id: 'usr_xiaoman',
  user_name: '小满',
  item: 'ticket-talk',
  name: '队友聊票',
  note: '队友改过的聊票习惯',
  version: '20261230.2',
  shared_at: '2026-12-30T08:00:00Z',
  content: { name: '队友聊票', when: '想聊清需求时用。', text: '# 队友聊票\n\n先列风险。' },
};

test('agent: publish, replace notice, multi-hub withdraw, block overwrite, install, and rename on conflict', async ({ page }) => {
  await openAgents(page, {
    shares: { hubs: twoHubs, rows: [sharedAgentRow, conflictAgentRow] },
  });

  await expect(agentMain(page).locator('.agents-head .agents-count')).toHaveCount(0);
  await agentRow(page, '整理发布说明').click();
  await expect(agentHistory(page)).toContainText('自定义版本可公开到 AIHub；曾公开的版本不能覆盖保存。');
  const ver = agentVersion(page, '20261224.1');
  await ver.getByRole('button', { name: '公开', exact: true }).click();
  await expect(dialog(page)).toContainText('不会带上');
  await expect(dialog(page)).toContainText('模型、权限和各项目的开场消息');
  await dialog(page).getByRole('button', { name: '公开', exact: true }).click();
  await agentTold(page, '已公开到「team」，其他人现在可以查看并安装。');
  await expect(ver).toContainText('已公开');
  await expect(agentRow(page, '整理发布说明')).toContainText('已公开');
  await expect(agentDetail(page).locator('.agents-detail-head .pf-tag[data-tone="green"]')).toHaveText('已公开');

  await ver.getByRole('button', { name: '公开', exact: true }).click();
  await dialog(page).getByRole('button', { name: '公开', exact: true }).click();
  await agentTold(page, '已公开到「partner」，其他人现在可以查看并安装。');

  await agentBtn(page, '编辑').click();
  await agentBox(page, '提示词').fill('改过后的提示词。');
  await page.route('**/api/settings/agents/*/versions', route => route.fulfill({ status: 502, json: { error: '版本服务暂不可用' } }));
  await agentSave(page);
  await expect(agentSaveMenu(page).getByRole('menuitem')).toHaveText([/^新版本/]);
  await expect(agentSaveMenu(page).getByRole('menuitem', { name: /^覆盖/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.unroute('**/api/settings/agents/*/versions');

  await agentSave(page);
  await expect(agentSaveMenu(page).getByRole('menuitem')).toHaveText([/^新版本/]);
  await expect(agentSaveMenu(page).getByRole('menuitem', { name: /^覆盖/ })).toHaveCount(0);
  await expect(agentSaveMenu(page)).toContainText('公开过的版本不能覆盖，改动会保存为新版本。');
  await agentSaveMenu(page).getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(agentDetail(page).locator('.agents-detail-head .pf-tag[data-tone="green"]')).toHaveCount(0);

  const v2 = agentVersion(page, '20261231.1');
  await v2.getByRole('button', { name: '公开', exact: true }).click();
  await expect(dialog(page)).toContainText('将替换当前公开的 20261224.1。');
  await dialog(page).getByRole('button', { name: '取消', exact: true }).click();
  await ver.getByRole('button', { name: '用这个版本', exact: true }).click();
  await expect(agentDetail(page).locator('.agents-detail-head .pf-tag[data-tone="green"]')).toHaveText('已公开');

  await agentBtn(page, '删除').click();
  await expect(dialog(page)).toContainText('AIHub 上公开的版本仍在，如需取消公开请到「AIHub 公开」');
  await dialog(page).getByRole('button', { name: '取消', exact: true }).click();

  await tab(page, 'AIHub 公开').click();
  const hubNav = agentMain(page).getByRole('navigation', { name: 'AIHub 公开的智能体' });
  await expect(hubNav.getByRole('button', { name: /^整理发布说明/ }).first()).toContainText('我公开的');
  await hubNav.getByRole('combobox', { name: '按 AIHub 筛选' }).selectOption('team');
  await expect(hubNav.getByRole('button', { name: /^接口巡检/ })).toBeVisible();
  await hubNav.getByRole('button', { name: /^接口巡检/ }).click();
  await expect(agentMain(page)).toContainText('逐条核对 OpenAPI 和真实返回值。');
  await agentMain(page).getByRole('button', { name: '安装', exact: true }).click();
  await agentTold(page, '已安装「接口巡检」，可点击「去此主机查看」。');

  await hubNav.getByRole('combobox', { name: '按 AIHub 筛选' }).selectOption('all');
  await hubNav.getByRole('button', { name: /^整理发布说明/ }).last().click();
  await agentMain(page).getByRole('button', { name: '安装', exact: true }).click();
  const input = dialog(page).getByRole('textbox', { name: '安装后的名称' });
  await input.fill('');
  await expect(dialog(page).getByRole('button', { name: '安装', exact: true })).toBeDisabled();
  await input.fill('整理发布说明');
  await expect(dialog(page).getByRole('button', { name: '安装', exact: true })).toBeDisabled();
  await input.fill('整理发布说明（小满）');
  await dialog(page).getByRole('button', { name: '安装', exact: true }).click();
  await agentTold(page, '已安装为「整理发布说明（小满）」，原有的不受影响。');

  await tab(page, '此主机').click();
  const installedGroup = agentList(page).getByRole('region', { name: '已安装', exact: true });
  await expect(installedGroup.getByRole('button', { name: /^接口巡检/ })).toContainText('AIHub · 小满');
  await expect(installedGroup.getByRole('button', { name: /^接口巡检/ }).locator('.agents-face')).not.toHaveAttribute('data-own');
  await expect(installedGroup).toContainText('小满公开');
  await expect(installedGroup.getByRole('button', { name: /^整理发布说明（小满）/ })).toContainText('AIHub · 小满');

  const customGroup = agentList(page).getByRole('region', { name: '自定义', exact: true });
  await expect(customGroup.getByRole('button', { name: /^整理发布说明/ }).locator('.agents-face')).toHaveAttribute('data-own', 'true');
  await customGroup.getByRole('button', { name: /^整理发布说明/ }).click();
  await expect(agentDetail(page).getByRole('region', { name: '提示词' })).toContainText('分两组写。');
  await expect(agentDetail(page).getByRole('region', { name: '提示词' })).not.toContainText('按模块写发布说明。');

  const fold = installedGroup.getByRole('button', { name: /^已安装/ });
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await tab(page, 'AIHub 公开').click();
  await hubNav.getByRole('button', { name: /^接口巡检/ }).click();
  await agentMain(page).getByRole('button', { name: '去此主机查看', exact: true }).click();
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(agentDetail(page).getByRole('heading', { level: 1, name: '接口巡检' })).toBeVisible();

  await agentRow(page, '接口巡检').click();
  await expect(agentVersion(page, 'AIHub 20261230.1')).toBeVisible();
  await agentBtn(page, '编辑').click();
  await agentBox(page, '提示词').fill('本地补充一条。');
  await agentSave(page);
  await expect(agentSaveMenu(page).getByRole('menuitem')).toHaveText([/^新版本/]);
  await expect(agentSaveMenu(page).getByRole('menuitem', { name: /^覆盖/ })).toHaveCount(0);
  await expect(agentSaveMenu(page)).toContainText('已安装的版本不能覆盖，改动会保存为新版本。');
  await page.keyboard.press('Escape');
  await agentEditor(page).getByRole('button', { name: '放弃修改', exact: true }).click();
  await dialog(page).getByRole('button', { name: '放弃修改', exact: true }).click();

  await agentList(page).getByRole('region', { name: '自定义', exact: true }).getByRole('button', { name: /^整理发布说明/ }).click();
  await agentVersion(page, '20261224.1').getByRole('button', { name: '取消公开', exact: true }).click();
  await dialog(page).getByRole('combobox', { name: '从哪个 AIHub 取消公开' }).selectOption('partner');
  await dialog(page).getByRole('button', { name: '取消公开', exact: true }).click();
  await agentTold(page, '已从「partner」取消公开，已安装的主机不受影响。');
  await expect(agentVersion(page, '20261224.1')).toContainText('已公开到 team');

  await agentVersion(page, '20261224.1').getByRole('button', { name: '取消公开', exact: true }).click();
  await dialog(page).getByRole('button', { name: '取消公开', exact: true }).click();
  await agentTold(page, '已从「team」取消公开，已安装的主机不受影响。');
  await expect(agentVersion(page, '20261224.1')).not.toContainText('已公开');
  await expect(agentDetail(page).locator('.agents-detail-head .pf-tag[data-tone="green"]')).toHaveCount(0);
});

test('skill: publish, block overwrite, install, rename slug on conflict, and withdraw', async ({ page }) => {
  await openSkills(page, {
    custom: [{ id: 'my-check', name: '提交前核对', when: '提交前用。', text: '# 提交前核对\n\n- 跑单测。' }],
  });
  await expect(skillMain(page).locator('.agents-head .agents-count')).toHaveCount(0);
  await page.request.post('/__fixture/shares', { data: { hubs: twoHubs, rows: [sharedSkillRow, conflictSkillRow] } });
  await tab(page, 'AIHub 公开').click();
  const hubNav = skillMain(page).getByRole('navigation', { name: 'AIHub 公开的技能' });
  await expect(hubNav.getByRole('button', { name: /^发版日志检查/ })).toBeVisible();
  await hubNav.getByRole('button', { name: /^发版日志检查/ }).click();
  await expect(skillMain(page)).toContainText('确认错误码带上下文。');
  await skillMain(page).getByRole('button', { name: '安装', exact: true }).click();
  await skillTold(page, '已安装「发版日志检查」，可点击「去此主机查看」。');

  await hubNav.getByRole('button', { name: /^队友聊票/ }).click();
  await skillMain(page).getByRole('button', { name: '安装', exact: true }).click();
  await expect(dialog(page)).toContainText('两个的「使用场景」相同时，AI 可能使用其中任一个');
  const slugInput = dialog(page).getByRole('textbox', { name: '安装后的调用名' });
  await slugInput.fill('');
  await expect(dialog(page).getByRole('button', { name: '安装', exact: true })).toBeDisabled();
  await slugInput.fill('ticket-talk');
  await expect(dialog(page).getByRole('button', { name: '安装', exact: true })).toBeDisabled();
  await slugInput.fill('team-ticket-talk');
  await dialog(page).getByRole('button', { name: '安装', exact: true }).click();
  await skillTold(page, '已安装为「team-ticket-talk」，原有的不受影响。');

  await tab(page, '此主机').click();
  const installedGroup = skillList(page).getByRole('region', { name: '已安装', exact: true });
  await expect(installedGroup.getByRole('button', { name: /^发版日志检查/ })).toContainText('AIHub · 小满');
  await expect(installedGroup.getByRole('button', { name: /^发版日志检查/ }).locator('.agents-face')).not.toHaveAttribute('data-own');

  await skillRow(page, '聊票').click();
  await expect(skillBody(page)).toContainText('把一件事聊到可以交给别的 AI 独立完成');
  await expect(skillBody(page)).not.toContainText('先列风险。');

  await skillRow(page, '发版日志检查').click();
  await expect(skillVersion(page, 'AIHub 20261230.1')).toBeVisible();
  await skillBtn(page, '编辑').click();
  await skillText(page).fill('# 发版日志检查\n\n- 加上链路号。');
  await skillHead(page, '保存').click();
  await expect(skillSaveMenu(page).getByRole('menuitem')).toHaveText([/^新版本/]);
  await expect(skillSaveMenu(page).getByRole('menuitem', { name: /^覆盖/ })).toHaveCount(0);
  await expect(skillSaveMenu(page)).toContainText('已安装的版本不能覆盖，改动会保存为新版本。');
  await page.keyboard.press('Escape');
  await skillEditor(page).getByRole('button', { name: '放弃修改', exact: true }).click();
  await dialog(page).getByRole('button', { name: '放弃修改', exact: true }).click();

  await skillRow(page, '提交前核对').click();
  await expect(skillHistory(page)).toContainText('自定义版本可公开到 AIHub；曾公开的版本不能覆盖保存。');
  await skillVersion(page, '20261231.1').getByRole('button', { name: '公开', exact: true }).click();
  await dialog(page).getByRole('button', { name: '公开', exact: true }).click();
  await expect(skillVersion(page, '20261231.1')).toContainText('已公开');
  await expect(skillDetail(page).locator('.agents-detail-head .pf-tag[data-tone="green"]')).toHaveText('已公开');
  await skillBtn(page, '编辑').click();
  await skillText(page).fill('# 提交前核对\n\n- 跑单测和 lint。');
  await skillHead(page, '保存').click();
  await expect(skillSaveMenu(page).getByRole('menuitem')).toHaveText([/^新版本/]);
  await expect(skillSaveMenu(page).getByRole('menuitem', { name: /^覆盖/ })).toHaveCount(0);
  await expect(skillSaveMenu(page)).toContainText('公开过的版本不能覆盖，改动会保存为新版本。');
  await page.keyboard.press('Escape');
  await skillEditor(page).getByRole('button', { name: '放弃修改', exact: true }).click();
  await dialog(page).getByRole('button', { name: '放弃修改', exact: true }).click();

  await skillVersion(page, '20261231.1').getByRole('button', { name: '取消公开', exact: true }).click();
  await dialog(page).getByRole('button', { name: '取消公开', exact: true }).click();
  await expect(skillVersion(page, '20261231.1')).not.toContainText('已公开');
  await expect(skillDetail(page).locator('.agents-detail-head .pf-tag[data-tone="green"]')).toHaveCount(0);
});

test('upstream news: compare upstream and local changes, block close while busy, keep mine, then adopt a newer version', async ({ page }) => {
  await openAgents(page, {
    agents: [notes, {
      id: 'api-check',
      name: '接口巡检',
      note: '发版前核对接口契约',
      prompt: '逐条核对 OpenAPI。',
      origin: { hub: 'team', user: 'usr_xiaoman', item: 'api-check', by: '小满', version: '20261230.1', at: '2026-12-30T10:20:00Z', hash: 'old-hash' },
    }],
    agentVersions: {
      'api-check': { versions: [{ at: '2026-12-30 12:00', note: '发版前核对接口契约', prompt: '逐条核对 OpenAPI。\n顺便查错误码。' }] },
    },
    shares: {
      hubs: [{ hub: 'team' }],
      rows: [{ ...sharedAgentRow, version: '20261231.2', hash: 'hash-v2', content: { note: '发版前核对接口契约', prompt: '逐条核对 OpenAPI。\n核对鉴权头。' } }],
    },
  });

  await expect(agentRow(page, '接口巡检').locator('.pf-tag')).toHaveText(['AIHub · 小满', '已修改', '有更新']);
  await agentRow(page, '接口巡检').click();
  const banner = agentDetail(page).getByRole('region', { name: 'AIHub 有新版本' });
  await expect(banner).toContainText('小满公开了新版本（20261231.2），当前使用的版本不受影响');
  await banner.getByRole('button', { name: '查看改动', exact: true }).click();
  await expect(dialog(page)).toContainText('核对鉴权头。');
  await dialog(page).getByRole('button', { name: '和我的对照', exact: true }).click();
  await expect(dialog(page)).toContainText('顺便查错误码。');

  let releaseKeep!: () => void;
  const keepGate = new Promise<void>(resolve => { releaseKeep = resolve; });
  await page.route('**/api/shares', async route => {
    if (route.request().method() === 'POST' && route.request().postDataJSON()?.action === 'keep') {
      await keepGate;
    }
    await route.continue();
  });
  await dialog(page).getByRole('button', { name: '继续用我的', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toBeVisible();
  releaseKeep();
  await expect(dialog(page)).toHaveCount(0);
  await page.unroute('**/api/shares');
  await expect(banner).toHaveCount(0);

  await page.request.post('/__fixture/shares', {
    data: {
      upsert: { ...sharedAgentRow, version: '20261231.3', hash: 'hash-v3', content: { note: '发版前核对接口契约', prompt: '逐条核对 OpenAPI。\n核对鉴权头和限流。' } },
    },
  });
  await tab(page, 'AIHub 公开').click();
  await expect(agentMain(page).getByRole('navigation', { name: 'AIHub 公开的智能体' })
    .getByRole('button', { name: /^接口巡检/ }).locator('.pf-tag')).toContainText(['有更新']);
  await tab(page, '此主机').click();
  await expect(banner).toContainText('小满公开了新版本（20261231.3），当前使用的版本不受影响');
  await banner.getByRole('button', { name: '改用新的', exact: true }).click();
  await expect(banner).toHaveCount(0);
  await expect(agentDetail(page).getByRole('region', { name: '提示词' })).toContainText('核对鉴权头和限流。');
  await expect(agentVersion(page, 'AIHub 20261231.3')).toContainText('当前版本');
  await expect(agentVersion(page, '自定义 20261230.1')).toBeVisible();
});

test('skill upstream news: keep mine then adopt newer version', async ({ page }) => {
  await openSkills(page, {
    custom: [{
      id: 'release-log',
      name: '发版日志检查',
      when: '准备发版或排查日志遗漏时用。',
      text: '# 发版日志检查\n\n- 确认错误码带上下文。',
      origin: { hub: 'team', user: 'usr_xiaoman', item: 'release-log', by: '小满', version: '20261230.1', at: '2026-12-30T11:00:00Z', hash: 'old-skill-hash' },
      versions: [{ at: '2026-12-30 12:00', name: '发版日志检查', when: '准备发版或排查日志遗漏时用。', text: '# 发版日志检查\n\n- 确认错误码和耗时。' }],
      using: '20261230.1',
    }],
  });
  await page.request.post('/__fixture/shares', {
    data: {
      hubs: [{ hub: 'team' }],
      rows: [{ ...sharedSkillRow, version: '20261231.2', hash: 'skill-v2', content: { name: '发版日志检查', when: '准备发版或排查日志遗漏时用。', text: '# 发版日志检查\n\n- 确认告警级别。' } }],
    },
  });
  await tab(page, 'AIHub 公开').click();
  await expect(skillMain(page).getByRole('navigation', { name: 'AIHub 公开的技能' })
    .getByRole('button', { name: /^发版日志检查/ }).locator('.pf-tag')).toContainText(['有更新']);
  await tab(page, '此主机').click();
  await expect(skillRow(page, '发版日志检查').locator('.pf-tag')).toHaveText(['AIHub · 小满', '已修改', '有更新']);
  await skillRow(page, '发版日志检查').click();
  const banner = skillDetail(page).getByRole('region', { name: 'AIHub 有新版本' });
  await banner.getByRole('button', { name: '查看改动', exact: true }).click();
  await expect(dialog(page)).toContainText('确认告警级别。');
  await dialog(page).getByRole('button', { name: '和我的对照', exact: true }).click();
  await expect(dialog(page)).toContainText('确认错误码和耗时。');
  await dialog(page).getByRole('button', { name: '继续用我的', exact: true }).click();
  await expect(banner).toHaveCount(0);

  await page.request.post('/__fixture/shares', {
    data: {
      upsert: { ...sharedSkillRow, version: '20261231.3', hash: 'skill-v3', content: { name: '发版日志检查', when: '准备发版或排查日志遗漏时用。', text: '# 发版日志检查\n\n- 确认告警级别和链路号。' } },
    },
  });
  await tab(page, 'AIHub 公开').click();
  await tab(page, '此主机').click();
  await banner.getByRole('button', { name: '改用新的', exact: true }).click();
  await expect(banner).toHaveCount(0);
  await expect(skillBody(page)).toContainText('确认告警级别和链路号。');
  await expect(skillVersion(page, 'AIHub 20261231.3')).toContainText('当前版本');
});

test('with several AIHubs to choose from the dialog still says who sees it, and an unreachable one is not called empty', async ({ page }) => {
  await openAgents(page, { shares: { hubs: [{ hub: 'team' }, { hub: 'lab' }], rows: [] } });
  await agentRow(page, '整理发布说明').click();
  await agentVersion(page, '20261224.1').getByRole('button', { name: '公开', exact: true }).click();
  await expect(dialog(page).getByRole('combobox', { name: '公开到哪个 AIHub' })).toBeVisible();
  await expect(dialog(page)).toContainText('同一个 AIHub 的成员都可以查看并安装。');
  await dialog(page).getByRole('button', { name: '取消', exact: true }).click();

  await page.request.post('/__fixture/shares', { data: { hubs: [{ hub: 'team', error: '连不上' }], rows: [] } });
  await tab(page, 'AIHub 公开').click();
  await expect(agentMain(page)).toContainText('无法读取 AIHub team：连不上');
  await expect(agentMain(page).getByText('暂无公开的智能体')).toHaveCount(0);
});

test('filtering by AIHub words its empty list by that AIHub alone', async ({ page }) => {
  await openAgents(page, {
    shares: {
      hubs: [{ hub: 'team' }, { hub: 'lab' }, { hub: 'offline-hub', error: '连接超时' }],
      rows: [sharedAgentRow],
    },
  });
  await tab(page, 'AIHub 公开').click();
  const list = agentMain(page).getByRole('navigation', { name: 'AIHub 公开的智能体' });
  const filter = list.getByRole('combobox', { name: '按 AIHub 筛选' });
  await expect(list.getByRole('button', { name: /^接口巡检/ })).toBeVisible();

  await filter.selectOption('lab');
  await expect(list).toContainText('此 AIHub 暂无公开的智能体。');

  await filter.selectOption('offline-hub');
  await expect(list.getByRole('button', { name: /^接口巡检/ })).toHaveCount(0);
  await expect(list.locator('.agents-empty')).toHaveCount(0);
  await expect(agentMain(page)).toContainText('无法读取 AIHub offline-hub：连接超时');
});

test('hub states: built-in only, old hub excluded from publish, and full list read failure', async ({ page }) => {
  await openAgents(page, { shares: { hubs: [], rows: [] } });
  await agentRow(page, '整理发布说明').click();
  await expect(agentHistory(page).getByRole('button', { name: '公开', exact: true })).toHaveCount(0);
  await tab(page, 'AIHub 公开').click();
  await expect(agentMain(page)).toContainText('请先连接一个与队友共用的 AIHub');
  await agentMain(page).getByRole('button', { name: '去设置', exact: true }).click();
  await expect(page.locator('[data-settings-page]')).toHaveAttribute('data-settings-page', 'cells');
  await page.keyboard.press('Escape');

  await page.request.post('/__fixture/shares', {
    data: {
      hubs: [
        { hub: 'legacy-hub', old: true },
        { hub: 'offline-hub', error: '连接超时' },
        { hub: 'team' },
      ],
      rows: [sharedAgentRow],
    },
  });
  await tab(page, '此主机').click();
  await tab(page, 'AIHub 公开').click();
  await expect(agentMain(page)).toContainText('AIHub legacy-hub 版本过低，暂不支持公开');
  await expect(agentMain(page)).toContainText('无法读取 AIHub offline-hub：连接超时');
  await expect(agentMain(page).getByRole('button', { name: /^接口巡检/ })).toBeVisible();

  await tab(page, '此主机').click();
  await expect(agentRow(page, '整理发布说明')).toBeVisible();
  await agentRow(page, '整理发布说明').click();
  await agentVersion(page, '20261224.1').getByRole('button', { name: '公开', exact: true }).click();
  await expect(dialog(page)).toContainText('公开到 team');
  await expect(dialog(page)).toContainText('同一个 AIHub 的成员都可以查看并安装。');
  await expect(dialog(page)).not.toContainText('legacy-hub');
  await expect(dialog(page)).not.toContainText('offline-hub');
  await dialog(page).getByRole('button', { name: '取消', exact: true }).click();

  await page.route('**/api/shares?*', route => route.fulfill({ status: 503, json: { error: '共享列表暂时读不到' } }));
  await page.reload();
  await expect(agentRow(page, '整理发布说明')).toBeVisible();
  await agentRow(page, '整理发布说明').click();
  await expect(agentHistory(page).getByRole('button', { name: '公开', exact: true })).toHaveCount(0);
  await tab(page, 'AIHub 公开').click();
  await expect(agentMain(page)).toContainText('共享列表暂时读不到');
  await page.unroute('**/api/shares?*');
  await agentMain(page).getByRole('button', { name: '重试', exact: true }).click();
  await expect(agentMain(page).getByRole('button', { name: /^接口巡检/ })).toBeVisible();
});

test('sidebar and popover color avatars only for custom agents, not AIHub-installed ones', async ({ page }) => {
  const hubAgent = {
    id: 'api-check',
    name: '接口巡检',
    note: '发版前核对接口契约',
    prompt: '逐条核对 OpenAPI。',
    origin: { hub: 'team', user: 'usr_xiaoman', item: 'api-check', by: '小满', version: '20261230.1', at: '2026-12-30T10:20:00Z', hash: 'h1' },
  };
  await openAgents(page, {
    agents: [notes, hubAgent],
    sessions: [
      { id: 's-own', name: '写说明', cwd: '/fixture/work', harness: 'claude', agent: { id: 'notes', name: '整理发布说明' } },
      { id: 's-hub', name: '查接口', cwd: '/fixture/work', harness: 'claude', agent: { id: 'api-check', name: '接口巡检' } },
    ],
  });
  const rail = page.getByRole('complementary', { name: '会话导航' });
  const ownRow = rail.locator('[data-rail-agent="notes"]');
  const hubRow = rail.locator('[data-rail-agent="api-check"]');
  await expect(ownRow.locator('.rail-agent-face')).toHaveAttribute('data-own', 'true');
  await expect(hubRow.locator('.rail-agent-face')).not.toHaveAttribute('data-own');

  await ownRow.click();
  await expect(page.getByRole('dialog', { name: '整理发布说明的会话' }).locator('.rail-agent-face')).toHaveAttribute('data-own', 'true');
  await page.keyboard.press('Escape');
  await hubRow.click();
  await expect(page.getByRole('dialog', { name: '接口巡检的会话' }).locator('.rail-agent-face')).not.toHaveAttribute('data-own');
});
