// carries: apps/desktop/test/look-shared.spec.ts
import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { buildDashboardFixture, routeDashboardFixture } from './dashboard-fixture.ts';
import { signIn } from './page-fixture.ts';
import { goToSettings, pickSettings, projectEntry, settingsDialog, settingsPage, settingsTab } from './settings-nav.ts';

const profile = 'default';
const pair = { profile, project: 'polyforge' };
const now = () => new Date().toISOString();
const statuses = ['running', 'needs_owner', 'done', 'failed', 'ready'];
const goals = ['订单导出超过一万行会超时', '登录页改版：手机上先看到二维码', '发布说明按版本归档', '安装脚本在代理后面装不上', '价格表多币种显示'];
const items = goals.map((goal, index) => ({ id: `wi_${index + 1}`, slug: `polyforge#${index + 1}`, project: 'polyforge', profile, goal: `[${index % 2 ? 'FEAT' : 'BUG'}] ${goal}`,
  status: statuses[index], bundle_name: 'develop', updatedAt: now() }));
const tasks = ['收集首次启动的验收日志', '核对夜间任务', '整理发布清单'].map((goal, index) => ({ id: `task_${index}`, project: 'polyforge', profile, goal,
  status: ['completed', 'running', 'failed'][index], model: 'pi:glm-5.3', wallMs: 69_000 }));
const memories = ['连接名称和标识分开', '首期路线图', '干净环境验收清单'].map((title, index) => ({ id: `mem_${index}`, title, project: 'polyforge',
  type: ['rule.ui', 'fact.plan', 'doc.design'][index], updatedAt: now() }));
const people = [{ id: 'usr_zhou', name: '周遥' }, { id: 'usr_chen', name: '陈嘉' }, { id: 'usr_he', name: '何澄' }];
const team = { owner: 'usr_me', contacts: people, projects: [{ name: 'polyforge', members: people.map(({ id }) => id) }],
  conversations: people.slice(0, 2).map(({ id, name }, index) => ({ id: `talk_${id}`, kind: 'direct', peer: id, name, unread: index,
    last: { text: ['收到，谢谢。', '回归已经跑完。'][index], createdAt: now(), mine: false } })) };
const letters = team.conversations.map(({ id, last }) => ({ conversation: id, messages: [{ id: 'm1', ...last }] }));
const lanes = [
  ['develop', '日常开发：构建、审查、验证、合并'],
  ['epic', '大需求：先拆票，再逐张跑'],
  ['notes', '起草并核对一篇笔记'],
  ['release-check', '发布前核对清单与变更说明'],
].map(([name, summary], index) => ({ name,
  source: index < 2 ? 'factory' : 'workspace', version: 1, versionLabel: '1', builtin: index < 2, id: `wf_${index}`,
  header: { format: 1, lane: name, summary, steps: [{ id: 'draft', run: 'session' }, { id: 'check', run: 'session', back: ['draft'] }] } }));
const customAgents = [
  { id: 'notes', name: '整理发布说明', note: '把这一版的改动写成大白话', prompt: '分两组写。' },
  { id: 'logs', name: '查线上日志', note: '找报错，说清影响了谁', prompt: '看线上日志。', callable: true },
];
const customSkills = [
  { id: 'api-check', name: '接口变更核对', when: '改动接口字段时用。', text: '# 接口变更核对\n\n- 核对字段。' },
  { id: 'release-log', name: '发版日志检查', when: '准备发版前用。', text: '# 发版日志检查\n\n- 核对告警。' },
];
const mcp = [{ name: 'files', address: 'npx @scope/server', state: 'connected' }, { name: 'docs', address: 'docs.example.test', state: 'sign-in', signIn: 'pi mcp login docs' }];

export const lookThemes = [['light', '浅色'], ['mist', '雾青'], ['dark', '深色']] as const;

