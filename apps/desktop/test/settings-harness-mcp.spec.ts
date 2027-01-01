// carries: packages/ui/src/settings/settings/HarnessMcp.tsx packages/ui/src/settings/settings/SettingsModels.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { pickSettings, settingsPage, settingsTab, settingsTabs } from './settings-nav.ts';

const section = (page: Page) => settingsPage(page).getByRole('region', { name: 'MCP', exact: true });
const row = (page: Page, name: string) => section(page).getByRole('group', { name, exact: true });
const names = (page: Page) => section(page).locator('.pf-fold-name').evaluateAll(rows => rows.map(node => node.firstChild?.textContent));

type Server = { name: string; address: string; state: string; signIn?: string };

function host() {
  const lists: Record<string, Server[]> = {
    pi: [{ name: 'files', address: 'npx @scope/server', state: 'connected' }, { name: 'docs', address: 'docs.example.test', state: 'sign-in', signIn: 'pi mcp login docs' }],
    claude: [{ name: 'search', address: 'search.example.test', state: 'failed' }, { name: 'off', address: 'uvx tools', state: 'disabled' },
      { name: 'team', address: 'team.example.test', state: 'sign-in', signIn: 'CLAUDE_CONFIG_DIR=\'/state/claude-accounts/b/.claude\' claude --mcp-config="$HOME/.claude.json"' }],
  };
  const calls: [string, unknown][] = [];
  const gate = { check: Promise.resolve() as Promise<void>, refuse: undefined as string | undefined };
  return { lists, calls, gate, checks: () => calls.filter(([, body]) => (body as { action?: string } | null)?.action === 'check').length,
    async install(page: Page) {
      await page.route('**/api/settings/harness-mcp/*', async route => {
        const harness = route.request().url().split('/').at(-1)!;
        const body = route.request().postDataJSON() as Record<string, string> | null;
        calls.push([harness, body]);
        if (body?.action === 'check') {
          await gate.check;
          return route.fulfill({ json: { servers: lists[harness] } });
        }
        if (body && gate.refuse) return route.fulfill({ status: 502, json: { error: gate.refuse } });
        if (body?.action === 'add') lists[harness]!.push({ name: body.name!, address: 'added.example.test', state: 'connected' });
        if (body?.action === 'remove') lists[harness] = lists[harness]!.filter(({ name }) => name !== body.name);
        return route.fulfill({ json: { servers: lists[harness]!.map(({ name, address }) => ({ name, address })) } });
      });
    } };
}

