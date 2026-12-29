// carries: packages/ui/src/session/agents/*, packages/ui/src/session/agents/page/*, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/reload-place.ts
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { buildSync } from 'esbuild';
import type { AgentChange } from '@polyforge/contract';
import { signIn } from './page-fixture.ts';
import { permissionView } from './permission-views.ts';
import { openPhoneApp } from './phone-fixture.ts';

const follow = '跟随主机设置';
const lookNote = '不能改文件，可以运行命令；命令也能改文件，这个拦不住。';
const look = { id: 'look', label: '只看', description: lookNote, access: { autonomy: 'full', files: 'read-only', network: 'open', confirm: [], deny: [] },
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
const notes = { id: 'notes', name: '整理发布说明', note: '把这一版的改动写成大白话', prompt: '分两组写。', harness: 'claude',
  model: { id: 'claude-opus-5-5' }, effort: 'xhigh', access: 'guard' };
const logs = { id: 'logs', name: '查线上日志', note: '找报错，说清影响了谁', prompt: '看线上日志。', access: 'look' };
const world = { agents: [notes, logs], settings: { cells: [], publicSessions: true, harnessCatalogs },
  workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] },
    { path: '/fixture/site', name: 'site', bindings: [] }] } };

const main = (page: Page) => page.getByRole('main', { name: '智能体', exact: true });
const list = (page: Page) => main(page).getByRole('navigation', { name: '智能体列表' });
const row = (page: Page, name: string) => list(page).getByRole('button', { name: new RegExp(`^${name}`) });
const detail = (page: Page) => main(page).getByRole('region', { name: '智能体详情' });
const select = (page: Page, name: string) => detail(page).getByRole('combobox', { name, exact: true });
const box = (page: Page, name: string) => detail(page).getByRole('textbox', { name, exact: true });
const button = (page: Page, name: string) => detail(page).getByRole('button', { name, exact: true });
const picked = (page: Page, name: string) => select(page, name).locator('option:checked');

function changes(page: Page) {
  const sent: AgentChange[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/settings/agents') sent.push(request.postDataJSON());
  });
  return sent;
}

async function prepare(page: Page) {
  await page.addInitScript(() => sessionStorage.setItem('polyforge.reload-place', '{"page":"agents"}'));
  await page.route('**/api/settings/session-defaults', route => route.fulfill({ json: { harnessDefaults } }));
}

async function open(page: Page, reset: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { ...world, ...reset } })).ok()).toBe(true);
  await prepare(page);
  await signIn(page);
  await page.reload();
  await expect(row(page, '代码审查')).toBeVisible({ timeout: 30_000 });
}

