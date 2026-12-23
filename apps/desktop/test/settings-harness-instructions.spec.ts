// carries: packages/ui/src/settings/settings/HarnessInstructions.tsx packages/ui/src/settings/settings/SettingsModels.tsx packages/session/src/harness-instructions.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// 设置 › Harness › Pi / Claude Code › AGENTS.md (HarnessInstructions.tsx: a tab of each Harness, read once
// each time it shows) against a scripted /api/settings/harness-instructions in the shapes of the host's
// harness-instructions.ts (its own test runs them against a temporary HOME).

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const detail = (page: Page) => settings(page).getByRole('region', { name: 'Harness 详情', exact: true });
const section = (page: Page) => detail(page).getByRole('region', { name: 'AGENTS.md', exact: true });

type Side = { file: string; exists: boolean; content: string; version: string; error?: string };

/** A scripted host: each Harness's file, and every request the page sent. */
function host() {
  const files: Record<string, Side> = {
    claude: { file: '~/.claude/CLAUDE.md', exists: true, content: '# 我的规则\n', version: 'c1' },
    pi: { file: '~/.pi/agent/AGENTS.md', exists: false, content: '', version: 'missing' },
  };
  const state = { gets: 0, saves: 0 };
  const posts: Record<string, string>[] = [];
  return { files, state, posts, async install(page: Page) {
    await page.route('**/api/settings/harness-instructions', async route => {
      if (route.request().method() === 'GET') {
        state.gets++;
        return route.fulfill({ json: files });
      }
      const body = route.request().postDataJSON() as Record<string, string>;
      posts.push(body);
      const side = files[body.harness]!;
      if (body.version !== side.version) return route.fulfill({ status: 409, json: { error: 'AGENTS.md 已在别处修改，请重新读取后再保存。' } });
      state.saves++;
      files[body.harness] = { ...side, exists: true, content: body.content!, version: `${body.harness}-saved-${state.saves}` };
      await route.fulfill({ json: files });
    });
  } };
}

/** Harness › `harness` › AGENTS.md. */
async function openTab(page: Page, harness: 'Pi' | 'Claude Code') {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类', exact: true }).getByRole('group', { name: 'Harness', exact: true }).getByRole('button', { name: 'Pi', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类', exact: true }).getByRole('group', { name: 'Harness', exact: true }).getByRole('button', { name: harness, exact: true }).click();
  await detail(page).getByRole('tab', { name: 'AGENTS.md', exact: true }).click();
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('Claude Code\'s AGENTS.md: its own file, who reads it, and a save carrying the version it read', async ({ page }) => {
  const fixture = host();
  await fixture.install(page);
  await openTab(page, 'Claude Code');
  const tab = section(page);
  await expect(tab).toContainText('~/.claude/CLAUDE.md');
  await tab.getByRole('button', { name: '说明：Claude Code 的所有会话都会读到，工单步骤不读；保存后对新会话生效。', exact: true }).click();
  const tip = tab.getByRole('tooltip');
  await expect(tip).toHaveText('Claude Code 的所有会话都会读到，工单步骤不读；保存后对新会话生效。');
  const tipId = await tip.getAttribute('id');
  const editor = tab.getByRole('textbox', { name: 'Claude Code 的 AGENTS.md', exact: true });
  expect((await editor.getAttribute('aria-describedby'))?.split(' ')).toContain(tipId!);
  await page.keyboard.press('Escape');
  await expect(editor).toHaveValue('# 我的规则\n');
  const save = tab.getByRole('button', { name: '保存', exact: true });
  await expect(save).toBeDisabled();
  await editor.fill('# 我的规则\n- 用中文回答\n');
  await save.click();
  await expect(tab.getByRole('status')).toHaveText('已保存。');
  expect(fixture.posts).toEqual([{ harness: 'claude', content: '# 我的规则\n- 用中文回答\n', version: 'c1' }]);
  await expect(save).toBeDisabled();
  // The next save carries the version the last answer gave.
  await editor.fill('v2');
  await save.click();
  await expect(tab.getByRole('status')).toHaveText('已保存。');
  expect(fixture.posts[1]).toEqual({ harness: 'claude', content: 'v2', version: 'claude-saved-1' });
});

