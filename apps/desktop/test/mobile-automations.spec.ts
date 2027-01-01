// carries: packages/ui/src/automation/*, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';

const main = (page: Page) => page.getByRole('main', { name: '自动化', exact: true });
const list = (page: Page) => main(page).getByRole('navigation', { name: '自动化列表' });
const detail = (page: Page) => main(page).getByRole('region', { name: '自动化详情' });
const longTopic = 'github.pull-request.review-requested.long-topic-segment-01234567';

async function openMobileAutomations(page: Page, options: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: options })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('button', { name: /^会话导航/ }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '自动化', exact: true }).click();
  await expect(main(page)).toBeVisible({ timeout: 20_000 });
}

test('automation list, detail, and 64-char topic fit narrow phone screens without horizontal overflow', async ({ page }) => {
  await openMobileAutomations(page);
  await expect(list(page)).toBeVisible();
  await expect(detail(page)).toBeHidden();
  const listOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(listOverflow).toBeLessThanOrEqual(1);

  await list(page).getByRole('button', { name: /^检查待审 PR/ }).click();
  await expect(detail(page)).toBeVisible();
  await expect(list(page)).toBeHidden();
  const detailOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(detailOverflow).toBeLessThanOrEqual(1);

  await openMobileAutomations(page, {
    automations: {
      rows: [{
        automation: {
          id: 'long-topic-mobile',
          name: '长主题检查',
          note: '手机断行测试',
          script: 'console.log("ok");',
          schedule: { kind: 'repeat', everyMinutes: 5 },
          topics: [longTopic],
          enabled: true,
          running: false,
        },
        runs: [],
        events: [{
          eventId: 'evt-mobile-1',
          topic: longTopic,
          id: 'item-1',
          title: '超长 topic 事件',
          at: Date.now(),
          source: 'automation',
          automationId: 'long-topic-mobile',
          noListener: true,
          deliveries: [],
        }],
        pendingEvents: [],
      }],
    },
  });
  await list(page).getByRole('button', { name: /^长主题检查/ }).click();
  const topicTag = detail(page).getByRole('region', { name: '计划和 topic', exact: true }).locator('.automation-topic');
  await expect(topicTag).toHaveText(longTopic);
  const fits = await topicTag.evaluate(tag => {
    const card = tag.closest('.automation-card')!.getBoundingClientRect();
    const rect = tag.getBoundingClientRect();
    return {
      fitsCard: rect.right <= card.right + 1,
      noOverflow: tag.scrollWidth <= tag.clientWidth + 1,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth <= 1,
    };
  });
  expect(fits).toEqual({ fitsCard: true, noOverflow: true, pageOverflow: true });
});

test('phone switches between list and detail and handles the enable confirmation dialog @phone-390-only', async ({ page }) => {
  await openMobileAutomations(page, {
    agents: [
      { id: 'coder', name: '写代码', note: '按要求改代码', prompt: '按要求改代码', access: 'allow-all' },
      { id: 'review', name: '代码审查', note: '只看不改', prompt: '只看不改', access: 'look' },
    ],
    agentListeners: {
      review: { on: true, listeners: [{ id: 'lst-pr-review', topic: 'github.review', prompt: '审查 PR', dispatch: false }] },
      coder: { on: true, listeners: [{ id: 'lst-pr-coder', topic: 'github.review', prompt: '修复 PR', dispatch: false }] },
    },
  });
  await list(page).getByRole('button', { name: /^每日问题归类/ }).click();
  await expect(detail(page).getByRole('heading', { level: 1, name: '每日问题归类' })).toBeVisible();

  await detail(page).getByRole('switch', { name: '启用 每日问题归类' }).click();
  const dialog = page.getByRole('dialog', { name: '启用「每日问题归类」' });
  await expect(dialog).toContainText('当前已有 2 条未送出的事件，是否处理？');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await detail(page).getByRole('button', { name: '返回列表', exact: true }).click();
  await expect(list(page)).toBeVisible();
  await expect(detail(page)).toBeHidden();

  await list(page).getByRole('button', { name: /^检查待审 PR/ }).click();
  const eventsCard = detail(page).getByRole('region', { name: '事件', exact: true });
  await expect(eventsCard).toContainText('已消费');
  await expect(eventsCard).toContainText('未消费');
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  const editor = main(page).getByRole('region', { name: '自动化编辑页' });
  await expect(editor).toBeVisible();
  const editorOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(editorOverflow).toBeLessThanOrEqual(1);

  await openMobileAutomations(page, {
    automations: {
      rows: [],
      drafts: [{
        id: 'auto-draft-only',
        name: '草稿自动任务',
        note: '',
        slug: 'draft-only',
        topics: ['draft.topic'],
        script: 'console.log("draft");',
        fresh: true,
      }],
    },
  });
  await expect(list(page)).toBeVisible();
  await expect(list(page)).toContainText('草稿自动任务');
  await expect(list(page).getByRole('button', { name: '删除草稿', exact: true })).toBeVisible();
});
