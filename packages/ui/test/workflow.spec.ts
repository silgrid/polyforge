// carries: src/workflow/*
import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';
import type { LaneFiles } from '@polyforge/contract';

test('edit a path, retain a conflict brief, copy, restore, publish and install', async ({ page }) => {
  const saved = new Map<string, LaneFiles>();
  await page.exposeFunction('saved', (name: string, files: LaneFiles) => { saved.set(name, files); });
  const bundle = buildSync({
    write: false, bundle: true, jsx: 'automatic',
    stdin: { loader: 'tsx', resolveDir: import.meta.dirname, contents: `
      import { createRoot } from 'react-dom/client';
      import { WorkflowEditor } from '@polyforge/ui/workflow';
      import { formatLane, parseHeader } from '@polyforge/workflow/model';
      const base = {
        'LANE.md': formatLane({ lane: 'develop', format: 1, summary: '默认开发', steps: [
          { id: 'sync', run: 'tool:sync', brief: '_shared/steps/sync.md' },
          { id: 'merge', run: 'tool:merge', back: ['sync'] },
        ] }, 'process'),
        '_shared/steps/sync.md': 'resolve',
      };
      const local = new Map(), registry = new Map();
      const client = {
        async list() {
          return [
            ...(!local.has('develop') ? [{ name: 'develop', source: 'factory' }] : []),
            ...Array.from(local.keys(), name => ({ name, source: 'workspace' })),
            ...Array.from(registry.keys(), name => ({ name, source: 'registry', version: 1 })),
          ];
        },
        async read(name) {
          const files = local.get(name) ?? base;
          return { files, header: parseHeader(files['LANE.md']) };
        },
        async write(name, files) { local.set(name, files); await window.saved(name, files); },
        async copy(name, to) {
          const { files } = await this.read(name);
          local.set(to, { ...files, 'LANE.md': files['LANE.md'].replace('lane: ' + name, 'lane: ' + to) });
        },
        async reset(name) { local.delete(name); },
        async publish(name) { registry.set(name, local.get(name)); return { name, version: 1 }; },
        async install(name) { local.set(name, registry.get(name)); },
      };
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
  expect(saved.get('develop')?.['LANE.md']).toContain('brief: _shared/steps/sync.md');
  expect(saved.get('develop')?.['_shared/steps/sync.md']).toBe('resolve');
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
  expect(saved.get('empty')?.['steps/start.md']).toBe('执行');
});
