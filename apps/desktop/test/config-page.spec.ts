// carries: packages/ui/src/settings/config-editors.tsx
import { test, expect } from '@playwright/test';
import { resolve } from 'node:path';
import { buildSync } from 'esbuild';

test('inline settings use the displayed revision', async ({ page }) => {
  const bundle = buildSync({
    write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
    stdin: { loader: 'tsx', resolveDir: resolve('test'), contents: `
      import { createRoot } from 'react-dom/client';
      import { HostEditor } from '../../../packages/ui/src/settings/config-editors.tsx';
      const log = async (...args) => document.querySelector('output').textContent = JSON.stringify(args);
      const root = createRoot(document.querySelector('main'));
      const render = (cas) => root.render(<>
        <HostEditor snapshot={{value: {max_jobs: 4}, cas}} update={log}/>
        <button onClick={() => render('next')} onMouseDown={e => e.preventDefault()}>刷新</button>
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
});

test('存完一项还能接着改下一项：✓ 和焦点都在，别处改了值这里跟着变', async ({ page }) => {
  const bundle = buildSync({
    write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
    stdin: { loader: 'tsx', resolveDir: resolve('test'), contents: `
      import { createRoot } from 'react-dom/client';
      import { HostEditor, HubEditor } from '../../../packages/ui/src/settings/config-editors.tsx';
      const root = createRoot(document.querySelector('main'));
      const config = { host: { claude_bin: 'claude' }, hub: { server: 'https://hub.example.test/' } };
      const writes = [];
      let cas = 0;
      // The read after a save ends a moment after the save, as the page's does.
      const save = part => async (patch, version) => {
        writes.push([patch, version.cas]);
        for (const [key, value] of Object.entries(patch)) if (value === null) delete config[part][key]; else config[part][key] = value;
        cas++;
        setTimeout(render, 100);
      };
      const render = () => root.render(<>
        <HostEditor snapshot={{ value: { ...config.host }, cas: String(cas) }} update={save('host')} />
        <HubEditor snapshot={{ value: { ...config.hub }, cas: String(cas) }} update={save('hub')} />
      </>);
      Object.assign(window, { writes, elsewhere: () => { config.host.agent_language = 'en'; cas++; render(); } });
      render();
    ` },
  });
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const field = (name: string) => page.getByRole('textbox', { name, exact: true });
  const writes = () => page.evaluate(() => Reflect.get(window, 'writes') as unknown);
  await field('Claude 命令').fill('/opt/claude');
  await field('Claude 命令').press('Enter');
  await expect(page.getByRole('status', { name: '已保存' })).toBeVisible();
  // Past the read that follows the save.
  await page.waitForTimeout(400);
  await expect(page.getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(field('Claude 命令')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(field('代理语言')).toBeFocused();
  await page.keyboard.type('zh');
  await page.keyboard.press('Enter');
  await expect.poll(writes).toEqual([[{ claude_bin: '/opt/claude' }, '0'], [{ agent_language: 'zh' }, '1']]);
  await page.waitForTimeout(400);
  await expect(field('代理语言')).toBeFocused();
  await field('心跳间隔').fill('45s');
  await field('心跳间隔').press('Enter');
  await page.waitForTimeout(400);
  await expect(field('心跳间隔')).toBeFocused();
  await page.evaluate(() => (Reflect.get(window, 'elsewhere') as () => void)());
  await expect(field('代理语言')).toHaveValue('en');
  await expect(field('Claude 命令')).toHaveValue('/opt/claude');
});
