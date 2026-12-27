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
