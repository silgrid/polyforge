// carries: packages/ui/src/workspace/StepSettings.tsx, packages/ui/src/workspace/step-settings.css, packages/ui/src/workspace/index.ts, packages/ui/src/kit/model-chain.tsx, packages/ui/src/kit/model-controls.tsx
// 步骤设置 in isolation: one step at a time, read-only surfaces as text, refused writes stay under the row,
// step changes drop drafts and adding models has no four-row cap.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { buildSync, transformSync } from 'esbuild';

const root = resolve(process.cwd(), '../..');

// The components with their React, bundled once for the file; a test's own code is only transformed and reads them here.
let parts: string | undefined;
const components = () => parts ??= buildSync({
  write: false, bundle: true, jsx: 'automatic', globalName: 'parts', loader: { '.css': 'empty' },
  stdin: { loader: 'ts', resolveDir: resolve(root, 'apps/desktop/test'), contents: `export * as React from 'react';
    export { createRoot } from 'react-dom/client';
    export { StepSettings, useStepSettingsRead } from '@polyforge/ui/workspace';` },
}).outputFiles[0].text;
const bundle = (code: string) => components() + transformSync(`const { React, createRoot, StepSettings, useStepSettingsRead } = parts;
  const { useMemo, useState } = React;
  const root = createRoot(document.querySelector('main')!);
  ${code}`, { loader: 'tsx', format: 'iife' }).code;
const openNext = (root: Locator) => root.getByRole('button', { name: /^下一轮/ }).click();

const saves = (page: Page) => page.evaluate(() => (window as unknown as {
  saves: { step: string; change: { action: string; models?: { harness: string; model: string; effort?: string }[] } }[];
}).saves);

const modelCatalogs = `const catalogs = {
  claude: [{ id: 'm1', name: 'Model 1', efforts: ['low', 'high'] }],
  pi: [{ id: 'swift', name: 'Fast', provider: 'fixture', efforts: ['low', 'high'] }],
};`;

async function openOne(page: Page, options: { models?: string[]; saveError?: string } = {}) {
  const models = JSON.stringify(options.models ?? ['claude:m1:high']);
  const saveError = options.saveError ? `throw new Error(${JSON.stringify(options.saveError)});` : '';
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle(`
    ${modelCatalogs}
    const models = ${models}, view = { wi: 'w', posture: 'running', steps: [
      { id: 'review', status: 'pending', skippable: true, canOverrideModels: true, models, effective: models, source: 'step override' }] };
    window.saves = [];
    const client = { key: 'w', view: async () => view, save: async (step, change) => {
      window.saves.push({ step, change }); ${saveError} return { changed: true, posture: 'running', published: true, step: view.steps[0] }; } };
    const read = { view, loading: false, skipped: [], reload: () => {} };
    const modelsRead = { catalogs, loading: false, reload: () => {} };
    root.render(<StepSettings client={client} models={modelsRead} read={read} step="review" readOnly={false} stepLabel={n => n} />);
  `) });
}

