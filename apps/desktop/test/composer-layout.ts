// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionAttachments.tsx, packages/ui/src/kit/AttachmentList.tsx, packages/ui/src/kit/image-attachments.ts, packages/ui/src/kit/attachment-list.css, packages/ui/src/kit/model-controls.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/session-place.ts, packages/ui/src/kit/model-controls.css, packages/ui/src/kit/session-markdown.css
// Shared by session-composer-layout.spec.ts / session-composer-compact.spec.ts (desktop) and mobile-session.spec.ts /
// mobile-composer-compact.spec.ts (phones): one composer for both
// (owner 2026-12-03, pi-web's ComposerBox): the place and the state above the box, only the textarea and 发送/停止 in it,
// and one slim row under it: 添加附件, model, Effort, 权限档 and the context use.
import { expect } from '@playwright/test';
import type { APIRequestContext, Page, TestInfo } from '@playwright/test';
import { expectFinger } from './finger-target.ts';
import { permissionView } from './permission-views.ts';

const model = { id: 'glm-5.3', provider: 'fixture' };
const catalog = { models: [{ ...model, name: 'glm-5.3', efforts: ['low', 'medium', 'high'] },
  { id: 'kimi-k2', provider: 'fixture', name: 'kimi-k2' }] };
/** The idle message box's placeholder: pi-web's words on the desktop, their short form on a phone (owner 2026-12-05). */
export const idlePlaceholder = '消息…输入 / 使用命令，输入 @ 查找会话或文件';
export const phoneIdlePlaceholder = '消息… / 命令，@ 会话或文件';
export const text = (role: 'user' | 'assistant', value: string, extra: Record<string, unknown> = {}) =>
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

/** seed-pi with a reply that carries two tables, a catalog for the pickers and a reported permission profile; the page at
 * `origin` (the fixture's own by default, `tailnet.origin` for the phone app's name); `history` replaces the messages
 * (its last reply ends with 「下一步先改输入框。」). */
export async function openComposerSession(page: Page, request: APIRequestContext, origin = '', history: object[] = messages) {
  expect((await request.post('/__fixture/reset', { data: { usage: { usedTokens: 41_200, contextWindow: 200_000 } } })).ok()).toBe(true);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: history, entryIds: history.map((_, index) => `entry-${index}`), hasMore: false } } }));
  await page.route('**/api/sessions/seed-pi/permissions', route => route.fulfill({ json: permissionView({ requested: 'guard', active: 'guard' }) }));
  await page.route('**/api/agent/*', route => {
    const body = route.request().postDataJSON();
    if (body?.type !== 'get_harness_options') return route.continue();
    return route.fulfill({ json: { requested: { model, effort: 'high' }, runtime: {}, locked: false, ...(body.catalog ? { catalog } : {}) } });
  });
  // The form: only the browser knows this name (--host-resolver-rules), a request from the test does not.
  await page.goto(`${origin}/`);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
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

  // Above it the place, the state (for a screen reader) and 总结.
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

  // The pickers are text only (no chevron since owner 2026-12-04, actions-chips.ts): no border, no box around them.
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

/** The fixture under a tailnet name, as the phone app opens a host (https://<host>.<tailnet>.ts.net): the browser maps the
 * name to the fixture and treats it as secure. A spec takes it with `test.use({ launchOptions: { args: tailnet.args } })`. */
const port = Number(process.env.CLIENT_FIXTURE_PORT || 31866);
const tsHost = 'polyforge-gcp-dev.tail0000.ts.net';
export const tailnet = {
  host: tsHost, short: 'polyforge-gcp-dev', origin: `http://${tsHost}:${port}`,
  args: [`--host-resolver-rules=MAP ${tsHost} 127.0.0.1`, `--unsafely-treat-insecure-origin-as-secure=http://${tsHost}:${port}`],
};

/** The composer's buttons: 引导, 排队 and 停止/发送 as tall as the textarea's one
 * row, 30 px on a desktop and 36 on a phone, where a finger hits 44, in 12px text;
 * the box keeps the height it had (`box`) and the buttons sit at its right,
 * as far from its right edge as from its top and bottom. */
export const composerSize = {
  box: { touch: 48, desktop: 46.3 },
  button: { touch: 36, desktop: 30 }, font: '12px',
};
type Kind = 'touch' | 'desktop';

/** The 「工作空间 · 主机」 line: a tailnet name shows its first label, the full name is in the line's title. */
export async function checkShortHost(page: Page) {
  const place = page.locator('.session-location > span[title]');
  await expect(place).toHaveText(new RegExp(` · ${tailnet.short}$`));
  expect(await place.getAttribute('title')).toContain(` · ${tailnet.host}:${port}`);
}

/** No rule over the dock: neither the dock, its column, the notices nor the meta row draws a top border. */
export async function checkNoRule(page: Page) {
  const borders = await page.evaluate(() => ['.session-dock', '.session-dock-column', '.session-notices', '.session-meta'].map(selector => {
    const style = getComputedStyle(document.querySelector(selector)!);
    return { selector, top: style.borderTopStyle === 'none' ? 0 : parseFloat(style.borderTopWidth) };
  }));
  for (const item of borders) expect(item, item.selector).toEqual({ selector: item.selector, top: 0 });
}

