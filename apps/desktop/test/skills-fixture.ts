// carries: apps/desktop/test/skills.spec.ts, apps/desktop/test/mobile-skills.spec.ts
import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { SkillChange } from '@polyforge/contract';
import { signIn } from './page-fixture.ts';

export const world = { harnesses: { pi: 'ready', claude: 'ready' } };
export const main = (page: Page) => page.getByRole('main', { name: '技能', exact: true });
export const list = (page: Page) => main(page).getByRole('navigation', { name: '技能列表' });
export const row = (page: Page, name: string) => list(page).getByRole('button', { name: new RegExp(`^${name}`) });
export const group = (page: Page, name: string) => list(page).getByRole('region', { name, exact: true });
export const detail = (page: Page) => main(page).getByRole('region', { name: '技能详情' });
export const button = (page: Page, name: string) => detail(page).getByRole('button', { name, exact: true });
export const body = (page: Page) => detail(page).getByRole('region', { name: '正文', exact: true });
export const history = (page: Page) => detail(page).getByRole('region', { name: '历史版本', exact: true });
export const version = (page: Page, name: string) => history(page).getByRole('listitem', { name, exact: true });
export const inUse = (page: Page, name: string) => expect(version(page, name)).toContainText('当前版本');
export const update = (page: Page) => detail(page).getByRole('region', { name: '官方有更新' });

export const editor = (page: Page) => main(page).getByRole('region', { name: '技能编辑页' });
export const content = (page: Page) => editor(page).getByRole('article', { name: '技能内容' });
export const text = (page: Page) => content(page).getByRole('textbox', { name: '正文', exact: true });
export const message = (page: Page) => editor(page).getByRole('textbox', { name: '消息', exact: true });
export const head = (page: Page, name: string) => editor(page).locator('header').getByRole('button', { name, exact: true });
export const saveMenu = (page: Page) => page.getByRole('menu', { name: '保存方式', exact: true });
export async function saveAs(page: Page, choice: '覆盖' | '新版本') {
  await head(page, '保存').click();
  await saveMenu(page).getByRole('menuitem', { name: new RegExp(`^${choice}`) }).click();
}
export const state = (page: Page) => editor(page).locator('header').getByRole('status');
export const told = (page: Page, said: string) => expect(page.getByRole('status').filter({ hasText: said })).toHaveText(said);

const shorter = '# 回复格式\n\n- 第一句给结论或下一步，不要开场白。\n- 一条一行，最多五条，最要紧的放最前面。\n- 出错只写原因和怎么改。\n- 文件写路径，不把整个文件贴出来。';
export const shorterReplies = { versions: [{ at: '2026-12-26 10:12', text: shorter }] };
export const updated = { 'output-format': { ...shorterReplies, seen: '# 回复格式\n\n- 第一句给结论或下一步，不要开场白。\n- 一条一行，最多十条，最要紧的放最前面。\n- 出错只写原因和怎么改。' } };

export function changes(page: Page) {
  const sent: SkillChange[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/settings/skills') sent.push(request.postDataJSON());
  });
  return sent;
}

export async function open(page: Page, skills = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { ...world, skills } })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '技能', exact: true }).click();
  await expect(row(page, '聊票')).toBeVisible({ timeout: 30_000 });
}

export async function aiWrites(page: Page, id: string, text: string) {
  expect((await page.request.post('/__fixture/skill-draft', { data: { id, text } })).ok()).toBe(true);
}

export async function useElsewhere(page: Page, id: string, version?: string) {
  expect((await page.request.post('/api/settings/skills', { data: { action: 'use', id, version } })).ok()).toBe(true);
}
