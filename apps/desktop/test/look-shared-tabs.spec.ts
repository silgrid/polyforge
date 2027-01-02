// carries: packages/ui/src/session/session-panes.css, packages/ui/src/kit/side-panel-tabs.css, packages/ui/src/kit/SidePanelTabs.tsx, packages/ui/src/models/model-controls.css, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { routeFiles } from './file-explorer-fixture.ts';
import { signIn } from './page-fixture.ts';
import { dragTab } from './session-tabs.ts';
import { chooseTheme, rail } from './theme-mist-fixture.ts';

const css = (locator: Locator, property: string) => locator.evaluate((el, name) => getComputedStyle(el).getPropertyValue(name), property);
const token = (page: Page, name: string) => page.locator('.app-shell').evaluate((shell, variable) => {
  const probe = document.createElement('i');
  probe.style.color = `var(${variable})`;
  shell.append(probe);
  const { color } = getComputedStyle(probe);
  probe.remove();
  return color;
}, name);
const box = async (locator: Locator) => (await locator.boundingBox())!;
const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const themes = ['浅色', '深色', '雾青'] as const;

async function openTabs(page: Page) {
  await routeFiles(page);
  await signIn(page);
  for (const name of ['Pi 历史', 'Claude 历史']) await rail(page).getByRole('button', { name }).click();
  await rail(page).locator('.shell-projects-heading').getByRole('button', { name: '文件', exact: true }).click();
  const files = page.getByRole('dialog', { name: '文件', exact: true });
  await files.getByRole('button', { name: 'docs', exact: true }).click();
  for (const name of ['README.md', 'upgrade.md']) {
    await files.getByRole('button', { name, exact: true }).click();
    await expect(page.locator('.pane-tab[data-kind="file"]').getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
  }
  await page.keyboard.press('Escape');
  await rail(page).locator('.shell-rail-footer').getByRole('button', { name: '终端', exact: true }).click();
  const shell = page.getByRole('complementary', { name: '终端', exact: true });
  await expect(shell.getByRole('tab', { name: /^终端 1/ })).toBeVisible();
  await shell.getByRole('button', { name: '新建终端', exact: true }).click();
  await expect(shell.getByRole('tab', { name: /^终端 2/ })).toBeVisible();
}

const reset = async (page: Page, rightSidebarWidth: number) =>
  expect((await page.request.post('/__fixture/reset', { data: { jobMode: 'ack', clientState: { rightSidebarWidth } } })).ok()).toBe(true);

test.use({ viewport: { width: 1600, height: 900 } });

test('session tabs, file tabs and terminal side tabs are the same 26px pills without a border, the selected one grey', async ({ page }) => {
  await reset(page, 600);
  await openTabs(page);
  for (const theme of themes) {
    await chooseTheme(page, theme);
    const [grey, hover, surface, text] = await Promise.all(['--nav-active', '--hover', '--surface', '--text'].map(name => token(page, name)));
    for (const kind of ['.pane-tab', '.shell-terminal-slot .side-tab']) {
      const say = `${theme} ${kind}`;
      const active = page.locator(`${kind}[data-active="true"]`).first();
      const other = page.locator(`${kind}[data-active="false"]`).first();
      for (const tab of [active, other]) {
        expect((await box(tab)).height, say).toBe(26);
        expect(await css(tab, 'border-width'), say).toBe('0px');
        expect(await css(tab, 'border-radius'), say).toBe('8px');
        const close = await box(tab.getByRole('button', { name: /^关闭/ }));
        expect([close.width, close.height], say).toEqual([20, 20]);
      }
      await page.mouse.move(700, 300);
      await expect(active, say).toHaveCSS('background-color', grey);
      await expect(active.getByRole('tab'), say).toHaveCSS('color', text);
      await expect(other, say).not.toHaveCSS('background-color', hover);
      await other.getByRole('tab').hover();
      await expect(other, say).toHaveCSS('background-color', hover);
      await expect(other.getByRole('tab'), say).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    }
    for (const bar of ['.pane-tabbar', '.shell-terminal-slot .side-tabs-head']) {
      expect((await box(page.locator(bar))).height, `${theme} ${bar}`).toBe(32);
      await expect(page.locator(bar), `${theme} ${bar}`).toHaveCSS('background-color', surface);
    }
    const chosen = tool(page, '运行中的工作流');
    await expect(chosen, theme).toHaveCSS('background-color', grey);
    await expect(chosen, theme).toHaveCSS('color', text);
    await expect(chosen, theme).toHaveCSS('border-width', '0px');
  }
});

test('a tab is pressed anywhere in the bar\'s height, and a scrolled terminal tab scrolls into view on click', async ({ page }) => {
  await reset(page, 389);
  await openTabs(page);
  const bar = await box(page.locator('.pane-tabbar'));
  const other = page.locator('.pane-tabs').getByRole('tab', { name: 'Claude 历史', exact: true });
  const { x, width } = await box(other);
  await page.mouse.click(x + width / 2, bar.y + 2);
  await expect(other).toHaveAttribute('aria-selected', 'true');
  await page.locator('.pane-tabs').getByRole('tab', { name: 'Pi 历史', exact: true }).click();

  const strip = page.locator('.shell-terminal-slot .side-tabs');
  await strip.evaluate(node => { node.style.flex = 'none'; node.style.width = '120px'; node.scrollLeft = node.scrollWidth; });
  const first = strip.locator('.side-tab').first();
  await first.getByRole('tab').evaluate(node => { (node as HTMLElement).click(); });
  await expect(first).toHaveAttribute('data-active', 'true');
  const stripBox = await box(strip);
  expect((await box(first)).x).toBeGreaterThanOrEqual(stripBox.x - 1);
});

test('the sidebar meets the page without a gap and is still dragged and keyed wider', async ({ page }) => {
  await reset(page, 600);
  await signIn(page);
  const side = rail(page);
  const before = await box(side);
  const seam = async () => {
    const edge = await box(side);
    for (const part of ['.shell-topbar', '.shell-main']) expect((await box(page.locator(part))).x, part).toBe(edge.x + edge.width);
  };
  await seam();
  const divider = page.getByRole('separator', { name: '调整会话导航宽度' });
  const handle = await box(divider);
  expect(handle.x).toBeLessThan(before.x + before.width);
  expect(handle.x + handle.width).toBeGreaterThan(before.x + before.width);
  await expect(divider).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  for (const dx of [-2, 2]) {
    const start = await box(side);
    await page.mouse.move(start.x + start.width + dx, 500);
    await page.mouse.down();
    await page.mouse.move(start.x + start.width + dx + 20, 500, { steps: 4 });
    await page.mouse.up();
    expect((await box(side)).width).toBe(start.width + 20);
    await seam();
  }
  await divider.press('ArrowLeft');
  expect((await box(side)).width).toBe(before.width + 24);
});

test('the blue line of a dragged tab moves no other tab', async ({ page }) => {
  await reset(page, 600);
  await signIn(page);
  for (const name of ['Pi 历史', 'Claude 历史', '未知会话']) await rail(page).getByRole('button', { name }).click();
  const tabs = page.locator('.pane-tab');
  await expect(tabs).toHaveCount(3);
  const places = () => tabs.evaluateAll(all => all.map(tab => tab.getBoundingClientRect().x));
  const before = await places();
  const last = await box(tabs.nth(2));
  for (const [from, x] of [['未知会话', before[0]! + 4], ['未知会话', before[1]! + 4], ['Pi 历史', last.x + last.width - 4]] as const) {
    const release = await dragTab(page, page.locator('.pane-tabs').getByRole('tab', { name: from, exact: true }), { x, y: last.y + 13 });
    await expect(page.locator('.pane-drop')).toHaveCount(1);
    expect(await places()).toEqual(before);
    expect((await box(page.locator('.pane-drop'))).width).toBe(2);
    await page.mouse.move(700, 600);
    await expect(page.locator('.pane-drop')).toHaveCount(0);
    await release();
  }
});

test('tabs, toolbar buttons and sidebar rows fade in 100ms, and not at all with reduced motion', async ({ page }) => {
  await reset(page, 600);
  await openTabs(page);
  const moving = ['.pane-tab', '.side-tab', '.shell-side-tool', '.shell-rail-links .shell-button', '.shell-directory-head', '.shell-session-item'];
  for (const selector of moving) await expect(page.locator(selector).first(), selector).toHaveCSS('transition', 'background-color 0.1s');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const selector of moving) await expect(page.locator(selector).first(), selector).toHaveCSS('transition', 'none');
});
