// carries: packages/ui/src/kit/shares/*, packages/ui/src/session/versions/*, packages/ui/src/session/agents/page/*, packages/ui/src/session/agents/AgentMenu.tsx, packages/ui/src/session/skills/page/*
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { box as agentBox, button as agentBtn, detail as agentDetail, editor as agentEditor, history as agentHistory, list as agentList, main as agentMain, notes, open as openAgents, row as agentRow, save as agentSave, saveMenu as agentSaveMenu, told as agentTold, version as agentVersion } from './agents-fixture.ts';
import { button as skillBtn, detail as skillDetail, editor as skillEditor, head as skillHead, history as skillHistory, list as skillList, main as skillMain, open as openSkills, row as skillRow, saveMenu as skillSaveMenu, text as skillText, told as skillTold, version as skillVersion } from './skills-fixture.ts';

test.use({ viewport: { width: 1360, height: 900 } });

const dialog = (page: Page) => page.getByRole('dialog');
const tab = (page: Page, name: '本机' | 'AIHub 公开') => page.getByRole('tab', { name, exact: true });

const twoHubs = [{ hub: '研发协作站' }, { hub: '外部伙伴站' }];
const sharedAgentRow = {
  hub: '研发协作站',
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
  hub: '外部伙伴站',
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
  hub: '研发协作站',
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
  hub: '外部伙伴站',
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

test('agent: publish, see published tag, block overwrite, install, rename on conflict, and withdraw', async ({ page }) => {
  await openAgents(page, {
    shares: { hubs: twoHubs, rows: [sharedAgentRow, conflictAgentRow] },
  });

  await agentRow(page, '整理发布说明').click();
  const ver = agentVersion(page, '20261224.1');
  await ver.getByRole('button', { name: '公开', exact: true }).click();
  await expect(dialog(page)).toContainText('不会带上');
  await expect(dialog(page)).toContainText('模型、权限和按项目写的话');
  await dialog(page).getByRole('button', { name: '公开', exact: true }).click();
  await agentTold(page, '已公开到「研发协作站」，别人现在能看到并安装。');
  await expect(ver).toContainText('已公开');
  await expect(agentRow(page, '整理发布说明')).toContainText('已公开');

  await agentBtn(page, '编辑').click();
  await agentBox(page, '提示词').fill('改过后的提示词。');
  await agentSave(page);
  await expect(agentSaveMenu(page).getByRole('menuitem')).toHaveText([/^新版本/]);
  await expect(agentSaveMenu(page).getByRole('menuitem', { name: /^覆盖/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await agentEditor(page).getByRole('button', { name: '放弃修改', exact: true }).click();
  await dialog(page).getByRole('button', { name: '放弃修改', exact: true }).click();

  await agentBtn(page, '删除').click();
  await expect(dialog(page)).toContainText('AIHub 上公开的那份还在，要撤下请到「AIHub 公开」');
  await dialog(page).getByRole('button', { name: '取消', exact: true }).click();

  await tab(page, 'AIHub 公开').click();
  const hubNav = agentMain(page).getByRole('navigation', { name: 'AIHub 公开的智能体' });
  await expect(hubNav.getByRole('button', { name: /^整理发布说明/ }).first()).toContainText('我公开的');
  await hubNav.getByRole('combobox', { name: '按 AIHub 筛选' }).selectOption('研发协作站');
  await expect(hubNav.getByRole('button', { name: /^接口巡检/ })).toBeVisible();
  await hubNav.getByRole('button', { name: /^接口巡检/ }).click();
  await expect(agentMain(page)).toContainText('逐条核对 OpenAPI 和真实返回值。');
  await agentMain(page).getByRole('button', { name: '安装', exact: true }).click();
  await agentTold(page, '已安装「接口巡检」，可点「去本机查看」。');

  await hubNav.getByRole('combobox', { name: '按 AIHub 筛选' }).selectOption('all');
  await hubNav.getByRole('button', { name: /^整理发布说明/ }).last().click();
  await agentMain(page).getByRole('button', { name: '安装', exact: true }).click();
  const input = dialog(page).getByRole('textbox', { name: '安装后的名字' });
  await input.fill('');
  await expect(dialog(page).getByRole('button', { name: '安装', exact: true })).toBeDisabled();
  await input.fill('整理发布说明');
  await expect(dialog(page).getByRole('button', { name: '安装', exact: true })).toBeDisabled();
  await input.fill('整理发布说明（小满）');
  await dialog(page).getByRole('button', { name: '安装', exact: true }).click();
  await agentTold(page, '已安装为「整理发布说明（小满）」，原本那份不受影响。');

  await tab(page, '本机').click();
  const hubGroup = agentList(page).getByRole('region', { name: '来自 AIHub', exact: true });
  await expect(hubGroup).toContainText('接口巡检');
  await expect(hubGroup).toContainText('小满公开');
  await expect(hubGroup).toContainText('整理发布说明（小满）');
  await expect(agentRow(page, '整理发布说明').first()).toBeVisible();

  await agentRow(page, '接口巡检').click();
  await expect(agentVersion(page, 'AIHub 20261230.1')).toBeVisible();
  await agentBtn(page, '编辑').click();
  await agentBox(page, '提示词').fill('本地补充一条。');
  await agentSave(page);
  await expect(agentSaveMenu(page).getByRole('menuitem')).toHaveText([/^新版本/]);
  await expect(agentSaveMenu(page).getByRole('menuitem', { name: /^覆盖/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await agentEditor(page).getByRole('button', { name: '放弃修改', exact: true }).click();
  await dialog(page).getByRole('button', { name: '放弃修改', exact: true }).click();

  await agentList(page).getByRole('region', { name: '自己定义的', exact: true }).getByRole('button', { name: /^整理发布说明/ }).click();
  await agentVersion(page, '20261224.1').getByRole('button', { name: '撤下', exact: true }).click();
  await dialog(page).getByRole('button', { name: '撤下', exact: true }).click();
  await agentTold(page, '已从「研发协作站」撤下，已经装过的主机不受影响。');
  await expect(agentVersion(page, '20261224.1')).not.toContainText('已公开');
});

test('skill: publish, block overwrite, install, rename slug on conflict, and withdraw', async ({ page }) => {
  await openSkills(page, {
    custom: [{ id: 'my-check', name: '提交前核对', when: '提交前用。', text: '# 提交前核对\n\n- 跑单测。' }],
  });
  await page.request.post('/__fixture/shares', { data: { hubs: twoHubs, rows: [sharedSkillRow, conflictSkillRow] } });
  await tab(page, 'AIHub 公开').click();
  const hubNav = skillMain(page).getByRole('navigation', { name: 'AIHub 公开的技能' });
  await expect(hubNav.getByRole('button', { name: /^发版日志检查/ })).toBeVisible();
  await hubNav.getByRole('button', { name: /^发版日志检查/ }).click();
  await expect(skillMain(page)).toContainText('确认错误码带上下文。');
  await skillMain(page).getByRole('button', { name: '安装', exact: true }).click();
  await skillTold(page, '已安装「发版日志检查」，可点「去本机查看」。');

  await hubNav.getByRole('button', { name: /^队友聊票/ }).click();
  await skillMain(page).getByRole('button', { name: '安装', exact: true }).click();
  await expect(dialog(page)).toContainText('两个的「什么时候用」一样时，AI 可能用其中任一个');
  const slugInput = dialog(page).getByRole('textbox', { name: '安装后的调用名' });
  await slugInput.fill('');
  await expect(dialog(page).getByRole('button', { name: '安装', exact: true })).toBeDisabled();
  await slugInput.fill('ticket-talk');
  await expect(dialog(page).getByRole('button', { name: '安装', exact: true })).toBeDisabled();
  await slugInput.fill('team-ticket-talk');
  await dialog(page).getByRole('button', { name: '安装', exact: true }).click();
  await skillTold(page, '已安装为「team-ticket-talk」，原本那份不受影响。');

  await tab(page, '本机').click();
  await expect(skillList(page).getByRole('region', { name: '来自 AIHub', exact: true })).toContainText('发版日志检查');
  await skillRow(page, '发版日志检查').click();
  await expect(skillVersion(page, 'AIHub 20261230.1')).toBeVisible();
  await skillBtn(page, '编辑').click();
  await skillText(page).fill('# 发版日志检查\n\n- 加上链路号。');
  await skillHead(page, '保存').click();
  await expect(skillSaveMenu(page).getByRole('menuitem')).toHaveText([/^新版本/]);
  await expect(skillSaveMenu(page).getByRole('menuitem', { name: /^覆盖/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await skillEditor(page).getByRole('button', { name: '放弃修改', exact: true }).click();
  await dialog(page).getByRole('button', { name: '放弃修改', exact: true }).click();

  await skillRow(page, '提交前核对').click();
  await skillVersion(page, '20261231.1').getByRole('button', { name: '公开', exact: true }).click();
  await dialog(page).getByRole('button', { name: '公开', exact: true }).click();
  await expect(skillVersion(page, '20261231.1')).toContainText('已公开');
  await skillBtn(page, '编辑').click();
  await skillText(page).fill('# 提交前核对\n\n- 跑单测和 lint。');
  await skillHead(page, '保存').click();
  await expect(skillSaveMenu(page).getByRole('menuitem')).toHaveText([/^新版本/]);
  await expect(skillSaveMenu(page).getByRole('menuitem', { name: /^覆盖/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await skillEditor(page).getByRole('button', { name: '放弃修改', exact: true }).click();
  await dialog(page).getByRole('button', { name: '放弃修改', exact: true }).click();

  await skillVersion(page, '20261231.1').getByRole('button', { name: '撤下', exact: true }).click();
  await dialog(page).getByRole('button', { name: '撤下', exact: true }).click();
  await expect(skillVersion(page, '20261231.1')).not.toContainText('已公开');
});

test('upstream news: compare upstream and local changes, keep mine, then adopt a newer version', async ({ page }) => {
  await openAgents(page, {
    agents: [notes, {
      id: 'api-check',
      name: '接口巡检',
      note: '发版前核对接口契约',
      prompt: '逐条核对 OpenAPI。',
      origin: { hub: '研发协作站', user: 'usr_xiaoman', item: 'api-check', by: '小满', version: '20261230.1', at: '2026-12-30T10:20:00Z', hash: 'old-hash' },
    }],
    agentVersions: {
      'api-check': { versions: [{ at: '2026-12-30 12:00', note: '发版前核对接口契约', prompt: '逐条核对 OpenAPI。\n顺便查错误码。' }] },
    },
    shares: {
      hubs: [{ hub: '研发协作站' }],
      rows: [{ ...sharedAgentRow, version: '20261231.2', hash: 'hash-v2', content: { note: '发版前核对接口契约', prompt: '逐条核对 OpenAPI。\n核对鉴权头。' } }],
    },
  });

  await expect(agentRow(page, '接口巡检')).toContainText('有新版本');
  await agentRow(page, '接口巡检').click();
  const banner = agentDetail(page).getByRole('region', { name: 'AIHub 有新版本' });
  await expect(banner).toContainText('小满公开了新版本（20261231.2），你现在用的没有动');
  await banner.getByRole('button', { name: '看改了什么', exact: true }).click();
  await expect(dialog(page)).toContainText('核对鉴权头。');
  await dialog(page).getByRole('button', { name: '和我的对照', exact: true }).click();
  await expect(dialog(page)).toContainText('顺便查错误码。');
  await dialog(page).getByRole('button', { name: '继续用我的', exact: true }).click();
  await expect(banner).toHaveCount(0);

  await page.request.post('/__fixture/shares', {
    data: {
      upsert: { ...sharedAgentRow, version: '20261231.3', hash: 'hash-v3', content: { note: '发版前核对接口契约', prompt: '逐条核对 OpenAPI。\n核对鉴权头和限流。' } },
    },
  });
  await tab(page, 'AIHub 公开').click();
  await tab(page, '本机').click();
  await expect(banner).toContainText('小满公开了新版本（20261231.3），你现在用的没有动');
  await banner.getByRole('button', { name: '改用新的', exact: true }).click();
  await expect(banner).toHaveCount(0);
  await expect(agentDetail(page).getByRole('region', { name: '提示词' })).toContainText('核对鉴权头和限流。');
  await expect(agentVersion(page, 'AIHub 20261231.3')).toContainText('当前版本');
  await expect(agentVersion(page, '本地 20261230.1')).toBeVisible();
});

test('hub states: built-in only, old hub, and unreachable hub keep local list working', async ({ page }) => {
  await openAgents(page, { shares: { hubs: [], rows: [] } });
  await agentRow(page, '整理发布说明').click();
  await expect(agentHistory(page).getByRole('button', { name: '公开', exact: true })).toHaveCount(0);
  await tab(page, 'AIHub 公开').click();
  await expect(agentMain(page)).toContainText('要先连接一个和队友共用的 AIHub');
  await agentMain(page).getByRole('button', { name: '去设置', exact: true }).click();
  await expect(page.locator('[data-settings-page]')).toHaveAttribute('data-settings-page', 'cells');
  await page.keyboard.press('Escape');

  await page.request.post('/__fixture/shares', {
    data: {
      hubs: [
        { hub: '旧版站', old: true },
        { hub: '离线站', error: '连接超时' },
        { hub: '研发协作站' },
      ],
      rows: [sharedAgentRow],
    },
  });
  await tab(page, '本机').click();
  await expect(agentRow(page, '整理发布说明')).toBeVisible();
  await tab(page, 'AIHub 公开').click();
  await expect(agentMain(page)).toContainText('AIHub 旧版站 还没升级到能公开的版本');
  await expect(agentMain(page)).toContainText('读不到 AIHub 离线站：连接超时');
  await expect(agentMain(page).getByRole('button', { name: /^接口巡检/ })).toBeVisible();
});
