import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { buildSync } from 'esbuild';

const root = resolve(process.cwd(), '../..');
const css = (path: string) => readFileSync(resolve(root, path), 'utf8').replace(/@import[^;]+;/g, '');
const bundle = () => buildSync({
  bundle: true, write: false, jsx: 'automatic', format: 'iife', loader: { '.css': 'empty' },
  stdin: { resolveDir: resolve(root, 'apps/desktop/test'), loader: 'tsx', contents: `
    import { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { Button } from '../../../packages/ui/src/kit/ui/Button.tsx';
    import { ActionFeedback, useAction } from '../../../packages/ui/src/kit/ui/useAction.tsx';
    function Demo() {
      const action = useAction();
      const [clicks, setClicks] = useState(0);
      const [runs, setRuns] = useState(0);
      return <div>
        <Button id="idle" onClick={() => setClicks(n => n + 1)}>独立</Button>
        <Button id="busy" busy onClick={() => setClicks(n => n + 1)}>忙碌</Button>
        <Button id="submit" type="submit" kind="primary">提交</Button>
        <Button id="save" kind="primary" busy={action.isBusy('save')} onClick={() => void action.run(async () => {
          setRuns(n => n + 1);
          await new Promise(resolve => setTimeout(resolve, 700));
        }, { key: 'save', slow: '正在保存…' })}>保存</Button>
        <ActionFeedback action={action} at="save" />
        <Button id="fail" kind="danger" busy={action.isBusy('fail')} onClick={() => void action.run(async () => {
          throw new Error('连不上主机');
        }, { key: 'fail', slow: '正在连接主机…' })}>失败</Button>
        <ActionFeedback action={action} at="fail" />
        <Button kind="primary">主</Button><Button kind="secondary">次</Button><Button kind="danger">危</Button>
        <Button kind="plain">文</Button><Button kind="icon" aria-label="图标">i</Button>
        <output id="clicks">{clicks}</output><output id="runs">{runs}</output>
      </div>;
    }
    createRoot(document.getElementById('root')!).render(<Demo />);
  ` },
}).outputFiles[0].text;

async function openDemo(page: Page) {
  await page.setContent('<main id="root"></main>');
  for (const file of ['tokens.css', 'style.css']) await page.addStyleTag({ content: css(`apps/desktop/src/renderer/${file}`) });
  await page.addStyleTag({ content: css('packages/ui/src/kit/desktop-surfaces.css') });
  await page.addScriptTag({ content: bundle() });
}

test('buttons are immediately busy, show slow text after 300ms, keep failures beside them and block a busy click', async ({ page }) => {
  await openDemo(page);
  await page.locator('#idle').click();
  await expect(page.locator('#clicks')).toHaveText('1');
  const busy = page.locator('#busy');
  await expect(busy).toBeDisabled();
  await expect(busy).toHaveAttribute('aria-busy', 'true');
  await expect(busy.locator('.desktop-button-spinner')).toHaveAttribute('aria-hidden', 'true');
  await busy.evaluate(button => (button as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await expect(page.locator('#clicks')).toHaveText('1');
  await expect(page.locator('#submit')).toHaveAttribute('type', 'submit');

  const save = page.locator('#save');
  const width = (await save.boundingBox())!.width;
  await save.click();
  await expect(save).toHaveAttribute('aria-busy', 'true');
  await expect(save).toBeDisabled();
  await expect(save.locator('.desktop-button-spinner')).toHaveCount(1);
  expect(Math.abs((await save.boundingBox())!.width - width)).toBeLessThan(1);
  expect(await save.textContent()).toContain('保存');
  const slow = page.locator('.desktop-action-feedback-slow');
  await expect(slow).toHaveCount(0);
  await expect(slow).toHaveText('正在保存…', { timeout: 1000 });
  await save.evaluate(button => (button as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await expect(page.locator('#runs')).toHaveText('1');
  await expect(save).not.toHaveAttribute('aria-busy', 'true', { timeout: 1500 });
  await expect(save).toBeEnabled();

  await page.locator('#fail').click();
  const failure = page.getByRole('alert');
  await expect(failure).toHaveText('连不上主机');
  await expect(failure).toHaveClass(/desktop-action-feedback-error/);
  await expect(page.locator('#fail')).not.toHaveAttribute('aria-busy', 'true');
  await page.waitForTimeout(350);
  await expect(failure).toBeVisible();
});

test('every kind presses down in light and dark, and the launcher colour tokens match the renderer', async ({ page }) => {
  await openDemo(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    for (const kind of ['primary', 'secondary', 'danger', 'plain', 'icon'] as const) {
      const button = page.locator(`.desktop-button[data-kind='${kind}']`).last();
      const box = (await button.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      const hover = await button.evaluate(el => getComputedStyle(el).backgroundColor);
      await page.mouse.down();
      await expect(button).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 1)');
      const pressed = await button.evaluate(el => ({ background: getComputedStyle(el).backgroundColor, transition: getComputedStyle(el).transitionDuration }));
      await page.mouse.up();
      expect(pressed.background).not.toBe(hover);
      expect(pressed.transition).toContain('0.1s');
    }
  }
  for (const file of ['renderer/tokens.css', 'launcher/style.css']) await page.addStyleTag({ content: css(`apps/desktop/src/${file}`) });
  for (const [theme, green, amberBg] of [['light', '#16644b', '#fff0d6'], ['dark', '#86d9b5', '#45351d']] as const) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--green').trim())).toBe(green);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--amber-bg').trim())).toBe(amberBg);
  }
});
