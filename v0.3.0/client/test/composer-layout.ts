// carries: v0.3.0/client/src/renderer/SessionView.tsx, v0.3.0/client/src/renderer/SessionAttachments.tsx, v0.3.0/client/src/renderer/SessionModelControls.tsx, v0.3.0/client/src/renderer/session-view.css, v0.3.0/client/src/renderer/session-model-controls.css, v0.3.0/client/src/renderer/session-markdown.css
// Shared by session-composer-layout.spec.ts (desktop) and mobile-session.spec.ts (phones): one composer for both
// (owner 2026-12-03, pi-web's ComposerBox): the place and the state above the box, only the textarea and 发送/停止 in it,
// and one slim row under it: 添加附件, model, Effort, 权限档 and the context use.
import { expect } from '@playwright/test';
import type { APIRequestContext, Page, TestInfo } from '@playwright/test';

const model = { id: 'glm-5.3', provider: 'fixture' };
const catalog = { models: [{ ...model, name: 'glm-5.3', efforts: ['low', 'medium', 'high'] },
  { id: 'kimi-k2', provider: 'fixture', name: 'kimi-k2' }] };
const text = (role: 'user' | 'assistant', value: string, extra: Record<string, unknown> = {}) =>
  ({ role, content: [{ type: 'text', text: value }], ...extra });

const table = [
  '| 项 | 状态 | 说明 |',
  '|---|---|---|',
  '| 会话视图 | 已完成 | 手机上回复贴边显示 |',
  '| 输入框 | 已完成 | 选择器无边框 |',
  '| 表格 | 进行中 | 行高正常，宽表横向滚动 |',
].join('\n');
const wide = [
  '| 主机 | 版本 | 通道 | 镜像 | Bundle | 状态 | 最近更新 | 备注 |',
  '|---|---|---|---|---|---|---|---|',
  '| 开发工作机 | 0.3.0-dev.27 | dev | polyforge-base:27 | 2026.12.03 | 运行中 | 2026-12-03 10:21 | 手机上横向滚动查看 |',
  '| 测试主机 | 0.3.0-dev.26 | dev | polyforge-base:26 | 2026.12.01 | 已停止 | 2026-12-01 18:02 | 需要升级 |',
].join('\n');

const messages = [
  text('user', '整理一下手机端的问题'),
  text('assistant', `手机上看到三个问题：\n\n${table}\n\n各主机的状态：\n\n${wide}\n\n下一步先改输入框。`,
    { model: model.id, provider: model.provider }),
];

