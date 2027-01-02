// carries: packages/ui/src/execution/StepSettings.tsx, packages/ui/src/execution/step-settings.css, packages/ui/src/execution/index.ts, packages/ui/src/models/model-chain.tsx, packages/ui/src/models/model-controls.tsx, packages/ui/src/models/model-controls.css, packages/ui/src/models/model-picker.tsx, packages/ui/src/models/model-picker.css
import { expect, test, type Locator, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { buildSync, transformSync } from 'esbuild';

const root = resolve(process.cwd(), '../..');

let parts: string | undefined;
const components = () => parts ??= buildSync({
  write: false, bundle: true, jsx: 'automatic', globalName: 'parts', loader: { '.css': 'empty' },
  stdin: { loader: 'ts', resolveDir: resolve(root, 'apps/desktop/test'), contents: `export * as React from 'react';
    export { createRoot } from 'react-dom/client';
    export { StepSettings, useStepSettingsRead } from '@polyforge/ui/execution';` },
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
  const prep = page.locator('#prep');
  await expect(prep).toContainText('Opus 5.5');
  await openNext(prep);
  await expect(prep.getByRole('button')).toHaveCount(1);
  await expect(prep.getByRole('switch', { name: '跳过 review' })).toBeDisabled();
  await expect(prep.getByRole('dialog', { name: '下一轮设置' })).toContainText('工单开始运行后才能调整');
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
  for (const file of ['apps/desktop/src/renderer/tokens.css', 'apps/desktop/src/renderer/style.css', 'packages/ui/src/execution/step-settings.css'])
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

const agyReason = '这一步没开联网，Antigravity 用不了';
const agyRefusal = '这一步没开联网，Antigravity 关不掉联网搜索，不能用 antigravity:gemini-4-neon-low。在工作流里给这一步写 access: {network: open}，或换模型。';
const agyCatalogsSource = `const catalogs = {
  claude: [{ id: 'm1', name: 'Model 1', efforts: ['low', 'high'] }],
  pi: [
    { id: 'swift', name: 'Fast', provider: 'fixture', efforts: ['low', 'high'] },
    { id: 'spare', name: 'Spare', provider: 'fixture', efforts: ['low', 'high'] },
  ],
  antigravity: [
    { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low', efforts: [] },
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon High', efforts: [] },
  ],
};`;

async function openAgyStep(page: Page, options: {
  models?: string[];
  stepAccess?: { network?: string };
  saveError?: string;
} = {}) {
  const models = JSON.stringify(options.models ?? ['claude:m1', 'antigravity:gemini-4-neon-low', 'pi:fixture/swift']);
  const stepAccessProp = options.stepAccess ? `stepAccess={${JSON.stringify(options.stepAccess)}}` : '';
  const saveError = options.saveError ? `throw new Error(${JSON.stringify(options.saveError)});` : '';
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle(`
    ${agyCatalogsSource}
    const models = ${models}, view = { wi: 'w', posture: 'running', steps: [
      { id: 'review', status: 'pending', skippable: true, canOverrideModels: true, models, effective: models, source: 'step override' }] };
    window.saves = [];
    const client = { key: 'w', view: async () => view, save: async (step, change) => {
      window.saves.push({ step, change }); ${saveError} return { changed: true, posture: 'running', published: true, step: view.steps[0] }; } };
    const read = { view, loading: false, skipped: [], reload: () => {} };
    const modelsRead = { catalogs, loading: false, reload: () => {} };
    root.render(<StepSettings client={client} models={modelsRead} read={read} step="review" readOnly={false} stepLabel={n => n} ${stepAccessProp} />);
  `) });
}

test('未开联网步骤的设置标出不可用模型与原因、禁选不可用项并放行绕开重排', async ({ page }) => {
  await openAgyStep(page);
  const settings = page.getByRole('region', { name: '步骤设置' });
  await expect(settings.getByRole('button', { name: /^下一轮/ })).toContainText('备用 1');
  await openNext(settings);

  const rows = settings.locator('.pf-settings-candidates > li');
  await expect(rows).toHaveCount(3);
  const claudeRow = rows.nth(0);
  const agyRow = rows.nth(1);
  const piRow = rows.nth(2);

  await expect(agyRow).toHaveAttribute('data-unavailable', 'true');
  await expect(agyRow).toContainText('不可用');
  await expect(agyRow).toContainText(agyReason);
  await expect(agyRow).not.toContainText('首选不可用时使用');
  await expect(piRow).not.toHaveAttribute('data-unavailable', 'true');
  await expect(piRow).toContainText('备用');
  await expect(piRow).toContainText('首选不可用时使用');

  await settings.getByRole('button', { name: '添加备用模型' }).click();
  const add = settings.getByRole('group', { name: '添加备用模型', exact: true });
  const highBox = add.getByRole('checkbox', { name: /^Gemini 4 Neon High/ });
  await expect(highBox).toBeDisabled();
  await expect(add.locator('li[data-unavailable="true"]')).toContainText(agyReason);
  await add.getByRole('button', { name: '撤销修改' }).click();

  await claudeRow.getByRole('button', { name: '选择 Harness' }).click();
  const agyHarness = page.getByRole('listbox').getByRole('option', { name: /Antigravity/ });
  await expect(agyHarness).toBeDisabled();
  await expect(agyHarness).toContainText(agyReason);
  await page.keyboard.press('Escape');

  await agyRow.getByRole('button', { name: '选择模型' }).click();
  const modelOptions = page.getByRole('listbox').getByRole('option');
  await expect(modelOptions).toHaveCount(1);
  await expect(modelOptions.first()).toContainText('Gemini 4 Neon Low');
  await page.keyboard.press('Escape');

  await agyRow.getByRole('button', { name: '选择 Harness' }).click();
  const agyOwnHarness = page.getByRole('listbox').getByRole('option', { name: /Antigravity/ });
  await expect(agyOwnHarness).toBeDisabled();
  await expect(agyOwnHarness).toContainText(agyReason);
  await page.getByRole('option', { name: /^Pi/ }).click();
  await expect(agyRow.getByRole('button', { name: '选择模型' })).toHaveText('模型 —');
  await agyRow.getByRole('button', { name: '选择模型' }).click();
  await page.getByRole('option', { name: /^Spare/ }).click();
  await expect.poll(async () => (await saves(page)).length).toBe(1);
  expect((await saves(page))[0].change.models).toEqual([
    { harness: 'claude', model: 'm1' },
    { harness: 'pi', model: 'fixture/spare' },
    { harness: 'pi', model: 'fixture/swift' },
  ]);

  await openAgyStep(page);
  await openNext(settings);
  await settings.locator('.pf-settings-candidates > li').nth(1).getByRole('button', { name: /^删除 / }).click();
  await page.getByRole('dialog', { name: '删除模型？' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect.poll(async () => (await saves(page)).length).toBe(1);
  expect((await saves(page))[0].change.models).toEqual([
    { harness: 'claude', model: 'm1' },
    { harness: 'pi', model: 'fixture/swift' },
  ]);

  await openAgyStep(page);
  await openNext(settings);
  await settings.locator('.pf-settings-candidates > li').nth(2).getByRole('button', { name: /^调整候选顺序/ }).press('Home');
  await expect.poll(async () => (await saves(page)).length).toBe(1);
  expect((await saves(page))[0].change.models).toEqual([
    { harness: 'pi', model: 'fixture/swift' },
    { harness: 'claude', model: 'm1' },
    { harness: 'antigravity', model: 'gemini-4-neon-low' },
  ]);

  await openAgyStep(page, { saveError: agyRefusal });
  await openNext(settings);
  const agyRowRefused = settings.locator('.pf-settings-candidates > li').nth(1);
  await agyRowRefused.getByRole('button', { name: /^调整候选顺序/ }).press('ArrowUp');
  await expect(agyRowRefused.getByRole('alert')).toContainText(agyRefusal);
});

test('开启 network:open 的步骤设置不标不可用，可选中并排到首位', async ({ page }) => {
  await openAgyStep(page, { stepAccess: { network: 'open' } });
  const settings = page.getByRole('region', { name: '步骤设置' });
  await expect(settings.getByRole('button', { name: /^下一轮/ })).toContainText('备用 2');
  await openNext(settings);

  const rows = settings.locator('.pf-settings-candidates > li');
  const claudeRow = rows.nth(0);
  const agyRow = rows.nth(1);
  await expect(agyRow).not.toHaveAttribute('data-unavailable', 'true');
  await expect(agyRow).toContainText('备用');
  await expect(agyRow).toContainText('首选不可用时使用');

  await settings.getByRole('button', { name: '添加备用模型' }).click();
  const add = settings.getByRole('group', { name: '添加备用模型', exact: true });
  await expect(add.getByRole('checkbox', { name: /^Gemini 4 Neon High/ })).toBeEnabled();
  await add.getByRole('button', { name: '撤销修改' }).click();

  await claudeRow.getByRole('button', { name: '选择 Harness' }).click();
  await expect(page.getByRole('listbox').getByRole('option', { name: /^Antigravity/ })).toBeEnabled();
  await page.keyboard.press('Escape');

  await agyRow.getByRole('button', { name: '选择 Harness' }).click();
  const agyOpenOwnHarness = page.getByRole('listbox').getByRole('option', { name: /^Antigravity/ });
  await expect(agyOpenOwnHarness).toBeEnabled();
  await expect(agyOpenOwnHarness).not.toContainText(agyReason);
  await page.keyboard.press('Escape');

  await agyRow.getByRole('button', { name: /^调整候选顺序/ }).press('ArrowUp');
  await expect.poll(async () => (await saves(page)).length).toBe(1);
  expect((await saves(page))[0].change.models).toEqual([
    { harness: 'antigravity', model: 'gemini-4-neon-low' },
    { harness: 'claude', model: 'm1' },
    { harness: 'pi', model: 'fixture/swift' },
  ]);
});

test('390 宽手机加载真实样式表后步骤设置不横向溢出且不可用原因不被裁切', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openAgyStep(page);
  for (const file of [
    'apps/desktop/src/renderer/tokens.css',
    'apps/desktop/src/renderer/style.css',
    'apps/desktop/src/renderer/settings-view.css',
    'packages/ui/src/models/model-controls.css',
    'packages/ui/src/models/model-picker.css',
    'packages/ui/src/execution/step-settings.css',
  ]) {
    await page.addStyleTag({ content: readFileSync(resolve(root, file), 'utf8') });
  }
  const settings = page.getByRole('region', { name: '步骤设置' });
  await openNext(settings);

  const panel = settings.locator('.step-next-panel');
  const agyRow = settings.locator('.pf-settings-candidates > li[data-unavailable="true"]');
  await expect(agyRow).toContainText(agyReason);

  const metrics = await panel.evaluate(node => {
    const note = node.querySelector<HTMLElement>('li[data-unavailable="true"] .pf-settings-muted')!;
    const style = getComputedStyle(note);
    const panelRect = node.getBoundingClientRect();
    const noteRect = note.getBoundingClientRect();
    return {
      panelScrollWidth: node.scrollWidth,
      panelClientWidth: node.clientWidth,
      noteScrollWidth: note.scrollWidth,
      noteClientWidth: note.clientWidth,
      noteOverflowX: style.overflowX,
      noteTextOverflow: style.textOverflow,
      noteRight: noteRect.right,
      panelRight: panelRect.right,
    };
  });
  expect(metrics.panelScrollWidth).toBeLessThanOrEqual(metrics.panelClientWidth);
  expect(metrics.noteScrollWidth).toBeLessThanOrEqual(metrics.noteClientWidth + 1);
  expect(metrics.noteOverflowX).not.toBe('hidden');
  expect(metrics.noteTextOverflow).not.toBe('ellipsis');
  expect(metrics.noteRight).toBeLessThanOrEqual(metrics.panelRight + 1);
});
