// carries: packages/ui/src/workitem/dashboard/charts/*
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { buildSync } from 'esbuild';
import { contrasts } from './contrast.ts';

const read = (path: string) => readFileSync(resolve(path), 'utf8');
const baseCss = read('src/renderer/tokens.css') + read('src/renderer/style.css');
const chartsCss = read('../../packages/ui/src/workitem/dashboard/charts/charts.css');
const shotsDir = process.env.DASHBOARD_CHART_SHOTS;

const harnessCss = `
  body { margin: 0; background: var(--canvas); color: var(--text); font-family: var(--font); font-size: 13px; }
  .preview-grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 14px; padding: 18px 20px 28px; }
  .preview-tile { grid-column: span var(--cols); display: flex; flex-direction: column; min-width: 0; padding: 14px 18px 16px; border: var(--hair) solid var(--line); border-radius: var(--r12); background: var(--surface); }
  .preview-tile > header { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; min-height: 28px; margin-bottom: 10px; }
  .preview-tile h2 { margin: 0; font-size: 14px; font-weight: 600; }
  .preview-side { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; margin-inline-start: auto; }
  .preview-toggle { padding: 3px 9px; border: var(--hair) solid var(--line); border-radius: var(--r6); background: var(--sub); color: var(--text); font: inherit; font-size: 12px; cursor: pointer; }
  .preview-kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
  .preview-kpi { display: grid; gap: 4px; padding: 10px 12px; border: var(--hair) solid var(--line); border-radius: var(--r8); }
  .preview-kpi-row { display: flex; align-items: flex-end; justify-content: space-between; gap: 8px; }
  .preview-kpi strong { font-size: 28px; font-weight: 600; line-height: 1; }
  .preview-status { margin: 0; padding: 0 20px 14px; color: var(--muted); font-size: 12px; }
`;

