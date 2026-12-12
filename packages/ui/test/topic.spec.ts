import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';

test('a host notice refreshes the displayed settings and unmount removes the listener', async ({ page }) => {
  const bundle = buildSync({
    write: false, bundle: true, jsx: 'automatic',
    stdin: { loader: 'tsx', resolveDir: import.meta.dirname, contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import { TopicContext, useTopic } from '../src/kit/index.ts';
      import { HostEditor } from '../src/settings/index.ts';
      const root = createRoot(document.querySelector('main'));
      let jobs = 3;
      const source = (topic, refresh) => {
        document.querySelector('output').textContent = topic;
        document.querySelector('#change').onclick = () => { jobs++; refresh(); };
        return () => { document.querySelector('output').textContent = 'closed'; };
      };
      function Settings() {
        const [value, set] = useState(0);
        useTopic('host', () => set(jobs));
        return <HostEditor snapshot={{value:{max_jobs:value}, cas:String(value)}} update={async () => {}}/>;
      }
      root.render(<TopicContext.Provider value={source}><Settings/></TopicContext.Provider>);
      document.querySelector('#close').onclick = () => root.unmount();
    ` },
  });
  await page.setContent('<main></main><output></output><button id="change">change</button><button id="close">close</button>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const field = page.getByLabel('工单并发上限', { exact: true });
  await expect(field).toHaveValue('3');
  await expect(page.locator('output')).toHaveText('host');
  await page.locator('#change').click();
  await expect(field).toHaveValue('4');
  await page.locator('#close').click();
  await expect(page.locator('output')).toHaveText('closed');
});
