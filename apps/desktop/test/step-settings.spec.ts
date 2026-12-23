// carries: packages/ui/src/workspace/StepSettings.tsx, packages/ui/src/workspace/step-settings.css, packages/ui/src/workspace/index.ts, packages/ui/src/kit/model-chain.tsx, packages/ui/src/kit/model-controls.tsx
import { expect, test, type Page } from '@playwright/test';
import { buildSync } from 'esbuild';
const bundle = (code: string) => buildSync({ write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' }, stdin: { loader: 'tsx', resolveDir: import.meta.dirname, contents: `import { createRoot } from 'react-dom/client'; const root = createRoot(document.querySelector('main')!); ${code}` } }).outputFiles[0].text;
const saves = (p: Page) => p.evaluate(() => (window as unknown as { saves: { step: string; change: unknown }[] }).saves);
test('单步设置：找不到步骤、preparation、不能改模型与目录提示', async ({ page }) => {
  await page.setContent('<main></main>'); await page.addScriptTag({ content: bundle(`
    import { StepSettings } from '@polyforge/ui/workspace';
    const steps = [{ id: 'review', status: 'in_progress', skippable: true, canOverrideModels: true, effective: ['claude:claude-opus-5-5:high'], source: 'bundle develop' }, { id: 'build', status: 'done', skippable: false, canOverrideModels: false, modelOverrideReason: 'build 已完成且不会再次派发', models: ['claude:claude-opus-5-5'], effective: ['claude:claude-opus-5-5'], source: 'project' }];
    const view = { wi: 'w', posture: 'running', steps }, catalogs = { claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'high'] }] };
    const client = { key: 'w', view: async () => view, save: async () => ({ changed: true, posture: 'running', published: true, step: steps[0] }) };
    const read = (patch = {}) => ({ view, loading: false, skipped: [], reload: () => {}, ...patch }), models = (patch = {}) => ({ catalogs, loading: false, error: undefined, reload: () => {}, ...patch });
    const show = (id, props) => <div id={id}><StepSettings client={client} models={models()} read={read()} stepLabel={n => n} readOnly={false} {...props} /></div>;
    root.render(<>{show('missing', { step: 'missing' })}{show('prep', { read: read({ view: { ...view, posture: 'preparation' } }), step: 'review' })}{show('build', { step: 'build' })}{show('loading', { models: models({ catalogs: undefined, loading: true }), step: 'review' })}{show('error', { models: models({ catalogs: undefined, error: '读取失败' }), step: 'review' })}</>);
  `) });
  await expect(page.locator('#missing')).toContainText('没有这一步的设置'); const prep = page.locator('#prep'), prepSkip = prep.getByRole('checkbox', { name: '跳过 review' }), build = page.locator('#build');
  await expect(prep).toContainText('Opus 5.5'); await expect(prep.getByRole('button')).toHaveCount(0); await expect(prepSkip).toBeDisabled(); await expect(prepSkip).toHaveAttribute('title', '工单开始运行后才能调整');
  await expect(build).toContainText('build 已完成且不会再次派发'); await expect(build.getByRole('button')).toHaveCount(0); await expect(build.getByRole('checkbox', { name: '跳过 build' })).toBeDisabled();
  await expect(page.locator('#loading')).toContainText('正在读取模型…'); await expect(page.locator('#error')).toContainText('无法读取模型目录，请关闭后重试。'); await expect(page.locator('#loading').getByRole('button', { name: '重读' })).toBeVisible();
});
test('切步再切回不残留草稿；添加模型不受四个上限', async ({ page }) => {
  await page.setContent('<main></main>'); await page.addScriptTag({ content: bundle(`
    import { useState } from 'react'; import { StepSettings } from '@polyforge/ui/workspace';
    const catalogs = { claude: ['m1', 'm2', 'm3', 'm4', 'm5'].map((id, index) => ({ id, name: 'Model ' + (index + 1), efforts: ['low', 'high'] })), pi: [{ id: 'swift', name: 'Fast', provider: 'fixture', efforts: ['low', 'high'] }] };
    const models = ['claude:m1', 'claude:m2', 'claude:m3', 'claude:m4'], view = { wi: 'w', posture: 'running', steps: [
      { id: 'review', status: 'in_progress', skippable: true, canOverrideModels: true, models, effective: models, source: 'step override' },
      { id: 'build', status: 'done', skippable: false, canOverrideModels: true, models: ['claude:m5'], effective: ['claude:m5'], source: 'project' }] };
    window.saves = []; const client = { key: 'w', view: async () => view, save: async (step, change) => { window.saves.push({ step, change }); return { changed: true, posture: 'running', published: true, step: view.steps[0] }; } };
    const read = { view, loading: false, skipped: ['review'], reload: () => {} }, modelsRead = { catalogs, loading: false, reload: () => {} };
    function Harness() { const [step, setStep] = useState('review'); return <><button onClick={() => setStep('build')}>切到 build</button><button onClick={() => setStep('review')}>切到 review</button>
      <StepSettings client={client} models={modelsRead} read={read} step={step} readOnly={false} stepLabel={n => n} /></>; } root.render(<Harness />);
  `) });
  const settings = page.getByRole('region', { name: '步骤设置' }), first = () => settings.locator('[data-step="review"] .pf-settings-candidates > li').first(), deletes = () => settings.getByRole('button', { name: /^删除 / });
  await expect(deletes()).toHaveCount(4); await first().getByRole('button', { name: '选择 Harness' }).click(); await page.getByRole('option', { name: /^Pi/ }).click();
  await expect(first().getByRole('button', { name: '选择 Harness' })).toHaveText('Pi'); await page.getByRole('button', { name: '切到 build' }).click();
  await expect(settings.locator('[data-step="build"]')).toBeVisible(); await expect(deletes()).toHaveCount(0); await page.getByRole('button', { name: '切到 review' }).click();
  await expect(first().getByRole('button', { name: '选择 Harness' })).toHaveText('Claude Code'); await expect(deletes()).toHaveCount(4);
  await settings.getByRole('button', { name: '添加模型' }).click(); if (process.env.RUN_PANE_SHOTS) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/desktop-step-add.png` });
  await settings.getByRole('group', { name: '添加模型', exact: true }).getByRole('checkbox', { name: /^Model 5/ }).check(); await page.keyboard.press('Enter');
  await expect.poll(async () => (await saves(page)).length).toBe(1); expect(await saves(page)).toEqual([{ step: 'review', change: { action: 'models', models: [{ harness: 'claude', model: 'm1' }, { harness: 'claude', model: 'm2' }, { harness: 'claude', model: 'm3' }, { harness: 'claude', model: 'm4' }, { harness: 'claude', model: 'm5' }] } }]);
});
