import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';

test('inline settings use the displayed revision and clear secret drafts on success', async ({ page }) => {
  const bundle = buildSync({
    write: false, bundle: true, jsx: 'automatic',
    stdin: { loader: 'tsx', resolveDir: import.meta.dirname, contents: `
      import { createRoot } from 'react-dom/client';
      import { HostEditor, HubEditor } from '../src/settings/config-editors.tsx';
      import { WorkspaceEditor } from '../src/workspace/workspace-editor.tsx';
      const log = async (...args) => document.querySelector('output').textContent = JSON.stringify(args);
      const root = createRoot(document.querySelector('main'));
      const render = (cas) => root.render(<>
        <HostEditor snapshot={{value: {max_jobs: 4}, cas}} update={log}/>
        <button onClick={() => render('next')} onMouseDown={e => e.preventDefault()}>刷新</button>
        <HubEditor snapshot={{value: {server: 'https://demo.invalid'}, cas: 'hub'}} rotateKey={log} setServer={log}/>
        <WorkspaceEditor snapshot={{value: {name: 'Sample', project: {lib: {hub: 'demo'}}}, cas: 'ws'}}
          hubs={[{name:'demo',projects:['lib','app']}]} mapProject={log} updateProject={log} steps={{lib:['ship']}}/>
      </>);
      render('host');
    ` },
  });
  await page.setContent('<main></main><output></output>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const field = page.getByLabel('工单并发上限', { exact: true });
  await field.fill('7');
  await field.press('Escape');
  await expect(field).toHaveValue('4');
  await field.fill('7');
  await field.press('Enter');
  const saved = page.locator('output');
  await expect(saved).toHaveText('[{"max_jobs":7},{"cas":"host"}]');
  await field.fill('8');
  await page.getByText('刷新').click();
  await expect(field).toHaveValue('4');
  await page.getByRole('button', { name: '修改', exact: true }).click();
  const server = page.getByLabel('AIHub 地址', { exact: true });
  await server.fill('https://new.invalid');
  await server.press('Enter');
  await expect(saved).toHaveText('["https://new.invalid",{"cas":"hub"}]');
  const secret = page.getByLabel('AIHub 密钥', { exact: true });
  await secret.fill('dummy');
  await secret.press('Enter');
  await expect(saved).toHaveText('["dummy",{"cas":"hub"}]');
  await expect(secret).toHaveValue('');
  await page.getByLabel('app').click();
  await expect(saved).toHaveText('["app","demo",{"cas":"ws"}]');
  await page.getByLabel('人工处理').click();
  await expect(saved).toHaveText('["lib",{"step":{"ship":{"by":"human"}}},{"cas":"ws"}]');
});
