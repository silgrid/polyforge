// carries: packages/ui/src/kit/library/*, packages/ui/src/kit/shares/*, packages/ui/src/session/agents/page/*, packages/ui/src/session/skills/page/*, packages/ui/src/workflow/page/*
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { notes, world as agentWorld } from './agents-fixture.ts';
import { fromDrawer, openPhoneApp } from './phone-fixture.ts';

const dialog = (page: Page) => page.getByRole('dialog');

async function expectFitsScreen(page: Page) {
  const overflow = await page.evaluate(() => {
    const issues: string[] = [];
    if (document.documentElement.scrollWidth > window.innerWidth + 1) issues.push(`doc:${document.documentElement.scrollWidth}>${window.innerWidth}`);
    const boxes = document.querySelectorAll(
      'dialog[open], .desktop-dialog-body, .share-preview-stack > *, .agents-detail-head, .agents-detail-head > *, .wf-dag, .wf-table-wrap, .wf-brief, .agents-card',
    );
    for (const el of boxes) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.left < -1 || rect.right > window.innerWidth + 1) {
        issues.push(`box:${el.className || el.tagName}:${Math.round(rect.left)}..${Math.round(rect.right)}/${window.innerWidth}`);
      }
      if ((el.matches('dialog[open], .desktop-dialog-body')) && el.scrollWidth > el.clientWidth + 1) {
        issues.push(`scroll:${el.className}:${el.scrollWidth}>${el.clientWidth}`);
      }
    }
    return issues;
  });
  expect(overflow).toEqual([]);
}

async function expectHeadAligned(page: Page) {
  const check = await page.evaluate(() => {
    const head = document.querySelector('.share-layout .agents-detail-head');
    if (!head) return 'no-head';
    const back = head.querySelector('.agents-back')?.getBoundingClientRect();
    const face = head.querySelector('.agents-face')?.getBoundingClientRect();
    const who = head.querySelector('.agents-who')?.getBoundingClientRect();
    if (!back || !face || !who) return 'missing-part';
    if (who.top >= back.bottom - 2 || who.top >= face.bottom - 2) {
      return `wrapped:back=${Math.round(back.top)}..${Math.round(back.bottom)},face=${Math.round(face.top)}..${Math.round(face.bottom)},who=${Math.round(who.top)}..${Math.round(who.bottom)}`;
    }
    return 'ok';
  });
  expect(check).toBe('ok');
}

const stepDefs = [
  { id: 'build', run: 'session', brief: 'steps/build.md', budget: '30m', owes: ['file:report.md', 'evidence:test'] },
  { id: 'check', run: 'scripts/check.ts', budget: '5m', back: ['build'] },
];
const wfFiles = (lane: string, summary: string) => ({
  'LANE.md': `---\nformat: 1\nlane: ${JSON.stringify(lane)}\nsummary: ${JSON.stringify(summary)}\nsteps: ${JSON.stringify(stepDefs)}\n---\n流程正文\n`,
  'steps/build.md': '构建步骤说明',
  'scripts/check.ts': 'console.log("ok");\n',
});

