// carries: apps/desktop/test/agent-versions.spec.ts, apps/desktop/test/mobile-agent-versions.spec.ts, apps/desktop/test/agents.spec.ts, apps/desktop/test/agent-editor.spec.ts, apps/desktop/test/mobile-agent-editor.spec.ts
import { expect } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import type { AgentChange } from '@polyforge/contract';
import { signIn } from './page-fixture.ts';
import { permissionView } from './permission-views.ts';

export const follow = '跟随主机设置';
export const lookNote = '不能改文件，可以运行命令；命令也能改文件，这个拦不住。';
const look = { id: 'look', label: '只读', description: lookNote, access: { autonomy: 'full', files: 'read-only', network: 'open', confirm: [], deny: [] },
  available: true, strengths: {} };
const presets = (harness: 'pi' | 'claude', unavailable = {}) =>
  [look, ...permissionView({ harness, unavailable }).presets.filter(preset => preset.id !== 'look')];
const efforts = (...levels: string[]) => [{ value: '', label: '沿用原生默认值' }, ...levels.map(value => ({ value, label: value }))];
const harnessDefaults = [
  { harness: 'pi', model: '', modelOptions: [], effort: '', effortOptions: [],
    permission: { requested: look, presets: presets('pi', { guard: '这台主机上的 Pi 太旧。' }) } },
  { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: efforts('low', 'medium', 'high', 'xhigh'),
    permission: { requested: look, presets: presets('claude') } },
];
const harnessCatalogs = {
  claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'claude-sonnet-4-5', name: 'Sonnet 4.5', efforts: ['low', 'medium', 'high'] }],
  pi: [{ id: 'glm-5.3', provider: 'gw', providerName: '网关', name: 'glm-5.3', efforts: ['high'] }],
};
export const presetAgents = [
  { id: 'coder', name: '写代码', note: '按要求改代码，在单独的工作副本里做', callable: true, prompt: '你负责按交代改代码：在单独的工作副本里改完、提交，把提交交回去。' },
  { id: 'review', name: '代码审查', note: '只看不改，把问题列出来', callable: true, access: 'look',
    prompt: '你负责审查代码，只看不改。\n\n1. 先看改了哪些文件，再看改动前后的代码和测试。\n2. 只报真的会出错的问题：结果不对、漏掉的情况、破坏了原来的功能。\n3. 每个问题写清楚在哪个文件哪一行、什么情况下会出错、建议怎么改。\n4. 没有问题就直接说没有，不要凑数。\n\n不要修改、新建或删除文件，命令只用来查看。' },
  { id: 'plan-review', name: '审方案', note: '动工前对照最新代码挑漏洞', callable: true, access: 'look', prompt: '你负责在动工前审方案，对照最新代码挑漏洞，只看不改。' },
  { id: 'debug', name: '排查问题', note: '查清原因，不改代码', callable: true, access: 'look', prompt: '你负责查清问题的原因，不改代码。' },
  { id: 'docs', name: '写文档', note: '按现有代码写说明', prompt: '你负责写文档。先读代码，再写说明。' },
];
export const notes = { id: 'notes', name: '整理发布说明', note: '把这一版的改动写成大白话', prompt: '分两组写。',
  models: [{ harness: 'claude', model: { id: 'claude-opus-5-5' }, effort: 'xhigh' }], access: 'guard' };
export const logs = { id: 'logs', name: '查线上日志', note: '找报错，说清影响了谁', prompt: '看线上日志。', access: 'look' };
export const world = { agents: [...presetAgents, notes, logs], settings: { cells: [], publicSessions: true, harnessCatalogs },
  workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
    { path: '/fixture/site', name: 'site', bindings: [] }] } };

