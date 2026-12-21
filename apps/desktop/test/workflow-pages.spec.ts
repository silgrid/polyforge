// carries: apps/desktop/src/renderer/pages/WorkflowPage.tsx, apps/desktop/src/renderer/workflow-*.tsx, apps/desktop/src/renderer/lane-analysis-client.ts, apps/desktop/src/renderer/workflow-analysis.tsx, apps/desktop/src/renderer/workflow-view.css, packages/ui/src/workflow/**, packages/ui/src/execution/**
import { expect, test } from '@playwright/test';
import { buildSync } from 'esbuild';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBus } from '@polyforge/events';
import { createMailbox } from '@polyforge/messaging';
import { readConfig } from '@polyforge/settings/service';
import { scenario } from '../../station/src/faces/scenario.ts';
import { createStation } from '../../station/src/station.ts';
import { initializeWorkspace } from '@polyforge/workflow';

const script = (contents: string) => buildSync({
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
    import { createRoot } from 'react-dom/client';
    const root = createRoot(document.querySelector('main'));
    ${contents}` },
}).outputFiles[0].text;

const laneFiles = (name: string, summary: string, body = '正文') => ({
  'LANE.md': `---\nformat: 1\nlane: ${name}\nsummary: ${summary}\nsteps:\n  - id: build\n    run: session\n    brief: steps/build.md\n---\n${body} ${name}`,
  'steps/build.md': `说明 ${name}`,
});

test('real station scenario: installed seeds, conflict status, explicit reinstall and detail', async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), 'scene-ui-')); const workspace = join(dir, 'workspace'), factory = join(dir, 'factory');
  const seed = async (root: string, name: string, summary: string) => {
    await mkdir(join(root, name, 'steps'), { recursive: true }); const files = laneFiles(name, summary);
    for (const [path, content] of Object.entries(files)) await writeFile(join(root, name, path), content);
  }; await seed(factory, 'alpha', '内置 alpha');
  await seed(factory, 'beta', '种子 beta'); await mkdir(workspace, { recursive: true });
  await seed(join(workspace, '.polyforge', 'workflows'), 'beta', '本地 beta'); await initializeWorkspace(factory, workspace);
  const scope = { hub: 'team', project: 'lib' }; const bus = createBus();
  const service = createMailbox({ state: dir, bus, projectOf: () => scope, deliver: async () => { throw Error('unexpected delivery'); } });
  const face = scenario({ bus, mailbox: { service, scope }, workflow: {
    workspace, project: scope.project, factory, version: 1,
    hub: { async doRaw() { throw new Error('unexpected registry request'); } },
  } }); const config = readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: join(dir, 'state'), PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(dir, 'missing') });
  const adapter = { available: async () => false, start: async () => { throw Error('unexpected session'); } };
  const station = createStation(config, { pi: adapter, claude: adapter }, undefined, bus, { cgroup: dir, proc: dir }, face);
  try {
    await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve)); const address = station.server.address();
    if (!address || typeof address === 'string') throw Error('expected fixture port');
    config.origin.port = String(address.port); const origin = config.origin.origin;
    expect((await page.request.post(origin + '/api/web-auth', { headers: { origin }, data: { password: 'fixture' } })).ok()).toBe(true);
    await page.route(origin + '/', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
    await page.route(origin + '/api/workspaces', route => route.fulfill({ json: {
      root: dir, hostRoot: null, cells: [], unregistered: [], workspaces: [
        { name: 'Demo', path: workspace, bindings: [{ profile: scope.hub, projects: [scope.project] }] },
      ],
    } }));
    await page.route(origin + '/api/projects/team/lib/settings', route => route.fulfill({ json: { settings: { models: [], step: {} }, settings_rev: 1 } }));
    await page.route(origin + '/api/settings', route => route.fulfill({ json: { config: { host: { value: { default_models: ['pi:host/model'] } },
      hub: {}, workspace: { [workspace]: { value: { name: 'Demo', project: { lib: { hub: scope.hub, models: [], step: {} } } } } } } } }));
    await page.goto(origin); await page.addScriptTag({ content: script(`
      import { WorkflowPage } from './src/renderer/pages/WorkflowPage.tsx';
      root.render(<WorkflowPage />);
    `) }); const nav = page.getByRole('navigation', { name: '工作流列表' });
    await expect(nav.getByRole('button', { name: /^alpha/ })).toBeVisible(); await nav.getByRole('button', { name: /^alpha/ }).click();
    const detail = page.getByRole('region', { name: '工作流详情' }); await expect(detail.getByRole('heading', { name: 'alpha' })).toBeVisible();
    await expect(detail.getByText('内置 · 只读')).toBeVisible(); await expect(detail).toContainText('正文 alpha');
    await expect(detail.getByRole('region', { name: '步骤说明' })).toContainText('说明 alpha'); await page.getByRole('button', { name: '安装工作流…' }).click();
    const dialog = page.getByRole('dialog', { name: '安装工作流' }); await expect(dialog.locator('[data-seed="alpha"]').getByRole('button', { name: '重装' })).toBeVisible();
    await expect(dialog.locator('[data-seed="beta"]')).toContainText('同名冲突'); await dialog.locator('[data-seed="alpha"]').getByRole('button', { name: '重装' }).click();
    await expect(dialog).toHaveCount(0); await expect(nav.getByRole('button', { name: /^beta/ })).toBeVisible();
  } finally {
    await station.close(); await rm(dir, { recursive: true, force: true });
  }
});
test('the rail opens the production lane client for the current workspace', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { workspaces: { list: [{ path: '/fixture/work', name: 'demo',
    bindings: [{ profile: 'default', projects: ['lib'] }] }] } } });
  await page.goto('/'); await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret'); await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible(); const rail = page.getByRole('complementary', { name: '会话导航' });
  const seen: string[] = []; await page.route(/\/api\/lanes(\/|\?|$)/, route => {
    const { pathname, search } = new URL(route.request().url()); if (pathname === '/api/lanes') {
      seen.push(search); return route.fulfill({ json: { lanes: [{ name: 'shared', source: 'workspace', version: 0, builtin: false,
        versionLabel: '1', hash: `sha256:${'1'.repeat(64)}`, header: { format: 1, lane: 'shared', summary: '本地', steps: [] } }] } });
    }
    return route.fulfill({ json: { files: { 'LANE.md': '---\nformat: 1\n---\n正文' },
      header: { format: 1, lane: 'shared', summary: '本地', steps: [] } } });
  }); await rail.getByRole('button', { name: '工作流', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作流列表' }).getByRole('button', { name: /^shared/ })).toBeVisible();
  expect(seen.some(search => search.includes('workspace=%2Ffixture%2Fwork') && search.includes('project=lib') && search.includes('profile=default'))).toBe(true);
});
test('workflow page selects the bound workspace and project and shows the installed lane', async ({ page }) => {
  await page.route('https://fixture.invalid/**', route => {
    const url = new URL(route.request().url()); const path = url.pathname;
    const send = (json: unknown) => route.fulfill({ json }); if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
    if (path === '/api/workspaces') return send({ root: '/work', hostRoot: null, cells: [], unregistered: [], workspaces: [
      { name: 'Demo', path: '/work/demo', bindings: [{ profile: 'team', projects: ['lib'] }] }] });
    if (path === '/api/settings') return send({ config: { host: { value: { default_models: [] } }, hub: {}, workspace: {} } });
    if (path === '/api/lanes') return send({ lanes: [{ name: 'check', source: 'workspace', version: 0, builtin: false, versionLabel: '1',
      hash: `sha256:${'2'.repeat(64)}`, header: { format: 1, lane: 'check', summary: '检查', steps: [] } }] });
    if (path === '/api/lanes/copies') return send({ copies: [] });
    if (path === '/api/lanes/versions') return send({ versions: [] });
    if (path === '/api/lanes/read') return send({ files: { 'LANE.md': '---\nformat: 1\n---\n正文' },
      header: { format: 1, lane: 'check', summary: '检查', steps: [] }, pin: { source: 'workspace', name: 'check', version: 0, hash: `sha256:${'2'.repeat(64)}` },
      hash: `sha256:${'2'.repeat(64)}`, builtin: false, readonly: false, versionLabel: '1' });
    return send({});
  }); await page.goto('https://fixture.invalid/');
  await page.addScriptTag({ content: script(`
    import { WorkflowPage } from './src/renderer/pages/WorkflowPage.tsx';
    root.render(<WorkflowPage />);
  `) }); await expect(page.getByRole('navigation', { name: '工作流列表' }).getByRole('button', { name: /^check/ })).toBeVisible();
  await expect(page.getByRole('group', { name: '数据范围' })).toBeVisible();
  await expect(page.getByRole('button', { name: '新建', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '编辑', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '克隆并编辑', exact: true })).toBeVisible();
});
test('AIHub candidate detail loads on demand per version, retries locally and keeps install working', async ({ page }) => {
  await page.setContent('<main></main>'); await page.addScriptTag({ content: script(`
    import { WorkflowInstallDialog } from './src/renderer/workflow-install.tsx';
    const calls = [], state = { betaFails: 1 };
    window.__calls = calls;
    const client = {
      seeds: async () => [],
      catalog: async () => [{ name: 'alpha', version: 2 }, { name: 'beta', version: 1 }],
      catalogRead: async (name, version) => {
        calls.push(['read', name, version]);
        if (name === 'beta' && state.betaFails-- > 0) throw new Error('registry archive unavailable');
        return name === 'beta'
          ? { name, version, summary: 'Beta 简介', steps: [{ id: 'check', run: 'session', budget: '5m' }] }
          : { name, version, summary: '整理并核对文档', steps: [{ id: 'collect', run: 'session', budget: '15m' }, { id: 'review', run: 'tool:sync', back: ['collect'] }] };
      },
      install: async (name, version) => { calls.push(['install', name, version]); return { name, version, registered: true }; },
    };
    root.render(<WorkflowInstallDialog client={client} project="lib" installed={[]} onInstalled={() => {}} onClose={() => {}}/>);
  `) });
  const calls = () => page.evaluate(() => (window as unknown as { __calls: unknown[][] }).__calls);
  await page.getByRole('button', { name: '从 AIHub 安装…' }).click();
  const alpha = page.locator('[data-catalog="alpha@2"]'), beta = page.locator('[data-catalog="beta@1"]');
  await expect(alpha).toBeVisible(); expect(await calls()).toEqual([]);
  await alpha.getByRole('button', { name: '查看' }).click();
  await expect(alpha).toContainText('整理并核对文档'); await expect(alpha).toContainText('collect'); await expect(alpha).toContainText('会话');
  await expect(alpha).toContainText('15m'); await expect(alpha).toContainText('返工到 collect'); expect(await calls()).toEqual([['read', 'alpha', 2]]);
  await beta.getByRole('button', { name: '查看' }).click();
  await expect(beta.getByRole('alert')).toContainText('读取详情失败：registry archive unavailable');
  await alpha.getByRole('button', { name: /安装 alpha/ }).click();
  await expect.poll(calls).toEqual([['read', 'alpha', 2], ['read', 'beta', 1], ['install', 'alpha', 2]]);
  await beta.getByRole('button', { name: '重试' }).click();
  await expect(beta).toContainText('Beta 简介'); await expect(beta).toContainText('check');
  expect((await calls()).filter(item => item[0] === 'read')).toEqual([['read', 'alpha', 2], ['read', 'beta', 1], ['read', 'beta', 1]]);
});
test('run panes refresh from the shared topic source', async ({ page }) => {
  await page.setContent('<main></main>'); await page.addScriptTag({ content: script(`
    import { TopicContext } from '@polyforge/ui';
    import { LiveRun, ProjectFeed } from '@polyforge/ui/execution'; const listeners = new Map();
    const subscribe = (topic, read) => { listeners.set(topic, read); return () => listeners.delete(topic); }; let rev = 0;
    const read = async () => ({run:{wi:'w',step:'build',round:1,status:'active'},header:{steps:[{id:'build',run:'session'}]},ledger:[
      {seq:1,change:{kind:'decision',action:'next',why:'decision '+rev}}]});
    root.render(<TopicContext.Provider value={subscribe}>
      <LiveRun hub="demo" wi="w" read={read} renderStep={() => null}/>
      <ProjectFeed hub="demo" project="lib" read={async () => {document.querySelector('#updated').textContent=String(rev)}}/>
      <span id="updated"/>
      <button onClick={()=>{rev++;listeners.get('run/demo/w')();listeners.get('wi/demo/lib')();}}>刷新</button>
    </TopicContext.Provider>);
  `) }); await expect(page.getByText('decision 0')).toBeVisible();
  await expect(page.getByRole('img', { name: '主路径与返工' })).toBeVisible(); await page.getByRole('button', { name: '刷新' }).click();
  await expect(page.getByText('decision 1')).toBeVisible(); await expect(page.locator('#updated')).toHaveText('1');
});