export async function openLookApp(page: Page, theme = 'light', { hub = profile }: { hub?: string } = {}) {
  const cells = [{ profile, state: 'serving', configHash: 'sha-1' }, { profile: 'team', state: 'serving', configHash: 'sha-2' }];
  expect((await page.request.post('/__fixture/reset', { data: {
    clientState: { theme, dashboardAihub: hub },
    agents: customAgents,
    skills: { custom: customSkills },
    settings: { cells: [{ id: profile, name: profile, state: 'serving', server: 'https://hub.example.test', limit: 0, effectiveLimit: 8, workspaces: [] }],
      canAddCells: true, canWriteCells: true, harnessCatalogs: { pi: [{ id: 'swift', name: 'Fast Model', provider: 'fixture', providerName: 'fixture', efforts: ['low', 'high'] }] } },
    workspaces: { cells, list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile, projects: ['polyforge', 'web'] }, { profile: 'team', projects: ['polyforge'] }] }] },
  } })).ok()).toBe(true);
  await page.route(url => url.pathname.startsWith('/api/polyforge/work-items'), route => {
    const id = new URL(route.request().url()).pathname.split('/')[4];
    const item = items.find(row => row.id === id);
    return route.fulfill({ json: item ? { item: { ...item, content: '导出接口一次读全表，超过一万行就超时。改成分页读取。' } } : { pairs: [pair], items } });
  });
  await page.route(url => url.pathname.startsWith('/api/polyforge/tasks'), route => {
    const task = tasks.find(({ id }) => route.request().url().includes(id));
    return route.fulfill({ json: task ? { task } : { tasks, pairs: [pair] } });
  });
  await page.route(url => url.pathname.startsWith('/api/memory'), route => {
    const memory = memories.find(({ id }) => route.request().url().includes(id));
    return route.fulfill({ json: memory ? { memory: { ...memory, text: '连接的显示名称可以修改，原有模型引用仍用稳定标识。' } } : { pair, pairs: [pair], items: memories } });
  });
  await page.route(/\/api\/lanes(\/|\?|$)/, route => {
    const { pathname, searchParams } = new URL(route.request().url());
    const lane = lanes.find(({ name }) => name === searchParams.get('name'));
    return route.fulfill({ json: pathname === '/api/lanes' ? { lanes } : pathname === '/api/lanes/versions' ? { versions: [] }
      : pathname === '/api/lanes/copies' ? { copies: [{ id: 'wf_aa', kind: 'edit', name: 'notes', summary: '起草并核对一篇笔记', createdAt: now(), errors: [] }] }
        : { ...lane, files: { 'LANE.md': '---\nformat: 1\n---\n正文', 'draft.md': '起草', 'check.md': '核对' } } });
  });
  await page.route(url => url.pathname.startsWith('/api/team-messages'), route => {
    const talk = letters.find(({ conversation }) => decodeURIComponent(route.request().url()).includes(conversation));
    return route.fulfill({ json: talk ?? team });
  });
  await page.route('**/api/message-drafts**', route => route.fulfill({ json: { drafts: [] } }));
  await page.route(url => url.pathname.startsWith('/api/agent-rounds'), route => route.fulfill({ json: { missing: [], hubs: [],
    groups: { pending: { total: 0, rows: [] }, away: { total: 0, rows: [] }, local: { total: 0, rows: [] } } } }));
  await page.route('**/api/settings/harness-mcp/*', route => route.fulfill({ json: { servers: mcp } }));
  const dashboard = buildDashboardFixture();
  dashboard.hubs.find(({ id }) => id === 'own')!.id = profile;
  await routeDashboardFixture(page, dashboard);
  await page.route(/\/api\/dashboard\/agents(\?.*)?$/, route => route.fulfill({
    json: { profile: 'team', readAt: now(), me: 'usr_me', agents: [] },
  }));
  await signIn(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

const phone = async (page: Page) => (await page.locator('.app-shell').getAttribute('data-phone')) !== null;

async function openRail(page: Page) {
  if (await page.locator('#session-navigation').evaluate(rail => rail.getBoundingClientRect().right > 1)) return;
  await page.getByRole('button', { name: /^会话导航/ }).click();
}

export async function openPage(page: Page, name: '工单入口' | '记忆' | '工作流' | '智能体' | '大盘') {
  await openRail(page);
  await page.locator('#session-navigation').getByRole('button', { name, exact: true }).click();
}

export async function openWorkItems(page: Page, section: '工单' | '任务' = '工单') {
  await openPage(page, '工单入口');
  await page.getByRole('navigation', { name: '工作分类' }).getByRole('button', { name: section, exact: true }).click();
  await expect(page.locator('.work-row').nth(2)).toBeVisible();
}

export async function openDashboard(page: Page, tab: string) {
  await openPage(page, '大盘');
  await page.getByRole('navigation', { name: '大盘' }).getByRole('button', { name: new RegExp(`^${tab}`) }).click();
}

export async function openTeam(page: Page) {
  const panel = page.getByRole('complementary', { name: '团队消息', exact: true });
  if (!await panel.isVisible()) await page.getByRole('button', { name: '团队消息', exact: true }).click();
  await expect(panel.locator('.team-messages-row:visible').first()).toBeVisible();
}

export async function openSettings(page: Page, name: string) {
  if (!await settingsDialog(page).isVisible()) {
    await openRail(page);
    await page.locator('#session-navigation').getByRole('button', { name: '设置', exact: true }).click();
  }
  if (await phone(page)) {
    const back = settingsDialog(page).getByRole('button', { name: '返回设置列表', exact: true });
    if (await back.isVisible()) await back.click();
  }
  await goToSettings(page, name);
}

export async function openHarness(page: Page, tab?: string) {
  await pickSettings(page, 'Harness', 'Pi');
  if (tab) await settingsTab(page, tab).click();
}

export async function openProject(page: Page, tab: string) {
  await (await projectEntry(page, 'polyforge')).click();
  await settingsTab(page, tab).click();
  await expect(settingsPage(page).getByRole('tabpanel').first()).toBeVisible();
}
