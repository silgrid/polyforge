// carries: packages/ui/src/settings/settings/SettingsSubagentTypes.tsx packages/ui/src/settings/settings/SettingsSubagents.tsx packages/session/src/subagent-types.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { ink } from './finger-target.ts';
import { signIn } from './page-fixture.ts';
import { pickSettings, settingsPage } from './settings-nav.ts';

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const detail = settingsPage;
const section = (page: Page) => detail(page).getByRole('region', { name: '子代理', exact: true });
const typesSection = (page: Page) => detail(page).getByRole('region', { name: '可用类型', exact: true });
const types = (page: Page) => typesSection(page).getByTestId('subagent-types');
const editor = (page: Page) => types(page).getByRole('form', { name: /新建类型|编辑类型/ });
const typeRow = (page: Page, name: string) => types(page).getByRole('group', { name, exact: true });
const listed = (page: Page) => types(page).locator('.pf-fold-name').evaluateAll(names => names.map(name => name.firstChild?.textContent));

const dir = '/home/station/.pi/agent/polyforge/agents';
type Item = { file: string; name: string; valid: boolean; errors: string[]; fields: Record<string, unknown>; harnesses?: Record<string, unknown> };

function snapshot(items: Item[]) {
  return {
    harnesses: { pi: {
      enabled: true, limit: { value: 8, min: 1, max: 32, default: 8 },
      model: { value: 'parent', options: [{ value: 'parent', label: '跟随父会话' }, { value: 'default', label: '主机默认回退链' }], effective: { kind: 'parent' } },
    }, claude: {
      enabled: true, limit: { value: null, min: 1, max: 32, native: 20 },
      model: { value: '', options: [{ value: '', label: '沿用 Claude 默认' }], effective: { kind: 'native' } },
    } },
    types: {
      dir, truncated: false, items,
      builtins: {
        pi: [{ name: 'general-purpose', description: '通用' }, { name: 'explore', description: '只读' }],
        claude: ['general-purpose', 'Explore', 'Plan', 'claude', 'statusline-setup'].map(name => ({ name, description: `${name} 的用途` })),
      },
      tools: { pi: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'], claude: ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob'] },
      thinking: ['off', 'low', 'high'],
    },
  };
}

function itemOf(type: Record<string, any>): Item {
  const harnesses: Record<string, unknown> = {};
  const model = type.model === 'default' ? '主机默认回退链 → fixture/swift' : type.model === 'parent' ? '父会话的模型' : '跟随「子代理模型」设置';
  if (type.piTools) harnesses.pi = { label: 'Pi', model: type.piModel ?? model };
  if (type.claudeTools) harnesses.claude = { label: 'Claude Code', model: type.claudeModel ?? model };
  return { file: `${dir}/${type.name}.md`, name: type.name, valid: true, errors: [], fields: type, harnesses };
}

