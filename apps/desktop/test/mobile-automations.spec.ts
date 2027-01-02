// carries: packages/ui/src/automation/*, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { rangePreferences } from '@polyforge/ui/kit/state';
import { signIn } from './page-fixture.ts';
import { shot } from './run-world.ts';

const main = (page: Page) => page.getByRole('main', { name: '自动化', exact: true });
const list = (page: Page) => main(page).getByRole('navigation', { name: '自动化列表' });
const group = (page: Page, name: string) => list(page).getByRole('region', { name, exact: true });
const detail = (page: Page) => main(page).getByRole('region', { name: '自动化详情' });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const navButton = (page: Page) => page.getByRole('button', { name: /^会话导航/ });
const longTopic = 'github.pull-request.review-requested.long-topic-segment-01234567';

async function openMobileAutomations(page: Page, options: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: options })).ok()).toBe(true);
  await signIn(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: /^自动化/ }).click();
  await expect(main(page)).toBeVisible({ timeout: 20_000 });
}

test('automation list, detail, and 64-char topic fit narrow phone screens without horizontal overflow', async ({ page }) => {
  await openMobileAutomations(page);
  await expect(detail(page).getByRole('heading', { level: 1, name: 'CI 失败监控' })).toBeVisible();
  await detail(page).getByRole('button', { name: '返回列表', exact: true }).click();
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
  await detail(page).getByRole('button', { name: '返回列表', exact: true }).click();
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

test('updates unsaved list and AI editing tags from library/automation on a phone with polling paused @phone-390-only', async ({ page }) => {
  await page.clock.install();
  await openMobileAutomations(page);
  await detail(page).getByRole('button', { name: '返回列表', exact: true }).click();
  await expect(list(page)).toBeVisible();
  await expect.poll(async () => {
    const streams = await (await page.request.get('/__fixture/streams')).json() as Record<string, { topics?: string[] }>[];
    return streams.some(stream => Object.values(stream).some(({ topics }) => topics?.includes('library/automation')));
  }, { timeout: 5_000 }).toBe(true);

  const initial = (await (await page.request.get('/api/automations')).json()).automations as { id: string; note: string }[];
  const originalNote = initial.find(item => item.id === 'pr-review-watch')!.note;

  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  let listReads = 0;
  page.on('request', request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/automations') listReads += 1;
  });

  expect((await page.request.post('/__fixture/automation-draft', {
    data: { id: 'pr-review-watch', create: true, editing: 'running' },
  })).ok()).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(listReads).toBe(0);
  await expect(list(page).locator('.library-editing-tag')).toHaveCount(0);

  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/automation', kind: 'copy.changed' },
  })).ok()).toBe(true);
  await expect.poll(() => listReads).toBe(1);

  const rowButton = list(page).getByRole('button', { name: /^检查待审 PR/ });
  const savedWrap = list(page).locator('.library-row-wrap', { has: page.getByRole('button', { name: /^检查待审 PR/ }) });
  const runningTag = savedWrap.getByRole('button', { name: 'AI 正在编辑', exact: true });
  await expect(runningTag).toBeVisible();
  await shot(page, '手机-自动化-AI正在编辑');
  const [nameBox, rowBox, tagBox] = await Promise.all([
    rowButton.locator('strong').boundingBox(),
    rowButton.boundingBox(),
    runningTag.boundingBox(),
  ]);
  expect(nameBox!.width).toBeGreaterThanOrEqual(48);
  expect(tagBox!.x >= rowBox!.x + rowBox!.width - 1 || tagBox!.y >= rowBox!.y + rowBox!.height - 1).toBe(true);
  expect(tagBox!.x + tagBox!.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

  expect((await page.request.post('/__fixture/automation-draft', {
    data: { id: 'pr-review-watch', editing: 'awaiting' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/automation', kind: 'copy.changed' },
  })).ok()).toBe(true);
  const awaitingTag = savedWrap.getByRole('button', { name: '等你回答', exact: true });
  await expect(awaitingTag).toBeVisible();
  await awaitingTag.click();
  const editor = main(page).getByRole('region', { name: '自动化编辑页' });
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: '返回列表', exact: true }).click();
  await expect(editor).toHaveCount(0);

  expect((await page.request.post('/__fixture/automation-draft', {
    data: { id: 'pr-review-watch', note: '手机修改说明', editing: 'running' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/automation', kind: 'copy.changed' },
  })).ok()).toBe(true);
  const unsavedRegion = list(page).getByRole('region', { name: '未保存' });
  await expect(unsavedRegion.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();
  await expect(savedWrap.locator('.library-editing-tag')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

  expect((await page.request.post('/__fixture/automation-draft', {
    data: { id: 'pr-review-watch', note: originalNote, editing: null },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/automation', kind: 'copy.changed' },
  })).ok()).toBe(true);
  await expect(unsavedRegion).toHaveCount(0);
  await expect(savedWrap.locator('.library-editing-tag')).toHaveCount(0);
});

function mobileRow(
  id: string,
  name: string,
  overrides: Record<string, unknown> = {},
  runs: Record<string, unknown>[] = [],
) {
  return {
    automation: {
      id,
      name,
      note: `${name}说明`,
      script: 'console.log("ok");',
      schedule: { kind: 'repeat', everyMinutes: 5 },
      topics: ['mobile.topic'],
      enabled: true,
      running: false,
      ...overrides,
    },
    runs,
    events: [],
    pendingEvents: [],
  };
}

async function checkDrawerBadges(page: Page, capturePrefix?: string) {
  const largest = String(rangePreferences.uiFontSizeHighDpi.max) as `${number}`;
  const failedAt = Date.now() - 5_000;
  const cases = [
    {
      name: 'dot',
      rows: [mobileRow('m-fail', '手机失败任务', {}, [
        { id: 'run-m-1', startedAt: failedAt, endedAt: failedAt + 1_000, durationMs: 1_000, status: 'failed' },
      ])],
      expectedName: '自动化，1 个失败',
      selector: '.shell-rail-dot',
      text: '',
    },
    {
      name: 'count-1',
      rows: [mobileRow('m-run-1', '手机运行 1', { schedule: { kind: 'continuous' }, running: true })],
      expectedName: '自动化，1 个运行中',
      selector: '.shell-rail-count',
      text: '1',
    },
    {
      name: 'count-12',
      rows: Array.from({ length: 12 }, (_, index) => mobileRow(`m-run-${index}`, `手机运行 ${index + 1}`, {
        schedule: { kind: 'continuous' },
        running: true,
      })),
      expectedName: '自动化，12 个运行中',
      selector: '.shell-rail-count',
      text: '12',
    },
    {
      name: 'count-99+',
      rows: Array.from({ length: 100 }, (_, index) => mobileRow(`m-run-many-${index}`, `任务 ${index + 1}`, {
        schedule: { kind: 'continuous' },
        running: true,
      })),
      expectedName: '自动化，100 个运行中',
      selector: '.shell-rail-count',
      text: '99+',
    },
  ];

  for (const font of [undefined, largest]) {
    for (const item of cases) {
      expect((await page.request.post('/__fixture/reset', {
        data: {
          automations: { rows: item.rows },
          ...(font ? { clientState: { uiFontSizeHighDpi: font } } : {}),
        },
      })).ok()).toBe(true);
      await signIn(page);
      await navButton(page).click();
      const drawer = rail(page);
      await expect(drawer).toBeVisible();
      const button = drawer.getByRole('button', { name: item.expectedName, exact: true });
      await expect(button).toBeVisible();
      const badge = button.locator(item.selector);
      await expect(badge).toBeVisible();
      if (item.text) await expect(badge).toHaveText(item.text);

      const tag = `${page.viewportSize()!.width} font=${font ?? 'default'} ${item.name}`;
      const metrics = await button.evaluate((node, selector) => {
        const drawerRect = node.closest('aside')!.getBoundingClientRect();
        const buttonRect = node.getBoundingClientRect();
        const badgeRect = node.querySelector(selector)!.getBoundingClientRect();
        const label = node.querySelector('.shell-rail-label')!;
        const range = document.createRange();
        range.selectNodeContents(label);
        const textRect = range.getBoundingClientRect();
        const overlapX = Math.min(badgeRect.right, textRect.right) - Math.max(badgeRect.left, textRect.left);
        const overlapY = Math.min(badgeRect.bottom, textRect.bottom) - Math.max(badgeRect.top, textRect.top);
        return {
          lines: range.getClientRects().length,
          badgeInButton: badgeRect.left >= buttonRect.left - 0.5
            && badgeRect.right <= buttonRect.right + 0.5
            && badgeRect.top >= buttonRect.top - 0.5
            && badgeRect.bottom <= buttonRect.bottom + 0.5,
          badgeInDrawer: badgeRect.right <= drawerRect.right + 0.5,
          textInButton: textRect.right <= buttonRect.right + 0.5,
          overlapsText: overlapX > 0.5 && overlapY > 0.5,
        };
      }, item.selector);
      expect(metrics, tag).toEqual({
        lines: 1,
        badgeInButton: true,
        badgeInDrawer: true,
        textInButton: true,
        overlapsText: false,
      });

      if (capturePrefix && !font && process.env.CLIENT_SHOTS === '1' && (item.name === 'dot' || item.name === 'count-12')) {
        const state = item.name === 'dot' ? 'dot' : 'count';
        for (const theme of ['light', 'dark', 'mist'] as const) {
          await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
          await page.screenshot({ path: test.info().outputPath(`${capturePrefix}-${state}-${theme}.png`), animations: 'disabled' });
        }
      }
    }
  }
}

test('keeps rail failure dot and running counts clear of text at default and largest font sizes', async ({ page }) => {
  test.setTimeout(90_000);
  await checkDrawerBadges(page);
});

test('keeps rail badges clear at 390px and captures three-theme screenshots @phone-390-only', async ({ page }) => {
  test.setTimeout(90_000);
  await checkDrawerBadges(page, 'automation-rail-390');
});

test('opens single unseen failure directly and keeps multiple failures on the list with failed items first', async ({ page }) => {
  const at = Date.now() - 10_000;
  const oneFail = mobileRow('one-fail', '单个失败任务', {}, [
    { id: 'run-one-1', startedAt: at, endedAt: at + 500, durationMs: 500, status: 'failed' },
  ]);
  expect((await page.request.post('/__fixture/reset', { data: { automations: { rows: [oneFail] } } })).ok()).toBe(true);
  await signIn(page);
  await navButton(page).click();
  await expect(rail(page).getByRole('button', { name: '自动化，1 个失败', exact: true }).locator('.shell-rail-dot')).toBeVisible();
  await rail(page).getByRole('button', { name: '自动化，1 个失败', exact: true }).click();
  await expect(detail(page).getByRole('heading', { level: 1, name: '单个失败任务' })).toBeVisible();
  await navButton(page).click();
  await expect(rail(page).getByRole('button', { name: '自动化', exact: true })).toBeVisible();
  await expect(rail(page).locator('.shell-rail-dot')).toHaveCount(0);

  const installedOk = mobileRow('m-inst-ok', '已安装正常任务', {
    origin: {
      hub: 'team',
      user: 'usr_chen',
      by: '陈嘉',
      item: 'm-inst-ok',
      version: '2026-12-30',
      hash: 'sha-mok-1',
      at: '2026-12-30 09:00',
    },
  });
  const customOk = mobileRow('m-custom-ok', '安全巡检正常');
  const failA = mobileRow('m-fail-a', '手机失败甲');
  const failB = mobileRow('m-fail-b', '手机失败乙');
  await openMobileAutomations(page, { automations: { rows: [installedOk, customOk, failA, failB] } });
  expect(await group(page, '自定义').locator('.pf-list-row strong').allTextContents()).toEqual([
    '安全巡检正常',
    '手机失败甲',
    '手机失败乙',
  ]);
  const search = list(page).getByRole('searchbox', { name: '搜索自动化' });
  await search.fill('已安装正常任务');
  await expect(list(page).getByRole('button', { name: /^已安装正常任务/ })).toBeVisible();
  await expect(list(page).getByRole('button', { name: /^安全巡检正常/ })).toHaveCount(0);

  const nowAt = Date.now();
  expect((await page.request.post('/__fixture/automation-run', {
    data: { id: 'm-fail-a', runId: 'run-ma-1', create: true, status: 'failed', startedAt: nowAt },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/automation-run', {
    data: { id: 'm-fail-b', runId: 'run-mb-1', create: true, status: 'timeout', startedAt: nowAt + 10 },
  })).ok()).toBe(true);

  await navButton(page).click();
  await expect(rail(page).getByRole('button', { name: '自动化，2 个失败', exact: true }).locator('.shell-rail-dot')).toBeVisible();
  await rail(page).getByRole('button', { name: '自动化，2 个失败', exact: true }).click();

  await expect(search).toHaveValue('');
  await expect(list(page)).toBeVisible();
  await expect(detail(page)).toBeHidden();
  expect(await group(page, '自定义').locator('.pf-list-row strong').allTextContents()).toEqual([
    '手机失败甲',
    '手机失败乙',
    '安全巡检正常',
  ]);

  await navButton(page).click();
  await expect(rail(page).getByRole('button', { name: '自动化，2 个失败', exact: true })).toBeVisible();
  await page.mouse.click(page.viewportSize()!.width - 10, 400);
  await expect(rail(page)).toBeHidden();

  await list(page).getByRole('button', { name: /^手机失败甲/ }).click();
  await expect(detail(page).getByRole('heading', { level: 1, name: '手机失败甲' })).toBeVisible();
  await detail(page).getByRole('button', { name: '返回列表', exact: true }).click();
  await navButton(page).click();
  await expect(rail(page).getByRole('button', { name: '自动化，1 个失败', exact: true })).toBeVisible();
  await page.mouse.click(page.viewportSize()!.width - 10, 400);
  await expect(rail(page)).toBeHidden();

  await list(page).getByRole('button', { name: /^手机失败乙/ }).click();
  await expect(detail(page).getByRole('heading', { level: 1, name: '手机失败乙' })).toBeVisible();
  await detail(page).getByRole('button', { name: '返回列表', exact: true }).click();
  await navButton(page).click();
  await expect(rail(page).getByRole('button', { name: '自动化', exact: true })).toBeVisible();
  await expect(rail(page).locator('.shell-rail-dot')).toHaveCount(0);
});