test('a built-in agent: only its four settings and the sharing change; a copy can be edited', async ({ page }) => {
  await open(page);
  const sent = changes(page);
  await expect(list(page).getByRole('region')).toHaveCount(2);
  await expect(list(page).getByRole('region', { name: '内置' }).getByRole('button')).toHaveText([/^代码审查只看/, /^排查问题只看/, /^写文档按/]);
  await expect(list(page).getByRole('region', { name: '自己定义的' }).getByRole('button')).toHaveText([/^整理发布说明把/, /^查线上日志只看/]);
  await expect(row(page, '代码审查')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('heading', { name: '代码审查' })).toBeVisible();
  await expect(detail(page).getByText('你负责审查代码，只看不改。')).toBeVisible();
  await expect(detail(page).getByRole('textbox')).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: /^(保存|删除)$/ })).toHaveCount(0);
  for (const name of ['Harness', '模型', 'Effort']) await expect(picked(page, name)).toHaveText(follow);
  await expect(select(page, '模型')).toBeDisabled();
  await expect(select(page, 'Effort')).toBeDisabled();
  await expect(detail(page).getByText('先选定 Harness，才能选模型和 Effort。')).toBeVisible();
  await expect(picked(page, '权限')).toHaveText('只看');
  await expect(detail(page).getByText(lookNote)).toBeVisible();
  await expect(select(page, '权限').locator('option')).toHaveText([follow, '只看', '全部放行', '按需确认', '防误操作']);
  await expect(select(page, '权限').locator('option:disabled')).toHaveCount(0);

  await select(page, '权限').selectOption('按需确认');
  await expect(row(page, '代码审查')).toHaveText('代码审查只看不改，把问题列出来');
  await detail(page).getByRole('switch', { name: /^公开给队友/ }).uncheck();
  await expect.poll(() => sent).toEqual([{ action: 'change', id: 'review', change: { picks: { access: 'ask' } } },
    { action: 'change', id: 'review', change: { public: false } }]);

  await button(page, '复制一份来改').click();
  await expect(box(page, '名字')).toHaveValue('代码审查（我的）');
  await expect(box(page, '提示词')).toHaveValue(/^你负责审查代码，只看不改。/);
  await expect(picked(page, '权限')).toHaveText('按需确认');
  await expect(detail(page).getByRole('switch', { name: /^公开给队友/ })).not.toBeChecked();
  expect(sent.at(-1)).toMatchObject({ action: 'create', agent: { name: '代码审查（我的）', access: 'ask', public: false } });
  expect(Object.keys((sent.at(-1) as Extract<AgentChange, { action: 'create' }>).agent).sort()).toEqual(['access', 'name', 'note', 'prompt', 'public']);
});

test('changing the Harness or the model puts back what no longer fits', async ({ page }) => {
  await open(page);
  const sent = changes(page);
  const last = () => sent.at(-1);
  const picks = (value: object) => ({ action: 'change', id: 'notes', change: { picks: value } });
  await row(page, '整理发布说明').click();
  await expect(picked(page, 'Harness')).toHaveText('Claude Code');
  await expect(select(page, 'Harness').locator('option')).toHaveText([follow, 'Claude Code', 'Pi', 'Codex']);
  await expect(picked(page, '模型')).toHaveText('Opus 5.5');
  await expect(picked(page, 'Effort')).toHaveText('极高');
  await expect(detail(page).getByText('选了模型时，由 Harness 自己定。')).toHaveCount(0);

  await select(page, '模型').selectOption('Sonnet 4.5');
  await expect(picked(page, 'Effort')).toHaveText(follow);
  expect(last()).toEqual(picks({ harness: 'claude', model: { id: 'claude-sonnet-4-5' }, access: 'guard' }));
  await expect(detail(page).getByText('选了模型时，由 Harness 自己定。')).toBeVisible();
  await select(page, 'Effort').selectOption('高');
  await select(page, '模型').selectOption('Opus 5.5');
  await expect.poll(last).toEqual(picks({ harness: 'claude', model: { id: 'claude-opus-5-5' }, effort: 'high', access: 'guard' }));
  await expect(picked(page, 'Effort')).toHaveText('高');
  await select(page, '模型').selectOption(follow);
  await expect.poll(last).toEqual(picks({ harness: 'claude', effort: 'high', access: 'guard' }));
  await expect(select(page, 'Effort').locator('option')).toHaveText([follow, '低', '中', '高', '极高']);

  await select(page, 'Harness').selectOption('Pi');
  await expect.poll(last).toEqual(picks({ harness: 'pi', access: 'guard' }));
  await expect(picked(page, '模型')).toHaveText(follow);
  await expect(picked(page, 'Effort')).toHaveText(follow);
  await expect(select(page, '模型').locator('option')).toHaveText([follow, 'glm-5.3 · 网关']);
  await expect(select(page, 'Effort')).toBeDisabled();
  await expect(detail(page).getByText('先选定模型，才能选 Effort。')).toBeVisible();
  await expect(select(page, '权限').locator('option:disabled')).toHaveText('防误操作（本机不可用）');
  await expect(detail(page).getByText('防误操作：这台主机上的 Pi 太旧。')).toBeVisible();
  await select(page, '模型').selectOption('glm-5.3 · 网关');
  await expect.poll(last).toEqual(picks({ harness: 'pi', model: { id: 'glm-5.3', provider: 'gw' }, access: 'guard' }));
  await select(page, 'Harness').selectOption(follow);
  await expect.poll(last).toEqual(picks({ access: 'guard' }));
  await expect(select(page, '模型')).toBeDisabled();
});