async function openHarness(page: Page, harness: 'Pi' | 'Claude Code' = 'Pi') {
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await pickSettings(page, 'Harness', 'Pi');
  await pickSettings(page, 'Harness', harness);
  await detail(page).getByRole('tab', { name: '子代理', exact: true }).click();
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('custom types: list with where the files live, invalid files with their errors, create, field errors, edit, delete', async ({ page }) => {
  const items: Item[] = [{
    file: `${dir}/broken.md`, name: 'broken', valid: false, errors: ['pi-tools 里有不允许的工具：Agent。只能用 read, bash, edit, write, grep, find, ls（子代理不能再派子代理）。'],
    fields: { name: 'broken', description: 'A broken one', piTools: ['read', 'agent'], model: 'inherit' },
  }];
  const posts: Record<string, any>[] = [];
  await page.route('**/api/settings/subagents', route => route.fulfill({ json: snapshot(items) }));
  await page.route('**/api/settings/subagents/types', async route => {
    const input = route.request().postDataJSON();
    posts.push(input);
    if (input.action === 'delete') {
      items.splice(items.findIndex(item => item.name === input.name), 1);
      return route.fulfill({ json: { ...snapshot(items), deleted: input.name } });
    }
    if (input.type.name === 'explore') {
      return route.fulfill({ status: 400, json: { error: 'name「explore」是内置类型，不能覆盖；请换一个名字。',
        fields: { name: 'name「explore」是内置类型，不能覆盖；请换一个名字。', prompt: '系统提示词（frontmatter 之后的正文）不能为空。' } } });
    }
    const at = items.findIndex(item => item.name === (input.previous ?? input.type.name));
    if (at >= 0) items.splice(at, 1, itemOf(input.type));
    else items.push(itemOf(input.type));
    await route.fulfill({ json: { ...snapshot(items), saved: input.type.name } });
  });
  await openHarness(page);
  await expect(types(page)).toBeVisible();
  await expect(detail(page).getByRole('heading', { level: 3 })).toHaveText(['子代理', '可用类型']);
  await typesSection(page).getByRole('button', { name: /^说明：自己建的类型两个 Harness 共用/ }).click();
  await expect(typesSection(page).getByRole('tooltip')).toHaveText(`自己建的类型两个 Harness 共用，文件在 ${dir}`);
  await page.keyboard.press('Escape');
  await expect(types(page).getByText('内置', { exact: true })).toHaveCount(2);
  for (const badge of await types(page).getByText('内置', { exact: true }).all()) expect((await badge.boundingBox())!.height).toBeLessThan(24);
  const broken = typeRow(page, 'broken');
  await expect(broken.getByText('无效', { exact: true })).toBeVisible();
  await expect(broken).toContainText('子代理不能再派子代理');

  const create = types(page).getByRole('button', { name: '新建类型', exact: true });
  await expect(create.locator('svg')).toHaveCount(1);
  const list = (await types(page).locator('.pf-set-scroll').boundingBox())!;
  expect((await create.boundingBox())!.y).toBeGreaterThanOrEqual(list.y + list.height);

  await create.click();
  await expect(editor(page)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await expect(editor(page).getByLabel('名称')).toBeFocused();
  for (const part of await editor(page).locator('fieldset').all()) expect(await part.evaluate(node => getComputedStyle(node).borderTopWidth)).toBe('0px');
  const claude = editor(page).locator('fieldset').filter({ has: page.getByLabel('给 Claude Code 用') });
  await expect(claude.locator('input, select, textarea')).toHaveCount(1);
  expect((await ink(editor(page).getByText('名称', { exact: true }))).left).toBeCloseTo((await claude.getByRole('checkbox').boundingBox())!.x, 0);
  await editor(page).getByLabel('名称').fill('explore');
  await editor(page).getByLabel('说明').fill('Reviews changes');
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor(page).getByText('name「explore」是内置类型，不能覆盖；请换一个名字。').first()).toBeVisible();
  await expect(editor(page).getByText('系统提示词（frontmatter 之后的正文）不能为空。')).toBeVisible();
  await expect(editor(page).getByLabel('名称')).toHaveAttribute('aria-invalid', 'true');

  await editor(page).getByLabel('名称').fill('reviewer');
  await editor(page).getByLabel('系统提示词').fill('You review code.');
  await expect(editor(page).getByText('系统提示词（frontmatter 之后的正文）不能为空。')).toHaveCount(0);
  await editor(page).getByRole('combobox', { name: /^模型/ }).selectOption('default');
  await editor(page).getByRole('group', { name: 'Pi 工具' }).getByLabel('find').uncheck();
  await editor(page).getByLabel('给 Claude Code 用').check();
  await editor(page).getByLabel('Claude Code 工具').fill('Read, Grep');
  const mark = (await claude.getByRole('checkbox').boundingBox())!, words = (await ink(claude.locator('legend label'))).left;
  expect(words - mark.x - mark.width, 'the words stand 6px after their checkbox').toBeCloseTo(6, 0);
  expect((await ink(claude.getByText('Claude Code 工具', { exact: true }))).left, 'and over what is below').toBeCloseTo(words, 0);
  await page.screenshot({ path: test.info().outputPath('type-editor.png') });
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor(page)).toHaveCount(0);
  expect(posts.at(-1)).toEqual({ action: 'save', type: {
    name: 'reviewer', description: 'Reviews changes', prompt: 'You review code.', model: 'default',
    piTools: ['read', 'grep', 'ls'], claudeTools: ['Read', 'Grep'],
  } });
  const reviewer = typeRow(page, 'reviewer');
  await expect(reviewer).toContainText('Reviews changes');

  await reviewer.getByRole('button', { name: /^reviewer/ }).click();
  await expect(reviewer.getByRole('form', { name: '编辑类型 reviewer', exact: true })).toBeVisible();
  await expect(editor(page).getByLabel('名称')).toHaveValue('reviewer');
  await expect(editor(page).getByLabel('Claude Code 工具')).toHaveValue('Read, Grep');
  await editor(page).getByLabel('给 Claude Code 用').uncheck();
  await editor(page).getByLabel('名称').fill('critic');
  await editor(page).getByLabel('Pi 思考档位（可选）').selectOption('high');
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor(page)).toHaveCount(0);
  expect(posts.at(-1)).toMatchObject({ action: 'save', previous: 'reviewer', type: { name: 'critic', claudeTools: null, piThinking: 'high' } });
  await expect(typeRow(page, 'critic')).toBeVisible();
  await expect(reviewer).toHaveCount(0);

  await broken.getByRole('button', { name: '删除类型 broken', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除类型 broken？' });
  await expect(confirm).toContainText('删除 broken.md，两个 Harness 都不能再用它。');
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(posts.at(-1)).toEqual({ action: 'delete', name: 'broken' });
  await expect(broken).toHaveCount(0);
  await typesSection(page).screenshot({ path: test.info().outputPath('types.png') });
});

test('the type editor and the delete confirmation close on 取消 or Esc while they save: the save finishes behind them and a toast says how it ended', async ({ page }) => {
  const items: Item[] = [itemOf({ name: 'critic', description: 'Critiques', prompt: 'You critique.', model: 'inherit', piTools: ['read'] })];
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  await page.route('**/api/settings/subagents', route => route.fulfill({ json: snapshot(items) }));
  await page.route('**/api/settings/subagents/types', async route => {
    const input = route.request().postDataJSON();
    const turn = gates.findIndex(gate => gate !== undefined);
    await gates[turn].promise;
    delete (gates as unknown[])[turn];
    if (input.action === 'delete') return route.fulfill({ status: 409, json: { error: '类型 critic 正被一个运行中的子代理使用。' } });
    if (input.previous) return route.fulfill({ status: 400, json: { error: '系统提示词不能为空。', fields: { prompt: '系统提示词不能为空。' } } });
    items.push(itemOf(input.type));
    await route.fulfill({ json: { ...snapshot(items), saved: input.type.name } });
  });
  await openHarness(page);
  const toast = page.locator('.desktop-toast');

  await types(page).getByRole('button', { name: '新建类型', exact: true }).click();
  await editor(page).getByLabel('名称').fill('reviewer');
  await editor(page).getByLabel('说明').fill('Reviews changes');
  await editor(page).getByLabel('系统提示词').fill('You review code.');
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor(page).getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await expect(editor(page).getByRole('button', { name: '取消' })).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath('type-editor-pending.png') });
  await editor(page).getByLabel('名称').press('Escape');
  await expect(settings(page)).toBeVisible();
  await expect(editor(page)).toHaveCount(0);
  gates[0].resolve();
  await expect(toast).toHaveText('类型 reviewer 已保存');
  await expect(typeRow(page, 'reviewer')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('type-editor-closed.png') });

  await typeRow(page, 'critic').getByRole('button', { name: /^critic/ }).click();
  await editor(page).getByLabel('名称').fill('critic2');
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor(page).getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await editor(page).getByRole('button', { name: '取消' }).click();
  await expect(editor(page)).toHaveCount(0);
  gates[1].resolve();
  await expect(page.getByRole('alert').filter({ hasText: '保存类型 critic2 出错' })).toHaveText('保存类型 critic2 出错：系统提示词不能为空。');
  await expect(editor(page)).toHaveCount(0);

  await typeRow(page, 'critic').getByRole('button', { name: '删除类型 critic', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除类型 critic？' });
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm.getByRole('button', { name: '删除', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(settings(page)).toBeVisible();
  gates[2].resolve();
  await expect(page.getByRole('alert').filter({ hasText: '删除类型 critic 出错' })).toHaveText('删除类型 critic 出错：类型 critic 正被一个运行中的子代理使用。');
  await expect(confirm).toHaveCount(0);
  await expect(typeRow(page, 'critic')).toBeVisible();
});

test('a type being edited stays open as another is opened; one not changed gives way', async ({ page }) => {
  const items = ['critic', 'reviewer', 'scribe'].map(name => itemOf({ name, description: name, prompt: 'x', model: 'inherit', piTools: ['read'] }));
  await page.route('**/api/settings/subagents', route => route.fulfill({ json: snapshot(items) }));
  await openHarness(page);
  const toggle = (name: string) => typeRow(page, name).getByRole('button', { name: new RegExp(`^${name}`) }).click();
  const prompt = (name: string) => typeRow(page, name).getByLabel('系统提示词');
  await toggle('critic');
  await toggle('reviewer');
  await expect(prompt('critic')).toHaveCount(0);
  await prompt('reviewer').fill('Half a prompt');
  await toggle('scribe');
  await expect(prompt('scribe')).toBeVisible();
  await expect(prompt('reviewer')).toHaveValue('Half a prompt');
  await toggle('reviewer');
  await expect(prompt('reviewer')).toHaveValue('Half a prompt');
  await typeRow(page, 'reviewer').getByRole('button', { name: '取消', exact: true }).click();
  await expect(prompt('reviewer')).toHaveCount(0);
  await toggle('reviewer');
  await expect(prompt('reviewer')).toHaveValue('x');
});

test('a host from before SA3 sends no types: the 子代理 section shows without the types section', async ({ page }) => {
  await page.route('**/api/settings/subagents', route => route.fulfill({ json: { ...snapshot([]), types: undefined } }));
  await openHarness(page);
  await expect(section(page).getByRole('combobox', { name: '模型', exact: true })).toBeVisible();
  await expect(typesSection(page)).toHaveCount(0);
});

test('each Harness lists the types it can use: its built-in ones first, then those with its tools; a broken file shows on both; a new type starts with that Harness\'s tools', async ({ page }) => {
  const items: Item[] = [
    itemOf({ name: 'pi-only', description: 'Pi only', prompt: 'x', model: 'inherit', piTools: ['read'] }),
    itemOf({ name: 'both', description: 'Both', prompt: 'x', model: 'inherit', piTools: ['read'], claudeTools: ['Read'] }),
    itemOf({ name: 'claude-only', description: 'Claude only', prompt: 'x', model: 'inherit', claudeTools: ['Read'] }),
    { file: `${dir}/broken.md`, name: 'broken', valid: false, errors: ['description 不能为空。'], fields: { name: 'broken' } },
  ];
  await page.route('**/api/settings/subagents', route => route.fulfill({ json: snapshot(items) }));
  await openHarness(page);
  await expect.poll(() => listed(page)).toEqual(['general-purpose', 'explore', 'pi-only', 'both', 'broken']);
  await pickSettings(page, 'Harness', 'Claude Code');
  await expect(detail(page).getByRole('tab', { name: '子代理', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => listed(page)).toEqual(['general-purpose', 'Explore', 'Plan', 'claude', 'statusline-setup', 'both', 'claude-only', 'broken']);
  const plan = typeRow(page, 'Plan');
  await expect(plan).toContainText('Plan 的用途');
  await expect(plan.getByText('内置', { exact: true })).toBeVisible();
  await expect(plan.getByRole('button')).toHaveCount(0);
  await plan.click();
  await expect(editor(page)).toHaveCount(0);
  await types(page).getByRole('button', { name: '新建类型', exact: true }).click();
  await expect(editor(page).getByLabel('给 Claude Code 用')).toBeChecked();
  await expect(editor(page).getByLabel('给 Pi 用')).not.toBeChecked();
  await expect(editor(page).getByLabel('Claude Code 工具')).toHaveValue('Read, Grep, Glob');
  await editor(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(editor(page)).toHaveCount(0);
});

test('with no type of the owner\'s own the built-in ones still show, and a line says whether there are none at all or none for this Harness', async ({ page }) => {
  const items: Item[] = [];
  await page.route('**/api/settings/subagents', route => route.fulfill({ json: snapshot(items) }));
  await openHarness(page, 'Claude Code');
  await expect.poll(() => listed(page)).toEqual(['general-purpose', 'Explore', 'Plan', 'claude', 'statusline-setup']);
  await expect(types(page).getByText('还没有自己建的类型。', { exact: true })).toBeVisible();
  items.push(itemOf({ name: 'pi-only', description: 'Pi only', prompt: 'x', model: 'inherit', piTools: ['read'] }));
  await page.reload();
  await openHarness(page, 'Claude Code');
  await expect(types(page).getByText('还没有给 Claude Code 用的自建类型。', { exact: true })).toBeVisible();
  items.splice(0, 1, itemOf({ name: 'claude-only', description: 'Claude only', prompt: 'x', model: 'inherit', claudeTools: ['Read'] }));
  await page.reload();
  await openHarness(page);
  await expect(types(page).getByText('还没有给 Pi 用的自建类型。', { exact: true })).toBeVisible();
});