test('单步设置：找不到步骤、preparation、不能改模型与目录提示', async ({ page }) => {
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle(`
    const steps = [
      { id: 'review', status: 'in_progress', skippable: true, canOverrideModels: true, effective: ['claude:claude-opus-5-5:high'], source: 'bundle develop' },
      { id: 'build', status: 'done', skippable: false, canOverrideModels: false, modelOverrideReason: 'build 已完成且不会再次派发',
        models: ['claude:claude-opus-5-5'], effective: ['claude:claude-opus-5-5'], source: 'project' },
    ];
    const view = { wi: 'w', posture: 'running', steps };
    const catalogs = { claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'high'] }] };
    const client = { key: 'w', view: async () => view, save: async () => ({ changed: true, posture: 'running', published: true, step: steps[0] }) };
    const read = (patch = {}) => ({ view, loading: false, skipped: [], reload: () => {}, ...patch });
    const models = (patch = {}) => ({ catalogs, loading: false, error: undefined, reload: () => {}, ...patch });
    const show = (id, props) => <div id={id}><StepSettings client={client} models={models()} read={read()} stepLabel={n => n} readOnly={false} {...props} /></div>;
    root.render(<>
      {show('missing', { step: 'missing' })}
      {show('prep', { read: read({ view: { ...view, posture: 'preparation' } }), step: 'review' })}
      {show('build', { step: 'build' })}
      {show('loading', { models: models({ catalogs: undefined, loading: true }), step: 'review' })}
      {show('error', { models: models({ catalogs: undefined, error: '读取失败' }), step: 'review' })}
      {show('readloading', { read: { view: undefined, loading: true, skipped: [], reload: () => {} }, step: 'review' })}
      {show('readerror', { read: { view: undefined, loading: false, error: '读不到设置', skipped: [], reload: () => {} }, step: 'review' })}
    </>);
  `) });
  await expect(page.locator('#missing')).toContainText('没有这一步的设置');
  await expect(page.locator('#missing').getByRole('button')).toHaveCount(0);
  await expect(page.locator('#readloading')).toContainText('正在读取步骤设置…');
  await expect(page.locator('#readloading').getByRole('button')).toHaveCount(0);
  await expect(page.locator('#readerror').getByRole('alert')).toContainText('无法读取步骤设置：读不到设置');
  await expect(page.locator('#readerror').getByRole('button')).toHaveCount(0);
  // One button and, in its panel, no control that works: the reason is written there.
  const prep = page.locator('#prep');
  await expect(prep).toContainText('Opus 5.5');
  await openNext(prep);
  await expect(prep.getByRole('button')).toHaveCount(1);
  await expect(prep.getByRole('switch', { name: '跳过 review' })).toBeDisabled();
  await expect(prep.getByRole('dialog', { name: '下一轮怎么跑' })).toContainText('工单开始运行后才能调整');
  const build = page.locator('#build');
  await page.keyboard.press('Escape');
  await expect(prep.getByRole('dialog')).toHaveCount(0);
  await openNext(build);
  await expect(build).toContainText('build 已完成且不会再次派发');
  await expect(build).toContainText('此步骤不可跳过');
  await expect(build.getByRole('button')).toHaveCount(1);
  await expect(build.getByRole('switch', { name: '跳过 build' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await openNext(page.locator('#error'));
  await expect(page.locator('#error')).toContainText('无法读取模型目录。');
  await page.keyboard.press('Escape');
  await openNext(page.locator('#loading'));
  await expect(page.locator('#loading')).toContainText('正在读取模型…');
  await expect(page.locator('#loading').getByRole('button', { name: '重读' })).toBeVisible();
});

test('切步再切回不残留草稿；aria-current 跟随运行中的步骤；添加模型不受四个上限', async ({ page }) => {
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle(`
    const catalogs = {
      claude: ['m1', 'm2', 'm3', 'm4', 'm5'].map((id, index) => ({ id, name: 'Model ' + (index + 1), efforts: ['low', 'high'] })),
      pi: [{ id: 'swift', name: 'Fast', provider: 'fixture', efforts: ['low', 'high'] }],
    };
    const models = ['claude:m1:high', 'claude:m2', 'claude:m3', 'claude:m4'];
    const view = { wi: 'w', posture: 'running', steps: [
      { id: 'review', status: 'in_progress', skippable: true, canOverrideModels: true, models, effective: models, source: 'step override' },
      { id: 'build', status: 'done', skippable: false, canOverrideModels: true, models: ['claude:m5'], effective: ['claude:m5'], source: 'project' },
    ] };
    window.saves = [];
    const client = { key: 'w', view: async () => view, save: async (step, change) => {
      window.saves.push({ step, change });
      return { changed: true, posture: 'running', published: true, step: view.steps[0] };
    } };
    const read = { view, loading: false, skipped: ['review'], reload: () => {} };
    const modelsRead = { catalogs, loading: false, reload: () => {} };
    function Harness() {
      const [step, setStep] = useState('review');
      return <>
        <button onClick={() => setStep('build')}>切到 build</button>
        <button onClick={() => setStep('review')}>切到 review</button>
        <StepSettings client={client} models={modelsRead} read={read} step={step} readOnly={false} stepLabel={n => n} />
      </>;
    }
    root.render(<Harness />);
  `) });
  const settings = page.getByRole('region', { name: '步骤设置' });
  const first = () => settings.locator('[data-step="review"] .pf-settings-candidates > li').first();
  const deletes = () => settings.getByRole('button', { name: /^删除 / });
  await expect(settings.locator('[data-step="review"]')).toHaveAttribute('aria-current', 'step');
  await openNext(settings);
  await expect(deletes()).toHaveCount(4);
  await first().getByRole('button', { name: '选择 Harness' }).click();
  await page.getByRole('option', { name: /^Pi/ }).click();
  await expect(first().getByRole('button', { name: '选择 Harness' })).toHaveText('Pi');
  await page.getByRole('button', { name: '切到 build' }).click();
  await expect(settings.locator('[data-step="build"]')).toBeVisible();
  await expect(settings.locator('[data-step="build"]')).not.toHaveAttribute('aria-current', 'step');
  await expect(deletes()).toHaveCount(0);
  await page.getByRole('button', { name: '切到 review' }).click();
  await openNext(settings);
  await expect(first().getByRole('button', { name: '选择 Harness' })).toHaveText('Claude Code');
  await expect(deletes()).toHaveCount(4);
  await settings.getByRole('button', { name: '添加备用模型' }).click();
  const add = settings.getByRole('group', { name: '添加备用模型', exact: true });
  await add.getByRole('checkbox', { name: /^Model 5/ }).check();
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await saves(page)).length).toBe(1);
  expect(await saves(page)).toEqual([{ step: 'review', change: { action: 'models', models: [
    { harness: 'claude', model: 'm1', effort: 'high' },
    { harness: 'claude', model: 'm2' },
    { harness: 'claude', model: 'm3' },
    { harness: 'claude', model: 'm4' },
    { harness: 'claude', model: 'm5' },
  ] } }]);
});