test('phone: publish, install, rename on conflict, and withdraw across agents, skills, and workflows without overflow', async ({ page }) => {
  await openPhoneApp(page, {
    ...agentWorld,
    agents: [notes],
    skills: { custom: [{ id: 'my-skill', name: '我的核对', when: '提交前用。', text: '# 我的核对\n\n- 核对。' }] },
    lanes: [{
      name: 'my-wf',
      source: 'workspace',
      version: 0,
      builtin: false,
      hash: 'sha256:3333333333333333333333333333333333333333333333333333333333333333',
      versionLabel: '20261230.1',
      header: { format: 1, lane: 'my-wf', summary: '我的流程', steps: stepDefs },
      files: wfFiles('my-wf', '我的流程'),
      versions: [{ label: '20261230.1', hash: 'sha256:3333333333333333333333333333333333333333333333333333333333333333', savedAt: '2026-12-30T08:00:00Z' }],
    }],
    shares: {
      hubs: [{ hub: 'team' }],
      rows: [
        {
          hub: 'team', kind: 'agent', user_id: 'usr_xiaoman', user_name: '小满', item: 'notes-team', name: '整理发布说明',
          note: '团队版发布说明', version: '20261230.1', content: { note: '团队版发布说明', prompt: '写发布说明。' },
        },
        {
          hub: 'team', kind: 'skill', user_id: 'usr_xiaoman', user_name: '小满', item: 'team-check', name: '团队核对',
          note: '团队提交检查', version: '20261230.1', content: { name: '团队核对', when: '发版前用。', text: '# 团队核对\n\n- 查文档。' },
        },
        {
          hub: 'team', kind: 'workflow', user_id: 'usr_xiaoman', user_name: '小满', item: 'team-wf', name: 'team-wf',
          note: '团队工作流', version: '20261230.1', content: { files: wfFiles('team-wf', '团队工作流') },
        },
      ],
    },
  });
  await page.unroute(/\/api\/lanes(\/|\?|$)/);

  await fromDrawer(page, '智能体');
  await page.getByRole('button', { name: /^整理发布说明/ }).tap();
  await page.getByRole('listitem', { name: '20261224.1', exact: true }).getByRole('button', { name: '公开', exact: true }).tap();
  await expect(dialog(page)).toBeVisible();
  await expectFitsScreen(page);
  await dialog(page).getByRole('button', { name: '公开', exact: true }).tap();
  await expect(page.getByRole('listitem', { name: '20261224.1', exact: true })).toContainText('已公开');
  await page.getByRole('listitem', { name: '20261224.1', exact: true }).getByRole('button', { name: '取消公开', exact: true }).tap();
  await expect(dialog(page)).toBeVisible();
  await expectFitsScreen(page);
  await dialog(page).getByRole('button', { name: '取消公开', exact: true }).tap();
  await expect(page.getByRole('listitem', { name: '20261224.1', exact: true })).not.toContainText('已公开');
  await page.getByRole('button', { name: '返回列表', exact: true }).tap();

  await page.getByRole('tab', { name: 'AIHub 公开', exact: true }).tap();
  await page.getByRole('button', { name: /^整理发布说明/ }).tap();
  await expect(page.getByRole('region', { name: '提示词' })).toBeVisible();
  await expectHeadAligned(page);
  await expectFitsScreen(page);
  await page.getByRole('button', { name: '安装', exact: true }).tap();
  await expect(dialog(page)).toBeVisible();
  await expectFitsScreen(page);
  await dialog(page).getByRole('textbox', { name: '安装后的名称' }).fill('整理发布说明（手机）');
  await dialog(page).getByRole('button', { name: '安装', exact: true }).tap();
  await expect(page.getByRole('button', { name: '去此主机查看', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '去此主机查看', exact: true }).tap();
  await expect(page.getByRole('heading', { level: 1, name: '整理发布说明（手机）' })).toBeVisible();

  await fromDrawer(page, '技能');
  await page.getByRole('button', { name: /^我的核对/ }).tap();
  await page.getByRole('listitem', { name: '20261231.1', exact: true }).getByRole('button', { name: '公开', exact: true }).tap();
  await expect(dialog(page)).toBeVisible();
  await expectFitsScreen(page);
  await dialog(page).getByRole('button', { name: '公开', exact: true }).tap();
  await expect(page.getByRole('listitem', { name: '20261231.1', exact: true })).toContainText('已公开');
  await page.getByRole('listitem', { name: '20261231.1', exact: true }).getByRole('button', { name: '取消公开', exact: true }).tap();
  await expect(dialog(page)).toBeVisible();
  await expectFitsScreen(page);
  await dialog(page).getByRole('button', { name: '取消公开', exact: true }).tap();
  await expect(page.getByRole('listitem', { name: '20261231.1', exact: true })).not.toContainText('已公开');
  await page.getByRole('button', { name: '返回列表', exact: true }).tap();

  await page.getByRole('tab', { name: 'AIHub 公开', exact: true }).tap();
  await page.getByRole('button', { name: /^团队核对/ }).tap();
  await expect(page.getByRole('region', { name: '使用场景' })).toBeVisible();
  await expectHeadAligned(page);
  await expectFitsScreen(page);
  await page.getByRole('button', { name: '安装', exact: true }).tap();
  await expect(page.getByRole('button', { name: '去此主机查看', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '去此主机查看', exact: true }).tap();
  await expect(page.locator('.agents-detail-head h1')).toHaveText('团队核对');

  await fromDrawer(page, '工作流');
  await page.getByRole('button', { name: /^my-wf/ }).tap();
  await page.locator('[data-version="20261230.1"]').getByRole('button', { name: '公开', exact: true }).tap();
  await expect(dialog(page)).toBeVisible();
  await expectFitsScreen(page);
  await dialog(page).getByRole('button', { name: '公开', exact: true }).tap();
  await expect(page.locator('[data-version="20261230.1"]')).toContainText('已公开');
  await page.locator('[data-version="20261230.1"]').getByRole('button', { name: '取消公开', exact: true }).tap();
  await expect(dialog(page)).toBeVisible();
  await expectFitsScreen(page);
  await dialog(page).getByRole('button', { name: '取消公开', exact: true }).tap();
  await expect(page.locator('[data-version="20261230.1"]')).not.toContainText('已公开');
  await page.getByRole('button', { name: '返回列表', exact: true }).tap();

  await page.getByRole('tab', { name: 'AIHub 公开', exact: true }).tap();
  await page.getByRole('button', { name: /^team-wf/ }).tap();
  await expect(page.getByRole('region', { name: '步骤详情' })).toBeVisible();
  await expectHeadAligned(page);
  await expectFitsScreen(page);
  await page.getByRole('button', { name: '安装', exact: true }).tap();
  await expect(dialog(page)).toContainText('里面的脚本会以你的身份在此主机上运行');
  await expectFitsScreen(page);
  await dialog(page).getByRole('button', { name: '安装', exact: true }).tap();
  await expect(page.getByRole('button', { name: '去此主机查看', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '去此主机查看', exact: true }).tap();
  await expect(page.getByRole('heading', { level: 1, name: 'team-wf' })).toBeVisible();
});
