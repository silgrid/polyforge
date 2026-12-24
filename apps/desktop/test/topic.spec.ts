// carries: packages/ui/src/kit/useTopic.ts, packages/ui/src/settings/config-editors.tsx
import { test, expect } from '@playwright/test';
import { resolve } from 'node:path';
import { buildSync } from 'esbuild';

test('a host notice refreshes the displayed settings and unmount removes the listener', async ({ page }) => {
  const bundle = buildSync({
    write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
    stdin: { loader: 'tsx', resolveDir: resolve('test'), contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import { TopicContext, useTopic } from '../../../packages/ui/src/kit/index.ts';
      import { HostEditor } from '../../../packages/ui/src/settings/index.ts';
      import { createBus } from '@polyforge/events';
      const root = createRoot(document.querySelector('main'));
      let jobs = 3;
      const bus = createBus();
      const source = (topic, refresh) => {
        const stop = bus.subscribe([topic], null, () => {
          document.querySelector('output').textContent = topic;
          refresh();
        });
        return () => { stop(); document.querySelector('output').textContent = 'closed'; };
      };
      document.querySelector('#change').onclick = () => { jobs++; bus.publish('host', 'slots.changed', {}); };
      function Settings() {
        const [value, set] = useState(0);
        useTopic('host', () => set(jobs));
        return <HostEditor snapshot={{value:{max_jobs:value}, cas:String(value)}} update={async () => {}}/>;
      }
      root.render(<TopicContext.Provider value={source}><Settings/></TopicContext.Provider>);
      document.querySelector('#close').onclick = () => root.unmount();
    ` },
  });
  await page.route('https://station.invalid/', route => route.fulfill({
    contentType: 'text/html', body: '<main></main><output></output><button id="change">change</button><button id="close">close</button>',
  }));
  await page.goto('https://station.invalid/');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const field = page.getByLabel('工单并发上限', { exact: true });
  await expect(field).toHaveValue('3');
  await expect(page.locator('output')).toHaveText('host');
  await page.locator('#change').click();
  await expect(field).toHaveValue('4');
  await page.locator('#close').click();
  await page.locator('#change').click();
  await expect(page.locator('output')).toHaveText('closed');
});
