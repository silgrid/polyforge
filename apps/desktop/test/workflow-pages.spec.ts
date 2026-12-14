// carries: apps/desktop/src/renderer/pages/WorkflowPage.tsx, packages/ui/src/workflow/**, packages/ui/src/execution/**
import { expect, test } from '@playwright/test';
import { buildSync } from 'esbuild';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBus } from '@polyforge/events';
import { createMailbox } from '@polyforge/messaging';
import { readConfig } from '@polyforge/settings/service';
import { scenario } from '../../station/src/faces/scenario.ts';
import { createStation } from '../../station/src/station.ts';

const script = (contents: string) => buildSync({
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
    import { createRoot } from 'react-dom/client';
    const root = createRoot(document.querySelector('main'));
    ${contents}` },
}).outputFiles[0].text;

test('the signed-in scene saves and reopens a local lane', async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), 'scene-ui-'));
  const workspace = join(dir, 'workspace');
  await mkdir(workspace);
  const scope = { hub: 'team', project: 'lib' };
  const bus = createBus();
  const service = createMailbox({ state: dir, bus, projectOf: () => scope, deliver: async () => { throw Error('unexpected delivery'); } });
  const face = scenario({ bus, mailbox: { service, scope }, workflow: {
    workspace, project: scope.project, factory: join(dir, 'factory'), version: 1,
    hub: { async doRaw(method, path) {
      expect([method, path]).toEqual(['GET', '/api/v1/workflows']);
      return Buffer.from('[]');
    } },
  } });
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: join(dir, 'state'), PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(dir, 'missing') });
  const adapter = { available: async () => false, start: async () => { throw Error('unexpected session'); } };
  const station = createStation(config, { pi: adapter, claude: adapter }, undefined, bus, { cgroup: dir, proc: dir }, face);
  try {
    await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
    const address = station.server.address();
    if (!address || typeof address === 'string') throw Error('expected fixture port');
    config.origin.port = String(address.port);
    const origin = config.origin.origin;
    const login = await page.request.post(origin + '/api/web-auth', { headers: { origin }, data: { password: 'fixture' } });
    expect(login.ok()).toBe(true);
    await page.route(origin + '/', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
    await page.route(origin + '/api/workspaces', route => route.fulfill({ json: {
      root: dir, hostRoot: null, cells: [], unregistered: [], workspaces: [
        { name: 'Demo', path: workspace, bindings: [{ profile: scope.hub, projects: [scope.project] }] },
      ],
    } }));
    await page.goto(origin);
    await page.addScriptTag({ content: script(`
      import { WorkflowPage } from './src/renderer/pages/WorkflowPage.tsx';
      root.render(<WorkflowPage />);
    `) });
    await page.getByLabel('新车道名').fill('check');
    await page.getByRole('button', { name: '新建', exact: true }).click();
    await page.getByLabel('说明 steps/start.md').fill('local brief');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('已保存到本工作空间')).toBeVisible();
    await page.getByLabel('摘要').fill('unsaved');
    await page.getByRole('button', { name: 'check', exact: true }).click();
    await expect(page.getByLabel('摘要')).toHaveValue('check');
  } finally {
    await station.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the rail opens the production lane client for the current workspace without a draft session', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { workspaces: { list: [{ path: '/fixture/work', name: 'demo',
    bindings: [{ profile: 'default', projects: ['lib'] }] }] } } });
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const rail = page.getByRole('complementary', { name: '会话导航' });
  const seen: string[] = [];
  await page.route('**/api/lanes?*', route => {
    seen.push(new URL(route.request().url()).search);
    return route.fulfill({ json: { lanes: [{ source: 'registry', version: 2, name: 'shared' }] } });
  });
  await rail.getByRole('button', { name: '工作流', exact: true }).click();
  await expect(page.getByRole('button', { name: '安装 shared v2' })).toBeVisible();
  expect(seen).toContain('?workspace=%2Ffixture%2Fwork&project=lib');
});

test('workflow page selects the bound workspace and project and opens the lane editor', async ({ page }) => {
  await page.route('https://fixture.invalid/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/lanes') {
      const query = new URL(route.request().url()).searchParams;
      return route.fulfill({json:{lanes:[{name:query.get('workspace')+':team:'+query.get('project'),source:'workspace'}]}});
    }
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
    return route.fulfill({ json: path === '/api/workspaces' ? {
      root: '/work', hostRoot: null, cells: [], unregistered: [], workspaces: [
        { name: 'Demo', path: '/work/demo', bindings: [{ profile: 'team', projects: ['lib'] }] },
      ],
    } : {} });
  });
  await page.goto('https://fixture.invalid/');
  await page.addScriptTag({ content: script(`
    import { WorkflowPage } from './src/renderer/pages/WorkflowPage.tsx';
    root.render(<WorkflowPage />);
  `) });
  await expect(page.getByRole('button', { name: '/work/demo:team:lib' })).toBeVisible();
  await page.getByLabel('新车道名').fill('check');
  await page.getByRole('button', { name: '新建', exact: true }).click();
  await expect(page.getByRole('img', { name: '主路径与返工' })).toBeVisible();
});

test('run panes refresh from the shared topic source', async ({ page }) => {
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: script(`
    import { TopicContext } from '@polyforge/ui';
    import { LiveRun, ProjectFeed } from '@polyforge/ui/execution';
    const listeners = new Map();
    const subscribe = (topic, read) => { listeners.set(topic, read); return () => listeners.delete(topic); };
    let rev = 0;
    const read = async () => ({run:{wi:'w',step:'build',round:1,status:'active'},header:{steps:[{id:'build',run:'session'}]},ledger:[
      {seq:1,change:{kind:'decision',action:'next',why:'decision '+rev}}]});
    root.render(<TopicContext.Provider value={subscribe}>
      <LiveRun hub="demo" wi="w" read={read} readHistory={async () => ({rows:[],hasMore:false})}/>
      <ProjectFeed hub="demo" project="lib" read={async () => {document.querySelector('#updated').textContent=String(rev)}}/>
      <span id="updated"/>
      <button onClick={()=>{rev++;listeners.get('run/demo/w')();listeners.get('wi/demo/lib')();}}>刷新</button>
    </TopicContext.Provider>);
  `) });
  await expect(page.getByText('decision 0')).toBeVisible();
  await expect(page.getByRole('img', { name: '主路径与返工' })).toBeVisible();
  await page.getByRole('button', { name: '刷新' }).click();
  await expect(page.getByText('decision 1')).toBeVisible();
  await expect(page.locator('#updated')).toHaveText('1');
});