/** Two projects of one name, a workspace without one, and a disabled one. */
export const spaces = { list: [{ path: '/fixture/work', name: 'gmi-ws', bindings: [{ profile: 'gmi', projects: ['polyforge', '网关'] }] },
  { path: '/fixture/site', name: 'osp-ws', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
  { path: '/fixture/notes', name: 'notes', bindings: [] },
  { path: '/fixture/old', name: 'old-ws', disabled: true, bindings: [{ profile: 'default', projects: ['旧站'] }] }] };
export const opens = { id: 'opens', name: '代审', note: '', prompt: '审。', opening: '看一下当前分支。',
  openings: { 'default/polyforge': '和 main 比，重点看 Go。', 'gmi/网关': '看限流配置。' } };

export const main = (page: Page) => page.getByRole('main', { name: '智能体', exact: true });
export const list = (page: Page) => main(page).getByRole('navigation', { name: '智能体列表' });
export const row = (page: Page, name: string) => list(page).getByRole('button', { name: new RegExp(`^${name}`) });
export const detail = (page: Page) => main(page).getByRole('region', { name: '智能体详情' });
export const select = (page: Page, name: string) => detail(page).getByRole('combobox', { name, exact: true });
export const models = (page: Page, within = detail) => within(page).getByRole('region', { name: '模型', exact: true });
export const model = (page: Page, rank: string, within = detail) => models(page, within).getByRole('listitem', { name: rank, exact: true });
export const add = (page: Page, name: '选一个模型' | '加一个备用', within = detail) => models(page, within).getByRole('button', { name: `＋ ${name}` });
export async function shown(page: Page, rows: [rank: string, ...picks: string[]][], within = detail) {
  await expect(models(page, within).getByRole('listitem')).toHaveCount(rows.length);
  for (const [rank, ...picks] of rows) await expect(model(page, rank, within).locator('option:checked')).toHaveText(picks);
}
export const editor = (page: Page) => main(page).getByRole('region', { name: '智能体编辑页' });
export const content = (page: Page) => editor(page).getByRole('article', { name: '智能体内容' });
export const box = (page: Page, name: string) => content(page).getByRole('textbox', { name, exact: true });
export const message = (page: Page) => editor(page).getByRole('textbox', { name: '消息', exact: true });
export const line = (page: Page, name: '消息条数' | '文件大小（MB）', within = detail) => within(page).getByRole('textbox', { name, exact: true });
export const button = (page: Page, name: string) => detail(page).getByRole('button', { name, exact: true });
export const picked = (page: Page, name: string) => select(page, name).locator('option:checked');

export const runs = (page: Page) => detail(page).getByRole('region', { name: '会话', exact: true });
export const lines = (page: Page) => runs(page).getByRole('listitem');
export const kind = (page: Page, name: '我创建的' | '会话派发的') => runs(page).getByRole('button', { name: new RegExp(`^${name}`) });

/** Opens the menu of a session; every item of it can be pressed. */
export async function openMenu(page: Page, title: string) {
  const summary = page.locator(`summary[aria-label="${title} 会话菜单"]`), line = lines(page).filter({ has: summary }), items = lines(page).getByRole('menuitem');
  await line.hover();
  await line.locator(summary).click();
  await expect(items.last()).toBeVisible();
  expect(await items.evaluateAll(all => all.filter(item => {
    const { left, right, top, bottom } = item.getBoundingClientRect();
    return ![top + 2, bottom - 2].every(y => item.contains(document.elementFromPoint((left + right) / 2, y)));
  }).map(item => item.textContent))).toEqual([]);
  return items;
}
export async function stacked(page: Page) {
  const parts = await Promise.all(['会话', '开场消息', '提示词', '历史版本', '设置'].map(async name => (await detail(page).getByRole('region', { name, exact: true }).boundingBox())!));
  expect(parts.slice(1).map(({ y }, at) => y >= parts[at]!.y + parts[at]!.height)).toEqual([true, true, true, true]);
}

export function changes(page: Page) {
  const sent: AgentChange[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/settings/agents') sent.push(request.postDataJSON());
  });
  return sent;
}

export async function prepare(page: Page) {
  await page.addInitScript(() => sessionStorage.setItem('polyforge.reload-place', '{"page":"agents"}'));
  await page.route('**/api/settings/session-defaults', route => route.fulfill({ json: { harnessDefaults } }));
}

export async function open(page: Page, reset: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { ...world, ...reset } })).ok()).toBe(true);
  await prepare(page);
  await signIn(page);
  await page.reload();
  await expect(row(page, '联络员')).toBeVisible({ timeout: 30_000 });
}

export const history = (page: Page) => detail(page).getByRole('region', { name: '历史版本', exact: true });
export const version = (page: Page, name: string) => history(page).getByRole('listitem', { name, exact: true });
export const inUse = (page: Page, name: string) => expect(version(page, name)).toContainText('当前版本');
export const save = (page: Page) => editor(page).getByRole('button', { name: '保存', exact: true }).click();
export const saveMenu = (page: Page) => page.getByRole('menu', { name: '保存方式', exact: true });
export async function saveAs(page: Page, choice: '覆盖' | '新版本') {
  await save(page);
  await saveMenu(page).getByRole('menuitem', { name: new RegExp(`^${choice}`) }).click();
}
export const told = (page: Page, text: string) =>
  expect(page.getByRole('status').filter({ hasText: text })).toHaveText(text, { timeout: 20_000 });