test('能跳过时开关提示会跳过，跳过后的步骤写原样', async ({ page }) => {
  await openOne(page);
  await openNext(page.getByRole('region', { name: '步骤设置' }));
  const box = page.getByRole('switch', { name: '跳过 review' });
  await expect(box).toBeEnabled();
  await expect(page.getByTitle('跳过后，此步骤不再派发')).toContainText('下一次轮到它时直接过');
  // The knob stands out from its track, off and on, in every theme.
  for (const file of ['apps/desktop/src/renderer/style.css', 'packages/ui/src/workspace/step-settings.css'])
    await page.addStyleTag({ content: readFileSync(resolve(root, file), 'utf8') });
  for (const theme of ['light', 'dark', 'mist']) for (const checked of [false, true]) {
    const ratio = await box.evaluate((input: HTMLInputElement, [theme, checked]) => {
      document.documentElement.dataset.theme = theme;
      input.checked = checked;
      const canvas = document.createElement('canvas').getContext('2d')!;
      const [high, low] = [getComputedStyle(input), getComputedStyle(input, '::before')].map(({ backgroundColor }) => {
        canvas.fillStyle = backgroundColor; canvas.fillRect(0, 0, 1, 1);
        const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map(part => (part /= 255) <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4) as [number, number, number];
        return .2126 * r + .7152 * g + .0722 * b;
      }).sort((a, b) => b - a) as [number, number];
      return (high + .05) / (low + .05);
    }, [theme, checked] as const);
    expect(ratio, `${theme} ${checked ? 'on' : 'off'}`).toBeGreaterThanOrEqual(3);
  }
});