test('a chosen model the catalog no longer has is still shown', async ({ page }) => {
  await open(page, { agents: [{ ...notes, model: { id: 'claude-opus-4-1' } }] });
  await row(page, '整理发布说明').click();
  await expect(picked(page, '模型')).toHaveText('Opus 4.1（已保存，目录未报告）');
  await expect(picked(page, 'Effort')).toHaveText('极高');
});

test('a new agent takes three things, and opens with everything following the host', async ({ page }) => {
  await open(page);
  const sent = changes(page);
  await main(page).getByRole('button', { name: '新建智能体' }).click();
  const form = page.getByRole('dialog', { name: '新建智能体' });
  await expect(form.locator('input, textarea, select')).toHaveCount(3);
  await expect(form.getByLabel('名字')).toBeFocused();
  await expect(form.getByRole('button', { name: '保存' })).toBeDisabled();
  await form.getByLabel('名字').fill('检查接口');
  await form.getByLabel('一句说明').fill('看接口和文档对不对得上');
  await form.getByLabel('提示词').fill('对照接口文档检查代码。');
  await page.route('**/api/settings/agents', route => route.fulfill({ status: 500, json: { error: '写不进 agents.json。' } }), { times: 1 });
  await form.getByRole('button', { name: '保存' }).click();
  await expect(form.getByRole('alert')).toHaveText('写不进 agents.json。');
  await form.getByRole('button', { name: '保存' }).click();
  await expect(form).toHaveCount(0);
  await expect(row(page, '检查接口')).toHaveAttribute('aria-pressed', 'true');
  await expect(box(page, '名字')).toHaveValue('检查接口');
  for (const name of ['Harness', '模型', 'Effort', '权限']) await expect(picked(page, name)).toHaveText(follow);
  await expect(detail(page).getByRole('switch', { name: /^公开给队友/ })).toBeChecked();
  expect(sent.at(-1)).toEqual({ action: 'create', agent: { name: '检查接口', note: '看接口和文档对不对得上', prompt: '对照接口文档检查代码。' } });
});

test('the switch shows what the host does until it is moved', async ({ page }) => {
  await open(page, { settings: { ...world.settings, publicSessions: false }, agents: [{ ...notes, public: true }, logs] });
  const shared = detail(page).getByRole('switch', { name: /^公开给队友/ });
  await expect(shared).not.toBeChecked();
  await expect(shared).toBeEnabled();
  await row(page, '整理发布说明').click();
  await expect(shared).toBeChecked();
});

test('the name and the line below it are saved by Enter or by a click elsewhere, and Esc takes a change back', async ({ page }) => {
  await open(page);
  const sent = changes(page);
  await row(page, '整理发布说明').click();
  await box(page, '名字').fill('写发布说明');
  await box(page, '名字').press('Enter');
  await expect(row(page, '写发布说明')).toBeVisible();
  await box(page, '一句说明').fill('写成大白话');
  await row(page, '查线上日志').click();
  await expect(row(page, '写发布说明')).toHaveText('写发布说明写成大白话');
  expect(sent).toEqual([{ action: 'change', id: 'notes', change: { name: '写发布说明' } }, { action: 'change', id: 'notes', change: { note: '写成大白话' } }]);
  await box(page, '名字').fill('不要了');
  await box(page, '名字').press('Escape');
  await expect(box(page, '名字')).toHaveValue('查线上日志');
  await box(page, '名字').fill('');
  await main(page).getByRole('heading', { name: '智能体', exact: true }).click();
  await expect(detail(page).getByRole('alert')).toHaveText('请填写名字。');
  expect(sent).toHaveLength(2);
});

