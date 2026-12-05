// carries: apps/client/src/renderer/App.tsx, apps/client/src/renderer/mobile-shell.ts, apps/client/src/renderer/WorkstationMenu.tsx, apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/FileExplorer.tsx, apps/client/src/renderer/FileView.tsx, apps/client/src/renderer/WorkspaceShell.tsx, apps/client/src/renderer/ComposerMenus.tsx, apps/client/src/renderer/SessionPanes.tsx, apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/WorkflowsView.tsx, apps/client/src/renderer/dashboard/*, apps/client/src/shared/client-app-bridge.ts, apps/android/app/src/main/kotlin/dev/polyforge/android/ShellPolicy.kt, apps/ios/PolyforgeCore/Sources/PolyforgeCore/Bridge.swift
// One walk through the whole host page in each phone app (dev.30 M-E2E), once per phone width (playwright.config.ts
// phone-*): the page's features one after another in one page load, each left through the app's back, where the
// mobile-*.spec.ts beside this one check a feature each. The bridge is the app's own document-start shim (Android's
// from ShellPolicy.kt, iPhone's from Bridge.swift) over a fake native side that keeps the app's saved hosts and its
// clipboard: the host menu → 设置 and its pages → files (tree, file, editor, save) → the terminal's key bar and 粘贴
// through the app → the composer's 「/」 and 「@」, the tabs' width, a turn marker's jump → 工作流, read-only → the AIHub
// page's 「去设置 ›」.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { dashState, routeDashboard } from './aihub-dashboard-fixture.ts';
import { androidShim } from './android-shim.ts';
import { editableHost, version } from './file-edit-fixture.ts';
import { iosShim } from './ios-shim.ts';
import { checkTabs, longTitles, tabSessions } from './session-tabs.ts';
import { longThread, rail as turnRail } from './turn-rail.ts';

type Shell = 'android' | 'ios';
type Sent = { t?: string; id?: number; method?: string; host?: string; handled?: boolean };
declare global {
  interface Window { __journeySent: Sent[]; __journeyBack?: () => boolean }
}

const iphoneAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 PolyforgeIOS/0.3.0 (30)';
const pasted = 'JOURNEY_PASTE';
const plan = '# 计划\n\n- 第一步\n';

const drawer = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const navButton = (page: Page) => page.getByRole('button', { name: '会话导航', exact: true });
const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const settingsHead = (page: Page) => settings(page).locator('.pf-settings-head');
const settingsNav = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true });
const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const tree = (page: Page) => explorer(page).getByRole('navigation', { name: '项目文件树' });
const terminal = (page: Page) => page.getByRole('complementary', { name: '终端', exact: true });
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const workflows = (page: Page) => page.getByRole('main', { name: '工作流', exact: true });
const dash = (page: Page) => page.getByRole('main', { name: 'AIHub', exact: true });
const sent = (page: Page) => page.evaluate(() => window.__journeySent);
/** `read`'s value, or undefined when the reload a switch starts (the shim's location.reload) cuts the evaluate off: a poll
 * that waits for that reload reads again instead of failing (expect.poll stops at the first thrown error). */
const unlessReloading = <T>(read: Promise<T>) => read.catch((error: Error) => {
  if (/Execution context was destroyed/.test(error.message)) return undefined;
  throw error;
});
const calls = async (page: Page) => (await sent(page)).flatMap(m => m.t === 'call' ? [m.method] : ['clipboard', 'hosts', 'switch', 'hostList'].includes(m.t ?? '') ? [m.t] : []);

/**
 * The app around the page: its native side, which keeps two saved hosts (the shown one in sessionStorage, as the app
 * keeps it across the page it loads after a switch), its clipboard, and its back button as `window.__journeyBack`;
 * then the app's own shim over it.
 */
