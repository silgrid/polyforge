// carries: apps/desktop/src/renderer/pages/WorkflowPage.tsx, packages/ui/src/workflow/**, packages/ui/src/execution/**
import { expect, test } from '@playwright/test';
import { buildSync } from 'esbuild';

const script = (contents: string) => buildSync({
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
    import { createRoot } from 'react-dom/client';
    const root = createRoot(document.querySelector('main'));
    ${contents}` },
}).outputFiles[0].text;

test('workflow page selects the bound workspace and project and opens the lane editor', async ({ page }) => {
  await page.route('https://fixture.invalid/**', route => {
    const path = new URL(route.request().url()).pathname;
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
    const lanes = ({workspace, hub, project}) => ({list:async () => [{name:workspace+':'+hub+':'+project,source:'workspace'}]});
    root.render(<WorkflowPage lanes={lanes}/>);
  `) });
  await expect(page.getByRole('button', { name: '/work/demo:team:lib' })).toBeVisible();
  await page.getByLabel('新车道名').fill('check');
  await page.getByRole('button', { name: '新建', exact: true }).click();
  await expect(page.getByRole('img', { name: '主路径与返工' })).toBeVisible();
});

test('owner and run panes refresh from the shared topic source, and never send answers to a socket', async ({ page }) => {
  await page.setContent('<main></main><output></output>');
  await page.addScriptTag({ content: script(`
    import { TopicContext } from '@polyforge/ui';
    import { LiveRun, ProjectButlers, ProjectFeed, ButlerConversation } from '@polyforge/ui/execution';
    const listeners = new Map();
    const subscribe = (topic, read) => { listeners.set(topic, read); return () => listeners.delete(topic); };
    let rev = 0;
    const operation = { face:'http', method:'GET', path:'/api/inbox' };
    const send = async ({path}) => [{from:'butler:demo/lib', id:'m', hub:'demo', project:'lib', text:path+' '+rev}];
    const read = async () => ({run:{wi:'w',step:'build',round:1,status:'active'},header:{steps:[{id:'build',run:'session'}]},ledger:[
      {seq:1,change:{kind:'decision',action:'next',why:'decision '+rev}}]});
    const ack = async id => document.querySelector('output').textContent=id;
    root.render(<TopicContext.Provider value={subscribe}>
      <ProjectButlers projects={[{hub:'demo',project:'lib'}]} inbox={operation} send={send} ack={ack} conversation={scope => <ButlerConversation scope={scope} read={async () => ({id:'butler-session-'+rev})} render={row => <p>{row.id}</p>} />} />
      <LiveRun hub="demo" wi="w" read={read} readHistory={async () => ({rows:[],hasMore:false})}/>
      <ProjectFeed hub="demo" project="lib" read={async () => {document.querySelector('#updated').textContent=String(rev)}}/>
      <span id="updated"/>
      <button onClick={()=>{rev++;listeners.get('mailbox/owner')();listeners.get('run/demo/w')();listeners.get('wi/demo/lib')();listeners.get('butler/demo/lib')();}}>刷新</button>
    </TopicContext.Provider>);
  `) });
  await expect(page.getByText('/api/inbox?for=owner&unread=true 0')).toBeVisible();
  await expect(page.getByText('decision 0')).toBeVisible();
  await expect(page.getByText('butler-session-0')).toBeVisible();
  await expect(page.getByRole('img', { name: '主路径与返工' })).toBeVisible();
  await page.getByRole('button', { name: '刷新' }).click();
  await expect(page.getByText('/api/inbox?for=owner&unread=true 1')).toBeVisible();
  await expect(page.getByText('decision 1')).toBeVisible();
  await expect(page.getByText('butler-session-1')).toBeVisible();
  await expect(page.locator('#updated')).toHaveText('1');
  await page.getByRole('button', { name: '已读' }).click();
  await expect(page.locator('output')).toHaveText('m');
});
