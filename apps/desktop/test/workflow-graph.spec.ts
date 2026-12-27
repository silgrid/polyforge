// carries: packages/ui/src/workflow/graph.tsx, packages/ui/src/workflow/graph.css, packages/ui/src/workflow/index.ts
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildSync } from 'esbuild';

const css = readFileSync(resolve('../../packages/ui/src/workflow/graph.css'), 'utf8');
const bundle = (code: string) => buildSync({
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: resolve('test'), contents: `
    import { createRoot } from 'react-dom/client';
    import { LaneGraph } from '../../../packages/ui/src/workflow/graph.tsx';
    const root = createRoot(document.querySelector('main'));
    ${code}` },
}).outputFiles[0].text;

async function render(page: import('@playwright/test').Page, code: string) {
  await page.setContent('<style>:root{--blue:rgb(39,91,182);--blue-bg:rgb(232,241,255)}</style><h2 style="font:600 14px system-ui;margin:16px 24px 0">LaneGraph 每步状态</h2><main style="padding:24px;max-width:1100px"></main>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: bundle(code) });
}

const boxStyle = (locator: import('@playwright/test').Locator) => locator.evaluate(el => {
  const style = getComputedStyle(el);
  return { fill: style.fill, stroke: style.stroke };
});

test('without status the graph renders each step run type and budget, its geometry and the rework line', async ({ page }) => {
  await render(page, `root.render(<LaneGraph steps={[
      { id: 'build', run: 'session', brief: 'b.md', budget: '30m' },
      { id: 'review', run: 'session', brief: 'r.md', back: ['build'] },
    ]} selected={0} onSelect={() => {}} />);`);
  const graph = page.getByRole('img', { name: '主路径与返工' });
  await expect(graph.locator('[data-state]')).toHaveCount(0);
  await expect(graph.locator('.wf-graph-status')).toHaveCount(0);
  const build = graph.locator('.wf-graph-node').nth(0);
  const lines = build.locator('text[font-size="10"]');
  await expect(lines).toHaveCount(1);
  expect(await lines.evaluateAll(all => all.map(line => [...line.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join(''))))
    .toEqual(['会话 · 30m']);
  await expect(build.locator('text[font-size="10"] title')).toHaveCount(0);
  const heights = await graph.locator('.wf-graph-box').evaluateAll(all => all.map(rect => rect.getAttribute('height')));
  expect(heights).toEqual(['46', '46']);
  await expect(graph).toHaveAttribute('height', '85');
  await expect(build).toHaveAttribute('aria-pressed', 'true');
  expect(await boxStyle(build.locator('.wf-graph-box'))).toEqual({ fill: 'rgb(232, 241, 255)', stroke: 'rgb(39, 91, 182)' });
  await expect(graph.locator('.wf-graph-back')).toHaveCount(1);
  await expect(page.locator('.wf-graph-scroll > small')).toContainText('返工（虚线）');
  await expect(page.locator('.wf-graph-scroll > small')).toContainText('review → build');
});

test('the workflow graph keeps keyboard selection', async ({ page }) => {
  await render(page, `root.render(<LaneGraph steps={[
      { id: 'build', run: 'session' }, { id: 'review', run: 'session' },
    ]} selected={0} onSelect={index => window.dispatchEvent(new CustomEvent('pick', { detail: index }))} />);`);
  await page.evaluate(() => {
    (window as unknown as { picked: number[] }).picked = [];
    window.addEventListener('pick', event => (window as unknown as { picked: number[] }).picked.push((event as CustomEvent).detail));
  });
  const build = page.getByRole('img', { name: '主路径与返工' }).locator('.wf-graph-node').nth(0);
  await build.focus();
  await page.keyboard.press('ArrowRight');
  expect(await page.evaluate(() => (window as unknown as { picked: number[] }).picked)).toEqual([1]);
  await page.keyboard.press('Enter');
  expect(await page.evaluate(() => (window as unknown as { picked: number[] }).picked)).toEqual([1, 1]);
});