async function phoneApp(page: Page, shell: Shell, origin: string) {
  await page.addInitScript(({ shell, pasted }) => {
    const log: Sent[] = [];
    window.__journeySent = log;
    const hosts = () => {
      const shown = sessionStorage.getItem('journey-host') ?? 'h1';
      return [{ id: 'h1', name: '开发机', origin: location.origin, current: shown === 'h1', status: 'online' },
        { id: 'h2', name: '办公室', origin: location.origin, current: shown === 'h2', status: 'online' },
        { id: 'h3', name: '机房', origin: 'https://lab.example.ts.net', current: false, status: 'offline', detail: '主机没有响应' }];
    };
    /** The app's answer to a switch; a host it reaches is loaded in place of this page. */
    const change = (host: string) => {
      if (host === 'h3') return { ok: false, code: 'unreachable', message: '连不上「机房」：主机没有响应。' };
      sessionStorage.setItem('journey-host', host);
      setTimeout(() => location.reload(), 50);
      return { ok: true };
    };
    const root = window as unknown as Record<string, unknown>;
    if (shell === 'ios') {
      root.webkit = { messageHandlers: { polyforgeIOS: { postMessage: async (m: Sent) => {
        log.push(m);
        if (m.t === 'clipboard') return { text: pasted, truncated: false };
        if (m.t === 'hosts') return hosts();
        if (m.t === 'switch') return change(m.host!);
        return true;
      } } } };
      window.__journeyBack = () => (root.__polyforgeIOSBack as () => boolean)();
      return;
    }
    let presses = 0;
    const port = {
      onmessage: null as ((event: { data: string }) => void) | null,
      postMessage(message: string | ArrayBuffer) {
        if (typeof message !== 'string') return;
        const m = JSON.parse(message) as Sent;
        log.push(m);
        const answer = (value: unknown) => setTimeout(() => port.onmessage?.({ data: JSON.stringify({ t: 'reply', id: m.id, value }) }));
        if (m.t === 'call' && m.method === 'clipboard') answer({ text: pasted, truncated: false });
        if (m.t === 'call' && m.method === 'hosts') answer(hosts());
        if (m.t === 'switch') answer(change(m.host!));
      },
    };
    root.polyforgeAndroid = port;
    // WebShell's back press: asks the page, which answers at once whether it handled it.
    window.__journeyBack = () => {
      const id = `back-${++presses}` as unknown as number;
      port.onmessage!({ data: JSON.stringify({ t: 'back', id }) });
      return log.find(m => m.t === 'back' && m.id === id)?.handled === true;
    };
  }, { shell, pasted });
  await page.addInitScript(shell === 'ios' ? iosShim('0.3.0 (30)', origin) : androidShim('0.3.0-dev.30'));
}

/** One press of the app's back button (Android) or its left-edge swipe (iPhone); true when the page handled it. */
const back = (page: Page) => page.evaluate(() => window.__journeyBack!());

/** Nothing reaches past the window's right edge. */
async function fitsWidth(page: Page, where: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth), where).toBeLessThanOrEqual(page.viewportSize()!.width);
}

