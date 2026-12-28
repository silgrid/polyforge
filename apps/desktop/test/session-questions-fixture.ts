// carries: packages/ui/src/session/SessionQuestions.tsx, packages/ui/src/session/SessionDialog.tsx, packages/ui/src/session/session-questions.css
import { expect } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';

export const three = [
  { question: '这次先改哪个页面？', header: '页面', options: [{ label: '会话页', description: '改动最少，今天能看到' }, { label: '工单页', description: '要连着改右侧栏' }, { label: '两个一起' }] },
  { question: '改完要跑哪些检查？', header: '检查', multiSelect: true, options: [{ label: '类型检查' }, { label: '单元测试', description: '约 2 分钟' }, { label: '浏览器测试' }, { label: '出图给我看' }] },
  { question: '新按钮叫什么名字？', options: [{ label: '提交答复' }, { label: '发送答案' }] },
];
export const one = [{ question: '发布前要不要先跑一遍完整检查？', header: '检查', options: [{ label: '跑完整检查', description: '约 25 分钟' }, { label: '只跑会话相关的' }, { label: '不跑，直接发布' }] }];
export const long = ['发布渠道与版本号', '要不要通知大家', '数据怎么搬迁过去', '失败了怎么回退'].map(header => ({
  question: '这个问题比较长，要把前因后果说清楚，手机上一行写不下，看看折行以后好不好读？', header,
  options: [1, 2, 3].map(n => ({ label: `第 ${n} 种做法`, description: '说明也写得长一些，看看在窄的地方怎么折行' })),
}));

export const card = (page: Page) => page.locator('fieldset.session-dialog');
export const button = (page: Page, name: string) => card(page).getByRole('button', { name, exact: true });
export const option = (page: Page, name: string) => card(page).locator('.session-dialog-option:visible').filter({ hasText: name });
export const other = (page: Page) => card(page).locator('.session-question-own > .session-dialog-option');
export const send = (page: Page) => card(page).locator('.session-actions .primary');
export const own = (page: Page) => card(page).getByRole('textbox', { name: '你的回答' });
export const boxOf = async (target: Locator) => (await target.boundingBox())!;

export async function openTurn(page: Page, request: APIRequestContext) {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await signIn(page);
  await startTurn(page);
}
export async function startTurn(page: Page) {
  await openClaude(page);
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('把提问卡改成页签');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
}
export async function openClaude(page: Page) {
  const row = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ });
  if (!await row.isVisible()) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await row.click();
  await expect(page.getByText('Claude 历史回答', { exact: true })).toBeVisible();
}
let asked = 0;
export async function ask(page: Page, request: APIRequestContext, questions: object[], more: object = {}) {
  const dialog = { id: `ask-${++asked}`, method: 'questions', title: '', questions, ...more };
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-claude', dialog } })).ok()).toBe(true);
  await expect(card(page)).toBeVisible();
}
export const replies = async (request: APIRequestContext): Promise<unknown[]> =>
  (await (await request.get('/__fixture/trace')).json() as { type?: string; answer?: Record<string, unknown> }[]).filter(row => row.type === 'extension_ui_response')
    .map(({ answer }) => answer!.cancelled ? 'cancelled' : answer!.answers);

export async function answerThree(page: Page) {
  await option(page, '会话页').click();
  await option(page, '单元测试').click();
  await option(page, '出图给我看').click();
  await button(page, '下一题').click();
  await other(page).click();
  await own(page).fill('交回答案');
}
/** The card's last row holds the last choice and, at its end, the buttons; what is said of the answer comes under it. */
export async function expectLastRow(page: Page, choice: Locator, said?: string) {
  if (said) await expect(card(page).getByText(said)).toBeVisible();
  const [content, last, cancel, end] = [await boxOf(card(page).locator('.session-dialog-content')), await boxOf(choice), await boxOf(button(page, '取消答复')),
    await boxOf(card(page).locator('.session-actions button').last())];
  expect(Math.abs(cancel.y + cancel.height / 2 - last.y - last.height / 2), 'the buttons beside the last choice').toBeLessThanOrEqual(1);
  expect(cancel.x).toBeGreaterThanOrEqual(last.x + last.width);
  expect(Math.abs(content.x + content.width - end.x - end.width), 'the buttons at the right').toBeLessThanOrEqual(1);
  if (said) expect((await boxOf(card(page).getByText(said))).y, said).toBeGreaterThanOrEqual(Math.max(last.y + last.height, cancel.y + cancel.height));
}