const showcaseScript = buildSync({
  write: false,
  bundle: true,
  jsx: 'automatic',
  loader: { '.css': 'empty' },
  stdin: {
    loader: 'tsx',
    resolveDir: resolve('test'),
    contents: `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import {
        ChartLegend, ChartTipProvider, ColumnsChart, ConcurrencyChart, DataTable, LinesChart, MixBars,
        RankBars, RecentTicks, ScaleKey, ShareBar, Sparkline, TimelineChart,
        seriesTable, timeBuckets,
      } from '../../../packages/ui/src/workitem/dashboard/charts/index.ts';

      const now = new Date(2026, 11, 31, 14, 10, 0, 0).getTime();
      const dayStart = new Date(2026, 11, 31, 8, 0, 0, 0).getTime();
      const min = m => dayStart + m * 60_000;
      const week = timeBuckets('7d', now);
      const keptSince = week[2].from;

      const doneSeries = [
        { name: '票', color: 'c1', values: [null, null, 4, 6, 3, 7, 5] },
        { name: '任务', color: 'c3', values: [null, null, 3, 2, 5, 4, 6] },
      ];
      const flowSeries = [
        { name: '新建', color: 'c2', values: [5, 7, 6, 8, 5, 9, 6] },
        { name: '完成', color: 'c1', values: [null, null, 4, 6, 3, 7, 5] },
      ];
      const spanRows = [
        { label: '0–2时', title: '用了 0–2 小时' },
        { label: '2–4时', title: '用了 2–4 小时' },
        { label: '4–8时', title: '用了 4–8 小时' },
        { label: '8–24时', title: '用了 8–24 小时' },
        { label: '1–2 天', title: '用了 1–2 天' },
      ];
      const spanSeries = [{ name: '票', color: 'c1', values: [4, 7, 5, 3, 1] }];

      const intervals = [
        { id: 'r1', start: min(15), end: min(95) },
        { id: 'r2', start: min(40), end: min(120) },
        { id: 'r3', start: min(85), end: min(210) },
        { id: 'r4', start: min(110), end: min(175) },
        { id: 'r5', start: min(180), end: now },
        { id: 'r6', start: min(240), end: now },
        { id: 'r7', start: min(280), end: now },
      ];

      const groups = [
        {
          id: 'code',
          name: '写代码',
          items: [
            { id: 'c1', title: '结算页支持叠加优惠券', start: min(20), end: min(95), state: 'done', step: '写代码' },
            { id: 'c2', title: '订单导出改成后台生成', start: min(70), end: min(155), state: 'done', step: '写代码' },
            { id: 'c3', title: '退款状态同步', start: min(200), workedEnd: min(310), state: 'awaiting', step: '写代码', waitText: '等你回答' },
          ],
        },
        {
          id: 'review',
          name: '代码审查',
          items: [
            { id: 'v1', title: '搜索结果拼音匹配', start: min(105), end: min(160), state: 'done', step: '审查' },
            { id: 'v2', title: '备份失败重试', start: min(195), end: min(250), state: 'failed', step: '审查' },
            { id: 'v3', title: '下单接口限流', start: min(295), state: 'running', step: '审查' },
          ],
        },
        {
          id: 'plan',
          name: '审方案',
          items: [
            { id: 'p1', title: '大盘图表组件', start: min(40), end: min(110), state: 'done', step: '方案' },
            { id: 'p2', title: '多端截图比对', start: min(260), state: 'running', step: '方案' },
          ],
        },
      ];

      const ticks = [
        { duration: 9, state: 'done', tip: { title: '依赖巡检', rows: [{ tone: 'good', label: '做完', value: '9 分钟' }] } },
        { duration: 12, state: 'done' },
        { duration: 11, state: 'failed', tip: { title: '依赖巡检', rows: [{ tone: 'bad', label: '没做成', value: '11 分钟' }] } },
        { duration: 14, state: 'done' },
        { duration: 16, state: 'done' },
        { duration: 22, state: 'waiting' },
        { duration: 18, state: 'done' },
        { duration: 25, state: 'running' },
      ];

      function Showcase() {
        const [asTable, setAsTable] = useState(false);
        const [picked, setPicked] = useState('');
        const [shareState, setShareState] = useState('');
        const table = seriesTable(week, doneSeries);

        return (
          <ChartTipProvider>
            <main aria-label="图表展示">
              <div className="preview-grid">
                <section className="preview-tile" style={{ '--cols': 12 }}>
                  <header>
                    <h2>关键数字与状态分布</h2>
                    <span className="preview-side"><ScaleKey /></span>
                  </header>
                  <div className="preview-kpis">
                    <div className="preview-kpi">
                      <span>这 7 天完成</span>
                      <div className="preview-kpi-row">
                        <strong>25</strong>
                        <Sparkline values={[2, 4, 3, 6, 3, 7, 5]} label="完成趋势" big />
                      </div>
                    </div>
                    <div className="preview-kpi">
                      <span>手上的票</span>
                      <div className="preview-kpi-row">
                        <strong>9</strong>
                        <Sparkline values={[7, 8, 9, 8, 10, 9, 9]} label="手上的票趋势" />
                      </div>
                    </div>
                    <div className="preview-kpi">
                      <span>智能体跑了</span>
                      <div className="preview-kpi-row">
                        <strong>48</strong>
                        <Sparkline values={[5, 8, 6, 9, 7, 6, 7]} label="运行趋势" />
                      </div>
                    </div>
                  </div>
                  <div style={{ marginTop: 12 }}>
                    <ShareBar
                      items={[
                        { key: 'done', label: '完成', count: 25, tone: 'done', pressed: shareState === 'done', onClick: () => setShareState('done') },
                        { key: 'doing', label: '在做', count: 6, tone: 'doing', pressed: shareState === 'doing', onClick: () => setShareState('doing') },
                        { key: 'wait', label: '等人', count: 3, tone: 'wait', pressed: shareState === 'wait', onClick: () => setShareState('wait') },
                        { key: 'queued', label: '排队', count: 5, tone: 'queued', pressed: shareState === 'queued', onClick: () => setShareState('queued') },
                      ]}
                    />
                  </div>
                </section>

                <section className="preview-tile" style={{ '--cols': 6 }} data-card="done">
                  <header>
                    <h2>每天完成</h2>
                    <span className="preview-side">
                      <ChartLegend items={[{ color: 'c1', label: '票' }, { color: 'c3', label: '任务' }]} />
                      <button type="button" className="preview-toggle" aria-pressed={asTable} onClick={() => setAsTable(v => !v)}>
                        {asTable ? '看图' : '看表格'}
                      </button>
                    </span>
                  </header>
                  {asTable ? (
                    <DataTable data={table} />
                  ) : (
                    <ColumnsChart
                      rows={week}
                      series={doneSeries}
                      keptSince={keptSince}
                      label="每天完成"
                      onSelect={row => setPicked(row.title ?? row.label)}
                    />
                  )}
                </section>

                <section className="preview-tile" style={{ '--cols': 6 }}>
                  <header>
                    <h2>每天新建和完成</h2>
                    <span className="preview-side">
                      <ChartLegend items={[{ color: 'c2', label: '新建', kind: 'line' }, { color: 'c1', label: '完成', kind: 'line' }]} />
                    </span>
                  </header>
                  <LinesChart
                    rows={week}
                    series={flowSeries}
                    label="新建和完成"
                    onSelect={row => setPicked(row.title ?? row.label)}
                  />
                </section>

                <section className="preview-tile" style={{ '--cols': 5 }}>
                  <header><h2>从开工到完成要多久</h2></header>
                  <ColumnsChart rows={spanRows} series={spanSeries} showValues label="用时分布" />
                </section>

                <section className="preview-tile" style={{ '--cols': 7 }}>
                  <header><h2>今天同时在跑几个</h2></header>
                  <ConcurrencyChart intervals={intervals} from={dayStart} now={now} />
                </section>

                <section className="preview-tile" style={{ '--cols': 12 }}>
                  <header>
                    <h2>今天的时间轴</h2>
                    <span className="preview-side">
                      <ChartLegend
                        items={[
                          { color: 'c1-soft', label: '做完' },
                          { color: 'c1', label: '在跑' },
                          { label: '等人回答', kind: 'hold' },
                          { color: 'bad', label: '没做成' },
                        ]}
                      />
                    </span>
                  </header>
                  <TimelineChart
                    groups={groups}
                    from={dayStart}
                    now={now}
                    onSelectItem={item => setPicked(item.title)}
                    onSelectGroup={group => setPicked(group.name)}
                  />
                </section>

                <section className="preview-tile" style={{ '--cols': 6 }}>
                  <header><h2>各项目各多少</h2></header>
                  <RankBars
                    wide
                    showExtra
                    rows={[
                      { name: '团队·商城前端', value: 18, extra: '12 张完成', onClick: () => setPicked('商城前端') },
                      { name: '团队·订单服务', value: 11, extra: '7 张完成', color: 'c2' },
                      { name: '团队·运维脚本', value: 6, extra: '4 张完成', color: 'c3' },
                      { name: '外包·活动页', value: null },
                    ]}
                  />
                </section>

                <section className="preview-tile" style={{ '--cols': 6 }}>
                  <header>
                    <h2>用哪个 Harness 与最近几次</h2>
                    <span className="preview-side">
                      <ChartLegend
                        items={[
                          { color: 'c1', label: 'Claude Code' },
                          { color: 'c2', label: 'Codex' },
                          { color: 'c3', label: 'Pi' },
                          { color: 'c4', label: 'Antigravity' },
                        ]}
                      />
                    </span>
                  </header>
                  <MixBars
                    rows={[
                      {
                        name: '写代码',
                        segments: [
                          { label: 'Antigravity', value: 11, color: 'c4' },
                          { label: 'Claude Code', value: 6, color: 'c1' },
                          { label: 'Pi', value: 3, color: 'c3' },
                        ],
                      },
                      {
                        name: '代码审查',
                        segments: [
                          { label: 'Codex', value: 14, color: 'c2' },
                          { label: 'Claude Code', value: 3, color: 'c1' },
                        ],
                      },
                    ]}
                  />
                  <div style={{ marginTop: 14, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <span>依赖巡检最近 8 次</span>
                    <RecentTicks items={ticks} />
                  </div>
                </section>
              </div>
              <p className="preview-status" data-picked="">{picked || shareState || 'ready'}</p>
            </main>
          </ChartTipProvider>
        );
      }

      createRoot(document.querySelector('#app')).render(<Showcase />);
    `,
  },
}).outputFiles[0]!.text;

