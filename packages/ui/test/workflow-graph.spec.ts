// carries: packages/ui/src/workflow/graph.tsx, packages/ui/src/workflow/graph.css, packages/ui/src/workflow/index.ts
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { buildSync } from 'esbuild';

const css = readFileSync(new URL('../src/workflow/graph.css', import.meta.url), 'utf8');
const bundle = (code: string) => buildSync({
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: import.meta.dirname, contents: `
    import { createRoot } from 'react-dom/client';
    import { LaneGraph } from '../src/workflow/graph.tsx';
    const root = createRoot(document.querySelector('main'));
    ${code}` },
}).outputFiles[0].text;

async function render(page: import('@playwright/test').Page, code: string) {
  await page.setContent('<h2 style="font:600 14px system-ui;margin:16px 24px 0">LaneGraph 每步状态</h2><main style="padding:24px;max-width:1100px"></main>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: bundle(code) });
}

const boxStyle = (locator: import('@playwright/test').Locator) => locator.evaluate(el => {
  const style = getComputedStyle(el);
  return { fill: style.fill, stroke: style.stroke };
});

test('a step card shows its state, reworks, duration and actual model instead of the model chain', async ({ page }, info) => {
  await render(page, `
    root.render(<LaneGraph steps={[
      { id: 'build', run: 'session', brief: 'b.md' },
      { id: 'review', run: 'session', brief: 'r.md', back: ['build'] },
      { id: 'verify', run: 'session', brief: 'v.md' },
      { id: 'publish', run: 'tool:publish' },
      { id: 'extra', run: 'session' },
    ]} selected={1} onSelect={() => {}}
    status={[
      { state: 'running', reworks: 1, durationMs: 600000, model: 'Opus 5.5' },
      { state: 'done', durationMs: 45000, model: 'Haiku 4.5' },
      { state: 'pending', model: '不应出现的模型' },
      { state: 'skipped' },
    ]}
    models={{ host: ['pi:polyforge-demo/gpt-6', 'claude:default:high'] }} />);
  `);
  const graph = page.getByRole('img', { name: '主路径与返工' });
  const nodes = graph.locator('.wf-graph-node');
  const build = nodes.nth(0), review = nodes.nth(1), verify = nodes.nth(2), publish = nodes.nth(3), extra = nodes.nth(4);
  await expect(build).toHaveAttribute('data-state', 'running');
  await expect(build).toContainText('会话');
  await expect(build.locator('.wf-graph-status')).toHaveText(['运行中 · 退回 1 次', '用时 10 分 0 秒', 'Opus 5.5']);
  await expect(review).toHaveAttribute('data-state', 'done');
  await expect(review).toHaveAttribute('aria-pressed', 'true');
  await expect(review.locator('.wf-graph-status')).toHaveText(['完成', '用时 45 秒', 'Haiku 4.5']);
  await expect(verify).toHaveAttribute('data-state', 'pending');
  await expect(verify.locator('.wf-graph-status')).toHaveText(['未开始']);
  await expect(verify).not.toContainText('不应出现的模型');
  await expect(publish).toHaveAttribute('data-state', 'skipped');
  await expect(publish.locator('.wf-graph-status')).toHaveText(['跳过']);
  await expect(extra.locator('.wf-graph-status')).toHaveCount(0);
  await expect(extra).not.toHaveAttribute('data-state', /.+/);
  await expect(extra).toContainText('会话');
  // The model chain captions from workflow models are not shown when status is provided.
  await expect(graph).not.toContainText('Pi · gpt-6');
  await expect(graph).not.toContainText('Claude Code · default · 思考 高');
  expect(await graph.locator('title').allTextContents()).not.toContain('pi:polyforge-demo/gpt-6');
  // Every card is as tall as the tallest one, and every line stays inside its box.
  const heights = await graph.locator('.wf-graph-box').evaluateAll(all => all.map(rect => rect.getAttribute('height')));
  expect(new Set(heights).size).toBe(1);
  for (const node of [build, review, verify, publish]) {
    const box = (await node.locator('.wf-graph-box').boundingBox())!;
    const lines = await node.locator('text').all();
    let above = 0;
    for (const line of lines) {
      const at = (await line.boundingBox())!;
      expect(at.x).toBeGreaterThanOrEqual(box.x - 1);
      expect(at.x + at.width).toBeLessThanOrEqual(box.x + box.width + 1);
      expect(at.y).toBeGreaterThanOrEqual(box.y - 1);
      expect(at.y + at.height).toBeLessThanOrEqual(box.y + box.height + 1);
      if (line === lines[0]) continue;
      expect(at.y).toBeGreaterThan(above);
      above = at.y;
    }
  }
  // The rework line hangs below the taller cards.
  const bottom = 18 + Number(heights[0]);
  const tops = await graph.locator('.wf-graph-back').evaluateAll(all => all.map(link => (link as SVGPathElement).getBBox().y));
  expect(tops.length).toBeGreaterThan(0);
  for (const top of tops) expect(top).toBeGreaterThanOrEqual(bottom);
  await page.screenshot({ path: `${process.env.WF_SCREENSHOT_DIR ?? info.outputDir}/graph-status.png`, fullPage: true });
});

test('a stopped step reads 已中断 and never 完成', async ({ page }) => {
  await render(page, `root.render(<LaneGraph steps={[{ id: 'build', run: 'session' }]}
    status={[{ state: 'stopped', durationMs: 1000, model: 'Haiku 4.5' }]} />);`);
  const node = page.getByRole('img', { name: '主路径与返工' }).locator('.wf-graph-node');
  await expect(node).toHaveAttribute('data-state', 'stopped');
  await expect(node.locator('.wf-graph-status')).toHaveText(['已中断', '用时 1 秒', 'Haiku 4.5']);
  await expect(node).not.toContainText('完成');
});

test('a running step and a selected step use different highlights', async ({ page }) => {
  const graphCode = (selected: number, statuses: string) => `root.render(<LaneGraph steps={[
      { id: 'build', run: 'session' }, { id: 'review', run: 'session' },
      { id: 'verify', run: 'session' }, { id: 'publish', run: 'session' },
    ]} selected={${selected}} onSelect={() => {}} status={${statuses}} />);`;
  await render(page, graphCode(1, `[
    { state: 'running' }, { state: 'done' }, { state: 'pending' }, { state: 'pending' },
  ]`));
  let nodes = page.getByRole('img', { name: '主路径与返工' }).locator('.wf-graph-node');
  const running = await boxStyle(nodes.nth(0).locator('.wf-graph-box'));
  const selected = await boxStyle(nodes.nth(1).locator('.wf-graph-box'));
  const plain = await boxStyle(nodes.nth(2).locator('.wf-graph-box'));
  expect(plain).toEqual({ fill: 'rgb(255, 255, 255)', stroke: 'rgb(157, 179, 227)' });
  expect(running).toEqual({ fill: 'rgb(230, 246, 238)', stroke: 'rgb(26, 127, 90)' });
  expect(selected).toEqual({ fill: 'rgb(232, 241, 255)', stroke: 'rgb(39, 91, 182)' });
  expect(running.fill).not.toBe(selected.fill);
  expect(running.stroke).not.toBe(selected.stroke);
  await expect(nodes.nth(0)).toHaveAttribute('aria-pressed', 'false');
  await expect(nodes.nth(1)).toHaveAttribute('aria-pressed', 'true');

  // A step that is both running and selected keeps both channels: the running stroke and the selected fill.
  await render(page, graphCode(0, `[
    { state: 'running' }, { state: 'done' }, { state: 'pending' }, { state: 'pending' },
  ]`));
  nodes = page.getByRole('img', { name: '主路径与返工' }).locator('.wf-graph-node');
  expect(await boxStyle(nodes.nth(0).locator('.wf-graph-box'))).toEqual({ fill: 'rgb(232, 241, 255)', stroke: 'rgb(26, 127, 90)' });
  await expect(nodes.nth(0)).toHaveAttribute('aria-pressed', 'true');
});

test('without status the graph renders the existing captions and geometry', async ({ page }) => {
  await render(page, `root.render(<LaneGraph steps={[
      { id: 'build', run: 'session', brief: 'b.md' },
      { id: 'review', run: 'session', brief: 'r.md', back: ['build'] },
    ]} selected={0} onSelect={() => {}}
    models={{ host: ['pi:polyforge-demo/gpt-6', 'claude:default:high'] }} />);`);
  const graph = page.getByRole('img', { name: '主路径与返工' });
  await expect(graph.locator('[data-state]')).toHaveCount(0);
  await expect(graph.locator('.wf-graph-status')).toHaveCount(0);
  const build = graph.locator('.wf-graph-node').nth(0);
  const lines = build.locator('text[font-size="10"]');
  await expect(lines).toHaveCount(2);
  expect(await lines.evaluateAll(all => all.map(line => [...line.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join(''))))
    .toEqual(['Pi · gpt-6', 'Claude Code · default · 思考 高']);
  await expect(build.locator('text[font-size="10"] title').first()).toHaveText('pi:polyforge-demo/gpt-6');
  const heights = await graph.locator('.wf-graph-box').evaluateAll(all => all.map(rect => rect.getAttribute('height')));
  expect(heights).toEqual(['60', '60']);
  await expect(graph).toHaveAttribute('height', '99');
  await expect(build).toHaveAttribute('aria-pressed', 'true');
  expect(await boxStyle(build.locator('.wf-graph-box'))).toEqual({ fill: 'rgb(232, 241, 255)', stroke: 'rgb(39, 91, 182)' });
});