const liaisonPrompt = [
  '你是这台主机的联络员。', '',
  '收到信，先看是不是只是告知：', '- 不用做、也不用回的，直接标办完了。', '',
  '不是告知的，挑会话：', '- 看清信要什么、说的是哪个项目。', '- 只有一个明显合适的，就转给它。', '- 没有合适的，留给用户。',
];
export const updated = { agentVersions: { liaison: {
  versions: [{ at: '2026-12-26 10:12', prompt: liaisonPrompt.toSpliced(7, 1, `${liaisonPrompt[7]}先说转给了谁。`).join('\n') }],
  seen: { prompt: liaisonPrompt.toSpliced(8, 1).join('\n') },
} } };
export const saved = (count: number) => Array.from({ length: count }, (_, at) => ({ at: `2026-12-24 ${String(at + 8).padStart(2, '0')}:05`, prompt: `写成 ${at + 1} 组。` }));

export const reviewer = { id: 'reviewer', fresh: true, name: '代审', note: '按来信审 PR，审完回信', prompt: '审完回信。', models: [{ harness: 'pi' }], access: 'look' };
export const chat = { id: 'chat', name: '编辑智能体', draft: 'reviewer', harness: 'claude', cwd: '/fixture/data/agent-drafts/reviewer', context: [
  { role: 'user', content: [{ type: 'text', text: '帮我建一个代审智能体。' }], timestamp: Date.now() - 60_000 },
  { role: 'assistant', content: [{ type: 'text', text: '写好了，全文就在这一页的智能体内容里。' }], timestamp: Date.now() - 50_000 },
] };
export const drafted = { agentDrafts: [reviewer], sessions: [chat] };

export async function fixture(page: Page, path: string, data: object) {
  expect((await page.request.post(`/__fixture/${path}`, { data })).ok()).toBe(true);
}

export function prompts(page: Page) {
  const sent: string[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /^\/api\/agent\/(?!new$)/.test(new URL(request.url()).pathname) && request.postDataJSON()?.type === 'prompt') {
      sent.push(request.postDataJSON().message);
    }
  });
  return sent;
}

export async function refuseWrites(page: Page, error = '主机没有回应。') {
  const refuse = (route: Route) => route.request().postDataJSON()?.action === 'draft-change'
    ? route.fulfill({ status: 503, json: { error } }) : route.fallback();
  await page.route('**/api/settings/agents', refuse);
  return () => page.unroute('**/api/settings/agents', refuse);
}

const minute = 60_000;
/** Two of one's own and an archived one, one started by another; `count` more of one's own, `sent` more started by another. */
export function runsWorld(count = 1, sent = 0) {
  const agent = { id: 'review', name: '代码审查' }, now = Date.now(), cwd = '/fixture/work';
  const more = Array.from({ length: count }, (_, at) => ({ id: `old-${at}`, name: `旧的 ${at + 1}`, harness: 'claude', cwd, agent }));
  const others = Array.from({ length: sent }, (_, at) => ({ id: `sent-${at}`, name: `派来 ${at + 1}`, harness: 'codex', cwd: at % 2 ? cwd : '/fixture/site', agent, startedBy: 'parent' }));
  return {
    empty: true, harnesses: { pi: 'ready', claude: 'ready', codex: 'ready' }, archived: ['done'], sessions: [
      { id: 'parent', name: '修登录超时', harness: 'claude', cwd },
      { id: 'idle', name: '看价格表的改动', harness: 'pi', cwd: '/fixture', agent, age: { rounds: 46, worked: 200 * minute, bytes: 12 * 1024 ** 2 } },
      { id: 'busy', name: '看登录超时的改动', harness: 'codex', cwd, agent, running: true, startedBy: 'parent', age: { rounds: 2, worked: 6 * minute } },
      { id: 'waits', name: '看重试的改动', harness: 'claude', cwd: '/fixture/site', agent, running: true, awaiting: true },
      { id: 'done', name: '看说明书', harness: 'claude', cwd, agent },
      { id: 'other', name: '查线上报错', harness: 'claude', cwd, agent: { id: 'logs', name: '查线上日志' } }, ...more, ...others],
    lastMessageAt: { idle: now - 5 * minute, busy: now - 30 * minute, waits: now - 20 * minute, done: now - 10 * minute,
      ...Object.fromEntries([...more.map(({ id }, at) => [id, now - (60 + at) * minute]), ...others.map(({ id }, at) => [id, now - (1 + at) * minute])]) },
  };
}