async function openMcp(page: Page, harness: 'Pi' | 'Claude Code') {
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await pickSettings(page, 'Harness', 'Pi');
  await pickSettings(page, 'Harness', harness);
  await settingsTab(page, 'MCP').click();
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('each harness lists its own servers at once and their states when they come; a sign-in is a command to copy; 重新检查 asks again', async ({ page }) => {
  const fixture = host();
  const held = Promise.withResolvers<void>();
  fixture.gate.check = held.promise;
  await fixture.install(page);
  await openMcp(page, 'Pi');
  await expect.poll(() => names(page)).toEqual(['files', 'docs']);
  await expect(row(page, 'files')).toContainText('npx @scope/server');
  await expect(section(page).getByText('正在检查…', { exact: true })).toHaveCount(2);
  held.resolve();
  await expect(row(page, 'files').getByText('已连接', { exact: true })).toBeVisible();
  await expect(row(page, 'docs').getByText('需要登录', { exact: true })).toBeVisible();
  await expect(row(page, 'docs').locator('code')).toHaveText('pi mcp login docs');
  await expect(row(page, 'docs').getByRole('button', { name: '复制', exact: true })).toHaveAttribute('title', '复制 docs 的登录命令');
  await expect(row(page, 'docs')).not.toContainText('/mcp');
  await expect(settingsPage(page).getByText('只列对所有项目生效的。对新会话生效；运行中的会话，在会话里输入 /reload 重新加载。', { exact: true })).toBeVisible();
  expect(fixture.calls.filter(([harness]) => harness !== 'pi')).toEqual([]);

  await pickSettings(page, 'Harness', 'Claude Code');
  await expect(settingsTab(page, 'MCP')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => names(page)).toEqual(['search', 'off', 'team']);
  await expect(row(page, 'search').getByText('没连上', { exact: true })).toBeVisible();
  await expect(section(page)).toContainText('没连上的，原因在终端里看：claude mcp list');
  await expect(row(page, 'off').getByText('已停用', { exact: true })).toBeVisible();
  await expect(row(page, 'team')).toContainText('进去后输入 /mcp，选 team 登录。');
  await section(page).screenshot({ path: test.info().outputPath('mcp-claude.png') });

  const checks = fixture.checks();
  fixture.lists.claude![0]!.state = 'connected';
  fixture.lists.claude!.push({ name: 'terminal', address: 'localhost:3001', state: 'connected' });
  await section(page).getByRole('button', { name: '重新检查', exact: true }).click();
  await expect(row(page, 'search').getByText('已连接', { exact: true })).toBeVisible();
  await expect(row(page, 'terminal')).toContainText('localhost:3001');
  expect(fixture.checks()).toBe(checks + 1);
  await expect(section(page)).not.toContainText('没连上的');
});

test('a server is added by its URL or its command with secrets one per line, never under a name there is; a refusal stays in the form', async ({ page }) => {
  const fixture = host();
  await fixture.install(page);
  await openMcp(page, 'Pi');
  await expect(row(page, 'files').getByText('已连接', { exact: true })).toBeVisible();
  const form = section(page).getByRole('group', { name: '新 MCP', exact: true });
  const open = () => section(page).getByRole('button', { name: '添加 MCP', exact: true }).click();
  await open();
  const edges = (label: string) => form.getByLabel(label, { exact: true }).evaluate(control => { const { top, bottom } = control.getBoundingClientRect(); return [top, bottom]; });
  expect(await edges('类型')).toEqual(await edges('名称'));
  await form.getByLabel('名称', { exact: true }).fill('docs');
  await form.getByLabel('网址', { exact: true }).fill('https://new.example.test/mcp');
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(form).toContainText('已有 docs，请先删除后再添加。');
  expect(fixture.calls.some(([, body]) => (body as { action?: string } | null)?.action === 'add')).toBe(false);
  await form.getByLabel('名称', { exact: true }).fill('web');
  await form.getByLabel('网址', { exact: true }).fill('new.example.test/mcp');
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(form).toContainText('网址要以 http:// 或 https:// 开头');
  expect(fixture.calls.some(([, body]) => (body as { action?: string } | null)?.action === 'add')).toBe(false);
  await form.getByLabel('网址', { exact: true }).fill('https://new.example.test/mcp');
  const secrets = form.getByLabel('密钥（可不填，每行一个）', { exact: true });
  await secrets.pressSequentially('Authorization: Bearer x');
  await secrets.press('Enter');
  await secrets.pressSequentially('X-Key: k');
  fixture.gate.refuse = 'Invalid configuration.';
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(form).toContainText('Invalid configuration.');
  fixture.gate.refuse = undefined;
  const checks = fixture.checks();
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(row(page, 'web').getByText('已连接', { exact: true })).toBeVisible();
  await expect(form).toHaveCount(0);
  expect(fixture.checks()).toBe(checks + 1);
  expect(fixture.calls.at(-2)).toEqual(['pi', { action: 'add', name: 'web', url: 'https://new.example.test/mcp', secrets: 'Authorization: Bearer x\nX-Key: k' }]);

  await open();
  await form.getByLabel('类型', { exact: true }).selectOption('命令');
  await form.getByLabel('名称', { exact: true }).fill('local');
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(form).toContainText('请输入命令。');
  await form.getByLabel('命令', { exact: true }).fill('npx -y @scope/local');
  await form.getByRole('button', { name: '添加', exact: true }).click();
  await expect(row(page, 'local')).toBeVisible();
  expect(fixture.calls.findLast(([, body]) => (body as { action?: string } | null)?.action === 'add'))
    .toEqual(['pi', { action: 'add', name: 'local', command: 'npx -y @scope/local', secrets: '' }]);
});

test('a server goes after a confirmation, which keeps a refusal; with none left the page says so', async ({ page }) => {
  const fixture = host();
  fixture.lists.pi = [fixture.lists.pi![0]!];
  await fixture.install(page);
  await openMcp(page, 'Pi');
  const remove = () => row(page, 'files').getByRole('button', { name: '删除 files', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除 files？' });
  await remove();
  await expect(confirm).toContainText('从 Pi 自己的配置里删掉，终端里也不再有它。');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(row(page, 'files')).toBeVisible();
  await remove();
  fixture.gate.refuse = 'mcp.json is not writable.';
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm).toContainText('mcp.json is not writable.');
  fixture.gate.refuse = undefined;
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(section(page)).toContainText('还没有 MCP。');
  expect(fixture.calls.at(-1)).toEqual(['pi', { action: 'remove', name: 'files' }]);
  await expect(section(page).getByRole('button', { name: '重新检查' })).toHaveCount(0);
});

test('Antigravity has no MCP page', async ({ page }) => {
  const fixture = host();
  await fixture.install(page);
  await openMcp(page, 'Pi');
  await expect(row(page, 'files')).toBeVisible();
  const calls = fixture.calls.length;
  await pickSettings(page, 'Harness', 'Antigravity');
  await expect(settingsPage(page).locator('h2')).toContainText('Antigravity');
  await expect(settingsTabs(page).filter({ hasText: 'MCP' })).toHaveCount(0);
  expect(fixture.calls.length).toBe(calls);
});
