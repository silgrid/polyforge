import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { handoverWorld, old, post, say, title } from './session-handover-fixture.ts';

export { calls, old, picture, post, say, title } from './session-handover-fixture.ts';
const minute = 60_000;
export const words = '把手机宽度那条测试补上';
export const cron = { taskId: 'c1', kind: 'cron', label: '每天 9:00 跑一遍 npm test' }, shell = { taskId: 'b1', kind: 'bash', label: 'npm run dev' };
const reply = (text: string) => ({ ...say('assistant', text), model: 'claude-opus-5-6', timestamp: Date.now() - 4 * minute });
export const talk = [say('user', '手机宽度的测试还差哪几条？'), reply('还差一条：键盘弹出来会挡住「重试」按钮。')];

export const world = (scene: Parameters<typeof handoverWorld>[0] = {}) => handoverWorld({ context: talk, harnesses: { pi: 'ready', claude: 'ready', codex: 'ready', antigravity: 'ready' }, ...scene });
export const main = (page: Page) => page.getByRole('main', { name: '当前会话' });
export const box = (page: Page) => main(page).getByRole('textbox', { name: '消息', exact: true });
export const send = (page: Page) => main(page).getByRole('button', { name: '发送', exact: true });
export const stop = (page: Page) => main(page).getByRole('button', { name: '停止', exact: true });
export const chip = (page: Page) => main(page).getByRole('button', { name: '选择 Harness', exact: true });
export const hint = (page: Page) => main(page).locator('.session-composer-hint');
export const status = (page: Page) => main(page).locator('.session-message-status');
export const heads = (page: Page) => main(page).locator('.session-turn-head h2');
export const line = (page: Page, name: string) => main(page).getByText(`从这里起用 ${name}`, { exact: true });
export const option = (page: Page, name: string) => page.getByRole('listbox', { name: '选择 Harness' }).getByRole('option', { name });
export const said = (page: Page, text = words) => main(page).locator('.session-message[data-role="user"]').filter({ hasText: text });

export async function choose(page: Page, name = 'Codex') {
  await chip(page).click();
  await option(page, name).click();
}
export async function ask(page: Page, text = words, name = 'Codex') {
  await choose(page, name);
  await box(page).fill(text);
  await send(page).click();
}
export const release = (page: Page, id: string, text = '补上了，390 宽全过。') => post(page, 'release', { id, reply: { ...say('assistant', text), timestamp: Date.now(), model: 'gpt-6.3-astra' } });
/** What the host was asked to change, each request once per try. */
export const asked = async (page: Page) => (await (await page.request.get('/__fixture/trace')).json() as { type?: string; harness?: string; message?: string; stops?: string[]; key?: string; pathname: string }[])
  .filter(call => call.type === 'prompt');
export async function switched(page: Page, id: string, name = 'Codex') {
  await expect(page.locator(`.conversation-pane[data-selected="true"][data-session="${id}"]`)).toBeVisible({ timeout: 15_000 });
  await expect(line(page, name)).toBeVisible();
}
/** Another device changes it, no page of this one asking. */
export const elsewhere = async (page: Page, harness: string, message: string, id = old) => {
  expect((await page.request.post(`/api/agent/${id}`, { headers: { origin: new URL(page.url()).origin, 'idempotency-key': `other-${harness}` }, data: { type: 'prompt', message, harness } })).ok()).toBe(true);
};
export const rows = (page: Page, name = title) => page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: new RegExp(`^${name} `) });