test('重排候选保留各自档位，删除保留其余行档位', async ({ page }) => {
  await openOne(page, { models: ['claude:m1:high', 'pi:fixture/swift:low'] });
  await openNext(page.getByRole('region', { name: '步骤设置' }));
  await page.getByRole('button', { name: /^调整候选顺序/ }).first().press('ArrowDown');
  await expect.poll(async () => (await saves(page)).length).toBe(1);
  expect((await saves(page))[0].change.models).toEqual([
    { harness: 'pi', model: 'fixture/swift', effort: 'low' },
    { harness: 'claude', model: 'm1', effort: 'high' },
  ]);
  await openOne(page, { models: ['claude:m1:high', 'pi:fixture/swift:low'] });
  await openNext(page.getByRole('region', { name: '步骤设置' }));
  await page.getByRole('button', { name: /^删除 / }).first().click();
  await page.getByRole('dialog', { name: '删除模型？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(async () => (await saves(page)).length).toBe(1);
  expect((await saves(page))[0].change.models).toEqual([{ harness: 'pi', model: 'fixture/swift', effort: 'low' }]);
});

test('父组件重画保留已选的新 Harness 草稿', async ({ page }) => {
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle(`
    ${modelCatalogs}
    const models = ['claude:m1:high'];
    const view = { wi: 'w', posture: 'running', steps: [
      { id: 'review', status: 'pending', skippable: true, canOverrideModels: true, models, effective: models, source: 'step override' }] };
    const client = { key: 'w', view: async () => view, save: async () => { throw new Error('主机不让'); } };
    const read = { view, loading: false, skipped: [], reload: () => {} };
    const modelsRead = { catalogs, loading: false, reload: () => {} };
    function Harness() {
      const [count, setCount] = useState(0);
      return <>
        <button onClick={() => setCount(count + 1)}>poll {count}</button>
        <StepSettings client={client} models={modelsRead} read={read} step="review" readOnly={false} stepLabel={n => n} />
      </>;
    }
    root.render(<Harness />);
  `) });
  await openNext(page.getByRole('region', { name: '步骤设置' }));
  const harness = page.getByRole('button', { name: '选择 Harness' });
  await harness.click();
  await page.getByRole('option', { name: /^Pi/ }).click();
  await expect(harness).toHaveText('Pi');
  // Not a press, which would close the panel.
  await page.getByRole('button', { name: /^poll/ }).dispatchEvent('click');
  await page.waitForTimeout(200);
  await expect(harness).toHaveText('Pi');
});

test('保存被拒时添加面板保留，原因显示在行下', async ({ page }) => {
  await openOne(page, { saveError: '主机不让' });
  await openNext(page.getByRole('region', { name: '步骤设置' }));
  await page.getByRole('button', { name: '添加备用模型' }).click();
  await page.getByRole('checkbox', { name: /^Fast/ }).check();
  await page.keyboard.press('Enter');
  await expect(page.getByText('主机不让')).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /^Fast/ })).toHaveCount(1);
});

test('档位改动被拒时原因显示在该行', async ({ page }) => {
  await openOne(page, { models: ['claude:m1:high', 'pi:fixture/swift:low'], saveError: 'refused' });
  await openNext(page.getByRole('region', { name: '步骤设置' }));
  await page.getByRole('button', { name: '选择 Effort' }).first().click();
  await page.getByRole('option', { name: '低' }).click();
  await expect(page.getByText('refused')).toBeVisible();
  await expect(page.locator('.pf-settings-candidates > li').first().getByText('refused')).toHaveCount(1);
});

test('删除被拒时确认框仍在并显示原因', async ({ page }) => {
  await openOne(page, { models: ['claude:m1:high', 'pi:fixture/swift:low'], saveError: '主机拒绝了删除' });
  await openNext(page.getByRole('region', { name: '步骤设置' }));
  await page.getByRole('button', { name: /^删除 / }).first().click();
  const dialog = page.getByRole('dialog', { name: '删除模型？' });
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('主机拒绝了删除');
});

test('读取 hook：失败时 loading 为 false，成功时给出跳过步骤名单', async ({ page }) => {
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle(`
    const view = { wi: 'w', posture: 'running', steps: [
      { id: 'build', skippable: true, canOverrideModels: true, skip: false },
      { id: 'review', skippable: true, canOverrideModels: true, skip: true },
    ] };
    function Harness() {
      const [fail, setFail] = useState(true);
      const client = useMemo(() => ({ key: 'w', view: async () => { if (fail) throw new Error('读取失败'); return view; },
        save: async () => { throw new Error('unused'); } }), [fail]);
      const read = useStepSettingsRead(client);
      return <>
        <button onClick={() => setFail(false)}>再读</button>
        <output id="loading">{String(read.loading)}</output>
        <output id="error">{read.error ?? ''}</output>
        <output id="skipped">{read.skipped.join(',')}</output>
      </>;
    }
    root.render(<Harness />);
  `) });
  await expect(page.locator('#loading')).toHaveText('false');
  await expect(page.locator('#error')).toHaveText('读取失败');
  await page.getByRole('button', { name: '再读' }).click();
  await expect(page.locator('#error')).toHaveText('');
  await expect(page.locator('#skipped')).toHaveText('review');
});
