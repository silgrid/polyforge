// carries: packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/TicketInput.tsx, packages/ui/src/kit/model-controls.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/model-controls.css
// Shared by session-actions-chips.spec.ts (desktop) and mobile-actions-chips.spec.ts (phones), owner 2026-12-04:
// - a message's actions (复制 · 从此处编辑 · 新会话 under a prompt, 复制 under a reply) show as on the desktop: hidden until
//   the message is hovered or a button has keyboard focus; a phone has no hover, so a tap on the message shows them and a
//   second tap, or a tap elsewhere, hides them. The time always shows on a desktop; a phone's shows ten minutes or more
//   after the last one shown, a closer one with the actions a tap shows (session-time.ts quietTimes).
// - the composer's Harness, model and Effort pickers are their text only, without the chevron after it.
import { expect } from '@playwright/test';
import type { APIRequestContext, Locator, Page, TestInfo } from '@playwright/test';
import { letterText } from '@polyforge/contract';
import { cardOf, conversation, openPane, routeHistory, wake, world } from './run-world.ts';

const at = (minute: number) => Date.UTC(2026, 10, 30, 8, minute);
export const text = (role: 'user' | 'assistant', value: string, minute: number) =>
  ({ role, content: [{ type: 'text', text: value }], timestamp: at(minute) });
// Turn one: a reply before the answer (folded into the process, its 复制 floats at its top right) and the answer; turn two:
// a prompt and its answer.
export const messages = [text('user', '第一问', 1), text('assistant', '先查一下', 2), text('assistant', '查完了', 3),
  text('user', '第二问', 4), text('assistant', '第二答', 5)];
// The pickers' model and Effort (composer-layout.ts).
const model = { id: 'glm-5.3', provider: 'fixture' };
const catalog = { models: [{ ...model, name: 'glm-5.3', efforts: ['low', 'medium', 'high'] }, { id: 'kimi-k2', provider: 'fixture', name: 'kimi-k2' }] };

export const thread = (page: Page | Locator) => page.getByRole('region', { name: '会话历史' });
export const message = (page: Page | Locator, value: string) => thread(page).getByRole('article').filter({ hasText: value });
export const actions = (page: Page | Locator, value: string) => message(page, value).getByRole('group', { name: '消息操作' });
/** The prompt's bubble or the reply's text: where a finger lands on the message. */
export const body = (page: Page | Locator, value: string) => message(page, value).locator('.session-message-body');
export const buttons = (page: Page | Locator, value: string) => actions(page, value).getByRole('button');

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

/** seed-pi with the two turns above (or `history`, which keeps them), its first turn's process opened so the earlier reply shows. */
export async function openThread(page: Page, request: APIRequestContext, history: object[] = messages) {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: history, entryIds: history.map((_, index) => `row-${index}`), hasMore: false } } }));
  await page.route('**/api/agent/*', route => {
    const body = route.request().postDataJSON();
    if (body?.type !== 'get_harness_options') return route.fallback();
    return route.fulfill({ json: { requested: { model, effort: 'high' }, runtime: {}, locked: false, ...(body.catalog ? { catalog } : {}) } });
  });
  await signIn(page);
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ });
  if (!(await session.isVisible())) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await session.click();
  await expect(message(page, '第二答')).toBeVisible();
  await expect(page.getByRole('button', { name: '选择模型', exact: true })).toHaveText('glm-5.3');
  await thread(page).getByRole('button', { name: /^过程详情/ }).click();
  await expect(message(page, '先查一下')).toBeVisible();
}

/** From an open session, a new one with no message, whose composer offers the Harness: the tab bar's 「新建标签」. */
export async function openNewSession(page: Page) {
  await page.getByRole('button', { name: '新建标签', exact: true }).click();
  await expect(page.getByRole('button', { name: '选择 Harness', exact: true })).toHaveText('pi');
}

/** How an action button shows: its opacity times its row's, and whether a pointer reaches it. */
export const look = (button: Locator) => button.evaluate(el => {
  let opacity = 1;
  for (let node: Element | null = el; node && !node.matches('.session-message'); node = node.parentElement) {
    opacity *= Number(getComputedStyle(node).opacity);
  }
  return { opacity: Math.round(opacity * 100) / 100, pointer: getComputedStyle(el).pointerEvents !== 'none' };
});

/** Every action button of the message shows (`true`) or is hidden (`false`); `pointer` also checks a hidden one takes no tap. */
export async function expectShown(page: Page | Locator, value: string, shown: boolean, pointer = false) {
  const list = buttons(page, value);
  const count = await list.count();
  expect(count, `${value} has action buttons`).toBeGreaterThan(0);
  for (let n = 0; n < count; n++) {
    const want = shown ? { opacity: 1, pointer: true } : { opacity: 0, pointer: false };
    if (shown || pointer) await expect.poll(() => look(list.nth(n)), `${value} button ${n}`).toEqual(want);
    else await expect.poll(async () => (await look(list.nth(n))).opacity, `${value} button ${n}`).toBe(0);
  }
}

/**
 * The time stays shown under a prompt and a turn's answer whatever the buttons do. On a phone (`phone`) only the first
 * prompt's: the others, a minute apart, are quiet at rest (their rows take no line) — a tap on one shows its time.
 */
