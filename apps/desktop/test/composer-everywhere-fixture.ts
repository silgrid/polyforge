// carries: apps/desktop/test/composer-everywhere.spec.ts, apps/desktop/test/mobile-composer-everywhere.spec.ts
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { chat, editor as agentEditor, reviewer } from './agents-fixture.ts';
import { contact, liaisonRow, routeLetters, routeTeam, talk } from './liaison-fixture.ts';
import { permissionView } from './permission-views.ts';
import { cardOf, conversation, tool, world as butlerWorld } from './run-world.ts';
import { say } from './session-handover-fixture.ts';
import { editor as skillEditor } from './skills-fixture.ts';

const cwd = '/fixture/work';
const chatId = 'price-table';
const chatTitle = '价格表支持多币种';
const startedTitle = '看登录超时的改动';
export const reasons = {
  startedHarness: '这个会话是派出来的，不能换 Harness。',
  butlerHarness: '它用哪个 Harness 写在工作流里，这里不能换。',
  butlerPermission: '它的权限写在工作流里，这里只能看。',
  liaisonPermission: '联络员只能看，权限不能改。',
  workflowPermission: '工作流编辑会话只能改自己的副本，权限不能换。',
};
const free = permissionView({ harness: 'claude', active: 'allow-all' });
const locked = (reason: string, requested: 'allow-all' | 'look') => ({ ...permissionView({ harness: 'claude', requested, active: requested, reason }), presets: [] });

export const world = {
  empty: true,
  harnesses: { pi: 'ready', claude: 'ready', codex: 'ready', antigravity: 'ready' },
  agents: [{ id: 'coder', name: '写代码', note: '按要求改代码', callable: true, prompt: '改代码。' }],
  workspaces: { list: [{ path: cwd, name: 'web-app', bindings: [{ profile: 'default', projects: ['polyforge'] }] }] },
  agentDrafts: [reviewer],
  butler: butlerWorld({ wi: 'wi_a' }),
  sessions: [
    { id: chatId, name: chatTitle, harness: 'claude', cwd, permissions: free,
      context: [say('user', '价格表要支持人民币和美元，默认按浏览器语言选。'), say('assistant', '改好了：表头多了一个切换，测试都过了。')] },
    { id: 'started', name: startedTitle, harness: 'codex', cwd, startedBy: chatId, permissions: free, switchRefused: reasons.startedHarness,
      context: [say('user', '看一下登录超时的改动，重点看重试。'), say('assistant', '第三次重试没有清掉上一次的计时器。')] },
    { ...liaisonRow, permissions: locked(reasons.liaisonPermission, 'look') },
    { ...chat, permissions: free },
  ],
};

export async function post(page: Page, path: string, data: object) {
  expect((await page.request.post(`/__fixture/${path}`, { data })).ok()).toBe(true);
}

export async function prepare(page: Page) {
  await routeTeam(page);
  await routeLetters(page, []);
}
export const lockButler = (page: Page) => post(page, 'row', { id: 'butler-wi_a', harness: 'codex', switchRefused: reasons.butlerHarness,
  permissions: locked(reasons.butlerPermission, 'allow-all') });

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
async function openRail(page: Page) {
  const menu = page.getByRole('button', { name: /^会话导航/ });
  if (await menu.isVisible()) await menu.click();
  await expect(rail(page)).toBeVisible();
}
async function fromRail(page: Page, name: string | RegExp) {
  await openRail(page);
  await rail(page).getByRole('button', { name, exact: true }).first().click();
}

async function openChat(page: Page) {
  await fromRail(page, new RegExp(`^${chatTitle} `));
  return page.getByRole('main', { name: '当前会话' });
}
async function openStarted(page: Page) {
  await openRail(page);
  await rail(page).getByRole('button', { name: '筛选会话' }).click();
  await rail(page).getByRole('textbox', { name: '筛选会话' }).fill(startedTitle);
  await rail(page).getByRole('button', { name: new RegExp(`^${startedTitle} `) }).click();
  return page.getByRole('main', { name: '当前会话' });
}
async function openLiaison(page: Page) {
  await page.getByRole('button', { name: '团队消息', exact: true }).click();
  await contact(page).click();
  return talk(page);
}
async function openButler(page: Page) {
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  await cardOf(page, 'polyforge#500').click();
  return conversation(page);
}

export const workflowEditor = (page: Page) => page.getByRole('region', { name: '工作流编辑页' });
export async function openWorkflowEditor(page: Page) {
  await fromRail(page, '工作流');
  await page.getByRole('navigation', { name: '工作流列表' }).getByRole('button', { name: /^demo/ }).click();
  await page.getByRole('region', { name: '工作流详情' }).getByRole('button', { name: '编辑', exact: true }).click();
  return workflowEditor(page);
}
export async function openAgentEditor(page: Page) {
  await fromRail(page, '智能体');
  await page.getByRole('navigation', { name: '智能体列表' }).getByRole('button', { name: '继续编辑' }).click();
  return agentEditor(page);
}
export async function openSkillEditor(page: Page) {
  await fromRail(page, '技能');
  await page.getByRole('navigation', { name: '技能列表' }).getByRole('button', { name: /^聊票/ }).click();
  await page.getByRole('region', { name: '技能详情' }).getByRole('button', { name: '编辑', exact: true }).click();
  return skillEditor(page);
}

export type Place = { name: string; open: (page: Page) => Promise<Locator> };
export const started: Place = { name: '派出来的会话', open: openStarted };
export const butler: Place = { name: '票管家', open: openButler };
export const liaison: Place = { name: '联络员', open: openLiaison };
export const workflow: Place = { name: '工作流编辑页', open: openWorkflowEditor };
export const onPhone: readonly Place[] = [{ name: '普通会话', open: openChat }, { name: '智能体编辑页', open: openAgentEditor },
  { name: '技能编辑页', open: openSkillEditor }, liaison, started, butler];
export const everywhere: readonly Place[] = [...onPhone, workflow];

export async function visit(page: Page, { open }: Place) {
  await page.goto('/');
  await expect(page.getByRole('button', { name: '团队消息', exact: true })).toBeVisible({ timeout: 30_000 });
  const view = await open(page);
  await expect(box(view)).toBeVisible({ timeout: 20_000 });
  return view;
}

export const box = (view: Locator) => view.getByRole('textbox', { name: '消息', exact: true });
export const chip = (view: Locator) => view.getByRole('button', { name: '选择 Harness', exact: true });
export const permission = (view: Locator) => view.locator('.session-permission');
export const controls = (view: Locator) => view.locator('.session-composer-bar button').evaluateAll(buttons => buttons.filter(button => button.checkVisibility()).map(button => {
  if (button.dataset.picker) return button.dataset.picker;
  if (button.matches('.session-permission')) return 'permission';
  if (button.matches('.session-context-meter')) return 'context';
  return button.getAttribute('aria-label');
}));

export async function sameControls(page: Page, places: readonly Place[]) {
  for (const place of places) {
    const view = await visit(page, place);
    await expect(chip(view), place.name).toBeEnabled();
    expect(await controls(view), place.name).toEqual(['添加附件', 'harness', 'model', 'effort', 'permission', 'context']);
  }
}