/** seed-pi with a reply that carries two tables, a catalog for the pickers and a reported permission profile. */
export async function openComposerSession(page: Page, request: APIRequestContext) {
  expect((await request.post('/__fixture/reset', { data: { usage: { usedTokens: 41_200, contextWindow: 200_000 } } })).ok()).toBe(true);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages, entryIds: messages.map((_, index) => `entry-${index}`), hasMore: false } } }));
  await page.route('**/api/sessions/seed-pi/permissions', route => route.fulfill({ json: {
    requested: 'workspace', active: 'workspace', available: ['confirm', 'workspace', 'unknown'] } }));
  await page.route('**/api/agent/*', route => {
    const body = route.request().postDataJSON();
    if (body?.type !== 'get_harness_options') return route.continue();
    return route.fulfill({ json: { requested: { model, effort: 'high' }, runtime: {}, locked: false, ...(body.catalog ? { catalog } : {}) } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ });
  if (!(await session.isVisible())) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await session.click();
  await expect(page.getByText('下一步先改输入框。')).toBeVisible();
  await expect(page.getByRole('button', { name: '选择模型', exact: true })).toHaveText('glm-5.3');
}

/** Light and dark screenshots of the open session, `<name>-<width>-<theme>.png`, with the composer at the bottom. */
export async function composerShots(page: Page, info: TestInfo, name: string) {
  const width = page.viewportSize()!.width;
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.screenshot({ path: info.outputPath(`${name}-${width}-${theme}.png`), animations: 'disabled' });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

type Box = { x: number; y: number; width: number; height: number };
const box = async (page: Page, selector: string): Promise<Box> => {
  const value = await page.locator(selector).first().boundingBox();
  expect(value, selector).not.toBeNull();
  return value!;
};
const middle = (value: Box) => value.y + value.height / 2;

/** The one composer: the place and state above the box, only the textarea and 发送 in it, the slim row under it. */
export async function checkComposer(page: Page, budget: { box: number; total: number }) {
  const inBox = page.locator('.session-composer-box');
  const send = inBox.getByRole('button', { name: '发送', exact: true });
  await expect(inBox.getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
  await expect(send).toBeVisible();
  // The box holds only the textarea and 发送.
  expect(await inBox.locator('button:visible, textarea:visible, select:visible').count()).toBe(2);

  // Above it the place, the state and 总结.
  const meta = page.locator('.session-meta');
  await expect(meta.locator('.session-location')).toBeVisible();
  await expect(meta.locator('.session-state')).toHaveText('空闲');
  await expect(meta.getByRole('button', { name: '总结', exact: true })).toBeVisible();
  const above = await box(page, '.session-meta');
  const form = await box(page, '.session-composer-box');
  expect(above.y + above.height).toBeLessThanOrEqual(form.y + 1);

  // Under it one row: 添加附件 first, then model, Effort, 权限档 and the context use.
  const bar = page.locator('.session-composer-bar');
  const parts = [bar.getByRole('button', { name: '添加附件', exact: true }), bar.getByRole('button', { name: '选择模型', exact: true }),
    bar.getByRole('button', { name: '选择 Effort', exact: true }), bar.locator('.session-permission'), bar.locator('.session-context-meter')];
  const boxes: Box[] = [];
  for (const part of parts) {
    await expect(part).toBeVisible();
    boxes.push((await part.boundingBox())!);
  }
  for (let n = 1; n < boxes.length; n++) {
    expect(boxes[n].x, `part ${n} after part ${n - 1}`).toBeGreaterThanOrEqual(boxes[n - 1].x + boxes[n - 1].width - 1);
    expect(Math.abs(middle(boxes[n]) - middle(boxes[0])), `part ${n} on the row`).toBeLessThanOrEqual(2);
  }
  await checkUnclipped(page);
  const row = await box(page, '.session-composer-bar');
  expect(row.y).toBeGreaterThanOrEqual(form.y + form.height - 1);

  // The pickers are text and a chevron: no border, no box around them.
  const borders = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(
    '.session-composer-bar :is(.session-chip, .session-picker-group, .session-option-anchor)')]
    .map(el => {
      const style = getComputedStyle(el);
      const width = ['top', 'right', 'bottom', 'left'].map(side => parseFloat(style.getPropertyValue(`border-${side}-width`)) *
        (style.getPropertyValue(`border-${side}-style`) === 'none' ? 0 : 1));
      return { name: el.className, border: Math.max(...width) };
    }));
  expect(borders.length).toBeGreaterThanOrEqual(8);
  for (const item of borders) expect(item, item.name).toEqual({ name: item.name, border: 0 });

  // The context use is small: a ring and its percent.
  const meter = boxes[4];
  expect(meter.height).toBeLessThanOrEqual(36);
  expect(meter.width).toBeLessThanOrEqual(72);

  expect(form.height, 'box height').toBeLessThanOrEqual(budget.box);
  expect(row.y + row.height - above.y, 'state row, box and tools row').toBeLessThanOrEqual(budget.total);
}

/** Nothing in the row under the box is cut to an ellipsis: a chip either fits or shows its icon only. */
export async function checkUnclipped(page: Page) {
  const clipped = await page.locator('.session-composer-bar .session-chip span').evaluateAll(spans => spans
    .filter(span => getComputedStyle(span).display !== 'none' && span.scrollWidth > span.clientWidth).map(span => span.textContent));
  expect(clipped).toEqual([]);
}

/** Tables keep normal rows: no cell squeezed into a column of single characters; a wide one scrolls in its frame. */
export async function checkTables(page: Page) {
  const frames = page.locator('.session-markdown-table');
  await expect(frames).toHaveCount(2);
  const rows = await page.locator('.session-markdown-table tr').evaluateAll(list => list.map(row => row.getBoundingClientRect().height));
  expect(rows.length).toBe(7);
  for (const height of rows) expect(height).toBeLessThanOrEqual(36);
  const wide = await frames.nth(1).evaluate(el => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  const width = page.viewportSize()!.width;
  if (width < 700) expect(wide.scroll).toBeGreaterThan(wide.client);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}