export async function expectTimes(page: Page, phone = false) {
  for (const value of ['第一问', '查完了', '第二问', '第二答']) {
    const time = actions(page, value).locator('time');
    if (phone && value !== '第一问') {
      await expect(time, `${value} time`).toHaveCount(0);
      expect((await actions(page, value).boundingBox())?.height ?? 0, `${value} row`).toBe(0);
      continue;
    }
    await expect(time).toBeVisible();
    expect(await time.evaluate(el => getComputedStyle(el).opacity), `${value} time`).toBe('1');
  }
}

/** Presses Tab until `target` has the focus (at most `limit` presses). */
export async function tabTo(page: Page, target: Locator, limit = 20) {
  for (let n = 0; n < limit; n++) {
    if (await target.evaluate(el => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  expect(await target.evaluate(el => el === document.activeElement), 'Tab reaches the button').toBe(true);
}

/** Tab reaches every action button from the first prompt on, and the focused button's row shows. */
export async function expectKeyboardReach(page: Page) {
  await message(page, '第一问').focus();
  for (const value of ['第一问', '先查一下', '查完了', '第二问']) {
    const list = buttons(page, value);
    for (let n = 0; n < await list.count(); n++) {
      await tabTo(page, list.nth(n));
      await expect.poll(async () => (await look(list.nth(n))).opacity, `${value} button ${n} focused`).toBe(1);
      expect(await list.nth(n).evaluate(el => el.matches(':focus-visible')), `${value} button ${n} focus ring`).toBe(true);
    }
  }
}

/** A screenshot under the run's output, `<name>-phone-<width>.png` or `<name>-desktop-<width>.png`. */
export async function shot(page: Page, info: TestInfo, name: string) {
  const width = page.viewportSize()!.width;
  const project = info.project.name.startsWith('phone-') ? info.project.name : `${info.project.name}-${width}`;
  await page.screenshot({ path: info.outputPath(`${name}-${project}.png`), animations: 'disabled' });
}

/**
 * A picker is a button with its name and listbox, its text only: no chevron, no room kept for one past its least width,
 * and its height as before. `size`: 28 high on a desktop; 30 high and at least 44 wide on a touch phone, the width a
 * short name such as 「pi」 had with its chevron. It opens and closes as before.
 */
export async function checkPicker(page: Page, name: string, size: { height: number; width: number },
  open: (chip: Locator) => Promise<void>) {
  const chip = page.locator('.session-composer-bar').getByRole('button', { name, exact: true });
  await expect(chip).toBeVisible();
  await expect(chip).toHaveAttribute('aria-haspopup', 'listbox');
  await expect(chip).toHaveAttribute('aria-expanded', 'false');
  expect(await chip.getAttribute('title'), `${name} title`).toBeTruthy();
  await expect(chip.locator('svg'), `${name} chevron`).toHaveCount(0);
  const room = await chip.evaluate(el => {
    const style = getComputedStyle(el);
    const label = el.querySelector('span')!.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return { spare: box.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - label.width,
      width: box.width, height: box.height };
  });
  if (room.width > size.width + 1) expect(room.spare, `${name}: nothing after the text`).toBeLessThanOrEqual(1);
  expect(room.width, `${name} width`).toBeGreaterThanOrEqual(size.width);
  expect(room.height, `${name} height`).toBeGreaterThanOrEqual(size.height);
  await open(chip);
  const menu = page.getByRole('listbox', { name: name === '选择 Effort' ? /Effort$/ : name });
  await expect(menu).toBeVisible();
  await expect(chip).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(chip).toBeFocused();
}

/** A ticket butler's session in the 运行态 panel: an event of the host, a step's letter and the owner's message, each answered. */
export async function openButler(page: Page) {
  const timestamp = Date.now() - 60_000;
  await routeHistory(page, 'butler-wi_a', [
    { role: 'user', timestamp, text: wake('step.handed_off', { step: 'build', round: 1, seq: 3, status: 'active' }) },
    { role: 'assistant', timestamp, text: '核对过交接，派审查。' },
    { role: 'user', requestId: 'm-1', timestamp, text: letterText({ id: 'm-1', from: 'session:0faf1898-ea66-41bb-8a09-6fa48381bdee', source: 'step' }, '缺一条测试，已退回。') },
    { role: 'assistant', timestamp, text: '收到，已退回构建。' },
    { role: 'user', requestId: 'r-1', timestamp, text: '审查还要多久？' },
    { role: 'assistant', timestamp, text: '大约十分钟。' },
  ]);
  await openPane(page, world({ wi: 'wi_a', slug: 'polyforge#500', goal: '登录页修复', changes: [{ kind: 'step.started', step: 'build', session: 'step-build' }] }));
  await cardOf(page, 'polyforge#500').click();
  await expect(message(conversation(page), '大约十分钟。')).toBeVisible();
}

/** The tops and bottoms of a message's sender line, card and actions row, and the top of the message after it. */
export const layout = (item: Locator) => item.evaluate(node => {
  const box = (part?: Element | null) => { const { top, bottom } = part!.getBoundingClientRect(); return { top, bottom, height: bottom - top }; };
  const all = [...node.closest('.session-thread')!.querySelectorAll('.session-message')];
  return { sender: box(node.querySelector('.session-input-who')), card: box(node.querySelector('.session-message-body')),
    actions: box(node.querySelector('.session-message-actions')), next: box(all[all.indexOf(node) + 1]) };
});