test('Pi\'s missing file shows blank and the first save creates it; switching Harness edits the other file', async ({ page }) => {
  const fixture = host();
  await fixture.install(page);
  await openTab(page, 'Pi');
  const tab = section(page);
  await expect(tab).toContainText('~/.pi/agent/AGENTS.md');
  await expect(tab).toContainText('还没有这个文件，保存即创建。');
  const editor = tab.getByRole('textbox', { name: 'Pi 的 AGENTS.md', exact: true });
  await expect(editor).toHaveValue('');
  await editor.fill('Pi 的规则');
  await tab.getByRole('button', { name: '保存', exact: true }).click();
  await expect(tab.getByRole('status')).toHaveText('已保存。');
  expect(fixture.posts).toEqual([{ harness: 'pi', content: 'Pi 的规则', version: 'missing' }]);
  await expect(tab).not.toContainText('保存即创建');
  await settings(page).getByRole('navigation', { name: '设置分类', exact: true }).getByRole('group', { name: 'Harness', exact: true }).getByRole('button', { name: 'Claude Code', exact: true }).click();
  await expect(section(page).getByRole('textbox', { name: 'Claude Code 的 AGENTS.md', exact: true })).toHaveValue('# 我的规则\n');
});

test('a file changed elsewhere refuses the save, keeps the draft, and 重新读取 shows the file', async ({ page }) => {
  const fixture = host();
  await fixture.install(page);
  await openTab(page, 'Claude Code');
  const tab = section(page);
  const editor = tab.getByRole('textbox', { name: 'Claude Code 的 AGENTS.md', exact: true });
  await expect(editor).toHaveValue('# 我的规则\n');
  // Edited in a terminal after the page read it.
  fixture.files.claude = { ...fixture.files.claude!, content: '终端里改的', version: 'c2' };
  await editor.fill('页面里改的');
  await tab.getByRole('button', { name: '保存', exact: true }).click();
  await expect(tab.getByRole('alert')).toContainText('已在别处修改');
  await expect(editor).toHaveValue('页面里改的');
  expect(fixture.state.saves).toBe(0);
  await tab.getByRole('button', { name: '重新读取', exact: true }).click();
  await expect(editor).toHaveValue('终端里改的');
  await expect(tab.getByRole('alert')).toHaveCount(0);
  await editor.fill('在新版本上改');
  await tab.getByRole('button', { name: '保存', exact: true }).click();
  await expect(tab.getByRole('status')).toHaveText('已保存。');
  expect(fixture.posts.at(-1)).toEqual({ harness: 'claude', content: '在新版本上改', version: 'c2' });
});

test('a file the host cannot edit says why and offers no save; an older host says to upgrade', async ({ page }) => {
  const fixture = host();
  fixture.files.claude = { file: '~/.claude/CLAUDE.md', exists: true, content: '', version: '', error: '文件不是 UTF-8 文本，请直接编辑这个文件。' };
  await fixture.install(page);
  await openTab(page, 'Claude Code');
  const tab = section(page);
  await expect(tab.getByRole('alert')).toContainText('文件不是 UTF-8 文本');
  await expect(tab.getByRole('textbox')).toHaveCount(0);
  await expect(tab.getByRole('button', { name: '保存', exact: true })).toHaveCount(0);
  await page.unroute('**/api/settings/harness-instructions');
  await page.route('**/api/settings/harness-instructions', route => route.fulfill({ status: 404, json: { error: 'Not found.' } }));
  await tab.getByRole('button', { name: '重新读取', exact: true }).click();
  await expect(tab).toContainText('此主机版本没有 AGENTS.md 设置，请先升级主机。');
});