/** The message box's placeholder: the lines it takes (its height against a one-character placeholder's) and whether its
 * whole text fits the box's text width (measured: an empty box's scrollWidth never counts a clipped placeholder); `text`
 * replaces it for the measurement and is put back. */
export async function placeholderFit(page: Page, text?: string) {
  return page.locator('.session-composer textarea').evaluate((area: HTMLTextAreaElement, replacement) => {
    const own = area.placeholder;
    if (replacement !== undefined) area.placeholder = replacement;
    const shown = area.placeholder;
    const height = area.getBoundingClientRect().height;
    area.placeholder = 'x';
    const oneLine = area.getBoundingClientRect().height;
    area.placeholder = own;
    const style = getComputedStyle(area);
    const context = document.createElement('canvas').getContext('2d')!;
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const room = area.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return { text: shown, lines: Math.round(height / oneLine * 100) / 100, fits: context.measureText(shown).width <= room };
  }, text);
}

/** The box at its height and the named buttons in it as tall as composerSize says (an icon button square), in 12px text, each centred
 * on the textarea's one row; the last one at the box's right, its gap there the same as above and below it. */
export async function checkCompactBox(page: Page, kind: Kind, names: string[]) {
  const before = composerSize.box[kind];
  const size = composerSize.button[kind];
  const box = (await page.locator('.session-composer-box').boundingBox())!;
  expect(Math.abs(box.height - before), `box height ${box.height}, ${before} before`).toBeLessThanOrEqual(0.5);
  const area = (await page.locator('.session-composer textarea').boundingBox())!;
  const inner = await page.locator('.session-composer-box').evaluate(node => {
    const style = getComputedStyle(node);
    return { top: parseFloat(style.borderTopWidth), right: parseFloat(style.borderRightWidth), bottom: parseFloat(style.borderBottomWidth) };
  });
  for (const name of names) {
    const button = page.locator('.session-composer-box').getByRole('button', { name, exact: true });
    const value = (await button.boundingBox())!;
    expect(value.height, `${name} height`).toBe(size);
    if (kind === 'touch') await expectFinger(button, { box: size, reach: 44 });
    if (name === '发送' || name === '停止') expect(value.width, `${name} width`).toBe(size);
    await expect(button).toHaveCSS('font-size', composerSize.font);
    // On the textarea's one row, centred on it: no second row of buttons under the text.
    expect(Math.abs(value.y + value.height / 2 - (area.y + area.height / 2)), `${name} centred on the text row`).toBeLessThanOrEqual(1);
    // Centred in the box as well: as far from its top as from its bottom.
    const top = value.y - box.y - inner.top;
    const bottom = box.y + box.height - inner.bottom - value.y - value.height;
    expect(Math.abs(top - bottom), `${name} ${top} from the top, ${bottom} from the bottom`).toBeLessThanOrEqual(1);
  }
  // Flush right: the last button as far from the box's right edge as from its bottom.
  const last = (await page.locator('.session-composer-box').getByRole('button', { name: names.at(-1)!, exact: true }).boundingBox())!;
  const right = box.x + box.width - inner.right - last.x - last.width;
  const bottom = box.y + box.height - inner.bottom - last.y - last.height;
  expect(Math.abs(right - bottom), `${names.at(-1)} ${right} from the right, ${bottom} from the bottom`).toBeLessThanOrEqual(1);
}

/** Idle and running, the composer is the compact one: short host, no rule, one-line placeholders, smaller buttons. */
export async function checkCompactComposer(page: Page, request: APIRequestContext, info: TestInfo, kind: Kind) {
  await checkShortHost(page);
  await checkNoRule(page);
  // pi-web's words on the desktop, their short form on a phone (owner 2026-12-05): one line, whole, at every width.
  expect(await placeholderFit(page)).toEqual({ text: kind === 'touch' ? phoneIdlePlaceholder : idlePlaceholder, lines: 1, fits: true });
  // However long a placeholder gets, it keeps one line and ends in an ellipsis.
  expect((await placeholderFit(page, '输入消息以引导当前回复，或排队一条在 Agent 完成后送达的后续消息'.repeat(3))).lines).toBe(1);
  await checkCompactBox(page, kind, ['发送']);
  await composerShots(page, info, 'composer-idle');

  const message = page.getByRole('textbox', { name: '消息', exact: true });
  await message.fill('继续整理');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  await expect(page.locator('.session-composer-box').getByRole('button', { name: '引导', exact: true })).toBeVisible();
  // Running with an empty draft: the placeholder is short enough for one line beside 引导, 排队 and 停止.
  expect(await placeholderFit(page)).toEqual({ text: '引导或排队消息…', lines: 1, fits: true });
  await checkCompactBox(page, kind, ['引导', '排队', '停止']);
  await composerShots(page, info, 'composer-running');
  await message.fill('再看一下表格');
  await checkCompactBox(page, kind, ['引导', '排队', '停止']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
}