async function mountShowcase(page: Page, theme: 'light' | 'dark' | 'mist') {
  await page.setViewportSize({ width: 1280, height: 960 });
  await page.setContent('<div id="app"></div>');
  await page.evaluate(name => {
    document.documentElement.dataset.theme = name;
  }, theme);
  await page.addStyleTag({ content: baseCss });
  await page.addStyleTag({ content: chartsCss });
  await page.addStyleTag({ content: harnessCss });
  await page.addScriptTag({ content: showcaseScript });
  await expect(page.getByRole('main', { name: '图表展示' })).toBeVisible();
}

async function svgTextContrasts(page: Page) {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas').getContext('2d')!;
    const rgbOf = (color: string) => {
      canvas.fillStyle = '#000';
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const luminance = (rgb: number[]) => [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
      const value = rgb[i]! / 255;
      return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    }, 0);
    const ratioOf = (a: number[], b: number[]) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
      return Number(((hi + 0.05) / (lo + 0.05)).toFixed(2));
    };
    const results: { text: string; ratio: number }[] = [];
    for (const node of document.querySelectorAll('svg.dash-plot text')) {
      const text = node.textContent?.trim() ?? '';
      if (!text) continue;
      const fill = rgbOf(getComputedStyle(node).fill);
      const unkept = node.closest('.dash-unkept');
      const bgColor = unkept
        ? getComputedStyle(unkept.querySelector('rect')!).fill
        : getComputedStyle(node.closest('.preview-tile')!).backgroundColor;
      results.push({ text, ratio: ratioOf(fill, rgbOf(bgColor)) });
    }
    return results;
  });
}