test('a name or a line that was not saved says so, though another agent is open by then', async ({ page }) => {
  await open(page);
  await row(page, '整理发布说明').click();
  for (const [name, text] of [['名字', '写发布说明'], ['一句说明', '写成大白话']] as const) {
    const error = `无法保存${name}。`;
    await page.route('**/api/settings/agents', route => route.fulfill({ status: 503, json: { error } }), { times: 1 });
    await box(page, name).fill(text);
    await row(page, '查线上日志').click();
    await expect(page.locator('.desktop-toast')).toHaveText(`「整理发布说明」没存上：${error}`);
    await expect(box(page, '名字')).toHaveValue('查线上日志');
    await row(page, '整理发布说明').click();
  }
});

test('the prompt: Enter is a line break, only 保存 saves, a draft outlives leaving the agent, and a reload asks', async ({ page }) => {
  await open(page);
  const sent = changes(page);
  await row(page, '整理发布说明').click();
  await expect(button(page, '保存')).toBeDisabled();
  await box(page, '提示词').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('拿不准的先问我。');
  await row(page, '代码审查').click();
  await expect(detail(page).getByRole('heading', { name: '代码审查' })).toBeVisible();
  await row(page, '整理发布说明').click();
  await expect(box(page, '提示词')).toHaveValue('分两组写。\n拿不准的先问我。');
  expect(sent).toEqual([]);

  const asked: string[] = [];
  page.on('dialog', dialog => { asked.push(dialog.type()); void dialog.dismiss(); });
  await page.reload({ timeout: 3000 }).catch(() => undefined);
  expect(asked).toEqual(['beforeunload']);

  await page.route('**/api/settings/agents', route => route.fulfill({ status: 500, json: { error: '写不进 agents.json。' } }), { times: 1 });
  await button(page, '保存').click();
  await expect(detail(page).getByRole('alert')).toHaveText('写不进 agents.json。');
  await expect(box(page, '提示词')).toHaveValue('分两组写。\n拿不准的先问我。');
  await button(page, '保存').click();
  await expect(detail(page).getByText('已保存。')).toBeVisible();
  await expect(button(page, '保存')).toBeDisabled();
  expect(sent.at(-1)).toEqual({ action: 'change', id: 'notes', change: { prompt: '分两组写。\n拿不准的先问我。' } });
  await box(page, '提示词').fill('');
  await expect(button(page, '保存')).toBeDisabled();
  await box(page, '提示词').fill('长'.repeat(20_001));
  await expect(detail(page).getByRole('alert')).toHaveText('提示词最多 20000 字，现在 20001 字。');
  await expect(button(page, '保存')).toBeDisabled();
  await box(page, '提示词').fill('分两组写。\n拿不准的先问我。');
  await page.reload();
  await expect(row(page, '整理发布说明')).toBeVisible({ timeout: 30_000 });
  expect(asked).toHaveLength(1);
});

test('a prompt that was not saved is still there after a visit to another page', async ({ page }) => {
  await open(page);
  const sent = changes(page);
  await row(page, '整理发布说明').click();
  await box(page, '提示词').fill('分三组写。');
  const rail = page.getByRole('complementary', { name: '会话导航' });
  await rail.getByRole('button', { name: '记忆', exact: true }).click();
  await expect(page.getByRole('main', { name: '记忆', exact: true })).toBeVisible();
  await expect(main(page)).toHaveCount(0);
  await rail.getByRole('button', { name: '智能体', exact: true }).click();
  await row(page, '整理发布说明').click();
  await expect(box(page, '提示词')).toHaveValue('分三组写。');
  await expect(button(page, '保存')).toBeEnabled();
  expect(sent).toEqual([]);
});

