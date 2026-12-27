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

test('real station scenario: built-in and custom workflows, detail, and deleting a custom one of a built-in name', async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), 'scene-ui-')); const factory = join(dir, 'factory'), custom = join(dir, 'custom');
  const seed = async (root: string, name: string, summary: string) => {
    await mkdir(join(root, name, 'steps'), { recursive: true }); const files = laneFiles(name, summary);
    for (const [path, content] of Object.entries(files)) await writeFile(join(root, name, path), content);
  };
  await seed(factory, 'alpha', '内置 alpha'); await seed(factory, 'beta', '内置 beta'); await seed(custom, 'beta', '本地 beta');
  const scope = { hub: 'team', project: 'lib' }; const bus = createBus();
  const service = createMailbox({ state: dir, bus, projectOf: () => scope, deliver: async () => { throw Error('unexpected delivery'); } });
  const face = scenario({ bus, mailbox: { service, scope }, workflow: { factory, custom } }); const config = readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: join(dir, 'state'), PF_STATION_WORKSPACE: dir, PF_STATION_PF: join(dir, 'missing') });
  const adapter = { available: async () => false, start: async () => { throw Error('unexpected session'); } };
  const station = createStation(config, { pi: adapter, claude: adapter }, undefined, bus, { cgroup: dir, proc: dir }, face);
  try {
    await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve)); const address = station.server.address();
    if (!address || typeof address === 'string') throw Error('expected fixture port');
    config.origin.port = String(address.port); const origin = config.origin.origin;
    expect((await page.request.post(origin + '/api/web-auth', { headers: { origin }, data: { password: 'fixture' } })).ok()).toBe(true);
    await page.route(origin + '/', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
    await page.route(origin + '/api/workspaces', route => route.fulfill({ json: {
      root: dir, hostRoot: null, cells: [], unregistered: [], workspaces: [],
    } }));
    await page.goto(origin); await page.addScriptTag({ content: script(`
      import { WorkflowPage } from './src/renderer/pages/WorkflowPage.tsx';
      import { useFixtureWorkspaces } from './test/fixture-workspaces.ts';
      const Page = () => <WorkflowPage workspaces={useFixtureWorkspaces()} />;
      root.render(<Page />);
    `) }); const nav = page.getByRole('navigation', { name: '工作流列表' });
    await expect(nav.getByRole('button', { name: /^alpha/ })).toBeVisible(); await nav.getByRole('button', { name: /^alpha/ }).click();
    const detail = page.getByRole('region', { name: '工作流详情' }); await expect(detail.getByRole('heading', { name: 'alpha' })).toBeVisible();
    await expect(detail.getByText('内置 · 只读')).toBeVisible(); await expect(detail).toContainText('正文 alpha');
    await expect(detail.getByRole('region', { name: '步骤说明' })).toContainText('说明 alpha');
    // The custom one of the same name stands in for the built-in, until it is deleted.
    const beta = nav.getByRole('button', { name: /^beta/ }); await expect(beta).toContainText('本地 beta'); await beta.click();
    await detail.getByRole('button', { name: '删除' }).click(); await page.getByRole('dialog').getByRole('button', { name: '删除' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0); await expect(beta).toContainText('内置 beta');
  } finally {
    await station.close(); await rm(dir, { recursive: true, force: true });
  }
});
test('the rail opens the one workflow set of the host through the production lane client', async ({ page }) => {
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
  expect(new Set(seen)).toEqual(new Set(['']));
});
test('workflow page shows the workflows of the host without a workspace picker', async ({ page }) => {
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
    import { useFixtureWorkspaces } from './test/fixture-workspaces.ts';
    const Page = () => <WorkflowPage workspaces={useFixtureWorkspaces()} />;
    root.render(<Page />);
  `) }); await expect(page.getByRole('navigation', { name: '工作流列表' }).getByRole('button', { name: /^check/ })).toBeVisible();
  await expect(page.getByRole('group', { name: '工作空间' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '新建', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '编辑', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '克隆并编辑', exact: true })).toBeVisible();
});
test('run panes refresh from the shared topic source', async ({ page }) => {
  await page.setContent('<main></main>'); await page.addScriptTag({ content: script(`
    import { TopicContext } from '@polyforge/ui';
    import { LiveRun } from '@polyforge/ui/execution'; const listeners = new Map();
    const subscribe = (topic, read) => { listeners.set(topic, read); return () => listeners.delete(topic); }; let rev = 0;
    const header = { format: 1, lane: 'demo', summary: '演示', steps: [{ id: 'build', run: 'session' }] };
    const labels = { stepLabel: name => name, workStatus: () => null, candidateLabel: value => value };
    const read = async () => ({run:{wi:'w',step:'build',round:1,status:'active',awaiting:'butler',lane:{project:'lib',header}},header,ledger:[
      {seq:1,at:'2026-12-23T10:00:00Z',change:{kind:'run.opened',lane:{project:'lib',header},settings:{}}},
      {seq:2,at:'2026-12-23T10:01:00Z',change:{kind:'decision',action:'next',target:'build',why:'decision '+rev}}]});
    root.render(<TopicContext.Provider value={subscribe}>
      <LiveRun hub="demo" wi="w" project="lib" labels={labels} read={read} renderStep={() => null}/>
      <button onClick={()=>{rev++;listeners.get('run/demo/w')();}}>刷新</button>
    </TopicContext.Provider>);
  `) }); await expect(page.getByText('decision 0')).toBeVisible();
  await expect(page.getByRole('tablist', { name: '步骤', exact: true }).getByRole('tab', { name: /^build/ })).toBeVisible();
  await page.getByRole('button', { name: '刷新' }).click();
  await expect(page.getByText('decision 1')).toBeVisible();
});