/** The host's workflow routes, read only: one built-in lane and one of the workspace's own. */
async function routeWorkflows(page: Page) {
  const step = (id: string, index: number) => ({
    id, index, gate: false, on_fail: '', waivable: false, skippable: false, rewind_only: false, protected_stop: false, human_mergeable: false,
    model_tier: '', model_candidates: [], tier_candidates: [], budget: { wall_minutes: 30, tool_minutes: 0 }, resources: { admission: '', locks: [] },
    hub: { verbs: [], attrs: [], allowed: [] }, wrap_attrs: [], fast_check_proof: null, facts_proof: null, params: {}, vars: {},
    definition: { file: `/release/workflows/_shared/steps/${id}.md`, from: 'shared' }, skill: null,
    host_effective: { models: [], from: '' }, effective: {}, skip: {}, by: {}, param_values: {},
  });
  const lanes: Record<string, { source: string; description: string; steps: string[] }> = {
    develop: { source: 'builtin', description: '普通开发：构建、审查、合并', steps: ['build', 'review', 'merge'] },
    notes: { source: 'workspace', description: '起草并核对一篇笔记', steps: ['draft', 'check'] },
  };
  const row = (name: string) => ({ name, source: lanes[name].source, description: lanes[name].description, steps: lanes[name].steps.length,
    stepIds: lanes[name].steps, ok: true, errors: 0, shadowed: false, version: lanes[name].source === 'workspace' ? 1 : null, drafts: [] });
  const writes: string[] = [];
  await page.route(/\/api\/(workflows|workflow-drafts)(\/|\?|$)/, route => {
    const request = route.request();
    const url = new URL(request.url());
    const workspace = url.searchParams.get('workspace') ?? '';
    if (request.method() !== 'GET') {
      writes.push(`${request.method()} ${url.pathname}`);
      return route.fulfill({ status: 405, json: { error: 'read only' } });
    }
    if (url.pathname === '/api/workflows') {
      return route.fulfill({ json: { workspace, workflowsDir: '/release/workflows', builtin: [row('develop')], local: [row('notes')], drafts: [], hubs: [], migration: [] } });
    }
    const [, name, history] = /^\/api\/workflows\/([a-z-]+)(\/history)?$/.exec(url.pathname) ?? [];
    const lane = lanes[name];
    if (!lane) return route.fulfill({ status: 404, json: { error: '工作流不存在。', code: 'not-found' } });
    if (history) return route.fulfill({ json: { lane: name, workspace, versions: [] } });
    return route.fulfill({ json: { workspace, version: lane.source === 'workspace' ? 1 : null, texts: {}, definitions: {}, skills: {}, show: {
      contract: 1, workflows_dir: '/release/workflows', workspace, projects: ['polyforge'], reason: '', name, dir: `/x/${name}`, source: lane.source,
      shared: '/release/workflows/_shared', ok: true, errors: [], description: lane.description, acceptance: 'required', exclusive: false, max_rewinds: 0,
      uncounted_rewinds: null, landing_lock: null, epic: false, children_branch: '', resume_reset: '',
      defaults: { model_candidates: [], tiers: {}, effective: {} }, steps: lane.steps.map(step), files: [],
    } } });
  });
  return writes;
}

/** 设置 shows `title` on the whole screen; `path` is the line under it (none on the list of pages). */
async function settingsLevel(page: Page, title: string, path?: string) {
  await expect(settingsHead(page).getByRole('heading', { level: 2 })).toHaveText(title);
  if (path) await expect(settingsHead(page).locator('small')).toHaveText(path);
  else await expect(settingsNav(page)).toBeVisible();
  const { width, height } = page.viewportSize()!;
  expect(await settings(page).boundingBox()).toEqual({ x: 0, y: 0, width, height });
  await fitsWidth(page, `设置 ${title}`);
}

