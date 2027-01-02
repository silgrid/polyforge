// carries: packages/ui/src/workflow/page/WorkflowPage.tsx, packages/ui/src/workflow/page/workflow-*.tsx, packages/ui/src/workflow/page/lane-analysis-client.ts, packages/ui/src/workflow/page/workflow-analysis.tsx, packages/ui/src/workflow/page/workflow-view.css, packages/ui/src/workflow/**, packages/ui/src/execution/**
import { expect, test } from '@playwright/test';
import { buildSync } from 'esbuild';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBus } from '@polyforge/events';
import { createMailbox } from '@polyforge/messaging';
import { readConfig } from '@polyforge/settings/host';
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

const envKeys = ['HOME', 'XDG_CONFIG_HOME', 'POLYFORGE_DATA_DIR', 'POLYFORGE_CONFIG_DIR'] as const;

function isolateHome(home: string): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of envKeys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.HOME = home;
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

test('real station scenario: built-in and custom workflows, detail, and deleting a custom one of a built-in name', async ({ page }) => {
  const outsideHome = homedir();
  const dir = await mkdtemp(join(tmpdir(), 'scene-ui-'));
  const home = join(dir, 'home');
  const factory = join(dir, 'factory');
  const custom = join(dir, 'custom');
  await mkdir(home);
  const seed = async (root: string, name: string, summary: string) => {
    await mkdir(join(root, name, 'steps'), { recursive: true });
    const files = laneFiles(name, summary);
    for (const [path, content] of Object.entries(files)) {
      await writeFile(join(root, name, path), content);
    }
  };
  await seed(factory, 'alpha', '内置 alpha');
  await seed(factory, 'beta', '内置 beta');
  await seed(custom, 'beta', '本地 beta');
  const scope = { hub: 'team', project: 'lib' };
  const bus = createBus();
  const service = createMailbox({ state: dir, bus, projectOf: () => scope, admitMail: async () => { throw Error('unexpected delivery'); } });
  const face = scenario({ bus, mailbox: { service, scope }, workflow: { factory, custom } });
  let station: ReturnType<typeof createStation> | undefined;
  const restoreHome = isolateHome(home);
  try {
    expect(homedir()).toBe(home);
    expect(homedir()).not.toBe(outsideHome);
    const config = readConfig({
      PF_STATION_PASSWORD: 'fixture',
      PF_STATION_ORIGIN: 'http://127.0.0.1',
      PF_STATION_STATE: join(dir, 'state'),
      PF_STATION_WORKSPACE: dir,
      PF_STATION_PF: join(dir, 'missing'),
    });
    const adapter = { available: async () => false, start: async () => { throw Error('unexpected session'); } };
    station = createStation({ config, adapters: { pi: adapter, claude: adapter }, bus, resourceRoots: { cgroup: dir, proc: dir }, face });
    await new Promise<void>(resolve => station!.server.listen(0, '127.0.0.1', resolve));
    const address = station.server.address();
    if (!address || typeof address === 'string') throw Error('expected fixture port');
    config.origin.port = String(address.port);
    const origin = config.origin.origin;
    expect((await page.request.post(origin + '/api/web-auth', { headers: { origin }, data: { password: 'fixture' } })).ok()).toBe(true);
    await page.route(origin + '/', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
    await page.route(origin + '/api/workspaces', route => route.fulfill({ json: {
      root: dir, hostRoot: null, cells: [], unregistered: [], workspaces: [],
    } }));
    await page.goto(origin);
    await page.addScriptTag({ content: script(`
      import { WorkflowPage } from '@polyforge/ui/workflow/page';
      import { pageLanes } from './src/renderer/lanes.ts';
      import { registerRefreshParticipant } from './src/renderer/refresh-check.ts';
      import { FixturePageState, useFixtureWorkspaces } from './test/fixture-workspaces.ts';
      const Page = () => <WorkflowPage lanes={pageLanes} registerUnsaved={registerRefreshParticipant} workspaces={useFixtureWorkspaces()}
        settings={{ catalogs: undefined, readProjects: async () => ({ cells: [] }) }} />;
      root.render(<FixturePageState><Page /></FixturePageState>);
    `) });
    const nav = page.getByRole('navigation', { name: '工作流列表' });
    await expect(nav.getByRole('button', { name: /^alpha/ })).toBeVisible();
    await nav.getByRole('button', { name: /^alpha/ }).click();
    const detail = page.getByRole('region', { name: '工作流详情' });
    await expect(detail.getByRole('heading', { name: 'alpha' })).toBeVisible();
    await expect(detail.locator('.agents-detail-head .pf-tag')).toHaveText(['内置']);
    await expect(detail).toContainText('正文 alpha');
    await expect(detail.getByRole('region', { name: '步骤说明' })).toContainText('说明 alpha');
    const beta = nav.getByRole('region', { name: '已安装', exact: true }).getByRole('button', { name: /^beta/ });
    await expect(beta).toContainText('本地 beta');
    await beta.click();
    await expect(detail.getByRole('button', { name: '删除' })).toHaveCount(0);
    await detail.getByRole('region', { name: '历史版本' }).locator('[data-version="official"]').getByRole('button', { name: '用这个版本' }).click();
    await expect(beta).toContainText('内置 beta');
  } finally {
    try {
      await station?.close();
    } finally {
      restoreHome();
      await rm(dir, { recursive: true, force: true });
    }
  }
  expect(homedir()).toBe(outsideHome);
});
