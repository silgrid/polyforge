import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';

const at = '2026-12-29T10:00:00Z';
const ticket = (profile: string, id: string, slug: string, goal: string) => ({ id, slug, project: slug.split('#')[0]!, profile, goal,
  status: 'draft', displayStatus: 'draft', updatedAt: at, content: goal });
const tickets = [ticket('team', 'wi_t12', 'shop#12', '结算页加「稍后付款」'), ticket('lab', 'wi_l12', 'shop#12', '试一种新的推荐排序'),
  ticket('lab', 'wi_l3', 'blog#3', '文章页显示阅读时长'), ticket('team', 'wi_o1', 'legacy#1', '旧后台的登录页换样式')];
const task = { id: 'task_1', profile: 'lab', project: 'shop', goal: '跑一次推荐对比', status: 'running' };
export const workspaces = [
  { path: '/fixture/work', name: '商城', bindings: [{ profile: 'team', projects: ['shop'] }] },
  { path: '/fixture/site', name: '实验', bindings: [{ profile: 'lab', projects: ['shop', 'blog'] }] },
  { path: '/fixture/old', name: '旧后台', bindings: [{ profile: 'team', projects: ['legacy'] }], disabled: true },
];
const cell = (profile: string) => ({ profile, state: 'serving', configHash: 'sha-1' });
const card = ({ id, slug, profile, project, goal }: typeof tickets[number], workspace: string) => ({ key: `wi:${profile}:${id}`, wi: id, slug, profile, project, goal,
  workspace, status: 'draft', group: 'queue', createdAt: at });
export const cards = [card(tickets[0]!, '/fixture/work'), card(tickets[1]!, '/fixture/site'), card(tickets[3]!, '/fixture/old'),
  { key: 'task:lab:task_1', taskId: task.id, profile: task.profile, workspace: '/fixture/site', project: task.project, goal: task.goal, status: task.status, group: 'running' }];
const asked = { id: 'ask-1', at, title: '要不要先上 10%', options: [], cell: 'lab', project: 'shop', slug: 'shop#12' };

export async function openTwins(page: Page, { clientState = {}, down, oneId, spaces = workspaces }: { clientState?: Record<string, unknown>; down?: string; oneId?: boolean; spaces?: typeof workspaces } = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { clientState,
    butler: { analyses: [], runs: {}, cards, rows: [{ cell: 'team', project: 'shop', pending: [] }, { cell: 'lab', project: 'shop', pending: [asked] }] },
    sessions: [{ id: 'site', name: '调推荐排序', cwd: '/fixture/site' }, { id: 'free', name: '随便问问', cwd: '/fixture/elsewhere' }],
    settings: { cells: [] }, workspaces: { list: spaces, cells: [cell('team'), cell('lab')] } } })).ok()).toBe(true);
  const reads: string[] = [], shown = oneId ? tickets.map(row => row.slug === 'shop#12' ? { ...row, id: 'wi_12' } : row) : tickets;
  const bound = (workspace: string | null, row: { profile: string; project: string }) => workspaces.some(space => (!workspace || space.path === workspace)
    && space.bindings.some(({ profile, projects }) => profile === row.profile && projects.includes(row.project)));
  await page.route(/\/api\/polyforge\/(work-items|tasks)([/?]|$)/, route => {
    const { pathname, searchParams } = new URL(route.request().url()), workspace = searchParams.get('workspace'), profile = searchParams.get('profile');
    const id = decodeURIComponent(pathname.split('/')[4] ?? '');
    if (pathname.includes('/tasks')) return route.fulfill({ json: id ? { task } : { tasks: bound(workspace, task) ? [task] : [], pairs: [] } });
    if (!id) return route.fulfill({ json: { items: shown.filter(row => bound(workspace, row) && row.profile !== down), pairs: [] } });
    reads.push(`${profile} ${id}`);
    if (profile === down) return route.fulfill({ status: 503, json: { error: '无法读取工单。' } });
    const item = shown.find(row => row.profile === profile && (row.id === id || row.slug === id) && bound(workspace, row));
    return item ? route.fulfill({ json: { item } }) : route.fulfill({ status: 404, json: { error: '未找到此工单。' } });
  });
  await page.route(/\/api\/sessions\/(site|free|seed-pi)(\/context)?\?/, route => route.fulfill({ json: { sessionId: new URL(route.request().url()).pathname.split('/')[3],
    context: { messages: [{ role: 'user', content: '是哪张票？' }, { role: 'assistant', content: '是 shop#12，还有 blog#3。' }], entryIds: ['u', 'a'], hasMore: false } } }));
  await signIn(page);
  return reads;
}

export const showTool = async (page: Page, name: string) => {
  const button = page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
  if (await button.getAttribute('aria-expanded') !== 'true') await button.click();
};
export async function showSession(page: Page, directory: RegExp, name: string) {
  const drawer = page.getByRole('button', { name: /^会话导航/ });
  if (await drawer.isVisible()) await drawer.click();
  const rail = page.locator('#session-navigation'), row = rail.getByTitle(name, { exact: true });
  const group = rail.getByRole('button', { name: directory }).first();
  await expect(async () => {
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click();
    await expect(row).toBeVisible({ timeout: 500 });
  }).toPass();
  await row.click();
}