async function journey(page: Page, shell: Shell) {
  const origin = new URL(test.info().project.use.baseURL!).origin;
  const cell = { id: 'default', name: 'default', state: 'serving', server: 'https://default.example.test/', limit: 0, effectiveLimit: 8,
    stepTimeout: null, stallWindow: null, workspaces: [] };
  expect((await page.request.post('/__fixture/reset', { data: {
    jobMode: 'ack', clientState: { uiFontSizeHighDpi: '12' }, sessions: tabSessions([longTitles[0]]),
    settings: { cells: [cell], canAddCells: true, canWriteCells: true },
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
      cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] },
  } })).ok()).toBe(true);
  await phoneApp(page, shell, origin);
  const files = { 'plan.md': { text: plan }, 'main.ts': { text: 'export const answer = 42;\n' } };
  const saves = await editableHost(page, files);
  const history = longThread(30);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: history, entryIds: history.map((_, index) => `row-${index}`), hasMore: false } } }));
  const workflowWrites = await routeWorkflows(page);
  await routeDashboard(page, dashState());
  const width = page.viewportSize()!.width;
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));

  // ── The app opens a host it has logged in: the host page, known as this app's.
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-shell', shell);
  await fitsWidth(page, 'the host page');
  // The iPhone's status bar stays clear: the top bar starts below it.
  if (shell === 'ios') expect((await page.locator('.shell-topbar').boundingBox())!.y).toBeGreaterThanOrEqual(58.5);
  // Nothing open: the app's back goes on to the app's own list.
  expect(await back(page)).toBe(false);

  // ── The top bar's host menu: the app's saved hosts; one that cannot be reached stays here and says why, back closes
  // the menu, and a reached one is loaded by the app.
  const hostMenu = page.getByRole('banner').locator('.shell-station-menu');
  const hosts = hostMenu.getByRole('group', { name: '主机' });
  await hostMenu.locator('summary').tap();
  await expect(hosts.getByRole('button', { name: /开发机/ })).toHaveAttribute('aria-current', 'true');
  // The button takes the app's name for this host once the app has listed its hosts.
  await expect(hostMenu.locator('summary')).toHaveAccessibleName('切换主机，当前为 开发机');
  await expect(hosts.getByRole('button', { name: /机房/ })).toContainText('离线');
  for (const row of await hosts.getByRole('button').all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await fitsWidth(page, 'the host menu');
  expect(await back(page)).toBe(true);
  await expect(hosts).toBeHidden();
  await hostMenu.locator('summary').tap();
  await hosts.getByRole('button', { name: /机房/ }).tap();
  await expect(page.locator('.desktop-toast-host')).toContainText('连不上「机房」：主机没有响应。');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await hostMenu.locator('summary').tap();
  await hosts.getByRole('button', { name: '添加主机…', exact: true }).tap();
  await expect(hosts).toBeHidden();
  expect(await calls(page)).toEqual(['hosts', 'hosts', 'switch', 'hosts', 'hostList']);
  await hostMenu.locator('summary').tap();
  await hosts.getByRole('button', { name: /办公室/ }).tap();
  await expect.poll(() => unlessReloading(page.evaluate(() => sessionStorage.getItem('journey-host')))).toBe('h2');
  await expect.poll(async () => (await unlessReloading(calls(page)))?.length, 'the app loaded the host: a new page').toBe(0);
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-shell', shell);
  await hostMenu.locator('summary').tap();
  await expect(hostMenu.locator('summary')).toHaveAccessibleName('切换主机，当前为 办公室');
  expect(await back(page)).toBe(true);
  await expect(hosts).toBeHidden();

  // ── The drawer's 设置: its list, each group's first page and back up, then out to the page it was opened from.
  await navButton(page).tap();
  await drawer(page).getByRole('button', { name: '设置', exact: true }).tap();
  await settingsLevel(page, '设置');
  for (const [name, path] of [['外观', '设置 › 界面'], ['终端', '设置 › 界面'], ['此主机', '设置 › 主机'], ['Harness', '设置'],
    ['连接', '设置 › AIHub'], ['工作空间', '设置']]) {
    await settingsNav(page).getByRole('button', { name, exact: true }).tap();
    await settingsLevel(page, name, path);
    // The app signs in itself: no page offers to sign this phone out.
    await expect(settings(page).getByRole('button', { name: /退出此浏览器|退出登录/ })).toHaveCount(0);
    expect(await back(page), `back from 设置 › ${name}`).toBe(true);
    await settingsLevel(page, '设置');
    await expect(settingsNav(page).getByRole('button', { name, exact: true })).toBeFocused();
  }
  // ← is the same step as the app's back.
  await settingsNav(page).getByRole('button', { name: '外观', exact: true }).tap();
  await settingsHead(page).getByRole('button', { name: '返回设置列表', exact: true }).tap();
  await settingsLevel(page, '设置');
  expect(await back(page)).toBe(true);
  await expect(settings(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  // A workspace's 「⋯ → 重命名」 opens 设置 at that workspace, a level deeper; back goes up to its page's list first.
  if (!(await drawer(page).isVisible())) await navButton(page).tap();
  await drawer(page).locator('summary[aria-label="work 工作空间菜单"]').tap();
  await drawer(page).getByRole('menuitem', { name: '重命名', exact: true }).tap();
  await settingsLevel(page, 'work', '设置 › 工作空间');
  expect(await back(page)).toBe(true);
  await settingsLevel(page, '工作空间', '设置');
  expect(await back(page)).toBe(true);
  await settingsLevel(page, '设置');
  expect(await back(page)).toBe(true);
  await expect(settings(page)).toHaveCount(0);

  // ── Two sessions open as tabs: a long title is cut at 140 px, the short one keeps its width.
  if (await drawer(page).isVisible()) expect(await back(page)).toBe(true);
  for (const title of [longTitles[0], 'Pi 历史']) {
    await navButton(page).tap();
    await drawer(page).getByTitle(title, { exact: true }).tap();
    await expect(drawer(page)).toBeHidden();
  }
  const pane = page.locator('.conversation-pane');
  await expect(pane.getByRole('tab')).toHaveCount(2);
  await checkTabs(pane, [longTitles[0], 'Pi 历史'], 140, `${shell} tabs`);
  await expect(page.getByRole('region', { name: '会话历史' }).getByText('第 30 答')).toBeVisible();
  await fitsWidth(page, 'the session');

  // ── Files: the tree, a file, its editor, a save, and back one level at a time to the session.
  await tool(page, '文件').tap();
  await expect(tree(page)).toBeVisible();
  expect((await explorer(page).boundingBox())!.width).toBe(width);
  await tree(page).getByRole('button', { name: 'plan.md', exact: true }).tap();
  await expect(explorer(page).getByRole('heading', { name: '计划', level: 1 })).toBeVisible();
  await explorer(page).getByRole('button', { name: '编辑', exact: true }).tap();
  const editor = explorer(page).getByRole('textbox', { name: '编辑 plan.md', exact: true });
  await expect(editor).toHaveValue(plan);
  await page.keyboard.press('Control+End');
  await page.keyboard.type('- 第二步');
  await fitsWidth(page, 'the editor');
  await explorer(page).getByRole('toolbar', { name: '编辑工具' }).getByRole('button', { name: '保存', exact: true }).tap();
  await expect(explorer(page).getByText('已保存', { exact: true })).toBeVisible();
  expect(saves).toEqual([{ path: 'plan.md', text: `${plan}- 第二步`, match: `"${version(plan)}"`, status: 200 }]);
  expect(await back(page)).toBe(true);
  await expect(explorer(page).getByRole('dialog')).toHaveCount(0);
  await expect(explorer(page).getByText('第二步')).toBeVisible();
  await expect(explorer(page).getByRole('textbox')).toHaveCount(0);
  expect(await back(page)).toBe(true);
  await expect(tree(page)).toBeVisible();
  expect(await back(page)).toBe(true);
  await expect(explorer(page)).toBeHidden();
  await expect(composer(page)).toBeVisible();

  // ── The terminal: the key bar types without taking the keyboard, 粘贴 reads the app's clipboard; back closes it.
  await tool(page, '终端').tap();
  await expect(terminal(page).getByRole('status')).toHaveText('已连接');
  expect((await terminal(page).boundingBox())!.width).toBe(width);
  const run = terminal(page).locator('.workspace-shell-run:not([hidden])');
  const keys = run.getByRole('toolbar', { name: '按键条' });
  const input = run.locator('.xterm-helper-textarea');
  await input.focus();
  await page.keyboard.type('echo J1');
  await keys.getByRole('button', { name: '-', exact: true }).tap();
  await expect(input).toBeFocused();
  const before = (await calls(page)).filter(name => name === 'clipboard').length;
  await keys.getByRole('button', { name: '粘贴', exact: true }).tap();
  await expect(run.locator('.xterm-rows')).toContainText(`echo J1-${pasted}`);
  expect((await calls(page)).filter(name => name === 'clipboard').length).toBe(before + 1);
  await expect(run.getByRole('alert')).toHaveCount(0);
  await fitsWidth(page, 'the terminal');
  expect(await back(page)).toBe(true);
  await expect(terminal(page)).toBeHidden();

  // ── The session: 「/」 and 「@」 open over the message box and a tap writes the choice; a turn marker jumps to its turn.
  const message = composer(page);
  await message.tap();
  await message.pressSequentially('/');
  const palette = page.locator('.composer-menu[data-menu="slash"]');
  await expect(palette).toBeVisible();
  const inside = async (menu: typeof palette) => {
    const box = (await menu.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y).toBeGreaterThanOrEqual(0);
  };
  await inside(palette);
  await palette.locator('[role="option"]').filter({ hasText: '/compact' }).tap();
  await expect(message).toHaveValue('/compact ');
  await expect(palette).toHaveCount(0);
  await message.fill('');
  await message.pressSequentially('看 @chat');
  const fileMenu = page.locator('.composer-menu[data-menu="at"]');
  await expect(fileMenu).toBeVisible();
  await inside(fileMenu);
  await fileMenu.getByRole('option', { name: /chat\.ts/ }).tap();
  await expect(message).toHaveValue('看 @src/lib/chat.ts ');
  await expect(fileMenu).toHaveCount(0);
  await message.fill('');
  await message.blur();
  const markers = turnRail(page).getByRole('button');
  await expect(markers).toHaveCount(30);
  const first = markers.first();
  await turnRail(page).locator('ol').evaluate(list => { list.scrollTop = 0; });
  await first.tap();
  await expect(first).toHaveAttribute('aria-current', 'location');
  await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe(await first.getAttribute('aria-controls'));
  await expect(page.getByRole('region', { name: '会话历史' }).getByText('第一问')).toBeInViewport();
  await fitsWidth(page, 'the session after its menus');

  // ── 工作流 reads only on a phone: the list, a lane's steps, nothing to create, copy, clone, install or delete.
  await navButton(page).tap();
  await drawer(page).getByRole('button', { name: '工作流', exact: true }).tap();
  await expect(drawer(page)).toBeHidden();
  const lanes = workflows(page).getByRole('navigation', { name: '工作流列表' });
  await expect(lanes.getByRole('region', { name: '内置工作流' }).getByRole('button', { name: /^develop/ })).toBeVisible();
  await expect(workflows(page).getByRole('button', { name: '新建工作流' })).toHaveCount(0);
  await fitsWidth(page, '工作流');
  await lanes.getByRole('region', { name: '本地工作流' }).getByRole('button', { name: /^notes/ }).tap();
  await expect(workflows(page).getByRole('region', { name: 'notes 步骤图' })).toBeVisible();
  await expect(lanes).toBeHidden();
  await expect(workflows(page).getByRole('button', { name: /^(复制为草稿|克隆|编辑|删除|安装到项目…|从此版本克隆…)$/ })).toHaveCount(0);
  await fitsWidth(page, 'a workflow');
  // The app's back leaves the lane for the list, as 返回列表 does.
  expect(await back(page), 'back from a workflow').toBe(true);
  await expect(lanes).toBeVisible();
  expect(workflowWrites).toEqual([]);

  // ── The AIHub page: 「管理 AIHub 连接 ›」 opens 设置 at that AIHub; back goes up to 连接's list, 设置's list, then out to
  // the AIHub page.
  await navButton(page).tap();
  await drawer(page).getByRole('button', { name: 'AIHub', exact: true }).tap();
  await expect(dash(page).getByRole('region', { name: '运行中', exact: true })).toBeVisible();
  await fitsWidth(page, 'AIHub');
  await dash(page).getByRole('button', { name: '管理 AIHub 连接 ›', exact: true }).tap();
  await settingsLevel(page, 'AIHub default', '设置 › AIHub › 连接');
  expect(await back(page)).toBe(true);
  await settingsLevel(page, '连接', '设置 › AIHub');
  expect(await back(page)).toBe(true);
  await settingsLevel(page, '设置');
  expect(await back(page)).toBe(true);
  await expect(settings(page)).toHaveCount(0);
  await expect(dash(page).getByRole('region', { name: '运行中', exact: true })).toBeVisible();
  await dash(page).getByRole('region', { name: '项目分布' }).getByRole('row', { name: /^项目 web / }).getByRole('button', { name: '去设置 › 工作空间', exact: true }).tap();
  await settingsLevel(page, '工作空间', '设置');
  expect(await back(page)).toBe(true);
  expect(await back(page)).toBe(true);
  await expect(dash(page)).toBeVisible();

  // ── And back to the session left open, by the drawer.
  await navButton(page).tap();
  await drawer(page).getByTitle('Pi 历史', { exact: true }).tap();
  await expect(composer(page)).toBeVisible();
  await expect(pane.getByRole('tab')).toHaveCount(2);
  expect(errors).toEqual([]);
}

test.describe.configure({ timeout: 180_000 });

test('the Android app: one walk through hosts, 设置, files, the terminal, the session, 工作流 and AIHub', async ({ page }) => {
  await journey(page, 'android');
});

test.describe('the iPhone app', () => {
  test.use({ userAgent: iphoneAgent });
  test('one walk through hosts, 设置, files, the terminal, the session, 工作流 and AIHub', async ({ page }) => {
    // An iPhone with a Dynamic Island in portrait: the status bar and the home indicator (mobile-ios-shell.spec.ts).
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } });
    await journey(page, 'ios');
  });
});