test('deleting asks once', async ({ page }) => {
  await open(page);
  await row(page, '查线上日志').click();
  await button(page, '删除').click();
  const dialog = page.getByRole('dialog', { name: '删除「查线上日志」？' });
  await expect(dialog).toContainText('已经打开的会话不受影响。');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(row(page, '查线上日志')).toBeVisible();
  await button(page, '删除').click();
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(row(page, '查线上日志')).toHaveCount(0);
  await expect(row(page, '代码审查')).toHaveAttribute('aria-pressed', 'true');
});

test('the search looks in the name and the line below it', async ({ page }) => {
  await open(page);
  const search = list(page).getByRole('searchbox', { name: '搜索智能体' });
  await search.fill('说明');
  await expect(list(page).getByRole('button', { name: /./ })).toHaveText([/^写文档/, /^整理发布说明/]);
  await search.fill('没有这个');
  await expect(list(page).getByText('没有匹配的智能体。')).toBeVisible();
  await expect(list(page).getByRole('region')).toHaveCount(0);
});

const started = async (page: Page) => (await (await page.request.get('/__fixture/trace')).json())
  .filter((call: { type?: string }) => call.type === 'ensure_session');

test('a session starts from the page, in a workspace or without one', async ({ page }) => {
  await open(page);
  const bodies: unknown[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/agent/new') bodies.push(request.postDataJSON()); });
  await button(page, '开始会话').click();
  const menu = page.getByRole('menu', { name: '在哪个工作空间干活？' });
  await expect(menu.getByRole('menuitem')).toHaveText(['workdefault·polyforge', 'site未配置项目', '不用工作空间在主机根目录打开']);
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(button(page, '开始会话')).toBeFocused();
  await button(page, '开始会话').click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.locator('.conversation-pane [role=textbox], .conversation-pane textarea').first()).toBeVisible();
  await page.reload();
  await expect(row(page, '代码审查')).toBeVisible({ timeout: 30_000 });
  await button(page, '开始会话').click();
  await menu.getByRole('menuitem', { name: /^不用工作空间/ }).click();
  await expect.poll(() => bodies).toEqual([expect.objectContaining({ agent: 'review', cwd: '/fixture/site' }),
    expect.objectContaining({ agent: 'review', cwd: '/fixture' })]);
  expect(await started(page)).toHaveLength(2);
});

test('with Antigravity alone, starting says there is no Harness', async ({ page }) => {
  await open(page, { harnesses: { antigravity: 'ready' } });
  await button(page, '开始会话').click();
  await page.getByRole('menuitem', { name: /^work/ }).click();
  await expect(page.getByText('新建会话失败：没有可用的 Harness，请先在设置中安装')).toBeVisible();
});

test('a list that cannot be read says why, and is read again on request', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await prepare(page);
  await page.route('**/api/settings/agents', route => route.fulfill({ status: 500, json: { error: '读不出 agents.json：内容不是 JSON。' } }));
  await signIn(page);
  await page.reload();
  await expect(main(page).getByRole('alert')).toHaveText('读不出 agents.json：内容不是 JSON。', { timeout: 30_000 });
  await expect(main(page).getByRole('button', { name: '新建智能体' })).toHaveCount(0);
  await page.unroute('**/api/settings/agents');
  await main(page).getByRole('button', { name: '重试' }).click();
  await expect(row(page, '代码审查')).toBeVisible();
  await expect(main(page).getByRole('alert')).toHaveCount(0);
});