test('chart and table views show the same numbers and unkept cells, and marks share one page tooltip', async ({ page }) => {
  await mountShowcase(page, 'light');

  const doneCard = page.locator('[data-card="done"]');
  await expect(doneCard.locator('.dash-unkept text')).toContainText('12 月 27 日前没记');

  const thirdZone = doneCard.locator('g.zone').nth(0);
  await thirdZone.hover();
  const tooltips = page.getByRole('tooltip');
  await expect(tooltips).toHaveCount(1);
  await expect(tooltips).toContainText('4');
  await expect(tooltips).toContainText('3');

  await thirdZone.click();
  await expect(page.locator('[data-picked]')).toContainText('12-27');

  await doneCard.getByRole('button', { name: '看表格' }).click();
  const table = doneCard.locator('table');
  await expect(table).toBeVisible();
  const rows = table.locator('tbody tr');
  await expect(rows).toHaveCount(7);
  await expect(rows.nth(0).locator('td')).toHaveText(['无记录', '无记录']);
  await expect(rows.nth(1).locator('td')).toHaveText(['无记录', '无记录']);
  await expect(rows.nth(2).locator('td')).toHaveText(['4', '3']);
  await expect(rows.nth(6).locator('td')).toHaveText(['5', '6']);

  await page.getByRole('button', { name: /25\s*完成/ }).click();
  await expect(page.getByRole('button', { name: /25\s*完成/ })).toHaveAttribute('aria-pressed', 'true');
});

for (const theme of ['light', 'dark', 'mist'] as const) {
  test(`all chart components render with readable contrast in ${theme}`, async ({ page }) => {
    await mountShowcase(page, theme);
    for (const label of ['每天完成', '新建和完成', '用时分布', '今天同时在跑几个', '今天的时间轴']) {
      const box = await page.getByRole('group', { name: label }).boundingBox();
      expect(box, label).not.toBeNull();
      expect(box!.width, label).toBeGreaterThan(100);
      expect(box!.height, label).toBeGreaterThan(80);
    }

    const htmlTargets = [
      page.locator('.preview-tile').nth(0),
      page.locator('.preview-tile').nth(6),
      page.locator('.preview-tile').nth(7),
    ];
    let htmlCount = 0;
    for (const target of htmlTargets) {
      await target.scrollIntoViewIfNeeded();
      const found = (await contrasts(target)).filter(item => item.text.length > 0);
      htmlCount += found.length;
      expect(found.filter(item => item.ratio < 4.5), `html ${theme}`).toEqual([]);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    expect(htmlCount).toBeGreaterThan(10);

    const svgContrasts = await svgTextContrasts(page);
    expect(svgContrasts.length).toBeGreaterThan(15);
    expect(svgContrasts.filter(item => item.ratio < 4.5), `svg ${theme}`).toEqual([]);

    const painted = await page.evaluate(() => {
      const sparkLine = getComputedStyle(document.querySelector('svg[data-spark] .line')!).stroke;
      const sparkDot = getComputedStyle(document.querySelector('svg[data-spark] .dot')!).fill;
      const bars = [...document.querySelectorAll('[data-card="done"] svg.dash-plot path[fill]')].map(el => getComputedStyle(el).fill);
      const stepLine = getComputedStyle(document.querySelector('svg.dash-plot[aria-label="今天同时在跑几个"] .line')!).stroke;
      return { sparkLine, sparkDot, stepLine, bars };
    });
    expect(painted.sparkLine, `sparkline stroke in ${theme}`).not.toBe('rgb(0, 0, 0)');
    expect(painted.sparkDot, `sparkline dot in ${theme}`).not.toBe('rgb(0, 0, 0)');
    expect(painted.stepLine, `concurrency line in ${theme}`).not.toBe('rgb(0, 0, 0)');
    expect(painted.bars.length, `column bars in ${theme}`).toBeGreaterThan(0);
    for (const fill of painted.bars) expect(fill, `column bar fill in ${theme}`).not.toBe('rgb(0, 0, 0)');

    if (shotsDir) {
      mkdirSync(shotsDir, { recursive: true });
      await page.screenshot({ path: join(shotsDir, `charts-${theme}.png`), fullPage: true });
    }
  });
}
