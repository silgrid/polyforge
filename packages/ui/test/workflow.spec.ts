// carries: src/workflow/*
import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';
import { workflow } from '@polyforge/workflow';
import type { LaneFiles } from '@polyforge/contract';
import { join } from 'node:path';

test('edit a path, freeze a conflict brief, copy, restore, publish and install', async ({ page }, info) => {
  const workspace = info.outputPath('workspace');
  const published = new Map<string, LaneFiles>();
  const { lanes } = workflow({
    factory: join(import.meta.dirname, '../../../workflows'), workspace, version: 1,
    registry: {
      async list() { return [...published.keys()].map(name => ({ name, version: 1 })); },
      async archive(name) { return published.get(name)!; },
      async publish(name, files) { published.set(name, files); return { name, version: 1 }; },
      async install() {},
    },
  });
  for (const [name, fn] of Object.entries(lanes)) await page.exposeFunction('lane_' + name, fn);
  const bundle = buildSync({
    write: false, bundle: true, jsx: 'automatic',
    stdin: { loader: 'tsx', resolveDir: import.meta.dirname, contents: `
      import { createRoot } from 'react-dom/client';
      import { WorkflowEditor } from '@polyforge/ui/workflow';
      const client = new Proxy({}, {get: (_, key) => window['lane_' + key]});
      createRoot(document.querySelector('main')).render(<WorkflowEditor client={client}/>);
    ` },
  });
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await click('develop');
  await expect(page.getByRole('img', { name: '主路径与返工' })).toContainText('merge → sync');
  await expect(page.getByLabel('摘要')).toHaveValue(/默认开发/);
  await page.getByLabel('摘要').fill('local');
  await page.getByLabel('正文 Markdown').fill('自用');
  await click('保存');
  await expect(page.getByRole('status')).toContainText('已保存');
  const frozen = await lanes.snapshot('develop', info.outputPath('snapshot'));
  expect(frozen.header.steps.find(s => s.run === 'tool:sync')?.brief).toBe('_shared/steps/sync.md');
  await page.getByLabel('新车道名').fill('mine');
  await click('复制');
  await expect(page.getByRole('heading', { name: 'mine' })).toBeVisible();
  await click('发布');
  await expect(page.getByRole('status')).toContainText('已发布');
  page.on('dialog', dialog => dialog.accept());
  await click('恢复');
  await click('安装 mine v1');
  await expect(page.getByLabel('正文 Markdown')).toHaveValue('自用');
  await click('develop');
  await click('恢复');
  await click('develop');
  await expect(page.getByLabel('摘要')).toHaveValue(/默认开发/);
  await page.getByLabel('新车道名').fill('empty');
  await click('新建');
  await page.getByLabel('步骤 1 编号').fill('!');
  await click('保存');
  await expect(page.getByRole('alert')).toContainText('id');
  await page.getByLabel('步骤 1 编号').fill('run');
  await page.getByLabel('说明 steps/start.md').fill('执行');
  await click('保存');
  await expect(page.getByRole('status')).toContainText('已保存');
  expect((await lanes.read('empty')).files['steps/start.md']).toBe('执行');
});