const menuScript = buildSync({
  write: false, bundle: true, jsx: 'automatic', conditions: ['source'], loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: resolve('test'), contents: `
    import { createRoot } from 'react-dom/client';
    import { useState } from 'react';
    import { AgentMenu, useAgents } from '../../../packages/ui/src/session/agents/index.ts';
    let rows = ['review', 'debug'].map(id => ({ id, builtin: true, name: id, note: '说明 ' + id, prompt: '' }));
    const client = { reads: 0, async agents() { client.reads++; return { agents: rows }; },
      async changeAgent({ agent }) { rows = [...rows, { ...agent, id: 'mine', builtin: false }]; return { agents: rows, saved: 'mine' }; } };
    function Menu() {
      const { agents } = useAgents(client);
      const [anchor, setAnchor] = useState();
      const [log, setLog] = useState([]);
      const say = text => setLog(list => [...list, text]);
      return <><button onClick={event => setAnchor(event.currentTarget)}>加号</button><output>{log.join(' ')}</output>
        {anchor && <AgentMenu anchor={anchor} icon={() => <i />} agents={agents} onPick={agent => say('pick:' + agent)} onManage={() => say('manage')}
          onClose={() => setAnchor(undefined)} />}</>;
    }
    function Page() {
      const { change } = useAgents(client);
      const [saved, setSaved] = useState('');
      return <button onClick={() => void change({ action: 'create', agent: { name: '我的', note: '', prompt: '写' } }).then(setSaved)}>新建{saved}</button>;
    }
    createRoot(document.querySelector('main')).render(<><Menu /><Page /></>);
  ` },
}).outputFiles[0].text;

test('the menu: an ordinary session first, then the agents by kind, and an agent made on the page is there at once', async ({ page }) => {
  await page.route('https://station.invalid/**', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
  await page.goto('https://station.invalid/');
  await page.addScriptTag({ content: menuScript });
  const plus = page.getByRole('button', { name: '加号' });
  const menu = page.getByRole('menu', { name: '新建会话' });
  const items = menu.getByRole('menuitem');
  await plus.click();
  await expect(items).toHaveText(['普通会话直接聊，不带固定要求', 'review说明 review', 'debug说明 debug', '管理智能体…']);
  await expect(menu.getByRole('group')).toHaveCount(1);
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('status')).toHaveText('pick:undefined');
  await page.getByRole('button', { name: '新建' }).click();
  await expect(page.getByRole('button', { name: '新建mine' })).toBeVisible();
  await plus.click();
  await expect(menu.getByRole('group', { name: '自己定义的' }).getByRole('menuitem')).toHaveText(['我的']);
  await page.keyboard.press('ArrowUp');
  await expect(items.last()).toBeFocused();
  await page.keyboard.press('Enter');
  await plus.click();
  await menu.getByRole('menuitem', { name: '我的' }).click();
  await expect(page.getByRole('status')).toHaveText('pick:undefined manage pick:mine');
  await plus.click();
  await page.mouse.click(600, 600);
  await expect(menu).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

  test('the list first, a detail in its place, and back by the arrow or the system, which closes a panel over it first', async ({ page }) => {
    await prepare(page);
    await openPhoneApp(page, { ...world, clientState: { uiFontSizeHighDpi: '18' } });
    await page.reload();
    await expect(row(page, '代码审查')).toBeVisible({ timeout: 30_000 });
    await expect(detail(page)).toHaveCount(0);
    await row(page, '整理发布说明').click();
    await expect(box(page, '提示词')).toBeVisible();
    await expect(list(page)).toBeHidden();
    await expect(main(page).getByRole('button', { name: '新建智能体' })).toBeHidden();
    expect(await main(page).evaluate(element => element.scrollWidth - element.clientWidth), 'fits at the largest font').toBe(0);
    await button(page, '返回列表').click();
    await expect(row(page, '代码审查')).toBeVisible();
    await row(page, '写文档').click();
    await expect(list(page)).toBeHidden();
    const back = () => page.evaluate(() => {
      const { polyforgeAndroid } = window as unknown as { polyforgeAndroid: { onmessage(event: { data: string }): void } };
      polyforgeAndroid.onmessage({ data: JSON.stringify({ t: 'back', id: 'back-1' }) });
    });
    const panel = page.getByRole('complementary', { name: '运行态', exact: true });
    await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行态', exact: true }).click();
    await expect(panel).toBeVisible();
    await back();
    await expect(panel).toBeHidden();
    await expect(detail(page).getByRole('heading', { name: '写文档' })).toBeVisible();
    await back();
    await expect(row(page, '代码审查')).toBeVisible();
    await expect(detail(page)).toHaveCount(0);
  });
});
